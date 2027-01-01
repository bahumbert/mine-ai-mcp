// The column rule of the village wall (collaboration S5, spec D2 and D3), pure: what each column of a stretch, a gate or
// an inner run is, read from the world.
import { isAir, isLiquid } from "../../../src/world/block-classification.ts";
import { isGroundCoverTags } from "../../../src/world/ground-cover.ts";
import { insideColumns, type PlotBox } from "../../../src/world/plots.ts";
import { isFree } from "../building/pen-site.ts";
import { LAVA } from "../farming/site.ts";
import { areaKey, type BlockArea, type Position } from "../runtime-client.ts";
import type { BlockKind } from "../runtime-blocks.ts";
import { type Column, columnKey, FOUR, type Shape, shapeOf, step, type Stretch } from "./wall-line.ts";
import { holdsNoted } from "./wall-noted.ts";

export type GapWhy = "taken" | "steep" | "roofed" | "house" | "water" | "lava" | "occupied";

/** A stretch as read: the cells to fill (those of `clear` are dug first), the columns that stand, the ones left open. */
export type StretchState = {
  id: string;
  fill: Position[];
  clear: Position[];
  standing: { x: number; z: number; bottom: number; top: number }[];
  gaps: { x: number; z: number; why: GapWhy; block?: string }[];
  unread: boolean;
};

/** `y`: the standing gate's cell, or for a missing one the cell above the column's own top (spec D2's `g0`). */
export type GateState = { state: "standing" | "missing" | "unread"; y?: number };

/** An inner run as read: its barrier columns, and whether a cell the rule needed was not read. */
export type InnerRun = { barriers: Column[]; unread: boolean };

/** The step a mob cannot take, and so the wall's height over the higher side (spec D2). */
const BARRIER_STEP = 2;
/** The most cells one column is filled with; a column that needs more is steep (spec D2). */
const MAX_FILL = 4;

/** The eight columns around one, as steps. */
const AROUND = [-1, 0, 1].flatMap((dx) => [-1, 0, 1].map((dz) => [dx, dz] as const)).filter(([dx, dz]) => dx !== 0 || dz !== 0);

/** A box read with the rows it covers (every column of a box read holds the same rows). */
type View = { read: BlockArea; bottom: number; top: number };

/** A read cell. */
type Cell = { name: string; kind: BlockKind };

/** What the columns are judged against: the land, its wall line, the rows that are no part of it, the members' houses. */
type Site = {
  landKeys: ReadonlySet<string>;
  outside: ReadonlySet<string>;
  lineKeys: ReadonlySet<string>;
  foreign: readonly PlotBox[];
  houses: readonly PlotBox[];
};

/**
 * The lowest inside ground (`gOut` when there is no inside neighbour), the highest outside height and the top of the
 * column's own run of full cubes (spec D2).
 */
type Heights = { gIn: number; gOut: number; g0: number; hasInside: boolean };

/** The height of a column in the rows read; null when they hold none. */
type HeightOf = (view: View, column: Column) => number | null;

type Gap = { kind: "gap"; why: GapWhy; block?: string };
type Verdict = Gap | { kind: "standing"; bottom: number; top: number } | { kind: "fill"; fill: number[]; clear: number[] } | { kind: "unread" };

function viewOf(read: BlockArea): View {
  let bottom = Infinity;
  let top = -Infinity;
  for (const key of read.blocks.keys()) {
    const y = Number(key.split(",")[1]);
    bottom = Math.min(bottom, y);
    top = Math.max(top, y);
  }
  return { read, bottom, top };
}

/** The cell at a row of a column; undefined when it was not read or is not loaded. */
function cellAt({ read }: View, column: Column, y: number): Cell | undefined {
  const name = read.blocks.get(areaKey(column.x, y, column.z));
  const kind = name === undefined ? undefined : read.kinds[name];
  return name === undefined || kind === undefined || kind.known === false ? undefined : { name, kind };
}

