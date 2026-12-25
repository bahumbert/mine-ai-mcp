// Which materials of its house a trade is worth it for: each material's way, the places it knows for it and the persona's
// pull, judged by `relations/trade-worth.ts`.
import type { ActivityFacts } from "../activities.ts";
import type { SmallHomeFacts } from "../caring-finders.ts";
import type { OpportunityFacts } from "../opportunities.ts";
import { carriedOf } from "../relations/items.ts";
import { placeKnown, tradeWorth, wayOf, type TradeWorthInput, type Way } from "../relations/trade-worth.ts";
import type { HouseNeed } from "../relations/trading.ts";
import type { BotSnapshot, ItemCount } from "../runtime-client.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { HOME_CHEST_REACH } from "./agent-memory.ts";
import { insideHome } from "./home-view.ts";
import type { OpportunitySource } from "./house-opportunities.ts";

/** The persona's pull and its last hour, as the activity draw weighs them. */
export type DrawPull = Pick<TradeWorthInput, "preferences" | "multipliers" | "chances0" | "spent">;

/**
 * The materials of its standing house a trade is judged for: the door or sign its small home lacks and does not carry,
 * else what swapping its temporary blocks back takes. With no house standing: none.
 */
export function houseMaterials(inventory: BotSnapshot["inventory"], smallHome: SmallHomeFacts | null, temporary: OpportunityFacts["temporaryHouse"]): readonly ItemCount[] {
  const lacked = [smallHome?.door, smallHome?.sign].flatMap((item) => (item ? [item] : []));
  if (lacked.length === 0) return temporary?.shortfall ?? [];
  return lacked.filter((item) => carriedOf(inventory, item) === 0).map((item) => ({ item, count: 1 }));
}

/**
 * The missing materials of its house (or the item a step is out to fetch) that trading is worth it for, in the order
 * given, each with the count to carry and why. One that cannot be judged is left out and logged: the asking goes on.
 */
export async function houseTradeNeeds(source: OpportunitySource, snapshot: BotSnapshot, missing: readonly ItemCount[], pull: DrawPull): Promise<HouseNeed[]> {
  if (missing.length === 0) return [];
  const chests = await homeChestItems(source, snapshot);
  const needs: HouseNeed[] = [];
  for (const { item, count } of missing) {
    try {
      const reason = await tradeReason(source, snapshot, item, chests, pull);
      if (reason !== null) needs.push({ item, count: carriedOf(snapshot.inventory, item) + count, reason });
    } catch (error) {
      source.log(`could not tell whether to trade for ${item}: ${String(error)}`);
    }
  }
  return needs;
}

async function tradeReason(source: OpportunitySource, snapshot: BotSnapshot, item: string, chests: ReadonlySet<string>, pull: DrawPull): Promise<string | null> {
  const way = await taggedWay(source, snapshot, item);
  // Signs' claims and protected areas are not looked at: a place known there only withholds "no place for it".
  const known = await placeKnown(item, way, {
    runtime: source.runtime, from: snapshot.position, chests,
    mobsInSight: new Set(snapshot.mobs.map((mob) => mob.name)),
    farms: await grownByOwnFarms(source, way.crops),
  });
  return tradeWorth({ way, known, ...pull });
}

/** The way of `item`, its blocks' tags read first so a gathered block's activity is the right one. */
async function taggedWay(source: OpportunitySource, snapshot: BotSnapshot, item: string): Promise<Way> {
  const facts: ActivityFacts = { tags: {}, hostile: new Set(snapshot.mobs.filter((mob) => mob.hostile).map((mob) => mob.name)), foods: source.facts.foods };
  const untagged = await wayOf(item, source.runtime, facts);
  return untagged.blocks.length === 0 ? untagged : wayOf(item, source.runtime, { ...facts, tags: await source.facts.tagsOf(untagged.blocks) });
}

/** The crops of `crops` one of its farms grows: a farm is planted with the item itself or with the seed the drop data names. */
async function grownByOwnFarms(source: OpportunitySource, crops: readonly string[]): Promise<ReadonlySet<string>> {
  const planted = new Set(source.memory.farms.map((farm) => farm.crop));
  if (planted.size === 0 || crops.length === 0) return new Set();
  const sources = await source.runtime.blockSources(crops);
  return new Set(crops.filter((crop) => planted.has(crop) || (sources[crop] ?? []).some((from) => from.seed !== undefined && planted.has(from.seed))));
}

/** The items the chests inside its home hold, where `get_items` would walk; none with no home in this dimension. */
async function homeChestItems(source: OpportunitySource, snapshot: BotSnapshot): Promise<ReadonlySet<string>> {
  const home = source.memory.home;
  if (home === null || !sameDimension(home.dimension, snapshot.dimension)) return new Set();
  try {
    const chests = await source.runtime.knownContainers(source.self, home.door, HOME_CHEST_REACH, home.dimension);
    return new Set(chests.filter((chest) => insideHome(home, chest)).flatMap((chest) => (chest.items ?? []).map((entry) => entry.item)));
  } catch (error) {
    source.log(`could not read the chests of your home: ${String(error)}`);
    return new Set();
  }
}
