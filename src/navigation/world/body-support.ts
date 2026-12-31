// Whether removing a block removes the body's sole footprint support.
import { footprintStandsOnCell } from "../../world/player-physics.js";
import {
  hangsOnClimbable, isClimbable, isOpenFallCell, isPassable, isSafeSupport, isStandableTop, isWater, navigationFeet, stopsCentredBody,
} from "./block-geometry.js";
import type { BlockPosition, Position3, WorldView } from "./world.js";

/** Whether the body's footprint depends on this block rather than another floor. */
export function bodyDependsOnBlock(position: Position3, floating: boolean, target: BlockPosition, read: WorldView["blockAt"]): boolean {
  if (floating || target.y !== Math.ceil(position.y) - 1) return false;
  return footprintStandsOnCell(position, target, (x, y, z) => isSafeSupport(read(x, y, z)));
}

/**
 * The cell a body falling from the cell above `cell` lands on, within `cells` cells: water, or a block that holds a
 * centred body, ends the fall there. Null when none does: lava, a damaging block or an unloaded cell on the way ends
 * the search, and so does open air through `cells` cells.
 */
function landingBelow(read: WorldView["blockAt"], cell: BlockPosition, cells: number): BlockPosition | null {
  for (let depth = 1; depth <= cells; depth += 1) {
    const at = { x: cell.x, y: cell.y - depth, z: cell.z };
    const block = read(at.x, at.y, at.z);
    if (block.kind !== "loaded") return null;
    if (isWater(block)) return at;
    if (block.traits.liquid === "lava" || block.traits.damaging) return null;
    if (!isClimbable(block) && stopsCentredBody(block)) return at;
  }
  return null;
}

/** Whether a body falling from the cell above `cell` lands within `cells` cells (see `landingBelow`). */
export function landsBelow(read: WorldView["blockAt"], cell: BlockPosition, cells: number): boolean {
  return landingBelow(read, cell, cells) !== null;
}

const HORIZONTAL_NEIGHBOURS = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
/** How far down the column of a dig a fall is read, in cells: the same bound as the drop's reading of a fall. */
const LONGEST_FALL_READ = 80;

/** The cell a fall through `target`'s column ends at: the first block below the dig that is not open air or a vine. */
function fallLevel(read: WorldView["blockAt"], target: BlockPosition): number {
  let level = target.y - 1;
  for (let counted = 0; counted < LONGEST_FALL_READ; counted += 1) {
    const block = read(target.x, level, target.z);
    if (!isOpenFallCell(block) && !isClimbable(block)) break;
    level -= 1;
  }
  return level;
}

/**
 * Whether the floor `floor` (a cell a body stands on beside the dig) is a way down: its own column, dug as far as
 * `mayDig` allows, reaches the fall's end one block at a time, each block directly under the last (a route's straight-
 * down dig needs that: a gap of air under a floor strands the body on it), or is water.
 */
function wayDown(read: WorldView["blockAt"], floor: BlockPosition, level: number, mayDig: (cell: BlockPosition) => boolean): boolean {
  let cell = floor;
  for (;;) {
    const block = read(cell.x, cell.y, cell.z);
    if (!isWater(block) && !isStandableTop(block)) return false;
    if (cell.y <= level) return true;
    if (!isWater(block) && !mayDig(cell)) return false;
    const next = landingBelow(read, cell, 1);
    if (next === null) return false;
    cell = next;
  }
}

/**
 * Whether digging `target` takes the only floor under a body that would then fall past it, while a floor lies beside the
 * body to stand on instead: the dig is refused there, so the body keeps its floor (22 live falls of 4 to 12 blocks, run
 * vg5, 2026-12-27). A dig with no floor beside, or a fall of `maximumDrop` or less, is not refused. Every floor beside
 * must be a way down: its column, that `mayDig` allows, reaches the fall's end (a floating or thin floor beside strands
 * the body, so it does not count). A dig with one such floor and one that is not a way down is not refused.
 */
export function digDropsBodyBesideFloor(
  position: Position3, target: BlockPosition, maximumDrop: number, read: WorldView["blockAt"], mayDig: (cell: BlockPosition) => boolean,
): boolean {
  if (!bodyDependsOnBlock(position, false, target, read)) return false;
  const feet = navigationFeet(position, true);
  if (hangsOnClimbable(read(feet.x, feet.y - 1, feet.z), read(feet.x, feet.y, feet.z))) return false;
  if (landsBelow(read, target, maximumDrop)) return false;
  const level = fallLevel(read, target);
  const floors: BlockPosition[] = [];
  for (const [dx, dz] of HORIZONTAL_NEIGHBOURS) {
    const beside = { x: feet.x + dx, y: feet.y, z: feet.z + dz };
    if (beside.x === target.x && beside.z === target.z) continue;
    if (!isPassable(read(beside.x, beside.y, beside.z)) || !isPassable(read(beside.x, beside.y + 1, beside.z))) continue;
    const floor = landingBelow(read, beside, maximumDrop + 1);
    if (floor !== null) floors.push(floor);
  }
  return floors.length > 0 && floors.every((floor) => wayDown(read, floor, level, mayDig));
}

/** Whether a break removes sole support, retaining centred downward traversal unless support must be kept. */
export function breakRemovesEdgeSupport(
  position: Position3, floating: boolean, target: BlockPosition, read: WorldView["blockAt"], retainSupport = false,
): boolean {
  if (!retainSupport && target.x === Math.floor(position.x) && target.z === Math.floor(position.z)) return false;
  return bodyDependsOnBlock(position, floating, target, read);
}