/** Whether every row of the column was read; false for a read of nothing. */
function isRead(view: View, column: Column): boolean {
  for (let y = view.bottom; y <= view.top; y += 1) if (cellAt(view, column, y) === undefined) return false;
  return view.bottom <= view.top;
}

function hasTag(cell: Cell | undefined, tag: string): boolean {
  return cell?.kind.tags?.includes(tag) === true;
}

function isFull(view: View, column: Column, y: number): boolean {
  return cellAt(view, column, y)?.kind.fullCube === true;
}

/** The topmost row of a column whose cell `counts`; null when the rows hold none. */
function topRow(view: View, column: Column, counts: (cell: Cell) => boolean): number | null {
  for (let y = view.top; y >= view.bottom; y -= 1) {
    const cell = cellAt(view, column, y);
    if (cell !== undefined && counts(cell)) return y;
  }
  return null;
}

/** A full cube that is no leaves and no log. */
function isGround(cell: Cell): boolean {
  return cell.kind.fullCube === true && !hasTag(cell, "leaves") && !hasTag(cell, "logs");
}

/** The ground of a neighbour column (spec D2). */
const groundOf: HeightOf = (view, column) => topRow(view, column, isGround);

/** The ground of a column, or the surface of the water standing above it (spec D2); lava is no surface. */
const groundOrWaterOf: HeightOf = (view, column) => topRow(view, column, (cell) => isGround(cell) || (cell.kind.fluid === true && cell.name !== LAVA));

/** The top of the run of full cubes that starts with the first one at or below `from`; null when the rows hold none. */
function runTop(view: View, column: Column, from: number): number | null {
  let y = Math.min(from, view.top);
  while (y >= view.bottom && !isFull(view, column, y)) y -= 1;
  if (y < view.bottom) return null;
  while (isFull(view, column, y + 1)) y += 1;
  return y;
}

export function holds(boxes: readonly PlotBox[], column: Column): boolean {
  return boxes.some((box) => insideColumns({ min: column, max: column }, box));
}

/** Each land's outline, a flood over the whole land; a changed land is a new array, never the old one edited. */
const outlines = new WeakMap<readonly PlotBox[], Shape>();

function outlineOf(land: readonly PlotBox[]): Shape {
  const outline = outlines.get(land) ?? shapeOf(land);
  outlines.set(land, outline);
  return outline;
}

function siteOf(land: readonly PlotBox[], line: readonly Column[], foreign: readonly PlotBox[], houses: readonly PlotBox[]): Site {
  const { landKeys, outside } = outlineOf(land);
  return { landKeys, outside, lineKeys: new Set(line.map(columnKey)), foreign, houses };
}

/**
 * The heights a column of the line is judged by. A house box's columns are no inside neighbour (their top is a roof), and
 * with no inside neighbour the outside's height stands for both. `outsideHeight` reads each outside column. "steep" when
 * one of the heights lies outside the rows.
 */
function heightsOf(view: View, column: Column, site: Site, outsideHeight: HeightOf): Heights | "unread" | "steep" {
  const around = AROUND.map((delta) => step(column, delta));
  const inside = around.filter((c) => site.landKeys.has(columnKey(c)) && !site.lineKeys.has(columnKey(c)) && !holds(site.houses, c));
  const outside = around.filter((c) => site.outside.has(columnKey(c)));
  if (![column, ...inside, ...outside].every((c) => isRead(view, c))) return "unread";
  const insideGrounds = inside.map((c) => groundOf(view, c));
  // An outside column with no height in the rows is lower than all of them, so the others still give the highest.
  const outsideHeights = outside.map((c) => outsideHeight(view, c)).filter((y) => y !== null);
  if (outsideHeights.length === 0 || !insideGrounds.every((y) => y !== null)) return "steep";
  const gOut = Math.max(...outsideHeights);
  const hasInside = insideGrounds.length > 0;
  const gIn = hasInside ? Math.min(...insideGrounds) : gOut;
  const g0 = runTop(view, column, Math.min(gIn, gOut));
  return g0 === null ? "steep" : { gIn, gOut, g0, hasInside };
}

