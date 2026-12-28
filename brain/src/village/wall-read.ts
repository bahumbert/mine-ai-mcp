// The village wall read from the world (collaboration S5, Task 10): every stretch, gate and inner run of the line is read
// in passes of at most WALL_READS_PER_PASS units (spec D5). The gates come once every line column and inner run has been
// read, so two members read in any order give the same gates.
import minecraftData from "minecraft-data";
import { TEMPLATE_REGISTRY_VERSION } from "../building/support.ts";
import { HOME_LIGHT_RANGE } from "../land/light-range.ts";
import type { BlockArea, Position } from "../runtime-types.ts";
import { keepNotedCells } from "./wall-old.ts";
import { shutSides } from "./wall-exits.ts";
import { holdsNoted } from "./wall-noted.ts";
import { columnKey, type Column, type EdgeSide, innerRuns, plotEdges, shapeOf, sideOfLine, type Stretch, stretches } from "./wall-line.ts";
import { cellsAt, isComplete, keptRunOf, newGates, runColumnsOf, runIdOf, standingColumns, type WallMemo } from "./wall-memo.ts";
import { factsOf, type WallFacts } from "./wall-runs.ts";
import { type WallContext, type WallSite, wallSite, type WallSource } from "./wall-site.ts";
import { holds, level, opensThrough, surveyGate, surveyInner, surveyStretch } from "./wall-survey.ts";
import type { BuiltCell } from "./notes.ts";
import { areaKey } from "../runtime-client.ts";

/** Units a pass reads: each is one `blocksIn`, two view_blocks reads (48 a pass, spec D5). */
export const WALL_READS_PER_PASS = 24;

/** The rows a unit reads: 4 below the nearest plot's centre row, 8 above it (spec D5). */
const READ_BELOW = 4;
const READ_ABOVE = 8;

type Unit = { readonly kind: "line" | "run"; readonly id: string; readonly side: EdgeSide; readonly columns: readonly Column[] };

const lightCache = new Map<string, ReadonlySet<string>>();

/** The blocks that drop the light's item (a torch drops from the floor and the wall torch): game data, not a name list. */
export function lightForms(lightBlock: string): ReadonlySet<string> {
  const cached = lightCache.get(lightBlock);
  if (cached !== undefined) return cached;
  const registry = minecraftData(TEMPLATE_REGISTRY_VERSION);
  const item = registry.itemsByName[lightBlock];
  const forms = new Set(Object.values(registry.blocksByName).filter((block) => item !== undefined && block.drops?.includes(item.id)).map((block) => block.name));
  lightCache.set(lightBlock, forms);
  return forms;
}

/**
 * The gate columns the line is cut at: the standing gates always; the new ones once the wall is complete (spec D5). A cut
 * gate (spec D9) is one of them only on a line column: an inner one is listed, but no line unit is cut at it.
 */
function cutColumns(site: WallSite, memo: WallMemo, complete: boolean): Column[] {
  if (!complete) return standingColumns(site, memo);
  const lineKeys = new Set(site.line.map(columnKey));
  return [...standingColumns(site, memo), ...newGates(site, memo).filter((gate) => gate.cut !== true || lineKeys.has(columnKey(gate)))];
}

/**
 * Records what a column of the bot's opens onto in this read (spec D9): its noted cells dug, the neighbours it opens onto. A
 * column with no noted cells, one in a house or a foreign area, or one that opens onto nothing, has no record.
 */
function recordOpens(read: BlockArea, site: WallSite, memo: WallMemo, column: Column): void {
  const key = columnKey(column);
  memo.opens.delete(key);
  const noted = cellsAt(site, column);
  if (noted.length === 0 || holds(site.houses, column) || holds(site.foreign, column)) return;
  const keys = opensThrough(read, column, noted);
  if (keys.size === 0) return;
  const held = noted
    .filter((cell) => holdsNoted(cell.block, read.blocks.get(areaKey(cell.x, cell.y, cell.z))))
    .sort((a, b) => a.y - b.y)
    .map(({ x, y, z, block }): BuiltCell => ({ x, y, z, block }));
  memo.opens.set(key, { column: { x: column.x, z: column.z }, keys: [...keys], held, cells: JSON.stringify(noted) });
}

function distanceTo(at: Position, columns: readonly Column[]): number {
  return Math.min(...columns.map((column) => Math.hypot(column.x - at.x, column.z - at.z)));
}

/** The unit's read rows, from the nearest plot's centre row (spec D5). */
export function boxOfUnit(site: WallSite, columns: readonly Column[]): { min: Position; max: Position } {
  const nearest = site.plots.reduce((best, plot) => (distanceTo(plot.centre, columns) < distanceTo(best.centre, columns) ? plot : best), site.plots[0]!);
  const top = nearest.centre.y;
  const xs = columns.map((c) => c.x);
  const zs = columns.map((c) => c.z);
  return {
    min: { x: Math.min(...xs) - 1, y: top - READ_BELOW, z: Math.min(...zs) - 1 },
    max: { x: Math.max(...xs) + 1, y: top + READ_ABOVE, z: Math.max(...zs) + 1 },
  };
}

