// The wait for a body to come free of the ceiling a run has just broken above it.
import { markPhase } from "../../diagnostics/freeze-watch.js";
import type { NavigationBot } from "../bot.js";
import { overheadPinningCell } from "../world/overhead-pin.js";
import type { WorldView } from "../world/world.js";

/** Ticks to wait for the world to show the ceiling gone once the break has completed. */
const PIN_RELEASE_TICKS = 40;

/** Whether the body is clear within a couple of seconds of the break completing. */
export function awaitPinRelease(bot: NavigationBot, world: WorldView, signal: AbortSignal): Promise<boolean> {
  const clear = () => overheadPinningCell(world, bot.observe().position) === null;
  if (clear()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const resources = new DisposableStack();
    const finish = () => {
      resources.dispose();
      resolve(!signal.aborted && clear());
    };
    let ticks = 0;
    resources.defer(bot.subscribePhysicsTick(() => {
      markPhase("physicsTick: pin release");
      if (clear() || ++ticks >= PIN_RELEASE_TICKS) finish();
    }));
    signal.addEventListener("abort", finish, { once: true });
    resources.defer(() => signal.removeEventListener("abort", finish));
    const timer = setTimeout(finish, PIN_RELEASE_TICKS * 50);
    resources.defer(() => clearTimeout(timer));
    if (signal.aborted) finish();
  });
}