/** The names of the fluid cells stacked on a column's top, lowest first. */
function fluidsOn(view: View, column: Column, g0: number): string[] {
  const names: string[] = [];
  for (let y = g0 + 1; y <= view.top; y += 1) {
    const cell = cellAt(view, column, y);
    if (cell?.kind.fluid !== true) break;
    names.push(cell.name);
  }
  return names;
}

/**
 * Standing iff a mob meets a step of 2 or more on the way in. No drop without an inside neighbour to drop from, nor in a
 * hole with a fluid in it, which a mob swims across (unverified).
 */
function isStanding({ gIn, gOut, g0, hasInside }: Heights, fluids: readonly string[]): boolean {
  return g0 - gOut >= BARRIER_STEP || (hasInside && fluids.length === 0 && gIn - g0 >= BARRIER_STEP);
}

/** Whether a full block, leaves aside, lies above the row `from` in the rows read: a building or an overhang. */
function isRoofed(view: View, column: Column, from: number): boolean {
  for (let y = from + 1; y <= view.top; y += 1) {
    if (isFull(view, column, y) && !hasTag(cellAt(view, column, y), "leaves")) return true;
  }
  return false;
}

/**
 * The cells of the rows `from`..`to` to place into, and those to dig first (ground cover, the light block); a full cube is
 * there already, anything else (a block that only holds water too) is never touched and leaves the column open.
 */
function cellsToFill(view: View, column: Column, from: number, to: number, lightForms: ReadonlySet<string>): Verdict {
  const fill: number[] = [];
  const clear: number[] = [];
  for (let y = from; y <= to; y += 1) {
    const cell = cellAt(view, column, y);
    if (cell === undefined) return { kind: "unread" };
    const { name, kind } = cell;
    if (name === LAVA) return { kind: "gap", why: "lava" };
    if (isAir({ name }) || isLiquid({ name }) || hasTag(cell, "replaceable")) {
      fill.push(y);
    } else if (lightForms.has(name) || isGroundCoverTags(kind.tags ?? [])) {
      clear.push(y);
      fill.push(y);
    } else if (kind.fullCube !== true) {
      return { kind: "gap", why: "occupied", block: name };
    }
  }
  return { kind: "fill", fill, clear };
}

/** A column that does not stand and may be built on: filled to 2 over the higher side, else why not. */
function fillOf(view: View, column: Column, { gIn, gOut, g0 }: Heights, fluids: readonly string[], lightForms: ReadonlySet<string>): Verdict {
  if (fluids.includes(LAVA)) return { kind: "gap", why: "lava" };
  if (fluids.length > 1) return { kind: "gap", why: "water" };
  const to = Math.max(gIn, gOut) + BARRIER_STEP;
  if (to - g0 > MAX_FILL || to > view.top) return { kind: "gap", why: "steep" };
  if (isRoofed(view, column, to)) return { kind: "gap", why: "roofed" };
  return cellsToFill(view, column, g0 + 1, to, lightForms);
}

/**
 * The height a mob may reach a column from: the outside ground, or the top of a line column around it that lies 2 or more
 * under the inside, so is itself no barrier from within and may be climbed on the way (review 2026-12-28 walls SF3). It
 * asks nothing of how that stair is reached, so it errs toward a few more blocks.
 */
function reachedFrom(view: View, column: Column, site: Site, { gIn, gOut }: Heights): number {
  const stairs = AROUND.map((delta) => step(column, delta))
    .filter((next) => site.lineKeys.has(columnKey(next)) && isRead(view, next))
    .map((next) => runTop(view, next, Math.min(gIn, gOut)))
    .filter((top) => top !== null && top <= gIn - BARRIER_STEP) as number[];
  return Math.max(gOut, ...stairs);
}

