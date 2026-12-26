// The last free bed pair of a home's room, and the rank that keeps it free for a station or a chest (plan 2026-12-25-vg1-homes T12a).
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { blockClass } from "../navigation/mineflayer/world.js";
import { cellKey } from "../utils/index.js";
import { inAnyVersionTag } from "./block-tags.js";
import { isOpaqueCube } from "./chest-clearance.js";
import { isHostile, HOSTILE_CONTACT_RANGE } from "../survival/perception/combat/threats.js";
import { hasItemFamily } from "./item-families.js";
import type { HomeGround } from "./nearby-placement.js";
import { groundMiss } from "./placement-candidates.js";
import { homePlotAt, regionHolds } from "./protected-regions.js";
import { dayPhase } from "./daylight.js";

/** The rules of the home plot a bed room is read by: the home rank of cells and whether blocks there cut the door off. */
export interface BedRoomRules {
  readonly rank: (cells: readonly Vec3[]) => number | null;
  readonly cutsOff: (cells: readonly Vec3[]) => boolean;
}

/** The home rules of `nearby-placement.ts`, passed in: the plot of a feet cell, the rank of cells there, the door cut off. */
export interface HomeRules {
  readonly ground: (bot: Bot, feet: Vec3) => HomeGround | null;
  readonly rank: (bot: Bot, ground: HomeGround, cells: readonly Vec3[]) => number | null;
  readonly cutsOff: (ground: HomeGround, cells: readonly Vec3[]) => boolean;
}

/** A home plot read for a station or a chest: the plot, and the rank of its cells (`furnitureRanker`). */
export interface PlotRead {
  readonly ground: HomeGround;
  readonly rank: (cell: Vec3) => number | null;
}

/** The home plot of a feet cell, read; null for another item or outside the bot's home plot. */
export type PlotReader = ((feet: Vec3) => PlotRead | null) & { readonly forget: () => void };

/**
 * Reads the home plot once for all the positions asked, for a station or a chest (`furniture`). The read holds for one
 * synchronous choice (its blocks, roof, sight and bed pair stay as first read): `forget` it after a walk, in whose time the
 * room changes.
 */
export function plotReader(bot: Bot, itemName: string, furniture: boolean, home: HomeRules): PlotReader {
  let kept: PlotRead | null = null;
  const read = (feet: Vec3) => {
    const plot = furniture ? homePlotAt(bot, feet) : null;
    if (plot === null) return null;
    if (kept?.ground.region.regionId === plot.regionId) return kept;
    const ground = home.ground(bot, feet)!;
    const rules = { rank: (cells: readonly Vec3[]) => home.rank(bot, ground, cells), cutsOff: (cells: readonly Vec3[]) => home.cutsOff(ground, cells) };
    return (kept = { ground, rank: furnitureRanker(bot, itemName, ground, rules) });
  };
  return Object.assign(read, { forget: () => void (kept = null) });
}

/**
 * The rank of the room's last free bed pair for a station or a chest, after every other cell of the plot (rank 2) and before
 * any cell outside it (rank 3): the bed keeps its last pair while nothing else is free (plan 2026-12-25-vg1-homes T12a).
 */
export const LAST_BED_PAIR = 2.5;
/** The rank of an open cell of the plot far from the room's walls, where a chest is not counted by the home box. */
const FAR_FROM_ROOM = 2.6;
/**
 * The ranks while the bot keeps to its room, both after a walled-in floor cell that spares the pair and before any cell
 * outside the room: first a cell of the room one block up (its home rank is 2, the roof being too low over it to count),
 * then the pair's own cells.
 */
const UPPER_ROOM_CELL = 0.25;
const PAIR_IN_THE_ROOM = 0.5;

/**
 * The rank of a cell for a station or a chest at home: the home rank, except for the room's last free bed pair. A cell of
 * rank under 2.5 the pair takes becomes `LAST_BED_PAIR`, and an open cell far from the room `FAR_FROM_ROOM`. While the bot
 * keeps to its room (`mayLeaveRoomForBed` says no), the pair only yields to another cell of the room (`UPPER_ROOM_CELL`,
 * `PAIR_IN_THE_ROOM`), and every other cell keeps its home rank. Read once per plot read.
 */
