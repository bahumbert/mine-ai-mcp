/** The bot's carried bucket counts of one liquid, and the receipt's by-name form of them (`carried`). */
import type { Bot } from "mineflayer";
import { bucketItem, carriedCount } from "../../world/index.js";
import type { BucketLiquid } from "./contract.js";

/** How many empty buckets and full ones of one liquid the bot carries. */
export interface BucketCounts {
  readonly empty: number;
  readonly full: number;
}

export function bucketCounts(bot: Bot, liquid: BucketLiquid): BucketCounts {
  return { empty: carriedCount(bot, bucketItem(liquid, false)), full: carriedCount(bot, bucketItem(liquid, true)) };
}

/** The counts of the empty bucket and the liquid's full one, by item name (`bucketItem`), as the receipt names them. */
export function carriedByName(liquid: BucketLiquid, counts: BucketCounts): Record<string, number> {
  return { [bucketItem(liquid, false)]: counts.empty, [bucketItem(liquid, true)]: counts.full };
}
