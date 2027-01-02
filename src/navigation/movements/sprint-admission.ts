// Which traverse may be sprinted: the bot is able to, the cell past it is clear, and no lava at rest is beside the way.
import { type BlockPosition, SPRINT_FOOD_MINIMUM } from "../world/world.js";
import type { MovementGenerationContext } from "./catalogue.js";

/**
 * Sprinting is a physical capability, not a preference.
 *
 * Minecraft refuses to sprint at or below six food. A sprint edge priced at
 * four ticks per block then executes at walking speed, and a three-block
 * sprint_jump becomes uncrossable: the bot jumps short, falls, fails the
 * movement, replans, and repeats until no-progress ends the run. The catalogue
 * already offers walking alternatives, so refusing to generate the edge is
 * enough.
 */
export function canSprint(context: MovementGenerationContext): boolean {
  return context.policy.allowSprinting && context.player.food >= SPRINT_FOOD_MINIMUM;
}

/** Baritone sprints a traverse only when one more body-length is safe. */
export function sprintLookaheadClear(context: MovementGenerationContext, to: BlockPosition, dx: number, dz: number): boolean {
  const intoX = to.x + dx;
  const intoZ = to.z + dz;
  for (let dy = 0; dy <= 1; dy += 1) {
    if (context.cells.look(intoX, to.y + dy, intoZ).kind === "unloaded") return false;
    if (context.cells.stepPenalty(intoX, to.y + dy, intoZ, context.policy) === null) return false;
  }
  return true;
}

/** Whether a traverse starts, ends or would carry on beside lava at rest: a sprint slips off the line, so it is walked. */
export function traversesBesideLava(context: MovementGenerationContext, to: BlockPosition, dx: number, dz: number): boolean {
  const besideLava = context.policy.besideLava;
  if (!besideLava) return false;
  return besideLava(context.state.node.feet) || besideLava(to) || besideLava({ x: to.x + dx, y: to.y, z: to.z + dz });
}