function furnitureRanker(bot: Bot, itemName: string, ground: HomeGround, rules: BedRoomRules): (cell: Vec3) => number | null {
  const bed = lastBedPair(bot, ground, itemName, rules);
  const mayLeave = mayLeaveRoomForBed(bot);
  return (cell) => {
    const rank = rules.rank([cell]);
    if (rank === null) return null;
    if (rank < LAST_BED_PAIR && bed.takes(cell)) return mayLeave ? LAST_BED_PAIR : Math.max(rank, PAIR_IN_THE_ROOM);
    if (rank !== 2) return rank;
    if (mayLeave) return bed.far(cell) ? FAR_FROM_ROOM : rank;
    return bed.upperRoomCell(cell) ? UPPER_ROOM_CELL : rank;
  };
}

/**
 * The last two cells side by side of a home's room a bed could stand on (`takes`), whether a block of this item at a cell
 * is far enough from them to be the one the bot should make elsewhere (`far`), and whether a cell that spares them is in
 * the room one block over its floor and leaves the room open to the door (`upperRoomCell`). All false while the rule is off.
 */
export interface LastBedPair {
  readonly takes: (cell: Vec3) => boolean;
  readonly far: (cell: Vec3) => boolean;
  readonly upperRoomCell: (cell: Vec3) => boolean;
}

/** A cell pair of the room: two cells side by side, at the door's level, both free for a bed (`groundMiss` null), both rank 0. */
type Pair = readonly [Vec3, Vec3];

/**
 * The rule that keeps a bed's last pair of cells free (plan 2026-12-25-vg1-homes T12a): while the home has no bed in its
 * room and a pair of its room is still free, a station or a chest of this item does not take that pair, when another cell
 * is allowed. The pairs and the bed search are read on first use, so a choice that never asks reads nothing.
 */
export function lastBedPair(bot: Bot, ground: HomeGround, itemName: string, rules: BedRoomRules): LastBedPair {
  let pairs: readonly Pair[] | null = null;
  let active: boolean | null = null;
  const freePairs = () => (pairs ??= roomPairs(bot, ground, rules));
  const isActive = () => (active ??= freePairs().length > 0 && !bedInRoom(bot, ground));
  const isStorage = hasItemFamily(bot, itemName, "storage");
  const blockOfItem = () => bot.registry.blocksByName[itemName]?.defaultState;
  const opaque = () => {
    const state = blockOfItem();
    return state !== undefined && isOpaqueCube(blockClass(bot).fromStateId(state, 0));
  };
  return {
    takes: (cell) =>
      isActive() &&
      freePairs().every((pair) => holds(pair, cell) || (opaque() && coversCell(pair, cell)) || rules.cutsOff([cell, ...pair])),
    far: (cell) =>
      isActive() && isStorage && freePairs().every((pair) => pair.every((pairCell) => !withinTwo(pairCell, cell))),
    // A block at head height closes a passage, and its home rank skips the door cut (its roof is too low to count).
    upperRoomCell: (cell) =>
      isActive() && cell.y === ground.door.y + 1 && ground.enclosed(cell) && ground.underRoof(cell.offset(0, -1, 0)) && !rules.cutsOff([cell]),
  };
}

/** The free pairs of the room: side by side on x or z, at the door's level, inside the plot, both cells rank 0. */
function roomPairs(bot: Bot, ground: HomeGround, rules: BedRoomRules): Pair[] {
  const pairs: Pair[] = [];
  for (const first of floorCells(ground)) {
    for (const second of [first.offset(1, 0, 0), first.offset(0, 0, 1)]) {
      if (isFreePair(bot, ground, rules, first, second)) pairs.push([first, second]);
    }
  }
  return pairs;
}

/** The plot's cells at the door's level, in x then z order. */
function floorCells({ region, door }: HomeGround): Vec3[] {
  const cells: Vec3[] = [];
  for (let x = region.min.x; x <= region.max.x; x += 1) {
    for (let z = region.min.z; z <= region.max.z; z += 1) cells.push(new Vec3(x, door.y, z));
  }
  return cells;
}

