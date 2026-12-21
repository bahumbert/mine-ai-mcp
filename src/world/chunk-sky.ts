// The sky walk: for each material of a chunk, whether it lies open to the sky, under water or roofed (spec 2026-12-11-l5-log-targets D1).
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { cellHoldsWater, isPassable, stateObservation, type LoadedBlock } from "../navigation/index.js";
import { CHUNK_WIDTH } from "./chunks.js";
import { heightHint } from "./height-hints.js";
import { treePartTest } from "./target-situation.js";

/**
 * Where a material of a chunk lies (spec 2026-12-11-l5-log-targets D1): `open` when a block of it is reached from the
 * column top through empty, passable, tree or liquid cells; `under_water` when it is reached only below water; `roofed`
 * when none is reached (under ground, under a roof, or a palette entry of a block gone).
 */
export type SkyMark = "open" | "under_water" | "roofed";

/**
 * The ground of a chunk's central window (spec 2026-12-11-l5-home-record D5): `groundY` is the feet level of the lower
 * median ground of the dry columns (feet level: the ground's y + 1), `spread` the max - min of the same ground, and the
 * three counts are columns out of the window's 100 that are wet, lava-topped or under a tree part.
 */
export interface WindowGround {
  readonly groundY: number;
  readonly spread: number;
  readonly wet: number;
  readonly lava: number;
  readonly trees: number;
}

/** The central window of a chunk, local x and z inclusive (100 columns, spec D5). */
export const GROUND_WINDOW = { min: 3, max: 12 } as const;

/** What one sky walk gives: each material's mark over the chunk, and the window's ground (null when no window column stops). */
export interface ChunkSky {
  readonly marks: Map<string, SkyMark>;
  readonly ground: WindowGround | null;
}

/** The palette of one chunk section, as prismarine-chunk holds it. */
interface SkyPalette {
  palette?: number[];
  value?: number;
  get(index: number): number;
}

/**
 * What one cell does in the sky walk: a wet cell (water, or a waterlogged block) turns its column under water, a liquid
 * cell that is not wet (lava) is passed unmarked, a passable or tree cell is marked and passed, any other cell is marked
 * and stops its column.
 */
type CellKind = "wet" | "liquid" | "passable" | "tree" | "solid";

interface StateSky {
  readonly kind: CellKind;
  readonly name: string | undefined;
}

/**
 * The walk's state over one chunk: per column, whether a wet, lava or tree cell came first, whether it has stopped and
 * the world y of the cell that stopped it; and how many columns are still open.
 */
interface SkyWalk {
  readonly wet: Uint8Array;
  readonly lava: Uint8Array;
  readonly tree: Uint8Array;
  readonly stopped: Uint8Array;
  readonly groundY: Int32Array;
  /** Whether a liquid cell (water or lava) came before the stop, and the world y just above the highest one. */
  readonly surfaced: Uint8Array;
  readonly surfaceY: Int32Array;
  openColumns: number;
}

/** A walk over `columns` columns, all open to the sky. */
function newSkyWalk(columns: number): SkyWalk {
  return {
    wet: new Uint8Array(columns),
    lava: new Uint8Array(columns),
    tree: new Uint8Array(columns),
    stopped: new Uint8Array(columns),
    groundY: new Int32Array(columns),
    surfaced: new Uint8Array(columns),
    surfaceY: new Int32Array(columns),
    openColumns: columns,
  };
}

/** Clears a walk for its next column: every column open again, no flag set (the stop and surface levels are read only when their flag is set). */
function resetSkyWalk(walk: SkyWalk): void {
  walk.wet.fill(0);
  walk.lava.fill(0);
  walk.tree.fill(0);
  walk.stopped.fill(0);
  walk.surfaced.fill(0);
  walk.openColumns = walk.wet.length;
}

const SKY_RANK: Record<SkyMark, number> = { roofed: 0, under_water: 1, open: 2 };
const SKY_SECTION_HEIGHT = 16;
/** A chunk column: one cell per horizontal index of a section. */
const SKY_COLUMNS = CHUNK_WIDTH * CHUNK_WIDTH;

/** One column's ground read (`columnGround`): feet levels, and what its walk passed above the ground. */
export interface ColumnGround {
  /** The ground's feet level: the solid cell that stops the walk, + 1; the world floor when no cell stops it. */
  readonly groundY: number;
  /** The feet level above the highest water or lava cell over the ground; `groundY` when the column is dry. */
  readonly surfaceY: number;
  /** The column's top cell: the packet's first-air height - 1 (the top of a tree, a roof); the walk starts here. */
  readonly topY: number;
  readonly wet: boolean;
  readonly lava: boolean;
  readonly tree: boolean;
}

