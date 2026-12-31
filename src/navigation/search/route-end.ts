// Where a searched route may end.
import type { PlanningNode, ResolvedGoal } from "../goals/goal.js";
import { hangsOnClimbable, isClimbable, isHeadPassable, isPassable } from "../world/block-geometry.js";
import { landsBelow } from "../world/body-support.js";
import type { BlockPosition, WorldView } from "../world/world.js";
import { type NodeStore, routeNodes } from "./node-store.js";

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

/**
 * Whether a partial route (one that does not meet the goal) may end at feet cell `to`, reached from `from`. Where the
 * body would hang there, it must not enter sideways, and it must not end where sliding down the climbable column would
 * end in a fall longer than `maximumDrop`: the body lands on the lowest cell of that column instead.
 */
export function partialMayEndAt(world: WorldView, from: BlockPosition, to: BlockPosition, maximumDrop: number): boolean {
  const read = world.blockAt.bind(world);
  if (!hangsOnClimbable(read(to.x, to.y - 1, to.z), read(to.x, to.y, to.z))) return true;
  if (from.x !== to.x || from.z !== to.z) return false;
  let lowest = to.y;
  while (isClimbable(read(to.x, lowest - 1, to.z))) lowest -= 1;
  return landsBelow(read, { x: to.x, y: lowest, z: to.z }, maximumDrop + 1);
}

/** `partialMayEndAt` for the search node `node`: its predicted world, and the move from its parent. */
export function partialNodeMayEndAt(store: NodeStore, node: number, world: WorldView, maximumDrop: number): boolean {
  return partialMayEndAt(store.state[node]!.overlay.view(world), store.feet(store.parent[node]!), store.feet(node), maximumDrop);
}

/**
 * Whether a partial plan toward `node` that kept its first `steps` moves may be walked. Uncut, its node was judged when
 * it was selected. Cut short (a later move no longer holds in the world), its new end must be one a partial route may
 * end at.
 */
export function cutShortMayEndAt(store: NodeStore, node: number, steps: number, world: WorldView, maximumDrop: number): boolean {
  const route = routeNodes(store, node);
  return steps === route.length || partialNodeMayEndAt(store, route[steps - 1]!, world, maximumDrop);
}
