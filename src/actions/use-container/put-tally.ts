// What left the bag while one stack of a deposit was on its way: the count used when the server corrected the clicks.
import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import type { Entity } from "prismarine-entity";
import { itemVariantKey } from "../../world/item-variant.js";
import { carriedOf } from "./grant-use.js";

/** The player window's slots of the off hand and of the first hotbar slot; the hotbar's place among the 36 slots a window shows. */
const OFF_HAND_SLOT = 45;
const HOTBAR_START = 36;
const HOTBAR_IN_WINDOW = 27;

/** One stack's count of a deposit: `count` is read when it is wanted, once the window is done with. */
export interface PutCount {
  readonly itemName: string;
  count(): number;
}

/** A count in progress, from when it was made; dispose to stop listening. */
export interface PutTally extends Disposable {
  /** How many left the bag since the tally began. */
  moved(): number;
}

/** How many of `item` the stack `held` still takes. */
function roomIn(held: Item | null | undefined, item: Item): number {
  return held && itemVariantKey(held) === itemVariantKey(item) ? held.stackSize - held.count : 0;
}

/**
 * Of each pick-up of `itemName` from now, how many go where the count of the bag's slots sees them. The game fills the
 * selected slot, then the off hand (`Inventory.add`), and a chest window does not show the off hand: what joins the stack
 * there is in no slot the bot can count (unverified on a real server).
 */
function pickedIntoSlots(bot: Bot, itemName: string): { total(): number } & Disposable {
  let total = 0;
  let offHandTook = 0;
  const onCollect = (collector: Entity, collected: Entity): void => {
    const item = collector.id === bot.entity.id ? collected.getDroppedItem() : null;
    if (item?.name !== itemName) return;
    const window = bot.currentWindow;
    const selected = window ? window.slots[window.inventoryStart + HOTBAR_IN_WINDOW + bot.quickBarSlot] : bot.inventory.slots[HOTBAR_START + bot.quickBarSlot];
    const past = Math.max(0, item.count - roomIn(selected, item));
    const toOffHand = Math.max(0, Math.min(past, roomIn(bot.inventory.slots[OFF_HAND_SLOT], item) - offHandTook));
    offHandTook += toOffHand;
    total += item.count - toOffHand;
  };
  bot.on("playerCollect", onCollect);
  return { total: () => total, [Symbol.dispose]: () => void bot.off("playerCollect", onCollect) };
}

/**
 * Count what left the bag: the drop in what the bot carries, plus what it picked up off the floor meanwhile (a pick-up
 * hides that much of the drop). Only the bot's own side is read: another player's take or add changes the chest, never
 * this count. A pick-up that fits in part sends no `collect` (contract check `item-pickup-after-delay`), and an arrow has
 * no dropped item: neither is seen here.
 */
export function tallyPuts(bot: Bot, itemName: string): PutTally {
  const before = carriedOf(bot, itemName);
  const picked = pickedIntoSlots(bot, itemName);
  return {
    moved: () => Math.max(0, before - carriedOf(bot, itemName) + picked.total()),
    [Symbol.dispose]: () => picked[Symbol.dispose](),
  };
}
