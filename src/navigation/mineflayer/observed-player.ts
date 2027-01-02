/**
 * The player part of a navigation observation, read from the Mineflayer body: its food, its effects by id, and whether
 * its breath is no limit under water. Water Breathing and Conduit Power are looked up by name in the registry.
 */
import type { Bot } from "mineflayer";
import type { MineflayerBotSurface } from "./bot-surface.js";

/** Water Breathing or Conduit Power is on the body: its breath is no limit a dig under water must fit (plan 2026-12-28-fix-water-body, D2). */
export function breathesUnderWater(bot: Bot): boolean {
  const effects = bot.entity.effects ?? {};
  return ["WaterBreathing", "ConduitPower"].some((name) => {
    const id = bot.registry.effectsByName?.[name]?.id;
    return id !== undefined && effects[id] !== undefined;
  });
}

/** The player of an observation: food, effects keyed by effect id, Aqua Affinity (never read here), and breath under water. */
export function observedPlayer(bot: MineflayerBotSurface) {
  return {
    food: bot.food ?? 20,
    effects: Object.fromEntries(
      Object.values(bot.entity.effects ?? {}).flatMap((effect) =>
        typeof effect?.id === "number" ? [[String(effect.id), (effect.amplifier ?? 0) + 1] as const] : [],
      ),
    ),
    aquaAffinity: false,
    breathesUnderWater: bot.breathesUnderWater?.() ?? false,
  };
}
