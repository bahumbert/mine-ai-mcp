// When trading is worth it for an item (spec 2026-12-24-wild-trade F6): the item's way down to what is gathered, hunted or
// farmed, the places known for it, and the persona's own pull. Pure apart from the runtime reads of `wayOf` and `placeKnown`.
import type { FeelingMultipliers } from "../activity-draw.ts";
import { feelingOf } from "../activity-draw.ts";
import { type Activity, type ActivityFacts, describeActivity, gatheringActivity } from "../activities.ts";
import { knownPlaces } from "../gathering/fetch-farther.ts";
import { FOOD_WAY_DEPTH, huntSources, isGatheredBlock, obtainedBy, onlyPlanted, recipeLeaves, smeltRecipesOf } from "../gathering/how-to-get.ts";
import type { BotRuntime, FoundBlock, MobSource, Position } from "../runtime-client.ts";
import type { Preferences } from "../persona.ts";

/**
 * What an item is got from, under its recipes and smelting, whatever is carried: the activities of its gathering, hunting
 * and farming, and the blocks, mobs and crops they go to.
 */
export interface Way {
  readonly activities: readonly Activity[];
  readonly blocks: readonly string[];
  readonly mobs: readonly string[];
  readonly crops: readonly string[];
}

const EMPTY_WAY: Way = { activities: [], blocks: [], mobs: [], crops: [] };

/** What a way reads of the game: the tags of its blocks. */
export type WayFacts = Pick<ActivityFacts, "tags">;

/**
 * The way of `item`: the walk `foodWay` makes (`how-to-get.ts`: `obtainedBy`, recipe leaves, smelt inputs, `FOOD_WAY_DEPTH`)
 * down to what is gathered, hunted or farmed. A failed read gives the empty way.
 */
export async function wayOf(item: string, runtime: BotRuntime, facts: WayFacts, levels: number = FOOD_WAY_DEPTH): Promise<Way> {
  try {
    return await walk(item, runtime, facts, levels, new Set());
  } catch {
    return EMPTY_WAY;
  }
}

/** The way of `item` with the `onPath` items above it (met again on the path: nothing) and `levels` craft or smelt levels left. */
async function walk(item: string, runtime: BotRuntime, facts: WayFacts, levels: number, onPath: ReadonlySet<string>): Promise<Way> {
  if (onPath.has(item)) return EMPTY_WAY;
  const path = new Set([...onPath, item]);
  // `obtainedBy`'s hunt reads drop a failed mob read (`huntSources`): this read lets a throw reach `wayOf`, as in `foodWay`.
  await runtime.mobSources([item]);
  const how = await obtainedBy(runtime, item);
  switch (how.way) {
    case "none": {
      // A hostile mob's drop is no hunt `obtainedBy` answers (`huntedFrom` skips hostile mobs): it is fought for.
      const sources = await huntSources(runtime, item);
      return sources.length === 0 ? EMPTY_WAY : mobsWay(sources);
    }
    case "hunt":
      // `huntedFrom` answers a passive mob only.
      return mobsWay([{ mob: how.mob, hostile: false }]);
    case "farm":
      return { ...EMPTY_WAY, activities: ["farming"], crops: [item] };
    case "gather": {
      // An item its own block drops is made by its recipe when the planner names ingredients for it (a hay bale).
      if (how.block === item && levels > 0) {
        const needs = await runtime.craftingNeeds([{ item, count: 1 }]);
        if (needs.ingredients !== undefined && needs.ingredients.length > 0) return unionOf(await walkEach(recipeLeaves(needs), runtime, facts, levels - 1, path));
      }
      return { ...EMPTY_WAY, activities: [gatheringActivity(how.block, facts)], blocks: [how.block] };
    }
    case "craft": {
      if (levels === 0) return EMPTY_WAY;
      const leaves = recipeLeaves(await runtime.craftingNeeds([{ item, count: 1 }]));
      const made = unionOf(await walkEach(leaves, runtime, facts, levels - 1, path));
      if (made.activities.length > 0 || !(await onlyPlantedOf(runtime, item))) return made;
      // A crop only planted (wheat) whose recipe's way is empty is farmed; a wild block among its leaves (a seen hay bale) is where it is found.
      return { ...EMPTY_WAY, activities: ["farming"], blocks: await gatheredAmong(runtime, leaves), crops: [item] };
    }
    case "smelt": {
      if (levels === 0) return EMPTY_WAY;
      // The furnace recipes `howToGet` reads: a recipe whose inputs are all ore is no way to get the item.
      const recipes = smeltRecipesOf((await runtime.smeltingRecipes([item])).recipes, item);
      return unionOf(await walkEach([...new Set(recipes.flatMap((recipe) => recipe.inputs))], runtime, facts, levels - 1, path));
    }
  }
}

async function walkEach(items: readonly string[], runtime: BotRuntime, facts: WayFacts, levels: number, path: ReadonlySet<string>): Promise<Way[]> {
  const ways: Way[] = [];
  for (const item of items) ways.push(await walk(item, runtime, facts, levels, path));
  return ways;
}

