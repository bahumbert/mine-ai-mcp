// The worn-slot lookup shared by drop_item and use_container: which equipment slot wears an item they must not take.
import type { Bot } from "mineflayer";
import { NEVER_DROPPED_SLOTS } from "./drop-item/contract.js";
import { equipmentSlots } from "./equip/index.js";

/** The equipment slot wearing this item, when it is one no drop or store takes from: worn armour and the off-hand. */
export function wornSlot(bot: Bot, itemName: string): string | null {
  const slots = equipmentSlots(bot);
  const byName: Record<(typeof NEVER_DROPPED_SLOTS)[number], string | null> = {
    head: slots.head,
    torso: slots.torso,
    legs: slots.legs,
    feet: slots.feet,
    "off-hand": slots.offHand,
  };
  return NEVER_DROPPED_SLOTS.find((slot) => byName[slot] === itemName) ?? null;
}
