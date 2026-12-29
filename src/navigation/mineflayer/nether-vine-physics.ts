// The climb response of weeping and twisting vines, which the pinned Prismarine Physics does not give.
import { blockPosition } from "../world/world.js";
import type { MineflayerBotSurface } from "./bot-surface.js";

const NETHER_VINES = new Set(["weeping_vines", "weeping_vines_plant", "twisting_vines", "twisting_vines_plant"]);
// Prismarine applies gravity and drag after assigning its 0.2 climb impulse;
// physicsTick observers therefore see this value and carry it into the next move.
const NETHER_VINE_CLIMB_VELOCITY = (0.2 - 0.08) * 0.98;
const NETHER_VINE_HORIZONTAL_VELOCITY = 0.15 * 0.91;

/** Restore vanilla climb response omitted by the pinned Prismarine Physics, for this connection's lifetime. */
export function installNetherVinePhysics(bot: MineflayerBotSurface): () => void {
  const tick = () => {
    const velocity = bot.entity.velocity;
    const controls = bot.getControlState;
    if (!velocity || !controls) return;
    const name = (bot.blockAt(blockPosition(bot.entity.position)) as { readonly name?: string } | null)?.name;
    if (!name || !NETHER_VINES.has(name)) return;
    velocity.x = Math.max(-NETHER_VINE_HORIZONTAL_VELOCITY, Math.min(NETHER_VINE_HORIZONTAL_VELOCITY, velocity.x));
    velocity.z = Math.max(-NETHER_VINE_HORIZONTAL_VELOCITY, Math.min(NETHER_VINE_HORIZONTAL_VELOCITY, velocity.z));
    velocity.y = Math.max(velocity.y, controls("sneak") ? 0 : -0.15);
    // Match the pinned ladder branch after movement resolution: collision
    // climbs even without jump; climbUsingJump makes jump an alternative.
    if (bot.entity.isCollidedHorizontally || controls("jump")) velocity.y = NETHER_VINE_CLIMB_VELOCITY;
  };
  bot.on("physicsTick", tick);
  const releaseVelocity = bot.onSelfVelocity?.(tick);
  return () => {
    bot.off("physicsTick", tick);
    releaseVelocity?.();
  };
}
