// The village wall read from the world (collaboration S5, Task 10): every stretch, gate and inner run of the line is read
// in passes of at most WALL_READS_PER_PASS units (spec D5). The gates come once every line column and inner run has been
// read, so two members read in any order give the same gates.
import minecraftData from "minecraft-data";
import { TEMPLATE_REGISTRY_VERSION } from "../building/support.ts";
import { HOME_LIGHT_RANGE } from "../land/light-range.ts";
import { type Plot, sameCentre, sameDimension } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import type { SignClaimFact } from "../runtime-signs.ts";
import type { BlockArea, Position, ProtectedArea } from "../runtime-types.ts";
import { contactBox, type PlotBox, sameOwner } from "../../../src/world/plots.ts";
import { claimedHouseBox } from "../../../src/world/protected-regions.ts";
import { landBoxes, type LandBox, onVillageLand, villageLand } from "./land.ts";
import { WALL_NOTE_MAX_RUNS } from "./notes.ts";
import { keepNotedCells, lineBuildable, newOldKept, type OldKept, type OldStretch, oldStretches } from "./wall-old.ts";
import { isExit, shutSides } from "./wall-exits.ts";
import { gateColumns, type Gate, type GateInput, sealedParts } from "./wall-gates.ts";
import { holdsNoted } from "./wall-noted.ts";
import { columnKey, type Column, type EdgeSide, innerRuns, plotEdges, range, shapeOf, sideOfLine, type Stretch, stretches, wallLine } from "./wall-line.ts";
import { type GapWhy, type GateState, holds, level, opensThrough, surveyGate, surveyInner, surveyStretch, type StretchState } from "./wall-survey.ts";
import type { BuiltCell } from "./notes.ts";
import { areaKey } from "../runtime-client.ts";

/** Units a pass reads: each is one `blocksIn`, two view_blocks reads (48 a pass, spec D5). */
export const WALL_READS_PER_PASS = 24;

/** The rows a unit reads: 4 below the nearest plot's centre row, 8 above it (spec D5). */
const READ_BELOW = 4;
const READ_ABOVE = 8;

/** The one read the wall needs: `blocksIn` of the runtime (`runtime-client.ts`). */
export type WallSource = { blocksIn(min: Position, max: Position): Promise<BlockArea> };

export type WallContext = {
  readonly source: WallSource;
  readonly self: string;
  readonly dimension: string;
  /** The bot's position: a unit with no column within {@link HOME_LIGHT_RANGE} of it is not read this pass. */
  readonly at: Position;
  readonly home: Pick<HomeRecord, "door" | "dimension" | "min" | "max"> | null;
  readonly areas: readonly ProtectedArea[];
  /** Others' sign claims in the dimension (`signClaims`). */
  readonly claims: readonly SignClaimFact[];
  /** The light block's name (`persona.settings.light.block`, as the production caller passes it). */
  readonly lightBlock: string;
  /** The cells the bot placed for the wall (the `village_built` note); none when absent. */
  readonly built?: readonly BuiltCell[];
};

/** The land the wall is read on, as the survey takes it. `doors` and `wanting` feed the gates (spec D2). */
export type WallSite = {
  readonly land: LandBox[];
  readonly line: Column[];
  readonly foreign: PlotBox[];
  readonly houses: PlotBox[];
  readonly plots: readonly Plot[];
  readonly doors: Column[];
  readonly wanting: PlotBox[];
  readonly homeDoor: Column;
  /** The bot's noted cells (`WallContext.built`). */
  readonly built: readonly BuiltCell[];
};

/**
 * A gate as the wall lists it: a new one (not standing, `leadsOut` true) or a standing one. A cut gate (`cut`, spec D9) also
 * lists `cells`: the noted cells it digs, the lowest of them is `y`.
 */
export type WallGate = Gate & { readonly standing: boolean; readonly y?: number; readonly leadsOut: boolean; readonly cells?: readonly BuiltCell[] };

