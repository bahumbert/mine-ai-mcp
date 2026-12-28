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
 * Whether breaking `target` drops a body at `position` far enough to hurt it: the body rests on it alone (itself, or
 * through the sand and gravel on it, which come down), and no column of the footprint catches it within `maximumDrop`
 * (a route's longest dry fall) or in deep water, or lava lies within that height. An unloaded cell counts as deep.
 * A build's take-down dug the bridge block it stood on, 25 blocks up (village game nW1, 2026-12-28).
 */
export function breakWouldHurtByFall(
  world: Pick<WorldView, "blockAt">, position: Position3, target: BlockPosition, maximumDrop: number,
): boolean {
  let held = target;
  while (isFalling(world.blockAt(held.x, held.y + 1, held.z))) held = { x: held.x, y: held.y + 1, z: held.z };
  if (!restsOnlyOn(world, position, held)) return false;
  const landings = [...footprintColumns(position)].map(({ x, z }) => dropColumn(world, x, target.y - 1, z));
  // `depth` open cells under the broken one: the feet come down `depth + 1` blocks.
  const near = (landing: (typeof landings)[number]) => landing.depth < maximumDrop;
  if (landings.some((landing) => isLava(landing.bottom) && near(landing))) return true;
  return !landings.some((landing) => landing.bottom.kind === "loaded" && !isLava(landing.bottom) && (near(landing) || landing.deepWater));
}

/** Whether a break removes sole support, retaining centred downward traversal unless support must be kept. */
export function breakRemovesEdgeSupport(
  position: Position3, floating: boolean, target: BlockPosition, read: WorldView["blockAt"], retainSupport = false,
): boolean {
  if (!retainSupport && target.x === Math.floor(position.x) && target.z === Math.floor(position.z)) return false;
  return bodyDependsOnBlock(position, floating, target, read);
}
