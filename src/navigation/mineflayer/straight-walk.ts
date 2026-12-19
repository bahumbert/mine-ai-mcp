/**
 * A straight walk on the movement keys, owned by navigation like every other use of the controls (`src/session/movement-ownership.test.ts`): look at a point, hold
 * forward with sprint off, lift the key on the physics tick that `arrived` first holds, and always lift it on the way out. No route: a caller that must not open a shut
 * gate or leave a line (a walk inside a pen, `src/actions/lead-animals/pen-walk.ts`) uses it instead of a navigation.
 */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { raceSignal } from "../../utils/index.js";
import { waitForServerPaced } from "../../world/server-paced.js";

/** How a straight walk ended: the key was lifted at the target (`reached`), or the budget or the server's clock stopped it (`stalled`: the world age did not move). */
export interface StraightWalkEnd {
  readonly reached: boolean;
  readonly stalled: boolean;
}

/**
 * Walk toward `lookAt` until `arrived()` holds on a physics tick, or `budgetTicks` world ticks pass (a server-paced budget: it counts the server's age, so a slow server
 * gets the same game time). An abort rejects with its reason; the key is lifted whatever the end, and its listener removed.
 */
export async function walkStraightUntil(bot: Bot, lookAt: Vec3, arrived: () => boolean, budgetTicks: number, signal: AbortSignal | undefined): Promise<StraightWalkEnd> {
  await raceSignal(bot.lookAt(lookAt, true), signal);
  signal?.throwIfAborted();
  let lifted = false;
  const onTick = () => {
    if (lifted || !arrived()) return;
    lifted = true;
    bot.setControlState("forward", false);
  };
  bot.on("physicsTick", onTick);
  try {
    bot.setControlState("sprint", false);
    bot.setControlState("forward", true);
    const end = await waitForServerPaced(bot, budgetTicks, { signal, until: () => lifted });
    return { reached: end === "until", stalled: end === "stalled" || end === "wall" };
  } finally {
    bot.off("physicsTick", onTick);
    bot.setControlState("forward", false);
  }
}
