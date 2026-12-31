import type { Bot } from "mineflayer";
import { isRawFood, selectReflexFood, type ReflexFood } from "../../world/food.js";
import { familyIndexOf } from "../../world/item-families.js";
import type { FoodPolicy } from "../policy/contract.js";
import { rawFoodPermitted, type RawFoodVerdict } from "../policy/food.js";

export interface PolicyFoodSelection {
  /** The meal the automatic eaters may take now, or null. */
  readonly food: ReflexFood | null;
  /** The uncooked food that would have been eaten had the raw_food policy allowed it. */
  readonly withheld: ReflexFood | null;
  readonly verdict: RawFoodVerdict;
}

/**
 * The reflex meal under the food policy, naming what the raw rule held back.
 *
 * Every automatic eater (the hunger reflex, covered recovery, the End perch)
 * selects through here so one policy edit changes all of them at once.
 * Explicit eat_food requests do not: the model chose that meal itself.
 *
 * Kept food (`food.keep`, what the bot owes) is eaten last: other food goes first, uncooked included even where the raw
 * rule holds it back (deals lost to the reflex, run vg2). With nothing kept in danger, the raw rule stands as it is.
 */
export function selectPolicyFood(bot: Bot, food: Readonly<FoodPolicy>): PolicyFoodSelection {
  const fromAll = selectUnderRawRule(bot, food);
  if (fromAll.food === null || food.keep.length === 0) return fromAll;
  const owedOnly = fullyKeptItems(bot, food.keep);
  if (owedOnly.size === 0) return fromAll;
  const fromSpare = selectUnderRawRule(bot, food, owedOnly);
  if (fromSpare.food !== null) return fromSpare;
  const spareRaw = selectReflexFood(bot, { allowRaw: true, skip: owedOnly });
  return spareRaw === null ? fromAll : { food: spareRaw, withheld: null, verdict: fromAll.verdict };
}

/** Whether a meal of uncooked `name` may still be eaten: the raw rule's floors allow it, or it is what spares kept food. */
export function rawMealAllowed(bot: Bot, food: Readonly<FoodPolicy>, name: string): boolean {
  return rawFoodPermitted(food.raw, { health: bot.health, hunger: bot.food }).permitted || selectPolicyFood(bot, food).food?.name === name;
}

/** The raw_food choice over the carried food that `skip` does not name. */
function selectUnderRawRule(bot: Bot, food: Readonly<FoodPolicy>, skip?: ReadonlySet<string>): PolicyFoodSelection {
  const verdict = rawFoodPermitted(food.raw, { health: bot.health, hunger: bot.food });
  const best = selectReflexFood(bot, { allowRaw: true, skip });
  if (best === null || verdict.permitted || !isRawFood(familyIndexOf(bot), best.name)) return { food: best, withheld: null, verdict };
  // The most filling meal is uncooked and held back; a lesser cooked meal still counts.
  const cooked = selectReflexFood(bot, { allowRaw: false, skip });
  return { food: cooked, withheld: cooked === null ? best : null, verdict };
}

/** The carried items of which not one is beyond the count `keep` holds back (entries for one item add up). */
function fullyKeptItems(bot: Bot, keep: FoodPolicy["keep"]): ReadonlySet<string> {
  const spare = new Map<string, number>();
  for (const { item, count } of keep) spare.set(item, (spare.get(item) ?? 0) - count);
  for (const stack of bot.inventory.items()) if (spare.has(stack.name)) spare.set(stack.name, spare.get(stack.name)! + stack.count);
  return new Set([...spare].flatMap(([name, left]) => (left <= 0 ? [name] : [])));
}
