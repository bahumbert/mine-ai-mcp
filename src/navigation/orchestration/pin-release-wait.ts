// The wait for a body to come free of the ceiling a run has just broken above it.
import type { NavigationBot } from "../bot.js";
import { overheadPinningCell } from "../world/overhead-pin.js";
import type { WorldView } from "../world/world.js";
import { awaitBodyClear } from "./held-cell-break.js";

/**
 * Whether the body is clear within a couple of seconds of the break completing: the one wait of a held body
 * (`awaitBodyClear`, 40 ticks for the world to show the ceiling gone), asked about the cell that pins it from above.
 */
export function awaitPinRelease(bot: NavigationBot, world: WorldView, signal: AbortSignal): Promise<boolean> {
  return awaitBodyClear({ bot, signal }, () => overheadPinningCell(world, bot.observe().position) === null, "physicsTick: pin release");
}
