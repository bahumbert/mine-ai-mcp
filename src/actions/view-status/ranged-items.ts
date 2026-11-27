// Registry-derived ranged item names for the status readout.
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import type { Recipe as RecipeType } from "prismarine-recipe";
import { familyIndexOf, type FamilyIndex, type ItemFamily } from "../../world/item-families.js";

const require = createRequire(import.meta.url);
const cache = new WeakMap<Bot["registry"], WeakMap<FamilyIndex, { bow: string | null; arrow: string | null }>>();

/** The first member whose recipe consumes no member of its own family. */
function firstIndependentRecipe(bot: Bot, index: FamilyIndex, family: ItemFamily, Recipe: typeof RecipeType): string | null {
  const items = bot.registry.itemsArray.toSorted((a, b) => a.id - b.id);
  return items.find((item) => index.itemFamilies(item.name).includes(family) && Recipe.find(item.id, null).some((recipe) =>
    recipe.delta.filter((entry) => entry.count < 0).every((entry) => !index.itemFamilies(bot.registry.items[entry.id]?.name ?? "").includes(family)),
  ))?.name ?? null;
}

/** Names suitable for crafting from outside each ranged family, or null when none exists. */
export function rangedItems(bot: Bot, index: FamilyIndex = familyIndexOf(bot)): { bow: string | null; arrow: string | null } {
  let byIndex = cache.get(bot.registry);
  if (!byIndex) { byIndex = new WeakMap(); cache.set(bot.registry, byIndex); }
  const cached = byIndex.get(index);
  if (cached) return cached;
  const Recipe = (require("prismarine-recipe") as (registry: Bot["registry"]) => { Recipe: typeof RecipeType })(bot.registry).Recipe;
  const result = { bow: firstIndependentRecipe(bot, index, "bow", Recipe), arrow: firstIndependentRecipe(bot, index, "arrow", Recipe) };
  byIndex.set(index, result);
  return result;
}
