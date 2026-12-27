// Where a searched route may end.
import type { PlanningNode, ResolvedGoal } from "../goals/goal.js";
import { hangsOnClimbable, isClimbable, isHeadPassable, isPassable } from "../world/block-geometry.js";
import type { BlockPosition, WorldView } from "../world/world.js";

type ActiveGoal = Extract<ResolvedGoal, { kind: "active" }>;

/** Whether one climb step from `node`, up or down with nothing to break, ends where the goal holds too. */
function climbArrives(goal: ActiveGoal, node: PlanningNode, world: WorldView): boolean {
  const { x, y, z } = node.feet;
  const holdsAt = (height: number) => goal.isSatisfied({ ...node, feet: { x, y: height, z } }, world);
  const up = isClimbable(world.blockAt(x, y, z)) && isPassable(world.blockAt(x, y + 1, z)) && isHeadPassable(world.blockAt(x, y + 2, z));
  return (up && holdsAt(y + 1)) || (isPassable(world.blockAt(x, y - 1, z)) && holdsAt(y - 1));
}

/**
 * Whether a route may end at `node`, reached from the feet cell `from` (null: the search's start): the goal holds there,
 * and the last move is no sideways entry into a cell where the body would hang. It never comes to rest there, so one
 * climb step must follow (run vg5), unless no such step arrives: a goal that this cell alone meets has no other end.
 */
export function routeMayEndAt(goal: ActiveGoal, node: PlanningNode, world: WorldView, from: BlockPosition | null): boolean {
  if (!goal.isSatisfied(node, world)) return false;
  const { x, y, z } = node.feet;
  if (from === null || (from.x === x && from.z === z)) return true;
  return !hangsOnClimbable(world.blockAt(x, y - 1, z), world.blockAt(x, y, z)) || !climbArrives(goal, node, world);
}