/**
 * Where each of `materials` lies in the chunk (spec 2026-12-11-l5-log-targets D1): one walk per column, sections from the
 * highest down, cells y 15..0. A column starts open to the sky; a wet cell turns it under water for the rest of the
 * column; a liquid cell that is not wet (lava) is passed unmarked; a passable or tree cell is marked and passed; any
 * other cell is marked and stops the column. A material keeps its best mark over the chunk. A section whose states are
 * all plain passable blocks, and that holds no listed material, is skipped: its cells could only pass.
 *
 * The same walk gives the chunk's window ground (spec 2026-12-11-l5-home-record D5): each column's ground is the world
 * y of the cell that stops it, `minY` being the world's floor (the sections start there).
 */
export function materialSkyMarks(
  sections: Array<{ data: SkyPalette }>,
  nameFor: (stateId: number) => string | undefined,
  observe: (stateId: number) => LoadedBlock,
  isTreePart: (block: LoadedBlock) => boolean,
  materials: readonly string[],
  minY: number,
): ChunkSky {
  const listed = new Set(materials);
  const states = new Map<number, StateSky>();
  const stateSky = (stateId: number): StateSky => {
    let known = states.get(stateId);
    if (known === undefined) {
      known = { kind: skyCellKind(observe(stateId), isTreePart), name: nameFor(stateId) };
      states.set(stateId, known);
    }
    return known;
  };
  const best = new Map<string, SkyMark>();
  const record = (state: StateSky, sky: SkyMark): void => {
    if (state.name === undefined) return;
    const known = best.get(state.name);
    if (known === undefined || SKY_RANK[sky] > SKY_RANK[known]) best.set(state.name, sky);
  };
  const walk = newSkyWalk(SKY_COLUMNS);

  for (let sectionIndex = sections.length - 1; sectionIndex >= 0 && walk.openColumns > 0; sectionIndex -= 1) {
    const data = sections[sectionIndex]!.data;
    if (passesOnly(data, stateSky, listed)) continue;
    walkSkySection(data, stateSky, record, walk, sectionIndex * SKY_SECTION_HEIGHT + minY);
  }

  const marks = new Map<string, SkyMark>();
  for (const material of materials) marks.set(material, best.get(material) ?? "roofed");
  return { marks, ground: windowGround(walk) };
}

/**
 * The window's ground from the finished walk (spec D5): the lower median of the dry stopped columns' ground, + 1, and
 * their max - min; all stopped columns when none is dry. The counts are over the stopped window columns; a column the
 * walk never stopped (void) is left out. Null when no window column stopped.
 */
function windowGround(walk: SkyWalk): WindowGround | null {
  const grounds: number[] = [];
  const dryGrounds: number[] = [];
  let wet = 0;
  let lava = 0;
  let trees = 0;
  for (let z = GROUND_WINDOW.min; z <= GROUND_WINDOW.max; z += 1) {
    for (let x = GROUND_WINDOW.min; x <= GROUND_WINDOW.max; x += 1) {
      const column = (z << 4) | x;
      if (!walk.stopped[column]) continue;
      const groundY = walk.groundY[column]!;
      grounds.push(groundY);
      if (walk.wet[column]) wet += 1;
      if (walk.lava[column]) lava += 1;
      if (walk.tree[column]) trees += 1;
      if (!walk.wet[column] && !walk.lava[column]) dryGrounds.push(groundY);
    }
  }
  if (grounds.length === 0) return null;
  const set = Int32Array.from(dryGrounds.length > 0 ? dryGrounds : grounds).sort();
  const lowerMedian = set[Math.floor((set.length - 1) / 2)]!;
  return { groundY: lowerMedian + 1, spread: set[set.length - 1]! - set[0]!, wet, lava, trees };
}

/** True when every state of the section is a plain passable block none of whose names is a listed material. */
function passesOnly(data: SkyPalette, stateSky: (stateId: number) => StateSky, listed: ReadonlySet<string>): boolean {
  const single = typeof data.value === "number" ? data.value : undefined;
  const paletteStates = single !== undefined ? [single] : data.palette;
  return (
    paletteStates?.every((stateId) => {
      const state = stateSky(stateId);
      return state.kind === "passable" && (state.name === undefined || !listed.has(state.name));
    }) ?? false
  );
}

/** Walks one section's cells, top row first, for every column still open; `sectionBaseY` is the world y of its bottom row. */
function walkSkySection(
  data: SkyPalette,
  stateSky: (stateId: number) => StateSky,
  record: (state: StateSky, sky: SkyMark) => void,
  walk: SkyWalk,
  sectionBaseY: number,
): void {
  const single = typeof data.value === "number" ? data.value : undefined;
  for (let y = SKY_SECTION_HEIGHT - 1; y >= 0 && walk.openColumns > 0; y -= 1) {
    for (let column = 0; column < SKY_COLUMNS; column += 1) {
      if (walk.stopped[column]) continue;
      walkSkyCell(stateSky(single ?? data.get((y << 8) | column)), column, record, walk, sectionBaseY + y);
    }
  }
}

