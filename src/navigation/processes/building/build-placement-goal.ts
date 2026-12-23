// The goal of a placeable build cell: the bot's body must not overlap it (the stance test of place-block.ts).
import { cellIntersectsPlayerBody, cellKey } from "../../../utils/index.js";
import type { Goal, ResolvedGoal } from "../../goals/goal.js";
import { navigationFeet } from "../../world/block-geometry.js";
import type { BlockPosition, Position3 } from "../../world/world.js";

type ActiveGoal = Extract<ResolvedGoal, { kind: "active" }>;

/**
 * The goal of a placeable build cell: the body must not overlap it (live run 5: a door placed into the bot's own
 * body, "still air"). The stance test of `place-block.ts`: the bot's cell is the one its feet stand in (a floored y
 * misreads a sunken floor), judged where the body really is; other stances at their centres. While the body overlaps
 * the target, the revision holds the bot's cell, so an arrival that still overlaps is not the same goal done. Without
 * an overlap the revision stays the spatial one (the goal names of the walks are unchanged).
 */
export function placeableGoal(
  spatial: ActiveGoal,
  observation: Parameters<Goal["resolve"]>[0],
  target: BlockPosition,
  canWorkFrom: (standing: Position3) => boolean,
): ActiveGoal {
  const currentCell = cellKey(navigationFeet(observation.position, observation.stance === "supported"));
  const obstructed = cellIntersectsPlayerBody(target, observation.position);
  return {
    ...spatial,
    revision: obstructed ? `placement-clear:${spatial.revision}:${currentCell}` : spatial.revision,
    isSatisfied: (node, world) => {
      const standing =
        cellKey(node.feet) === currentCell
          ? observation.position
          : { x: node.feet.x + 0.5, y: node.feet.y, z: node.feet.z + 0.5 };
      return spatial.isSatisfied(node, world) && canWorkFrom(standing);
    },
  };
}