/** One stretch, gate or inner run of the wall, as the `village_wall` note writes it. */
export type WallRun = {
  readonly id: string;
  readonly from: { readonly x: number; readonly z: number };
  readonly to: { readonly x: number; readonly z: number };
  readonly state: "standing" | "to_build" | "gap" | "unread" | "old";
  /** `sealed`: a part of the land that no gate reaches and that the bot's old wall seals (complete walls only, spec D9). */
  readonly why?: GapWhy | "sealed";
  /** The blocks the run needs: the cells to place (a gate: its one block). Zero unless `to_build`, or a `gap` run with columns still to fill. */
  readonly fill: number;
  /** A run with blocks to place some of whose columns stand (a mend, or a natural barrier on the line): spec D10's "partly standing". */
  readonly partlyStanding: boolean;
};

/** A run as the `village_wall` note saves it: what only the fresh read says (the blocks needed, partly standing) is left out. */
export type WallNoteRun = Omit<WallRun, "fill" | "partlyStanding">;

export type WallFacts = {
  readonly gates: readonly WallGate[];
  /** The cells that stand now: every standing column's bottom to top, and the standing gates' cells. */
  readonly standing: readonly Position[];
  readonly runs: readonly WallRun[];
  /** Whether every line column and inner run has been read, so the gates are final. */
  readonly complete: boolean;
  /** Closed (spec D5): complete, and every stretch and gate run stands with no gap. Nothing else in the bots relies on it. */
  readonly closed: boolean;
  /** The bot's own cells now on an inner edge (spec D9), whether or not they may be taken down yet. */
  readonly old: readonly OldStretch[];
  /** The take-down is due (spec D9): complete, with nothing of the line left to build (a gap is nothing to build). */
  readonly takeDownDue: boolean;
};

/**
 * What one line column holds from its last full read (a read with no unloaded cell). `shut`: the neighbours nobody can
 * walk to from a gate on it (`shutSides`).
 */
type ColumnKept = { readonly state: StretchState; readonly gate: GateState; readonly level: boolean; readonly shut: ReadonlySet<string> };

/**
 * A wall column of the bot's that opens onto its neighbours once its noted cells are dug (spec D9), as the read saw it: the
 * neighbour keys, the noted cells it digs (`held`, those still holding their block), and the JSON of all its noted cells
 * then (a note that changed since makes the record stale, so it does not open anything).
 */
type OpenRecord = { readonly column: Column; readonly keys: readonly string[]; readonly held: readonly BuiltCell[]; readonly cells: string };

/** What the wall keeps between passes: the reads per column and per inner run, and the last attempt of each unit. */
export type WallMemo = {
  readonly columns: Map<string, ColumnKept>;
  /** By run id; `columns`: the run as it was read ({@link runColumnsOf}). */
  readonly runs: Map<string, { readonly columns: string; readonly barriers: Column[] }>;
  readonly opens: Map<string, OpenRecord>;
  /** The noted cells of the inner columns (spec D9). */
  readonly old: OldKept;
  /** The pass number of the last attempt at each column or run ({@link runColumnsOf}; 0 or absent: never tried). */
  readonly tried: Map<string, number>;
  seq: number;
  /** The monotonic time of the last pass; absent after {@link markWallStale}. */
  readAt?: number;
  /** The JSON of the runs last written as a note, so an unchanged wall writes nothing. */
  noted?: string;
};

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

export function newWallMemo(): WallMemo {
  return { columns: new Map(), runs: new Map(), opens: new Map(), old: newOldKept(), tried: new Map(), seq: 0 };
}

/** The next pass is due: no pass yet, or the period ran out, or {@link markWallStale} was called. */
export function wallDue(memo: WallMemo, now: number, periodMs: number): boolean {
  return memo.readAt === undefined || now - memo.readAt >= periodMs;
}

export function markWallStale(memo: WallMemo): void {
  memo.readAt = undefined;
}

const sameBox = (box: PlotBox, area: { readonly min: Position; readonly max: Position }): boolean => sameCentre(box.min, area.min) && sameCentre(box.max, area.max);
const boxOf = (area: { readonly min: Position; readonly max: Position }): PlotBox => ({ min: area.min, max: area.max });
const columnOf = (p: Position): Column => ({ x: p.x, z: p.z });

/**
 * The land of the wall, or undefined when this bot does not read a wall: no home, another dimension, or no member of a
 * village on its home's land (`onVillageLand`: a member's walls only).
 */
