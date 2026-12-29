// Holding a body that hangs on a ladder or a vine while it works: with nothing pressed it slides down 3 blocks a second.
import { blockPosition } from "../world/world.js";
import type { MineflayerBotSurface } from "./bot-surface.js";
import { CLIMBABLES } from "./world.js";

/**
 * Sneak a body that is off the ground in a climbable cell, until the returned release or the abort: the server drops a
 * dig whose body slid out of reach, unanswered (cj1c 2026-12-29: a dig begun at y 103 on a vine, the body at 97 two
 * seconds later). A body on the ground, outside a climbable or sneaking already is left alone.
 */
export function holdPerch(
  bot: Pick<MineflayerBotSurface, "entity" | "blockAt" | "getControlState">,
  sneak: (held: boolean) => void,
  signal: AbortSignal,
): () => void {
  const { onGround, position } = bot.entity;
  if (onGround || signal.aborted || bot.getControlState?.("sneak") === true) return () => {};
  const feet = bot.blockAt(blockPosition(position)) as { readonly name?: string } | null;
  if (!feet?.name || !CLIMBABLES.has(feet.name)) return () => {};
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    signal.removeEventListener("abort", release);
    sneak(false);
  };
  signal.addEventListener("abort", release, { once: true });
  sneak(true);
  return release;
}
