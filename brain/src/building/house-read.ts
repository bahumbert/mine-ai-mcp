// What a house's cells hold, as every comparison of a house with its template takes them: a cell nobody can see is as
// good as the template's (village run J1: a foundation under the walls shows no face to swap it at).
import { isAir } from "../../../src/world/block-classification.ts";
import { BodyDown, type BlockArea, type BotRuntime, type Position } from "../runtime-client.ts";
import { areaKey } from "../runtime-types.ts";

/** A cell of a house and the block its plan puts there. */
type PlannedCell = Position & { readonly block: string };

/** One box read of a house's cells. */
export interface HouseRead {
  /** The block each cell counts as holding (`areaKey`): the world's, or the planned one for a cell in `unseen`. A cell the read knows no kind of (a chunk not loaded) is left out: it is told neither right nor wrong. */
  readonly world: ReadonlyMap<string, string>;
  /** What the wrong cells nobody can see hold, one entry per cell. */
  readonly unseen: readonly string[];
}

const SIDES: readonly (readonly [number, number, number])[] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const beside = ({ x, y, z }: Position): Position[] => SIDES.map(([dx, dy, dz]) => ({ x: x + dx, y: y + dy, z: z + dz }));
const keyOf = ({ x, y, z }: Position): string => areaKey(x, y, z);

/**
 * `cells` as they stand, read with their sides in one box; null when the read fails. A body down is thrown on: the
 * caller's step ends with it, never with a guess.
 */
export async function readHouse(runtime: Pick<BotRuntime, "blocksIn">, cells: readonly PlannedCell[]): Promise<HouseRead | null> {
  if (cells.length === 0) return { world: new Map(), unseen: [] };
  const axis = (pick: (cell: PlannedCell) => number) => ({ min: Math.min(...cells.map(pick)) - 1, max: Math.max(...cells.map(pick)) + 1 });
  const [x, y, z] = [axis((cell) => cell.x), axis((cell) => cell.y), axis((cell) => cell.z)];
  try {
    return countUnseenAsPlanned(await runtime.blocksIn({ x: x.min, y: y.min, z: z.min }, { x: x.max, y: y.max, z: z.max }), cells);
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return null;
  }
}

/**
 * A wrong cell planned to hold a block is unseen when it holds a full block, its six sides hold full blocks, and none of
 * those sides is a wrong cell that shows a face: that one is dug, and this one shows through it (the cells beside a
 * door's support).
 */
function countUnseenAsPlanned({ blocks, kinds }: BlockArea, cells: readonly PlannedCell[]): HouseRead {
  const held = (at: Position) => {
    const name = blocks.get(keyOf(at));
    return name === undefined || kinds[name]?.known === false ? undefined : name;
  };
  const full = (at: Position) => kinds[held(at) ?? ""]?.fullCube === true;
  const covered = (at: Position) => beside(at).every(full);
  const world = new Map(cells.flatMap((cell) => {
    const name = held(cell);
    return name === undefined ? [] : [[keyOf(cell), name] as const];
  }));
  const wrong = cells.filter((cell) => world.has(keyOf(cell)) && world.get(keyOf(cell)) !== cell.block);
  const opening = new Set(wrong.filter((cell) => !covered(cell)).map(keyOf));
  const hidden = wrong.filter((cell) => !isAir({ name: cell.block }) && full(cell) && covered(cell) && !beside(cell).some((side) => opening.has(keyOf(side))));
  const unseen = hidden.map((cell) => world.get(keyOf(cell))!);
  for (const cell of hidden) world.set(keyOf(cell), cell.block);
  return { world, unseen };
}

/** What a swap says of the cells nobody sees that keep their block; "" for none. */
export function unseenWords(unseen: readonly string[]): string {
  if (unseen.length === 0) return "";
  const counts = new Map<string, number>();
  for (const block of unseen) counts.set(block, (counts.get(block) ?? 0) + 1);
  const kept = [...counts].map(([block, count], index) => (index > 0 ? `${count} ${block}` : `${count} ${count === 1 ? "cell inside stays" : "cells inside stay"} ${block}`));
  return `; ${kept.join(" and ")} because no side of ${unseen.length === 1 ? "it" : "them"} shows`;
}
