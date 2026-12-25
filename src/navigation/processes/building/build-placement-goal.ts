// The goal of a placeable cell: the bot's body must not overlap it (place-block.ts's stance test, and the build's goal name).
import { cellIntersectsPlayerBody, cellKey } from "../../../utils/index.js";
import type { Goal, ResolvedGoal } from "../../goals/goal.js";
import { navigationFeet } from "../../world/block-geometry.js";
import type { BlockPosition, Position3 } from "../../world/world.js";

type ActiveGoal = Extract<ResolvedGoal, { kind: "active" }>;

/**
 * The name of a placement's goal. While the body overlaps the target it holds the bot's cell (the one its feet stand in:
 * a floored y misreads a sunken floor), so an arrival that still overlaps is not the same goal done. Without an overlap
 * it stays the spatial one (the goal names of the walks are unchanged).
 */
export function placementRevision(spatial: string, observation: Parameters<Goal["resolve"]>[0], target: BlockPosition): string {
  if (!cellIntersectsPlayerBody(target, observation.position)) return spatial;
  return `placement-clear:${spatial}:${cellKey(navigationFeet(observation.position, observation.stance === "supported"))}`;
}

/**
 * The goal of `place-block.ts` for a placeable cell: the body must not overlap it (live run 5: a door placed into the
 * bot's own body, "still air"). The bot's cell is judged where the body really is; other stances at their centres. The
 * build judges every stance from its centre and walks there (`build-stance.ts`).
 */
export function placeableGoal(
  spatial: ActiveGoal,
  observation: Parameters<Goal["resolve"]>[0],
  target: BlockPosition,
  canWorkFrom: (standing: Position3) => boolean,
): ActiveGoal {
  const currentCell = cellKey(navigationFeet(observation.position, observation.stance === "supported"));
  return {
    ...spatial,
    revision: placementRevision(spatial.revision, observation, target),
    isSatisfied: (node, world) => {
      const standing =
        cellKey(node.feet) === currentCell
          ? observation.position
          : { x: node.feet.x + 0.5, y: node.feet.y, z: node.feet.z + 0.5 };
      return spatial.isSatisfied(node, world) && canWorkFrom(standing);
    },
  };
}
