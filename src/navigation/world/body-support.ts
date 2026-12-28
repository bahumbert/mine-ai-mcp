// Whether removing a block removes the body's sole footprint support, and whether the fall that follows hurts.
import { footprintColumns, footprintStandsOnCell } from "../../world/player-physics.js";
import { dropColumn, isFalling, isLava, isPassable, isSafeSupport } from "./block-geometry.js";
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

/** Whether a break removes sole support, retaining centred downward traversal unless support must be kept. */
export function breakRemovesEdgeSupport(
  position: Position3, floating: boolean, target: BlockPosition, read: WorldView["blockAt"], retainSupport = false,
): boolean {
  if (!retainSupport && target.x === Math.floor(position.x) && target.z === Math.floor(position.z)) return false;
  return bodyDependsOnBlock(position, floating, target, read);
}