/** One column of the line. A foreign row's column is never touched; a house's only stands or is left (owner 2026-12-23). */
function surveyColumn(view: View, column: Column, site: Site, lightForms: ReadonlySet<string>): Verdict {
  if (holds(site.foreign, column)) return { kind: "gap", why: "taken" };
  const heights = heightsOf(view, column, site, groundOrWaterOf);
  if (heights === "unread") return { kind: "unread" };
  const house = holds(site.houses, column);
  if (heights === "steep") return { kind: "gap", why: house ? "house" : "steep" };
  const fluids = fluidsOn(view, column, heights.g0);
  if (isStanding({ ...heights, gOut: reachedFrom(view, column, site, heights) }, fluids)) {
    return { kind: "standing", bottom: Math.min(Math.min(heights.gIn, heights.gOut) + 1, heights.g0), top: heights.g0 };
  }
  return house ? { kind: "gap", why: "house" } : fillOf(view, column, heights, fluids, lightForms);
}

function addColumn(state: StretchState, { x, z }: Column, verdict: Verdict): void {
  switch (verdict.kind) {
    case "unread":
      state.unread = true;
      break;
    case "standing":
      state.standing.push({ x, z, bottom: verdict.bottom, top: verdict.top });
      break;
    case "gap":
      state.gaps.push({ x, z, why: verdict.why, ...(verdict.block !== undefined && { block: verdict.block }) });
      break;
    case "fill":
      state.fill.push(...verdict.fill.map((y) => ({ x, y, z })));
      state.clear.push(...verdict.clear.map((y) => ({ x, y, z })));
      break;
  }
}

/**
 * What a stretch of the line is now. `land`: the land boxes; `line`: its wall line; `foreign`: rows that are no part of the
 * land; `houses`: the boxes of members' signed houses and of houses stored as a box; `lightForms`: the block names the
 * members' light stands as (game data: the blocks that drop it, so a torch and a wall torch).
 */
export function surveyStretch(read: BlockArea, stretch: Stretch, land: readonly PlotBox[], line: readonly Column[], foreign: readonly PlotBox[], houses: readonly PlotBox[], lightForms: ReadonlySet<string>): StretchState {
  const view = viewOf(read);
  const site = siteOf(land, line, foreign, houses);
  const state: StretchState = { id: stretch.id, fill: [], clear: [], standing: [], gaps: [], unread: false };
  for (const column of stretch.columns) addColumn(state, column, surveyColumn(view, column, site, lightForms));
  return state;
}

/** A cell the bot placed for a wall, with the block it placed there (the village_built note). */
export type NotedCell = { x: number; y: number; z: number; block: string };

/** The read with each noted cell that still holds its noted block read as air: the cells a gate would dig. */
function withNotedDug(read: BlockArea, cells: readonly NotedCell[]): BlockArea {
  const blocks = new Map(read.blocks);
  // The read's own name for an empty block (the one `isAir` takes); none in the read, no cell is dug.
  const empty = Object.keys(read.kinds).find((name) => isAir({ name }));
  if (empty === undefined) return read;
  for (const cell of cells) {
    const key = areaKey(cell.x, cell.y, cell.z);
    if (holdsNoted(cell.block, blocks.get(key))) blocks.set(key, empty);
  }
  return { ...read, blocks };
}

/**
 * The neighbour columns a walled column opens onto once its noted cells are dug (spec D9): the column and the neighbour
 * both have the same ground g with two free cells above it. The gate goes on the lowest cell the bot still holds, so the
 * ground must lie right under it (g is that cell less one). A neighbour is named here whatever it is; the caller says
 * whether it leads out or into a served part. Empty when the column has no such ground or no held cell.
 */
