// Where a chest goes in a warehouse's room, so the way from the door stays open (spec 2026-12-28-warehouse-buildings D3).
import { areaKey, type BlockArea } from "../runtime-client.ts";
import { chestSpots, FACING_VECTOR, isOpenColumn, roomCells, type Blueprint, type Facing, type Position } from "./blueprint.ts";

const keyOf = (spot: Position): string => areaKey(spot.x, spot.y, spot.z);

/** The keys of the `open` cells a walk from `start` reaches, side by side at its height; none when `start` is not open. */
function reachedFrom(start: Position, open: ReadonlySet<string>): Set<string> {
  const reached = new Set<string>();
  const next = [start];
  for (let at = next.pop(); at !== undefined; at = next.pop()) {
    const key = keyOf(at);
    if (reached.has(key) || !open.has(key)) continue;
    reached.add(key);
    next.push({ ...at, x: at.x + 1 }, { ...at, x: at.x - 1 }, { ...at, z: at.z + 1 }, { ...at, z: at.z - 1 });
  }
  return reached;
}

/**
 * The `chestSpots` of the room, in their order, that the door reaches and whose chest leaves every other reached cell
 * reached. So each new chest, and each chest standing there, keeps a reached cell beside it: the way to the new one
 * ends on such a cell, and `chestSpots` gives none beside a `taken` one. A `taken` cell, chest or refused spot, is
 * walked round.
 */
export function aisleSpots(blueprint: Blueprint, door: Position, facing: Facing, taken: readonly Position[], area: BlockArea): Position[] {
  const [outX, outZ] = FACING_VECTOR[facing];
  const entry = { x: door.x - outX, y: door.y, z: door.z - outZ };
  const open = new Set(roomCells(blueprint, door, facing).filter((cell) => isOpenColumn(area, cell)).map(keyOf));
  for (const spot of taken) open.delete(keyOf(spot));
  const reached = reachedFrom(entry, open);
  return chestSpots(blueprint, door, facing, taken, area).filter((spot) => {
    if (!reached.has(keyOf(spot))) return false;
    const left = new Set(open);
    left.delete(keyOf(spot));
    return reachedFrom(entry, left).size === reached.size - 1;
  });
}