export function wallSite(context: WallContext): WallSite | undefined {
  const { home, areas, self, dimension, claims } = context;
  if (home === null || home.dimension !== dimension) return undefined;
  if (!onVillageLand(areas, self, dimension, home.door)) return undefined;
  const land = landBoxes(areas, self, dimension, home.door);
  const plots = villageLand(areas, self, dimension, home.door);
  // A plot row is read by its contact box, as `landBoxes` draws it.
  const isLand = (area: ProtectedArea) => land.some((box) => sameBox(box, contactBox(area)));
  const ownsLand = (owner: string) => areas.some((area) => isLand(area) && sameOwner(area.owner, owner));
  const isHouseLand = (area: { readonly min: Position; readonly max: Position }) => land.some((box) => box.house && sameBox(box, area));
  const memberClaims = claims.filter((claim) => ownsLand(claim.owner));
  const foreignAreas = areas.filter((area) => sameDimension(area, dimension) && !sameOwner(area.owner, self) && !isLand(area));
  const foreignClaims = claims.filter((claim) => !ownsLand(claim.owner));
  // A member's open house (an `area` claim) is a house too: `build_structure` refuses a wall cell in the same box.
  const houses = [...memberClaims.map((claim) => boxOf(claimedHouseBox(claim))), ...land.filter((box) => box.house), { min: home.min, max: home.max }];
  // A member's claim door counts only for a house of the village: a far farm-only member's house adds no gate (spec D2).
  const houseDoors = memberClaims.flatMap((claim) => (claim.door === undefined || !isHouseLand(claim) ? [] : [columnOf(claim.door)]));
  const doors = [...plots.filter((plot) => plot.kind === "home").map((plot) => columnOf(plot.centre)), ...houseDoors];
  return {
    land,
    line: wallLine(land),
    foreign: [...foreignAreas.map(boxOf), ...foreignClaims.map(boxOf)],
    houses,
    plots,
    doors,
    wanting: plots.filter((plot) => plot.kind !== "home").map(boxOf),
    homeDoor: columnOf(home.door),
    built: context.built ?? [],
  };
}

function keysWhere(columns: readonly Column[], keep: (column: Column) => boolean): Set<string> {
  return new Set(columns.filter(keep).map(columnKey));
}

function runIdOf(run: readonly Column[]): string {
  return `inner ${columnKey(run[0]!)}`;
}

/** All the columns of a run: a run that grew or shrank under its id is another run to the reads. */
const runColumnsOf = (run: readonly Column[]): string => run.map(columnKey).join(" ");

/** What was kept of the run as it is now; undefined when it was never read in this shape. */
function keptRunOf(memo: WallMemo, run: readonly Column[]): { readonly barriers: Column[] } | undefined {
  const kept = memo.runs.get(runIdOf(run));
  return kept?.columns === runColumnsOf(run) ? kept : undefined;
}

/** The barrier columns of the wall's inner runs as they are now: a run that is no longer there counts for nothing. */
function barrierKeys(site: WallSite, memo: WallMemo): Set<string> {
  return new Set(innerRuns(site.land, site.line).flatMap((run) => (keptRunOf(memo, run)?.barriers ?? []).map(columnKey)));
}

function standingColumns(site: WallSite, memo: WallMemo): Column[] {
  return site.line.filter((column) => memo.columns.get(columnKey(column))?.gate.state === "standing");
}

/** Every line column and inner run has been read: the gates are final. */
function isComplete(site: WallSite, memo: WallMemo, runs: readonly Column[][]): boolean {
  return site.line.every((column) => memo.columns.has(columnKey(column))) && runs.every((run) => keptRunOf(memo, run) !== undefined);
}