/** Whether two cells are one free bed pair of the plot: inside it, both free ground, both rank 0. */
function isFreePair(bot: Bot, ground: HomeGround, rules: BedRoomRules, first: Vec3, second: Vec3): boolean {
  const { region } = ground;
  if (!regionHolds(region, second.x, second.y, second.z) || !regionHolds(region, first.x, first.y, first.z)) return false;
  if (groundMiss(bot, first) !== null || groundMiss(bot, second) !== null) return false;
  return rules.rank([first, second]) === 0;
}

/**
 * Whether a bed stands in the room: a block tagged `beds` in the plot, under a roof, on any floor, with a side neighbour the
 * room's walls enclose. The plot's own cells are read: `bot.findBlocks` reads whole 16-block sections, many times the
 * plot (measured on the fake: 81 920 reads for one search of the small home).
 */
function bedInRoom(bot: Bot, ground: HomeGround): boolean {
  const { min, max } = ground.region;
  return floorCells(ground).some(({ x, z }) => {
    for (let y = min.y; y <= max.y; y += 1) {
      const cell = new Vec3(x, y, z);
      const block = bot.blockAt(cell);
      if (block !== null && inAnyVersionTag(block.name, "beds") && isRoomBed(ground, cell)) return true;
    }
    return false;
  });
}

/** Whether a bed block at `cell` is in the room: under a roof, beside a cell the room's walls enclose. */
function isRoomBed(ground: HomeGround, cell: Vec3): boolean {
  return ground.underRoof(cell) && [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => ground.enclosed(cell.offset(dx!, 0, dz!)));
}

/**
 * Whether the bot may leave its room for the bed's last pair (plan T12a, the master's decision 2026-12-25): not at night,
 * nor by day with a hostile creature within `HOSTILE_CONTACT_RANGE` blocks. Then the block is placed in the room.
 */
function mayLeaveRoomForBed(bot: Bot): boolean {
  if (dayPhase(bot.time.timeOfDay) === "night") return false;
  const feet = bot.entity.position;
  return !Object.values(bot.entities).some((entity) => isHostile(entity) && entity.position.distanceTo(feet) <= HOSTILE_CONTACT_RANGE);
}

/**
 * While the bot keeps to its room (`mayLeaveRoomForBed` says no), whether it may stand at `feet` to set a block in that
 * room: under a roof, and joined to its own cell by walled-in cells at that height, so a walk there need pass no door.
 * Takes no cell for a bot outside a room. Null while the bot may leave (plan 2026-12-25-vg1-review-fixes RF2).
 */
export function keptRoomSpot(bot: Bot, ground: HomeGround): ((feet: Vec3) => boolean) | null {
  if (mayLeaveRoomForBed(bot)) return null;
  const joined = new Set<string>();
  const next = [bot.entity.position.floored()];
  for (let cell = next.pop(); cell !== undefined; cell = next.pop()) {
    if (joined.has(cellKey(cell)) || !ground.enclosed(cell)) continue;
    joined.add(cellKey(cell));
    next.push(cell.offset(1, 0, 0), cell.offset(-1, 0, 0), cell.offset(0, 0, 1), cell.offset(0, 0, -1));
  }
  return (feet) => joined.has(cellKey(feet)) && ground.underRoof(feet);
}

/** Whether a pair holds the cell. */
function holds(pair: Pair, cell: Vec3): boolean {
  return pair.some((pairCell) => pairCell.equals(cell));
}

/** Whether the cell is directly over one of the pair's cells. */
function coversCell(pair: Pair, cell: Vec3): boolean {
  return pair.some((pairCell) => pairCell.x === cell.x && pairCell.z === cell.z && cell.y === pairCell.y + 1);
}

/** Within 2 blocks on x and on z: the wall and the ring round it, the margin `store_items` counts chests in. */
function withinTwo(pairCell: Vec3, cell: Vec3): boolean {
  return Math.abs(pairCell.x - cell.x) <= 2 && Math.abs(pairCell.z - cell.z) <= 2;
}
