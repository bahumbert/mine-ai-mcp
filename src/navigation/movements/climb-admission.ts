// Which climb up may break the block over its column.
import type { MovementGenerationContext } from "./catalogue.js";
import { floorHolds, isHeadPassable, isPassable, isWater } from "../world/block-geometry.js";
import type { BlockObservation } from "../world/world.js";

/**
 * Whether climbing up from this cell would break a block over a column whose foot is more than the policy's
 * `maximumDrop` down: the block may be what the column hangs from, and the body would cut what carries it (run vg5).
 */
export function cutsDeepColumn(context: MovementGenerationContext): boolean {
  const { x, y, z } = context.state.node.feet;
  const { cells, policy } = context;
  const dug = (cell: BlockObservation, clear: boolean) =>
    !clear && !(cell.kind === "loaded" && cell.traits.openable && policy.allowDoors);
  const feet = cells.look(x, y + 1, z), head = cells.look(x, y + 2, z);
  if (!dug(feet, isPassable(feet)) && !dug(head, isHeadPassable(head))) return false;
  for (let drop = 0; drop <= policy.maximumDrop; drop += 1) {
    const at = cells.look(x, y - drop, z);
    if (isWater(at) || floorHolds(cells.look(x, y - drop - 1, z), at)) return false;
  }
  return true;
}