/** The gate input of the land as the reads kept it: the openable columns are those whose noted cells are still the read's. */
function gateInputOf(site: WallSite, memo: WallMemo): GateInput {
  const kept = (column: Column) => memo.columns.get(columnKey(column));
  const openable = new Map<string, ReadonlySet<string>>();
  for (const [key, record] of memo.opens) {
    if (record.cells === JSON.stringify(cellsAt(site, record.column))) openable.set(key, new Set(record.keys));
  }
  return {
    boxes: site.land,
    line: site.line,
    doors: site.doors,
    wanting: site.wanting,
    levels: keysWhere(site.line, (column) => kept(column)?.level === true),
    standing: standingColumns(site, memo),
    shut: new Map(site.line.flatMap((column) => { const found = kept(column); return found === undefined ? [] : [[columnKey(column), found.shut] as const]; })),
    barriers: barrierKeys(site, memo),
    homeDoor: site.homeDoor,
    houses: site.houses,
    openable,
  };
}

/** The new gates of the complete wall, from the reads kept (spec D2 through `gateColumns`). */
function newGates(site: WallSite, memo: WallMemo): Gate[] {
  return gateColumns(gateInputOf(site, memo));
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

/** The noted cells of one column. */
function cellsAt(site: WallSite, column: Column): BuiltCell[] {
  return site.built.filter((cell) => cell.x === column.x && cell.z === column.z);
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

function triedOf(unit: Unit, memo: WallMemo): number {
  if (unit.kind === "run") return memo.tried.get(runColumnsOf(unit.columns)) ?? 0;
  return Math.min(...unit.columns.map((column) => memo.tried.get(columnKey(column)) ?? 0));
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
  const keys = unit.kind === "run" ? [runColumnsOf(unit.columns)] : unit.columns.map(columnKey);
  for (const key of keys) memo.tried.set(key, memo.seq);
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

function standingCells(site: WallSite, memo: WallMemo, gates: readonly WallGate[]): Position[] {
  const columns = site.line.flatMap((column) => {
    const kept = memo.columns.get(columnKey(column));
    return kept === undefined ? [] : kept.state.standing.flatMap((seg) => range(seg.bottom, seg.top).map((y) => ({ x: column.x, y, z: column.z })));
  });
  return [...columns, ...gates.flatMap((gate) => (gate.standing && gate.y !== undefined ? [{ x: gate.x, y: gate.y, z: gate.z }] : []))];
}

/** The gates of the wall: the standing ones always; the new ones only once the wall is complete (spec D2). */
function gatesFacts(site: WallSite, memo: WallMemo, complete: boolean): WallGate[] {
  const shape = shapeOf(site.land);
  const standing = standingColumns(site, memo);
  const standingKeys = new Set(standing.map(columnKey));
  const lineKeys = new Set(site.line.map(columnKey));
  const blocked = new Set([...barrierKeys(site, memo)].filter((key) => !standingKeys.has(key)));
  const standingGates = standing.flatMap((column): WallGate[] => {
    const side = sideOfLine(column, shape.outside);
    if (side === undefined) return [];
    const kept = memo.columns.get(columnKey(column));
    return [{ id: `gate ${side} ${columnKey(column)}`, side, x: column.x, z: column.z, standing: true, y: kept?.gate.y, leadsOut: isExit(column, shape, lineKeys, blocked, kept?.shut) }];
  });
  const missing = complete ? newGates(site, memo).map((gate): WallGate => (gate.cut === true ? cutGateOf(gate, memo) : { ...gate, standing: false, y: memo.columns.get(columnKey(gate))?.gate.y, leadsOut: true })) : [];
  return [...standingGates, ...missing];
}

/** A cut gate (spec D9): its noted cells that still hold their block, and the lowest of them as its row. */
function cutGateOf(gate: Gate, memo: WallMemo): WallGate {
  const held = memo.opens.get(columnKey(gate))?.held ?? [];
  return { ...gate, standing: false, y: held.length > 0 ? Math.min(...held.map((cell) => cell.y)) : undefined, cells: held, leadsOut: true };
}

/**
 * The sealed parts of a complete wall (spec D9): each part no gate reaches, that the bot's own old wall (its barriers and its
 * standing line columns) seals, as one gap run from its first column. A wall the bot did not place is never named here.
 */
function sealedRunsOf(site: WallSite, memo: WallMemo, gates: readonly WallGate[]): WallRun[] {
  const stood = site.line.filter((column) => (memo.columns.get(columnKey(column))?.state.standing.length ?? 0) > 0);
  const walls = new Set([...barrierKeys(site, memo), ...stood.map(columnKey)]);
  return sealedParts(gateInputOf(site, memo), gates, walls).map((column): WallRun => {
    const at = { x: column.x, z: column.z };
    return { id: `sealed ${columnKey(column)}`, from: at, to: at, state: "gap", why: "sealed", fill: 0, partlyStanding: false };
  });
}

function factsOf(site: WallSite, memo: WallMemo, runs: readonly Column[][]): WallFacts {
  const complete = isComplete(site, memo, runs);
  const gates = gatesFacts(site, memo, complete);
  // The line is cut at every listed gate (`cutColumns`' columns), so the new gates are computed once here.
  const stretchRuns = stretches(site.land, site.line, gates).map((stretch) => runOfStretch(stretch, memo));
  const gateRuns = gates.map((gate): WallRun => ({ id: gate.id, from: { x: gate.x, z: gate.z }, to: { x: gate.x, z: gate.z }, state: gate.standing ? "standing" : "to_build", fill: gate.standing ? 0 : 1, partlyStanding: false }));
  const oldRuns = runs.flatMap((run): WallRun[] => {
    const kept = keptRunOf(memo, run);
    if (kept === undefined || kept.barriers.length === 0) return [];
    const first = kept.barriers[0]!;
    const last = kept.barriers[kept.barriers.length - 1]!;
    return [{ id: runIdOf(run), from: first, to: last, state: "old", fill: 0, partlyStanding: false }];
  });
  const sealedRuns = complete ? sealedRunsOf(site, memo, gates) : [];
  const allRuns = [...stretchRuns, ...gateRuns, ...oldRuns, ...sealedRuns];
  const takeDownDue = complete && !lineBuildable(site.line, (column) => memo.columns.get(columnKey(column))?.state, gates);
  return { gates, standing: standingCells(site, memo, gates), runs: allRuns, complete, closed: closedOf(complete, allRuns), old: oldStretches(site, memo.old, runs), takeDownDue };
}

/** Closed (spec D5): the wall is complete and every stretch, gate and sealed run (not an old one) stands; a wall with none is not closed. */
function closedOf(complete: boolean, runs: readonly WallRun[]): boolean {
  const walled = runs.filter((run) => run.state !== "old");
  return complete && walled.length > 0 && walled.every((run) => run.state === "standing");
}

/** One stretch as a note run: unread, a gap (its first gap's reason), to build, or standing. */
function runOfStretch(stretch: Stretch, memo: WallMemo): WallRun {
  const from = stretch.columns[0]!;
  const to = stretch.columns[stretch.columns.length - 1]!;
  const kept = stretch.columns.map((column) => memo.columns.get(columnKey(column)));
  if (kept.some((k) => k === undefined)) return { id: stretch.id, from, to, state: "unread", fill: 0, partlyStanding: false };
  const gaps = kept.flatMap((k) => k!.state.gaps);
  // A gap run keeps what its other columns take: the step builds them, so it is work like any stretch to build.
  const fills = kept.some((k) => k!.state.fill.length > 0 || k!.state.clear.length > 0);
  const fill = kept.reduce((sum, k) => sum + k!.state.fill.length, 0);
  const standing = kept.some((k) => k!.state.standing.length > 0);
  const work = { fill: fills ? fill : 0, partlyStanding: fills && standing };
  if (gaps.length > 0) return { id: stretch.id, from, to, state: "gap", why: gaps[0]!.why, ...work };
  return { id: stretch.id, from, to, state: fills ? "to_build" : "standing", ...work };
}

/**
 * The note's runs: the runs when they changed since the last note, else undefined (no write for an unchanged wall). Nothing
 * is written while no column or run has been kept: a pass whose reads all failed says nothing (spec D5).
 */
export function wallNoteRuns(memo: WallMemo, facts: WallFacts): WallNoteRun[] | undefined {
  if (memo.columns.size === 0 && memo.runs.size === 0) return undefined;
  const runs = facts.runs.map(({ fill: _fill, partlyStanding: _partlyStanding, ...run }): WallNoteRun => run);
  const json = JSON.stringify(runs);
  if (json === memo.noted) return undefined;
  memo.noted = json;
  return runs.slice(0, WALL_NOTE_MAX_RUNS);
}