/** The units of a pass: the line cut at the gates, each gate on its own, and every inner run. */
function unitsOf(site: WallSite, memo: WallMemo, runs: readonly Column[][], complete: boolean): Unit[] {
  const cut = cutColumns(site, memo, complete);
  const outside = shapeOf(site.land).outside;
  const lines: Unit[] = stretches(site.land, site.line, cut).map((stretch: Stretch) => ({ kind: "line", id: stretch.id, side: stretch.side, columns: stretch.columns }));
  const gates: Unit[] = cut.map((column) => ({ kind: "line", id: `gate ${columnKey(column)}`, side: sideOfLine(column, outside) ?? "north", columns: [column] }));
  const inner: Unit[] = runs.map((run) => ({ kind: "run", id: runIdOf(run), side: "north", columns: run }));
  return [...lines, ...gates, ...inner];
}

/** The keys a unit's last try is kept under. A run's are apart: a run of one column would else share its column's key. */
function triedKeys(unit: Unit): string[] {
  return unit.kind === "run" ? [`inner ${runColumnsOf(unit.columns)}`] : unit.columns.map(columnKey);
}

function triedOf(unit: Unit, memo: WallMemo): number {
  return Math.min(...triedKeys(unit).map((key) => memo.tried.get(key) ?? 0));
}

/** Never read line units, then never read inner runs, then the unread longest, then the nearest (spec D5). */
function rankOf(unit: Unit, memo: WallMemo, at: Position): [number, number, number] {
  const tried = triedOf(unit, memo);
  const rank = tried === 0 ? (unit.kind === "line" ? 0 : 1) : 2;
  return [rank, tried, distanceTo(at, unit.columns)];
}

/** Reads one unit into the memo; false when the call failed or a part of it is not loaded. */
async function readUnit(source: WallSource, site: WallSite, memo: WallMemo, unit: Unit, lightForms: ReadonlySet<string>, edges: ReadonlySet<string>): Promise<boolean> {
  const box = boxOfUnit(site, unit.columns);
  for (const key of triedKeys(unit)) memo.tried.set(key, memo.seq);
  const read = await source.blocksIn(box.min, box.max).catch(() => undefined);
  if (read === undefined) return false;
  if (unit.kind === "run") return keepRun(read, site, unit, memo, edges);
  const kept = unit.columns.map((column) => keepColumn(read, site, memo, { id: columnKey(column), side: unit.side, columns: [column] }, column, lightForms));
  return kept.every(Boolean);
}

function keepRun(read: BlockArea, site: WallSite, unit: Unit, memo: WallMemo, edges: ReadonlySet<string>): boolean {
  const run = surveyInner(read, unit.columns, edges);
  if (!run.unread) {
    memo.runs.set(unit.id, { columns: runColumnsOf(unit.columns), barriers: run.barriers });
    for (const column of unit.columns) {
      recordOpens(read, site, memo, column);
      keepNotedCells(read, memo.old, column, cellsAt(site, column));
    }
  }
  return !run.unread;
}

function keepColumn(read: BlockArea, site: WallSite, memo: WallMemo, single: Stretch, column: Column, lightForms: ReadonlySet<string>): boolean {
  const state = surveyStretch(read, single, site.land, site.line, site.foreign, site.houses, lightForms);
  const gate = surveyGate(read, column, site.land, site.line, site.houses);
  if (state.unread || gate.state === "unread") return false;
  const shut = gate.y === undefined ? new Set<string>() : shutSides(read, column, gate.y);
  memo.columns.set(columnKey(column), { state, gate, level: level(read, column, site.land, site.line, site.foreign, site.houses), shut });
  recordOpens(read, site, memo, column);
  return true;
}

/** Reads the units in order, stopping at an abort, and returns the ids of those it could not read. */
async function readUnits(context: WallContext, site: WallSite, memo: WallMemo, units: readonly Unit[], signal?: AbortSignal): Promise<string[]> {
  const edges = new Set(plotEdges(site.land).map(columnKey));
  const forms = lightForms(context.lightBlock);
  const missed: string[] = [];
  for (const unit of units) {
    signal?.throwIfAborted();
    if (!(await readUnit(context.source, site, memo, unit, forms, edges))) missed.push(unit.id);
  }
  return missed;
}

/** One wall pass (spec D5): up to {@link WALL_READS_PER_PASS} units in rank order, each within reach of the bot. */
export async function readWall(context: WallContext, memo: WallMemo, now: number): Promise<WallFacts | undefined> {
  const site = wallSite(context);
  if (site === undefined) return undefined;
  memo.readAt = now;
  const runs = innerRuns(site.land, site.line);
  const complete = isComplete(site, memo, runs);
  const reachable = unitsOf(site, memo, runs, complete).filter((unit) => distanceTo(context.at, unit.columns) <= HOME_LIGHT_RANGE);
  const picked = reachable.sort((a, b) => compareRanks(rankOf(a, memo, context.at), rankOf(b, memo, context.at))).slice(0, WALL_READS_PER_PASS);
  memo.seq += 1;
  await readUnits(context, site, memo, picked);
  return factsOf(site, memo, innerRuns(site.land, site.line));
}

