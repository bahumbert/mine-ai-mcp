/** What the bot picked up on this connection: the `collect` packets whose collector is the bot, summed per item name. */
import { randomUUID } from "node:crypto";
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";

export interface PickedUp {
  /** A new id for each login: totals of one connection never add to another's. */
  session: string;
  /** False for good once a pickup's name was never read, or the bag had no empty slot: the items then undercount. */
  complete: boolean;
  /** Items the bot collected, by name, in this session. */
  items: Record<string, number>;
}

interface CollectPacket {
  collectedEntityId: number;
  collectorEntityId: number;
  pickupItemCount: number;
}

type PickupTotals = ReturnType<typeof attachPickupTotals>;
const observers = new WeakMap<Bot, PickupTotals>();

/**
 * Count the bot's pickups. Mineflayer's own `collect` handler (`entities.js:159-170`) lowers the stack, and empties it
 * when a whole stack is taken, before any later listener runs. So the name is kept from the item's `itemDrop` (the
 * metadata that announces it) and dropped when the entity is gone; a pickup without a name read makes the totals incomplete.
 */
export function attachPickupTotals(bot: Bot) {
  const names = new Map<number, string>();
  let session = randomUUID();
  let complete = true;
  let items: Record<string, number> = {};

  // A bag with no empty main or hotbar slot takes nothing, and sends no collect for a partial pickup there.
  const checkBag = () => {
    if (bot.inventory.emptySlotCount() === 0) complete = false;
  };
  const onItemDrop = (entity: Entity) => {
    const name = entity.getDroppedItem()?.name;
    if (name !== undefined) names.set(entity.id, name);
  };
  const onGone = (entity: Entity) => {
    names.delete(entity.id);
  };
  const onCollect = (packet: CollectPacket) => {
    if (packet.collectorEntityId !== bot.entity?.id) return;
    if (!Number.isInteger(packet.pickupItemCount) || packet.pickupItemCount <= 0) return;
    // An experience orb is collected the same way but adds no item, so its missing name is no undercount.
    if (bot.entities[packet.collectedEntityId]?.name === "experience_orb") return;
    const name = names.get(packet.collectedEntityId);
    if (name === undefined) {
      complete = false;
      return;
    }
    items[name] = (items[name] ?? 0) + packet.pickupItemCount;
  };
  const startSession = () => {
    session = randomUUID();
    complete = true;
    items = {};
    names.clear(); // a login replaces bot.entities, so the old entity ids name nothing now
    checkBag();
  };

  bot.on("itemDrop", onItemDrop);
  bot.on("entityGone", onGone);
  bot.on("login", startSession);
  bot.inventory.on("updateSlot", checkBag);
  bot._client.on("collect", onCollect);
  // Items the server announced before this observer attached: their names are still readable from the entity.
  for (const entity of Object.values(bot.entities)) onItemDrop(entity);
  checkBag();

  const observer = {
    /** The totals as they stand, copied. */
    read(): PickedUp {
      return { session, complete, items: { ...items } };
    },
    dispose() {
      bot.off("itemDrop", onItemDrop);
      bot.off("entityGone", onGone);
      bot.off("login", startSession);
      bot.inventory.off("updateSlot", checkBag);
      bot._client.off("collect", onCollect);
      if (observers.get(bot) === observer) observers.delete(bot);
    },
  };
  observers.set(bot, observer);
  return observer;
}

/** Read the runtime-owned pickup observer, when this bot has one. */
export function pickupTotalsOf(bot: Bot): PickupTotals | undefined {
  return observers.get(bot);
}
