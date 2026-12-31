// The stationary hold of a dig: the water hold, and sneak for a body hanging in a ladder or vine.
import type { Bot } from "mineflayer";
import type { Position3 } from "../../utils/index.js";
import { hangsOnClimbable } from "../world/block-geometry.js";
import type { BlockPosition, WorldView } from "../world/world.js";
import { holdWaterPosition } from "./hold-water-position.js";
import type { HorizontalSteeringControl } from "./local-steering.js";

interface ClimbableDigBot {
  readonly time: Bot["time"];
  readonly entity: { readonly position: Position3; readonly velocity?: Position3; readonly onGround?: boolean; readonly yaw?: number; readonly isInWater?: boolean };
  on(event: "physicsTick", listener: () => void): unknown;
  off(event: "physicsTick", listener: () => void): unknown;
  setControlState(control: HorizontalSteeringControl | "jump" | "sneak", active: boolean): void;
  getControlState?(control: "sneak"): boolean;
}

export type DigStanceControl = (control: HorizontalSteeringControl | "jump" | "sneak", active: boolean) => void;

/** Whether the body is off the ground, out of water and carried by a climbable alone, by the block at its feet now. */
function bodyHangs(bot: ClimbableDigBot, read: WorldView["blockAt"]): boolean {
  if (bot.entity.onGround === true || bot.entity.isInWater === true) return false;
  const x = Math.floor(bot.entity.position.x), y = Math.floor(bot.entity.position.y), z = Math.floor(bot.entity.position.z);
  return hangsOnClimbable(read(x, y - 1, z), read(x, y, z));
}

/**
 * Hold `sneak` while the body hangs: it slides 0.15 a tick otherwise, out of reach before the dig ends (run vg5,
 * 2026-12-27). Never `jump`. It writes `sneak` only when its own press changes; an abort or the release lets that
 * press go once, so a `sneak` the body's next owner presses stays down. A body that sneaks already is left alone.
 */
function holdSneakWhileHanging(
  bot: ClimbableDigBot,
  signal: AbortSignal | undefined,
  setControl: DigStanceControl,
  read: WorldView["blockAt"],
): () => void {
  if (signal?.aborted || bot.getControlState?.("sneak") === true) return () => undefined;
  let pressed = false;
  const press = (want: boolean) => {
    if (want === pressed) return;
    pressed = want;
    setControl("sneak", want);
  };
  const hold = () => press(bodyHangs(bot, read));
  const release = () => {
    bot.off("physicsTick", hold);
    signal?.removeEventListener("abort", release);
    press(false);
  };
  bot.on("physicsTick", hold);
  signal?.addEventListener("abort", release, { once: true });
  hold();
  return release;
}

/**
 * Hold a body for a dig from where it is, until released or aborted: in water (`holdWaterPosition`, let down onto the
 * floor of `stance` when the dig was planned from one) and hanging in a climbable.
 */
export function holdDigStance(
  bot: ClimbableDigBot,
  signal: AbortSignal | undefined,
  setControl: DigStanceControl | undefined,
  read: WorldView["blockAt"],
  stance?: BlockPosition,
): () => void {
  const write = setControl ?? ((control, active) => bot.setControlState(control, active));
  const releaseWater = holdWaterPosition(bot, signal, write, stance && { stance, read });
  const releaseSneak = holdSneakWhileHanging(bot, signal, write, read);
  return () => {
    releaseSneak();
    releaseWater();
  };
}