export function opensThrough(read: BlockArea, column: Column, cells: readonly NotedCell[]): Set<string> {
  const opens = new Set<string>();
  const held = cells
    .filter((cell) => cell.x === column.x && cell.z === column.z && holdsNoted(cell.block, read.blocks.get(areaKey(cell.x, cell.y, cell.z))))
    .map((cell) => cell.y);
  if (held.length === 0) return opens;
  const dug = withNotedDug(read, cells);
  const view = viewOf(dug);
  const ground = groundOf(view, column);
  if (ground === null || ground !== Math.min(...held) - 1 || !twoFreeAbove(dug, column, ground)) return opens;
  for (const delta of FOUR) {
    const next = step(column, delta);
    if (groundOf(view, next) === ground && twoFreeAbove(dug, next, ground)) opens.add(columnKey(next));
  }
  return opens;
}

/** Whether the two cells above the ground `ground` of a column are free (`isFree`). */
function twoFreeAbove(read: BlockArea, column: Column, ground: number): boolean {
  return [ground + 1, ground + 2].every((y) => isFree(read, { x: column.x, y, z: column.z }));
}

/** The row of the column's fence gate; null when it has none. */
function gateRow(view: View, column: Column): number | null {
  for (let y = view.bottom; y <= view.top; y += 1) if (hasTag(cellAt(view, column, y), "fence_gates")) return y;
  return null;
}

/** Whether a gate stands on a column of the line, shut or open, and if not, where one goes. */
export function surveyGate(read: BlockArea, gate: Column, land: readonly PlotBox[], line: readonly Column[], houses: readonly PlotBox[]): GateState {
  const view = viewOf(read);
  if (!isRead(view, gate)) return { state: "unread" };
  const standing = gateRow(view, gate);
  if (standing !== null) return { state: "standing", y: standing };
  const heights = heightsOf(view, gate, siteOf(land, line, [], houses), groundOf);
  if (heights === "unread") return { state: "unread" };
  return heights === "steep" ? { state: "missing" } : { state: "missing", y: heights.g0 + 1 };
}

/**
 * One inner-edge column (spec D3): a barrier when 2 or more above the lowest ground around it that is on no plot edge and
 * no gate stands in it; `unread` when it or one of those neighbours was not read.
 */
function surveyEdge(view: View, column: Column, edges: ReadonlySet<string>): { barrier: boolean; unread: boolean } {
  if (!isRead(view, column)) return { barrier: false, unread: true };
  if (gateRow(view, column) !== null) return { barrier: false, unread: false };
  const around = AROUND.map((delta) => step(column, delta)).filter((c) => !edges.has(columnKey(c)));
  const seen = around.filter((c) => isRead(view, c));
  const unread = seen.length < around.length;
  const grounds = seen.map((c) => groundOf(view, c)).filter((y) => y !== null);
  if (grounds.length === 0) return { barrier: false, unread };
  const low = Math.min(...grounds);
  const top = runTop(view, column, low);
  return { barrier: top !== null && top - low >= BARRIER_STEP, unread };
}

/** The columns of an inner run that shut a mob or a member out: old walls. `edges`: the plot edges' column keys. */
export function surveyInner(read: BlockArea, run: readonly Column[], edges: ReadonlySet<string>): InnerRun {
  const view = viewOf(read);
  const columns = run.map((column) => ({ column, ...surveyEdge(view, column, edges) }));
  return { barriers: columns.filter((c) => c.barrier).map((c) => c.column), unread: columns.some((c) => c.unread) };
}

/** Whether a gate may take a column of the line: flat both ways, two free dry cells, in no house and no foreign row. */
export function level(read: BlockArea, column: Column, land: readonly PlotBox[], line: readonly Column[], foreign: readonly PlotBox[], houses: readonly PlotBox[]): boolean {
  if (holds(foreign, column) || holds(houses, column)) return false;
  const heights = heightsOf(viewOf(read), column, siteOf(land, line, foreign, houses), groundOf);
  if (typeof heights === "string") return false;
  const { gIn, gOut, g0 } = heights;
  return gIn === g0 && gOut === g0 && [g0 + 1, g0 + 2].every((y) => isFree(read, { x: column.x, y, z: column.z }));
}
