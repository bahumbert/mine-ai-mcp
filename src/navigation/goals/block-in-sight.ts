/**
 * Standing places from which a block is in sight.
 *
 * A block is in sight when the straight line from the eye to one of its faces meets no collision box on the way: the
 * rule a use of the block takes its aim by (`visibleBlockAim`). Any collision on the line counts, a closed door, glass
 * or a wall alike, so no kind of block needs its own rule. A standing spot whose feet or head cell is openable is never
 * an end: a route stops beside a door, not in its frame.
 */
import { STANDING_EYE_HEIGHT, visibleBlockAim } from "../../world/block-visibility.js";
import type { Goal } from "./goal.js";
import { nearGoal } from "./index.js";
import { navigationFeet } from "../world/block-geometry.js";
import { obstaclesOf, worldViewRaycaster } from "../world/line-of-sight.js";
import { type BlockPosition, type Position3, type WorldView, samePosition } from "../world/world.js";

type Read = WorldView["blockAt"];

/** Whether the eye at `position` sees the loaded `target` with a collision shape, within `reach` of it. */
export function seesBlockFrom(
  read: Read,
  position: Position3,
  target: BlockPosition,
  reach: number,
  eyeHeight = STANDING_EYE_HEIGHT,
): boolean {
  const block = read(target.x, target.y, target.z);
  if (block.kind !== "loaded" || block.collisionShapes.length === 0) return false;
  const eye = { x: position.x, y: position.y + eyeHeight, z: position.z };
  const ray = worldViewRaycaster((x, y, z) => obstaclesOf(read(x, y, z), x, z));
  return visibleBlockAim(ray, eye, target, reach, block.collisionShapes) !== null;
}

/**
 * `seesBlockFrom` for a body standing at `position`. The feet and head cells must not be openable: a door or a gate is
 * passed through, not stood in.
 */
export function standingSpotSees(
  read: Read,
  position: Position3,
  target: BlockPosition,
  reach: number,
  eyeHeight = STANDING_EYE_HEIGHT,
): boolean {
  const feet = navigationFeet(position, true);
  if (isOpenable(read(feet.x, feet.y, feet.z)) || isOpenable(read(feet.x, feet.y + 1, feet.z))) return false;
  return seesBlockFrom(read, position, target, reach, eyeHeight);
}

function isOpenable(block: ReturnType<Read>): boolean {
  return block.kind === "loaded" && block.traits.openable;
}

/**
 * Stand where `target` is in sight within `reach` of the eye. Its distance is `nearGoal(target, reach)`'s, and it has no
 * `finish`: it never digs to make a sight line. The start node is judged where the body stands, as `liquidAccessGoal`
 * judges it; a body in the air is not in sight of anything from its start.
 */
export function blockInSightGoal(target: BlockPosition, reach: number): Goal {
  return {
    resolve(observation) {
      const approach = nearGoal(target, reach).resolve(observation);
      const currentFeet = navigationFeet(observation.position, observation.stance === "supported");
      return {
        kind: "active",
        revision: `block-in-sight:${target.x},${target.y},${target.z}:${reach}`,
        heuristic(node) {
          return approach.kind === "active" ? approach.heuristic(node) : Infinity;
        },
        isSatisfied(node, world) {
          const current = samePosition(node.feet, currentFeet);
          if (current && observation.stance !== "supported") return false;
          const position = current
            ? observation.position
            : { x: node.feet.x + 0.5, y: node.feet.y, z: node.feet.z + 0.5 };
          return standingSpotSees((x, y, z) => world.blockAt(x, y, z), position, target, reach);
        },
      };
    },
  };
}