/**
 * One cell of a column: its state sets the column's wet, lava or tree flag, is recorded with the column's mark, or stops
 * the column; `cellY` is the cell's world y, the column's ground when the cell stops it.
 */
function walkSkyCell(state: StateSky, column: number, record: (state: StateSky, sky: SkyMark) => void, walk: SkyWalk, cellY: number): void {
  if (state.kind === "wet") walk.wet[column] = 1;
  if (state.kind === "tree") walk.tree[column] = 1;
  // The walk meets the column's top first, so the first liquid cell is the highest one.
  if ((state.kind === "wet" || state.kind === "liquid") && !walk.surfaced[column]) {
    walk.surfaced[column] = 1;
    walk.surfaceY[column] = cellY + 1;
  }
  if (state.kind === "liquid") {
    walk.lava[column] = 1;
    return;
  }
  const sky: SkyMark = walk.wet[column] ? "under_water" : "open";
  record(state, sky);
  if (state.kind === "solid") {
    walk.stopped[column] = 1;
    walk.groundY[column] = cellY;
    walk.openColumns -= 1;
  }
}

/** A column's first-air height from the packet heightmap (`heightHint`): null when no packet covers the column. */
export type HeightHint = (x: number, z: number) => number | null;

/** The part of a Prismarine chunk column the column reader reads: a cell's state id, the cell in the column's own x and z. */
interface ChunkColumnStates {
  getBlockStateId(position: Vec3): number;
}

/** The record of a column walk that keeps nothing (one column's ground keeps no material marks). */
const NO_RECORD = (): void => undefined;

/**
 * `columnGround` for many columns: the tree reader, the walk and the cell-kind cache are built once. The walk starts at the column's top, the cell under its
 * first-air height (the packet's heightmap: no cell above it holds water, lava or a tree part), so the empty sky is never
 * read. A column with no height hint answers null and walks nothing; so does a column whose chunk is not loaded.
 */
export function columnGroundReader(bot: Bot, hint: HeightHint = heightHint(bot)): (x: number, z: number) => ColumnGround | null {
  const isTreePart = treePartTest(bot);
  // Mineflayer's typings leave the dimension's floor off `game` (`game.js:70-82`).
  const floorY = (bot.game as typeof bot.game & { minY: number }).minY;
  // The sync world's column, as `world.ts` reads it: Prismarine answers a cell's state id from it with no Block object.
  const world = bot.world as unknown as { getColumn(chunkX: number, chunkZ: number): ChunkColumnStates | null | undefined };
  // One walk, one cursor and one state cache for the reader: a column resets the walk instead of making one.
  const walk = newSkyWalk(1);
  const cursor = new Vec3(0, 0, 0);
  const states = new Map<number, StateSky>();
  const stateSky = (stateId: number): StateSky => {
    let known = states.get(stateId);
    if (known === undefined) {
      known = { kind: skyCellKind(stateObservation(bot, stateId), isTreePart), name: undefined };
      states.set(stateId, known);
    }
    return known;
  };
  return (x, z) => {
    const firstAir = hint(x, z);
    if (firstAir === null) return null;
    const chunk = world.getColumn(x >> 4, z >> 4);
    if (!chunk) return null;
    const topY = firstAir - 1;
    resetSkyWalk(walk);
    cursor.x = x & 15;
    cursor.z = z & 15;
    for (let y = topY; y >= floorY && walk.openColumns > 0; y -= 1) {
      cursor.y = y;
      walkSkyCell(stateSky(chunk.getBlockStateId(cursor)), 0, NO_RECORD, walk, y);
    }
    const stopped = walk.stopped[0] === 1;
    const groundY = stopped ? walk.groundY[0]! + 1 : floorY;
    return {
      groundY,
      surfaceY: walk.surfaced[0] === 1 ? walk.surfaceY[0]! : groundY,
      topY,
      wet: walk.wet[0] === 1,
      lava: walk.lava[0] === 1,
      tree: walk.tree[0] === 1,
    };
  };
}

/** One column's ground (`columnGroundReader`), read once; the walk of the frontier's chunk scan, column by column. */
export function columnGround(bot: Bot, x: number, z: number, hint: HeightHint = heightHint(bot)): ColumnGround | null {
  return columnGroundReader(bot, hint)(x, z);
}

/** The sky walk's kind of a cell: wet is water or waterlogged; a liquid that is not wet is lava (the only other liquid). */
function skyCellKind(block: LoadedBlock, isTreePart: (block: LoadedBlock) => boolean): CellKind {
  if (cellHoldsWater(block)) return "wet";
  if (block.traits.liquid !== null) return "liquid";
  if (isTreePart(block)) return "tree";
  return isPassable(block) ? "passable" : "solid";
}
