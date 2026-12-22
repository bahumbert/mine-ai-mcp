/**
 * A use the step is about to send is held while an earlier use of the same passage is still unanswered (`OpenedPassages.awaitsUse`):
 * the server toggles a door on every use, so a second use sent meanwhile shuts what the first opened. A held step sends nothing, ever:
 * it waits on the world's ticks, up to its confirmation deadline, for the state it wants ("wanted"), and past it ends "expired", as a
 * use whose answer never came does. A use sent late would be as blind as an early one after a stalled server, which reads both at once.
 * "go": nothing was held. "cancelled": the signal ended the hold.
 */
import { SERVER_CLOCK_STOPPED_MS, waitForWorldAge } from "../../world/world-age.js";
import type { NavigationBot } from "../bot.js";
import type { BlockMatcher } from "../movements/movement.js";
import { type BlockPosition, type WorldView } from "../world/world.js";
import type { OpenedPassages } from "./opened-passages.js";

export type HeldUse = "go" | "wanted" | "expired" | "cancelled";

export async function holdUse(
  passages: Pick<OpenedPassages, "awaitsUse">,
  world: WorldView,
  position: BlockPosition,
  after: BlockMatcher,
  bot: Pick<NavigationBot, "worldAge">,
  deadlineTicks: number,
  signal: AbortSignal,
): Promise<HeldUse> {
  if (!passages.awaitsUse(position)) return "go";
  const clock = { time: { get age() { return bot.worldAge?.() ?? undefined; } } };
  try {
    const waited = await waitForWorldAge(clock, deadlineTicks, {
      wallMs: Number.POSITIVE_INFINITY,
      stallMs: SERVER_CLOCK_STOPPED_MS,
      signal,
      until: () => after.matches(world.blockAt(position.x, position.y, position.z)),
    });
    return waited === "until" ? "wanted" : "expired";
  } catch (cause) {
    if (signal.aborted) return "cancelled";
    throw cause;
  }
}
