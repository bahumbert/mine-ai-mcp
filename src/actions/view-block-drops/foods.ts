// The foods the automatic eaters may choose, from the registry and the family index (view_block_drops `foods`).
import type { Bot } from "mineflayer";
import { isAutoEdibleFood } from "../../world/food.js";
import { familyIndexOf } from "../../world/item-families.js";
import type { z } from "zod";
import type { foodSchema } from "./contract.js";

export type FoodFact = z.output<typeof foodSchema>;

/** Every registry food the automatic eaters may choose, best food points first, then name; each with the cooked form it smelts into. */
export function foodFacts(bot: Bot): FoodFact[] {
  const index = familyIndexOf(bot);
  return Object.keys(bot.registry.foodsByName)
    .filter((name) => isAutoEdibleFood(index, name))
    .map((name) => {
      const cooked = index.cookedForm(name);
      return {
        name,
        points: bot.registry.foodsByName[name]!.foodPoints,
        cooksInto: cooked === null ? null : { name: cooked, points: bot.registry.foodsByName[cooked]!.foodPoints },
      };
    })
    .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
}
