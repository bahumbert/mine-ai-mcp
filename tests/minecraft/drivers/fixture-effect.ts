// A status effect a fixture scene gives its actor, read back from the server before the measured situation exists.
import { SERVER_ANSWER_TICKS, waitForWorldAge } from "../../../src/world/world-age.ts";
import type { ScenarioContext } from "../scenario.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";

/** Give `name` at `amplifier` for three minutes and wait until the actor's own entity carries it. */
export async function giveEffect(context: ScenarioContext, name: string, amplifier: number): Promise<void> {
  const { bot, signal } = context;
  bot.chat(`/effect give ${bot.username} minecraft:${name} 180 ${amplifier} true`);
  const result = await waitForWorldAge(bot, SERVER_ANSWER_TICKS, { wallMs: Infinity, stallMs: DRIVER_CLOCK_STOPPED_MS, signal,
    until: () => Object.values(bot.entity.effects).some((effect) =>
      bot.registry.effects[effect.id]?.name?.toLowerCase() === name && effect.amplifier === amplifier) });
  if (result !== "until") throw new Error(`${name} effect: ${result}`);
}