/** The way of the mobs `mobs` names: a hostile one is fought (`mob_combat`), a passive one hunted. */
function mobsWay(mobs: readonly Pick<MobSource, "mob" | "hostile">[]): Way {
  const activityOf = (source: Pick<MobSource, "hostile">): Activity => (source.hostile ? "mob_combat" : "hunting");
  return { ...EMPTY_WAY, activities: [...new Set(mobs.map(activityOf))], mobs: [...new Set(mobs.map((source) => source.mob))] };
}

/** Whether only planted crops give `item` (`how-to-get.ts` `onlyPlanted` over the loot tables). */
async function onlyPlantedOf(runtime: BotRuntime, item: string): Promise<boolean> {
  return onlyPlanted((await runtime.blockSources([item]))[item] ?? []);
}

/** The items of `items` that a wild block drops (a bale drops itself), in order (`how-to-get.ts` `isGatheredBlock`). */
async function gatheredAmong(runtime: BotRuntime, items: readonly string[]): Promise<string[]> {
  const gathered: string[] = [];
  for (const item of items) {
    if (await isGatheredBlock(runtime, item)) gathered.push(item);
  }
  return gathered;
}

function unionOf(ways: readonly Way[]): Way {
  return {
    activities: [...new Set(ways.flatMap((way) => way.activities))],
    blocks: [...new Set(ways.flatMap((way) => way.blocks))],
    mobs: [...new Set(ways.flatMap((way) => way.mobs))],
    crops: [...new Set(ways.flatMap((way) => way.crops))],
  };
}

/** What a bot can see of the places for an item: mobs in view, its own farms' crops, the items its home chests hold. */
export interface PlaceSight {
  readonly runtime: BotRuntime;
  readonly from: Position;
  readonly mobsInSight: ReadonlySet<string>;
  /** Crops one of the bot's own farms grows. */
  readonly farms: ReadonlySet<string>;
  /** Items a home chest holds: `get_items` walks there. */
  readonly chests: ReadonlySet<string>;
}

/**
 * Whether a place is known for `item` through its way: a home chest holds it, a source mob is in view, an own farm grows
 * the crop, or a source block is loaded or on the explored map (where `get_items` would walk). A failed read is not known.
 */
export async function placeKnown(item: string, way: Way, sight: PlaceSight): Promise<boolean> {
  if (sight.chests.has(item)) return true;
  if (way.mobs.some((mob) => sight.mobsInSight.has(mob))) return true;
  if (way.crops.some((crop) => sight.farms.has(crop))) return true;
  for (const block of way.blocks) {
    if (await blockKnown(block, sight)) return true;
  }
  return false;
}

async function blockKnown(block: string, sight: PlaceSight): Promise<boolean> {
  const loaded: readonly FoundBlock[] = await sight.runtime.findBlocks(block, 1).catch((): readonly FoundBlock[] => []);
  if (loaded.length > 0) return true;
  return (await knownPlaces(sight.runtime, block, sight.from).catch(() => [])).length > 0;
}

export interface TradeWorthInput {
  readonly way: Way;
  /** `placeKnown` of the item. */
  readonly known: boolean;
  readonly preferences: Preferences | undefined;
  readonly multipliers: FeelingMultipliers;
  /** Per activity, its chance without recency (`activityChances` with `minutesFor` at 0), spec F6. */
  readonly chances0: Partial<Record<Activity, number>>;
  /** Per activity, the minutes spent on it in the last hour. */
  readonly spent: Partial<Record<Activity, number>>;
}

/**
 * The reason trading is worth it for an item, or null. Null for an empty way, and when trading pulls less than the way's
 * weakest activity. Otherwise the first of: a hated or disliked activity of the way (hate first), an activity that has had
 * its share of the hour (minutes at or above 60 times its chance), no known place for the item.
 */
export function tradeWorth(input: TradeWorthInput): string | null {
  const { way, preferences, multipliers } = input;
  if (way.activities.length === 0) return null;
  const pull = (activity: Activity) => multipliers[feelingOf(activity, preferences)];
  if (pull("trading") < Math.min(...way.activities.map(pull))) return null;
  const hated = way.activities.find((activity) => feelingOf(activity, preferences) === "hates");
  if (hated !== undefined) return `you hate ${describeActivity(hated)}`;
  const disliked = way.activities.find((activity) => feelingOf(activity, preferences) === "dislikes");
  if (disliked !== undefined) return `you dislike ${describeActivity(disliked)}`;
  const shared = way.activities.find((activity) => {
    const chance = input.chances0[activity];
    return chance !== undefined && chance > 0 && (input.spent[activity] ?? 0) >= 60 * chance;
  });
  if (shared !== undefined) return `you have had your share of ${describeActivity(shared)} this hour`;
  if (!input.known) return "you know no place for it";
  return null;
}
