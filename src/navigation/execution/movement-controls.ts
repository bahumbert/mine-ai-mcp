/** The snapshot a movement reads and the control intents it returns: pure vocabulary shared by the movement controllers. */
import { COAST_TICKS } from "../../world/player-physics.js";
import { horizontalControlsToward } from "../steering/local-steering.js";
import type { Position3 } from "../world/world.js";

export interface MovementSnapshot {
  readonly position: Position3;
  /**
   * Blocks travelled per tick, as the physics engine last applied it.
   *
   * Controllers used to derive this themselves by differencing positions
   * across their own ticks, which works only inside one controller's lifetime.
   * A controller constructed mid-slide measured nothing and reasoned as though
   * the bot were standing still, so every movement began by assuming rest and
   * the executor had to stop the bot between steps to make that true. Carrying
   * the real figure is what lets a movement inherit the speed it was handed.
   */
  readonly velocity: Position3;
  /**
   * The physics engine's vertical velocity: what the next tick moves the body by, before its jump. Not `velocity.y`, which
   * is the last tick's displacement and lags a lift (a bank pushes a swimmer up after its move).
   */
  readonly verticalMomentum?: number;
  readonly onGround: boolean;
  readonly isInWater: boolean;
  /** The feet are in a ladder or vine, so physics is the climbable's, not free fall's. */
  readonly climbing: boolean;
  /**
   * Look direction in radians, as Mineflayer holds it. A correction inside a
   * cell is resolved against this heading into strafing inputs, so it never
   * turns the head.
   */
  readonly yaw: number;
}

export type MovementControl = "forward" | "back" | "left" | "right" | "jump" | "sprint" | "sneak";

export type MovementControlIntent = Readonly<Record<MovementControl, boolean>>;

export const releasedControls: MovementControlIntent = {
  forward: false,
  back: false,
  left: false,
  right: false,
  jump: false,
  sprint: false,
  sneak: false,
};

/**
 * Strafe toward a point inside the current cell without turning the head.
 *
 * The heading stays where the movement left it and the correction is resolved
 * against it into forward, back, left, and right, from where the body will be
 * once its momentum has coasted. Steering by yaw did this job before, and a
 * centre a few centimetres behind the body reversed the whole look direction
 * on every drop landing and overshot step-up: that was the head spin.
 */
export function recenterControls(
  snapshot: MovementSnapshot,
  target: Position3,
  tolerance: number,
  coastTicks = COAST_TICKS,
): MovementControlIntent {
  const coasted = {
    x: snapshot.position.x + snapshot.velocity.x * coastTicks,
    y: snapshot.position.y,
    z: snapshot.position.z + snapshot.velocity.z * coastTicks,
  };
  if (Math.hypot(target.x - coasted.x, target.z - coasted.z) <= tolerance) return releasedControls;
  return {
    ...releasedControls,
    ...horizontalControlsToward({ position: coasted, yaw: snapshot.yaw }, target, 0.05),
  };
}
