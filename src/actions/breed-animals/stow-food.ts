/** Puts a food of an animal kind out of the hand when a call on that kind ends: shared by `breed_animals` and `use_on_animals`. */
import type { Bot } from "mineflayer";
import { isFoodOf, tagsOfItemFor } from "../../world/animal-food.js";

const HOTBAR_SIZE = 9;

/** Whether an item is a food of the animal kind `animal`: the game's food tag of the kind, as breed_animals reads it. */
export function foodTestOf(bot: Bot, animal: string): (name: string) => boolean {
  const itemNames = Object.keys(bot.registry.itemsByName);
  const tagsOfItem = tagsOfItemFor(bot);
  return (name) => isFoodOf(animal, name, itemNames, tagsOfItem);
}

/**
 * Take the food out of the hand: the slot the bot had selected when the call began if it holds no food, else the first empty hotbar
 * slot, else the first hotbar slot with an item that is not food. A hand that holds something that is not food (a reflex's own item)
 * is left alone. Returns true when the food is still held: no hotbar slot could take it.
 */
export function stowAnimalFood(bot: Bot, animal: string, food: string, startSlot: number): boolean {
  const foodOfKind = foodTestOf(bot, animal);
  const isFood = (name: string) => name === food || foodOfKind(name);
  if (bot.heldItem === null || !isFood(bot.heldItem.name)) return false;
  const itemIn = (slot: number) => bot.inventory.slots[bot.inventory.hotbarStart + slot] ?? null;
  const takesFood = (slot: number) => itemIn(slot) === null || !isFood(itemIn(slot)!.name);
  const hotbar = Array.from({ length: HOTBAR_SIZE }, (_, slot) => slot);
  const target = [startSlot].find(takesFood) ?? hotbar.find((slot) => itemIn(slot) === null) ?? hotbar.find(takesFood);
  if (target === undefined) return true;
  try {
    bot.setQuickBarSlot(target);
  } catch {
    return true;
  }
  return false;
}
