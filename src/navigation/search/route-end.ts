// Where a searched route may end.
import type { PlanningNode, ResolvedGoal } from "../goals/goal.js";
import { hangsOnClimbable } from "../world/block-geometry.js";
import type { BlockPosition, WorldView } from "../world/world.js";

/**
 * Whether a route may end at `node`, reached from the feet cell `from` (null: the search's start): the goal holds there,
 * and the last move is no sideways entry into a cell where the body would hang. It never comes to rest there, so one
 * climb step must follow (run vg5).
 */
export function routeMayEndAt(
  goal: Extract<ResolvedGoal, { kind: "active" }>,
  node: PlanningNode,
  world: WorldView,
  from: BlockPosition | null,
): boolean {
  if (!goal.isSatisfied(node, world)) return false;
  const { x, y, z } = node.feet;
  return from === null || (from.x === x && from.z === z) || !hangsOnClimbable(world.blockAt(x, y - 1, z), world.blockAt(x, y, z));
}
