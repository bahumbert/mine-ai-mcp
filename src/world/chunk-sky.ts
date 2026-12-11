// The sky walk: for each material of a chunk, whether it lies open to the sky, under water or roofed (spec 2026-12-11-l5-log-targets D1).
import { cellHoldsWater, isPassable, type LoadedBlock } from "../navigation/index.js";
import { CHUNK_WIDTH } from "./chunks.js";

/**
 * Where a material of a chunk lies (spec 2026-12-11-l5-log-targets D1): `open` when a block of it is reached from the
 * column top through empty, passable, tree or liquid cells; `under_water` when it is reached only below water; `roofed`
 * when none is reached (under ground, under a roof, or a palette entry of a block gone).
 */
export type SkyMark = "open" | "under_water" | "roofed";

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

/** The walk's state over one chunk: which columns are wet, which have stopped, how many are still open. */
interface SkyWalk {
  readonly wet: Uint8Array;
  readonly stopped: Uint8Array;
  openColumns: number;
}

const SKY_RANK: Record<SkyMark, number> = { roofed: 0, under_water: 1, open: 2 };
const SKY_SECTION_HEIGHT = 16;
/** A chunk column: one cell per horizontal index of a section. */
const SKY_COLUMNS = CHUNK_WIDTH * CHUNK_WIDTH;

/**
 * Where each of `materials` lies in the chunk (spec 2026-12-11-l5-log-targets D1): one walk per column, sections from the
 * highest down, cells y 15..0. A column starts open to the sky; a wet cell turns it under water for the rest of the
 * column; a liquid cell that is not wet (lava) is passed unmarked; a passable or tree cell is marked and passed; any
 * other cell is marked and stops the column. A material keeps its best mark over the chunk. A section whose states are
 * all plain passable blocks, and that holds no listed material, is skipped: its cells could only pass.
 */
export function materialSkyMarks(
  sections: Array<{ data: SkyPalette }>,
  nameFor: (stateId: number) => string | undefined,
  observe: (stateId: number) => LoadedBlock,
  isTreePart: (block: LoadedBlock) => boolean,
  materials: readonly string[],
): Map<string, SkyMark> {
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
  const walk: SkyWalk = { wet: new Uint8Array(SKY_COLUMNS), stopped: new Uint8Array(SKY_COLUMNS), openColumns: SKY_COLUMNS };

  for (let sectionIndex = sections.length - 1; sectionIndex >= 0 && walk.openColumns > 0; sectionIndex -= 1) {
    const data = sections[sectionIndex]!.data;
    if (passesOnly(data, stateSky, listed)) continue;
    walkSkySection(data, stateSky, record, walk);
  }

  const marks = new Map<string, SkyMark>();
  for (const material of materials) marks.set(material, best.get(material) ?? "roofed");
  return marks;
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

/** Walks one section's cells, top row first, for every column still open. */
function walkSkySection(
  data: SkyPalette,
  stateSky: (stateId: number) => StateSky,
  record: (state: StateSky, sky: SkyMark) => void,
  walk: SkyWalk,
): void {
  const single = typeof data.value === "number" ? data.value : undefined;
  for (let y = SKY_SECTION_HEIGHT - 1; y >= 0 && walk.openColumns > 0; y -= 1) {
    for (let column = 0; column < SKY_COLUMNS; column += 1) {
      if (walk.stopped[column]) continue;
      walkSkyCell(stateSky(single ?? data.get((y << 8) | column)), column, record, walk);
    }
  }
}

/** One cell of a column: its state sets the column's wet flag, is recorded with the column's mark, or stops the column. */
function walkSkyCell(state: StateSky, column: number, record: (state: StateSky, sky: SkyMark) => void, walk: SkyWalk): void {
  if (state.kind === "wet") walk.wet[column] = 1;
  if (state.kind === "liquid") return;
  const sky: SkyMark = walk.wet[column] ? "under_water" : "open";
  record(state, sky);
  if (state.kind === "solid") {
    walk.stopped[column] = 1;
    walk.openColumns -= 1;
  }
}

/** The sky walk's kind of a cell: wet is water or waterlogged; a liquid that is not wet is lava (the only other liquid). */
function skyCellKind(block: LoadedBlock, isTreePart: (block: LoadedBlock) => boolean): CellKind {
  if (cellHoldsWater(block)) return "wet";
  if (block.traits.liquid !== null) return "liquid";
  if (isTreePart(block)) return "tree";
  return isPassable(block) ? "passable" : "solid";
}