/** A column or an inner run of the unit has no read kept. */
function isUnread(unit: Unit, memo: WallMemo): boolean {
  return unit.kind === "run" ? keptRunOf(memo, unit.columns) === undefined : unit.columns.some((column) => !memo.columns.has(columnKey(column)));
}

/**
 * A `wall` step's read (spec D6): what was never read, then every gate and the stretch `wanted` as they are now, with no
 * pass budget and no reach. When no gate leads out, every other stretch too: whether `wanted` closes the line depends on
 * them (spec D3). `missed`: the gates and stretches it could not read now, whose rows are older.
 * `site`: {@link wallSite} of the same context.
 */
export async function rereadWall(context: WallContext, site: WallSite, memo: WallMemo, wanted: string, signal: AbortSignal): Promise<{ facts: WallFacts; missed: ReadonlySet<string> }> {
  const runs = innerRuns(site.land, site.line);
  const units = () => unitsOf(site, memo, runs, isComplete(site, memo, runs));
  const isGate = (unit: Unit) => unit.id.startsWith("gate ");
  memo.seq += 1;
  await readUnits(context, site, memo, units().filter((unit) => isUnread(unit, memo)), signal);
  // An inner run that holds a listed cut gate is read again too: a gate built or dug there leaves the list at once (spec D9).
  const cutGates = factsOf(site, memo, runs).gates.filter((gate) => gate.cut === true);
  const holdsCut = (unit: Unit) => (unit.kind === "run" ? cutGates.filter((gate) => unit.columns.some((c) => c.x === gate.x && c.z === gate.z)) : []);
  const picked = units().filter((unit) => isGate(unit) || unit.id === wanted || holdsCut(unit).length > 0);
  const unread = await readUnits(context, site, memo, picked, signal);
  const missed = [...unread, ...picked.filter((unit) => unread.includes(unit.id)).flatMap((unit) => holdsCut(unit).map((gate) => gate.id))];
  if (!factsOf(site, memo, runs).gates.some((gate) => gate.leadsOut)) {
    const others = units().filter((unit) => unit.kind === "line" && !isGate(unit) && unit.id !== wanted);
    missed.push(...(await readUnits(context, site, memo, others, signal)));
  }
  return { facts: factsOf(site, memo, runs), missed: new Set(missed) };
}

/**
 * Reads again, as they are now, the units `wants` takes by id (`inner`: an inner run; a gate's unit is `gate x,z`), with no
 * pass budget and no reach: what a `wall` step asks before it closes a line or calls the wall closed. `missed`: the ids it
 * could not read, whose rows are older.
 */
export async function rereadUnits(context: WallContext, site: WallSite, memo: WallMemo, wants: (id: string, inner: boolean) => boolean, signal: AbortSignal): Promise<{ facts: WallFacts; missed: ReadonlySet<string> }> {
  const runs = innerRuns(site.land, site.line);
  memo.seq += 1;
  const picked = unitsOf(site, memo, runs, isComplete(site, memo, runs)).filter((unit) => wants(unit.id, unit.kind === "run"));
  const missed = await readUnits(context, site, memo, picked, signal);
  return { facts: factsOf(site, memo, runs), missed: new Set(missed) };
}

/**
 * Reads again, as they are now, the units that hold one of the columns (its gate, or its inner run). A step that dug them does
 * it on every way out, so no abort stops it: the next call judges the wall by what stands, not by the wall that was dug.
 */
export async function rereadColumns(context: WallContext, site: WallSite, memo: WallMemo, dug: readonly Column[]): Promise<void> {
  const runs = innerRuns(site.land, site.line);
  const dugKeys = new Set(dug.map(columnKey));
  const holdsOne = (columns: readonly Column[]) => columns.some((c) => dugKeys.has(columnKey(c)));
  // What was kept of them is from before the dig: until a read works, they count as never read.
  for (const key of dugKeys) memo.columns.delete(key);
  for (const run of runs.filter(holdsOne)) memo.runs.delete(runIdOf(run));
  memo.seq += 1;
  await readUnits(context, site, memo, unitsOf(site, memo, runs, isComplete(site, memo, runs)).filter((unit) => holdsOne(unit.columns)));
}

/**
 * A take-down step's read (spec D9): what a `wall` step reads ({@link rereadWall}), then every line stretch and gate and
 * each inner run holding a noted column, so the new line is judged as it is now: built or broken since the watch read it.
 */
export async function rereadForTakeDown(context: WallContext, site: WallSite, memo: WallMemo, signal: AbortSignal): Promise<{ facts: WallFacts; missed: ReadonlySet<string> }> {
  const first = await rereadWall(context, site, memo, "", signal);
  const noted = new Set(site.built.map(columnKey));
  const notedRuns = new Set(innerRuns(site.land, site.line).filter((run) => run.some((column) => noted.has(columnKey(column)))).map(runIdOf));
  const again = await rereadUnits(context, site, memo, (id, inner) => !inner || notedRuns.has(id), signal);
  return { facts: again.facts, missed: new Set([...first.missed, ...again.missed]) };
}

function compareRanks(a: readonly number[], b: readonly number[]): number {
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}
