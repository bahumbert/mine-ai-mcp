/** Whether the blocks walling a bot's spot are ones its carried tools cannot open (the no-room refusals' words). */
import type { Bot } from "mineflayer";
import { expectedDropOfBreak } from "../navigation/index.js";
import { diggable, shelterFeet, SIDES, solid } from "../survival/responses/shelter-cells.js";
import { anyRegionAt } from "../world/protected-regions.js";

/** What the no-room refusal may say about the blocks walling the spot (plan 2026-12-24-r64-words D5). */
export type OpeningAdvice = {
  /** Solid blocks wall the spot and none of them is one the carried tools would open. */
  blocked: boolean;
  /** Some solid block beside is outside every protected area: a walk to open ground digs by hand there. */
  byHand: boolean;
};

/**
 * The spot's walls read once (plan 2026-12-24-r64-words D5). Of the eight cells beside the bot (four sides at feet and
 * head height, the feet cell `shelterFeet` names), a block is open to the carried tools when it is diggable, outside a
 * protected area, and has an expected drop (`expectedDropOfBreak`, the rule the collect goes by). Blocked: at least one
 * solid block beside and none open. No solid block beside: not blocked; the refusal keeps its words.
 */
export function openingAdvice(bot: Bot): OpeningAdvice {
  const feet = shelterFeet(bot);
  let anySolid = false;
  let openable = false;
  let byHand = false;
  for (const at of [feet, feet.offset(0, 1, 0)]) {
    for (const side of SIDES) {
      const cell = at.plus(side);
      const block = bot.blockAt(cell);
      if (!solid(block)) continue;
      anySolid = true;
      if (anyRegionAt(bot, cell) !== null) continue;
      byHand = true;
      if (diggable(block) && expectedDropOfBreak(bot, block) !== "nothing") openable = true;
    }
  }
  return { blocked: anySolid && !openable, byHand };
}
