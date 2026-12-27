// What a deposit moved out of the bag, counted from the bot's own side: the one count a deposit's clicks, result and grant use.
import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import type { Entity } from "prismarine-entity";

/** A count in progress, from when it was made; dispose to stop listening. */
export interface PutTally extends Disposable {
  /** How many of each key left the bag since the tally began. */
  moved(): ReadonlyMap<string, number>;
}

/**
 * Count what left the bag: the drop in what `carried` reads, plus what the bot picked up off the floor meanwhile (a
 * pick-up hides that much of the drop). Only the bot's own side is read: another player's take or add changes the chest,
 * never this count. A pick-up that fits in part sends no `collect` (contract check `item-pickup-after-delay`), and an
 * arrow has no dropped item: neither is seen here, so a deposit also counts what reaches the chest (`variant-transfer.ts`).
 */
export function tallyPuts(bot: Bot, keys: readonly string[], keyOf: (item: Item) => string, carried: (key: string) => number): PutTally {
  const before = new Map(keys.map((key) => [key, carried(key)]));
  const picked = new Map<string, number>();
  const onCollect = (collector: Entity, collected: Entity): void => {
    const item = collector.id === bot.entity.id ? collected.getDroppedItem() : null;
    if (item) picked.set(keyOf(item), (picked.get(keyOf(item)) ?? 0) + item.count);
  };
  bot.on("playerCollect", onCollect);
  return {
    moved: () => new Map(keys.map((key) => [key, Math.max(0, before.get(key)! - carried(key) + (picked.get(key) ?? 0))])),
    [Symbol.dispose]: () => void bot.off("playerCollect", onCollect),
  };
}
