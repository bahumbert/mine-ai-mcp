/**
 * One item of a stack becomes another, as the server's `set_slot` packets say it (a bucket filled with water, a bucket filled
 * with milk): the stack itself when it is the only one, else the stack loses one and the new item takes a free slot. The free
 * slot is the first empty hotbar slot, then the first empty main-inventory slot: the order the fake gives a filled bucket
 * (contract check `bucket-pour-and-fill` measured it for the water bucket; the milk bucket's order is the same convention).
 */
import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import type { FakeInventory } from "./fake-inventory.js";
import { itemWithCount } from "./item-variants.js";

/** The first hotbar slot with nothing in it, then the first of the main inventory; null when the inventory is full. */
export function firstFreeSlot(inventory: FakeInventory): number | null {
  return inventory.firstEmptyHotbarSlot() ?? inventory.firstEmptyInventorySlot();
}

/**
 * `held` (a stack in the inventory) gives up one item for `replacement`: returns the slot `replacement` is in, or null when a
 * stack of more than one finds no free slot (the stack still loses its one: the fake does not model a full inventory, the
 * game drops the filled bucket). The rest of the stack keeps its components.
 */
export function replaceOneOfStack(bot: Bot, inventory: FakeInventory, held: Item, replacement: Item): number | null {
  if (held.count === 1) {
    inventory.updateSlot(held.slot, replacement);
    return held.slot;
  }
  inventory.updateSlot(held.slot, itemWithCount(bot.registry, held, held.count - 1));
  const free = firstFreeSlot(inventory);
  if (free !== null) inventory.updateSlot(free, replacement);
  return free;
}
