// Whether removing a block removes the body's sole footprint support, and whether the fall that follows hurts.
import { footprintColumns, footprintStandsOnCell } from "../../world/player-physics.js";
import {
  dropColumn, hangsOnClimbable, isClimbable, isFalling, isLava, isOpenFallCell, isPassable, isSafeSupport, isStandableTop, isWater,
  navigationFeet, stopsCentredBody,
} from "./block-geometry.js";
import type { BlockPosition, Position3, WorldView } from "./world.js";

/** Whether the body's footprint depends on this block rather than another floor. */
export function bodyDependsOnBlock(position: Position3, floating: boolean, target: BlockPosition, read: WorldView["blockAt"]): boolean {
  if (floating || target.y !== Math.ceil(position.y) - 1) return false;
  return footprintStandsOnCell(position, target, (x, y, z) => isSafeSupport(read(x, y, z)));
}

/** Whether `cell` alone carries the body, at the first level under its feet where anything does (or will, once landed). */
function restsOnlyOn(world: Pick<WorldView, "blockAt">, position: Position3, cell: BlockPosition): boolean {
  const columns = [...footprintColumns(position)];
  const top = Math.ceil(position.y) - 1;
  if (cell.y > top || !columns.some(({ x, z }) => x === cell.x && z === cell.z)) return false;
  const carries = (x: number, y: number, z: number) => isSafeSupport(world.blockAt(x, y, z));
  // A ladder or vine is passed through, yet holds the body up.
  if (isPassable(world.blockAt(cell.x, cell.y, cell.z)) && !carries(cell.x, cell.y, cell.z)) return false;
  for (let y = top; y > cell.y; y -= 1) if (columns.some(({ x, z }) => carries(x, y, z))) return false;
  return footprintStandsOnCell(position, cell, carries);
}

/**
 * Whether the fall of a body at `position` whose highest open cells are at `floorY` hurts it: no column of the footprint
 * catches it within `maximumDrop` (a route's longest dry fall) of the cell above or in deep water, or lava lies within
 * that height. An unloaded cell counts as deep.
 */
function fallHurts(world: Pick<WorldView, "blockAt">, position: Position3, floorY: number, maximumDrop: number): boolean {
  const landings = [...footprintColumns(position)].map(({ x, z }) => dropColumn(world, x, floorY, z));
  // `depth` open cells under the removed one: the feet come down `depth + 1` blocks.
  const near = (landing: (typeof landings)[number]) => landing.depth < maximumDrop;
  if (landings.some((landing) => isLava(landing.bottom) && near(landing))) return true;
  return !landings.some((landing) => landing.bottom.kind === "loaded" && !isLava(landing.bottom) && (near(landing) || landing.deepWater));
}

/**
 * Whether every cell that carries a body at `position` (the first level under its feet, within a harmless fall, where
 * any does) is one `isOwn` names, and the fall with all of them gone would hurt it. False when anything else carries it.
 * With no cell that carries it, a route lays its own block first: over a drop (true) when nothing lies below the lower of
 * `position` and `feetY` (where the body stands now), else a pillar raised from that ground (false).
 */
export function standsOverDropOnlyOn(
  world: Pick<WorldView, "blockAt">, position: Position3, isOwn: (cell: BlockPosition) => boolean, maximumDrop: number,
  feetY = position.y,
): boolean {
  const columns = [...footprintColumns(position)];
  const top = Math.ceil(position.y) - 1;
  for (let y = top; y >= top - maximumDrop; y -= 1) {
    const carrying = columns.filter(({ x, z }) => isSafeSupport(world.blockAt(x, y, z)));
    if (carrying.length === 0) continue;
    return carrying.every(({ x, z }) => isOwn({ x, y, z })) && fallHurts(world, position, y - 1, maximumDrop);
  }
  return fallHurts(world, position, Math.min(top, Math.ceil(feetY) - 1), maximumDrop);
}

/**
 * Whether breaking `target` drops a body at `position` far enough to hurt it (`fallHurts`): the body rests on it alone,
 * itself or through the sand and gravel on it, which come down. A build's take-down dug the bridge block it stood on,
 * 25 blocks up (village game nW1, 2026-12-28).
 */
export function breakWouldHurtByFall(
  world: Pick<WorldView, "blockAt">, position: Position3, target: BlockPosition, maximumDrop: number,
): boolean {
  let held = target;
  while (isFalling(world.blockAt(held.x, held.y + 1, held.z))) held = { x: held.x, y: held.y + 1, z: held.z };
  return restsOnlyOn(world, position, held) && fallHurts(world, position, target.y - 1, maximumDrop);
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

/** The floors a body at `feet` can stand on beside itself once `target` is dug, at most `maximumDrop` lower. */
function floorsBeside(read: WorldView["blockAt"], feet: BlockPosition, target: BlockPosition, maximumDrop: number): BlockPosition[] {
  const floors: BlockPosition[] = [];
  for (const [dx, dz] of HORIZONTAL_NEIGHBOURS) {
    const beside = { x: feet.x + dx, y: feet.y, z: feet.z + dz };
    if (beside.x === target.x && beside.z === target.z) continue;
    if (!isPassable(read(beside.x, beside.y, beside.z)) || !isPassable(read(beside.x, beside.y + 1, beside.z))) continue;
    const floor = landingBelow(read, beside, maximumDrop + 1);
    if (floor !== null) floors.push(floor);
  }
  return floors;
}

/**
 * Whether a floor beside a body at `position` is no way down (`wayDown`): a body that steps there to dig `target` stays
 * on it. A floor that itself `comesDown` with the work is no place to be left on, so it does not count.
 */
export function floorBesideStrands(
  position: Position3, target: BlockPosition, maximumDrop: number, read: WorldView["blockAt"],
  mayDig: (cell: BlockPosition) => boolean, comesDown: (cell: BlockPosition) => boolean,
): boolean {
  const level = fallLevel(read, target);
  return floorsBeside(read, navigationFeet(position, true), target, maximumDrop)
    .some((floor) => !comesDown(floor) && !wayDown(read, floor, level, mayDig));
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
  const floors = floorsBeside(read, feet, target, maximumDrop);
  return floors.length > 0 && floors.every((floor) => wayDown(read, floor, level, mayDig));
}

/** Whether a break removes sole support, retaining centred downward traversal unless support must be kept. */
export function breakRemovesEdgeSupport(
  position: Position3, floating: boolean, target: BlockPosition, read: WorldView["blockAt"], retainSupport = false,
): boolean {
  if (!retainSupport && target.x === Math.floor(position.x) && target.z === Math.floor(position.z)) return false;
  return bodyDependsOnBlock(position, floating, target, read);
}
