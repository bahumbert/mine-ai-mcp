/** Which carried item tempts an animal, from the game's `<animal>_food` item tags. */
import type { Bot } from "mineflayer";
import { itemTagsOf } from "./item-tags.js";
import { serverTagsOf } from "./server-tags.js";

/** The item tags of one item, as the tag index answers them (names without `minecraft:`; none for an unknown item). */
export type TagsOfItem = (item: string) => readonly string[];

/** What the bot carries of an animal's food: no food tag for the kind, the foods to hold when none is carried, or the food and its count. */
export type CarriedFood =
  | { readonly kind: "no_tag" }
  | { readonly kind: "none_carried"; readonly foods: readonly string[] }
  | { readonly kind: "food"; readonly item: string; readonly count: number };

/** The item tags of an item for this bot: the server's once it has sent them, else the shipped ones of its version. */
export function tagsOfItemFor(bot: Bot): TagsOfItem {
  return (item) => serverTagsOf(bot)?.tagsOf("item", item) ?? itemTagsOf(item, bot.version);
}

/** The item tag `<animal><suffix>` when some registry item carries it, else null. */
function kindTagOf(animal: string, suffix: string, registryItems: readonly string[], tagsOfItem: TagsOfItem): string | null {
  const tag = `${animal}${suffix}`;
  return registryItems.some((item) => tagsOfItem(item).includes(tag)) ? tag : null;
}

/** The `<animal>_food` item tag when some registry item carries it, else null. */
export function foodTagOf(animal: string, registryItems: readonly string[], tagsOfItem: TagsOfItem): string | null {
  return kindTagOf(animal, "_food", registryItems, tagsOfItem);
}

/** The items the animal's food tag holds, in registry order; null when the animal has no food tag. */
export function foodsOfAnimal(animal: string, registryItems: readonly string[], tagsOfItem: TagsOfItem): readonly string[] | null {
  const tag = foodTagOf(animal, registryItems, tagsOfItem);
  return tag === null ? null : registryItems.filter((item) => tagsOfItem(item).includes(tag));
}

/** The `<animal>_tempt_items` item tag when some registry item carries it, else null: the game's tag of the items that make the kind follow when held. */
export function temptTagOf(animal: string, registryItems: readonly string[], tagsOfItem: TagsOfItem): string | null {
  return kindTagOf(animal, "_tempt_items", registryItems, tagsOfItem);
}

/**
 * The items that make the animal follow when held: its tempt tag's items in registry order when the game ships one (a horse
 * follows fewer items than it eats), else its food list (`foodsOfAnimal`); null when it has neither.
 */
export function temptsOfAnimal(animal: string, registryItems: readonly string[], tagsOfItem: TagsOfItem): readonly string[] | null {
  const tag = temptTagOf(animal, registryItems, tagsOfItem);
  if (tag === null) return foodsOfAnimal(animal, registryItems, tagsOfItem);
  return registryItems.filter((item) => tagsOfItem(item).includes(tag));
}

/**
 * The food the bot holds for an animal: the first carried stack, in inventory order, of a positive count that is a
 * candidate food, with the count of that item over all its stacks. The candidates are the tag's items in registry order,
 * or the one named item (which replaces the tag; the game may still refuse it, the tempt contract check measures that).
 */
export function carriedFood(
  animal: string,
  carried: readonly { name: string; count: number }[],
  registryItems: readonly string[],
  tagsOfItem: TagsOfItem,
  named?: string,
): CarriedFood {
  const foods = named !== undefined ? [named] : foodsOfAnimal(animal, registryItems, tagsOfItem);
  if (foods === null) return { kind: "no_tag" };
  const item = carried.find((stack) => stack.count > 0 && foods.includes(stack.name))?.name;
  if (item === undefined) return { kind: "none_carried", foods };
  const count = carried.reduce((sum, stack) => (stack.name === item ? sum + stack.count : sum), 0);
  return { kind: "food", item, count };
}

/** Whether the item carries the animal's food tag, and the game has such a tag. */
export function isFoodOf(animal: string, item: string, registryItems: readonly string[], tagsOfItem: TagsOfItem): boolean {
  const tag = foodTagOf(animal, registryItems, tagsOfItem);
  return tag !== null && tagsOfItem(item).includes(tag);
}
