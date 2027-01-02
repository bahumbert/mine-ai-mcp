// How an item is obtained, from the runtime's game data: crafted, smelted, grown, broken from a block or hunted.
import type { BotRuntime, CraftingNeeds, DropSource, MobSource, SmeltingRecipe } from "../runtime-client.ts";
import { carried, type Stacks } from "./stacks.ts";
import type { FailedGather, GatherResult } from "./gather-materials.ts";
import { describeSources } from "./hunt-drops.ts";

/** A drop this unlikely per break (apple from leaves, 0.5%) is rare: a fetch of it is bounded, and says the drop is rare. */
const RARE_DROP_CHANCE = 0.1;
/**
 * Blocks one fetch breaks for a rare drop without gaining it before it stops (live run 12, 2026-10-14: apples from
 * leaves took Sana 23 and 21 minutes, Mira 15). The brain decides what to do instead.
 */
export const RARE_DROP_BREAKS = 64;

/** How an item is obtained, learnt once per gathering from the runtime's game data. */
export interface Knowledge {
  /** Exhausted missing recipe ingredients, forgotten when this gathering ends; carried units remain usable. */
  readonly avoid: Set<string>;
  readonly craftable: Map<string, boolean>;
  readonly smelted: Map<string, readonly SmeltingRecipe[]>;
  /** Items one of each fuel smelts (filled by the first furnace lookup). */
  fuels: Readonly<Record<string, number>>;
  /** Per block, the tools without which it drops nothing, cheapest first (game data); null when a hand will do. */
  readonly harvest: Map<string, readonly string[] | null>;
  /** Per block, the tool class it is mined with (game data: `shovel` for dirt); null when no tool helps. */
  readonly toolClass: Map<string, string | null>;
  /** Route/admission seals override the target's own tool need for this gathering only. */
  readonly sealedBy: Map<string, { readonly toolClass: string; readonly tools: readonly string[]; retried: boolean }>;
  /**
   * Tool classes whose tool broke during this gathering (the runtime's structured `toolLost`), and no other of the class
   * is carried yet: a block of that class gets another before it is dug, though it drops by hand (run 13: a shovel).
   */
  readonly lost: Set<string>;
  /** Latest observed broken item per pending class; inherited objective losses have no invented item. */
  readonly lostItems: Map<string, string>;
  /** Per tool class, how many times its tool broke in this gathering (a class at `MAX_STEP_TOOL_LOSSES` ends the step). */
  readonly losses: Map<string, number>;
  /** Per tool class, the losses since the last gain: a block its loss came on was broken again (a class at `MAX_TOOL_LOSSES` ends the step). */
  readonly dryLosses: Map<string, number>;
  /** Per tool class, the blocks whose collect lost its tool in this gathering: a gain on one of them restarts the class's `dryLosses`. */
  readonly lostOn: Map<string, Set<string>>;
  /** Per gathered item, the block collect_block breaks for it (game data: cobblestone from stone); null when none drops it. */
  readonly source: Map<string, string | null>;
  /** Per item, the mob hunted for it (game data: white wool from sheep), passive ones first; null when none drops it. */
  readonly mob: Map<string, MobSource | null>;
  /** Source failures are returned again instead of submitting another hunt during this gathering. */
  readonly huntFailed: Map<string, GatherResult>;
  /** Furnace inputs whose source refused while some was carried: the rest of the gathering smelts only what is carried. */
  readonly inputRefused: Map<string, FailedGather>;
  /** Asked items whose source refused this gathering and that no furnace takes: no hunt is planned for them again here, so the round's smelts go on. */
  readonly refusedItems: Set<string>;
  /** Items that only come from crops someone grows (wheat): a farm, not gathering, gets them. */
  readonly cropOnly: Set<string>;
  /** Nearby woods, open logs first then other hits, nearest within each group; looked up once for any-wood recipes. */
  woods: readonly string[] | null;
  /** Per block>item fetched for a rare drop, the breaks so far without gaining that item. */
  readonly rare: Map<string, RareFetch>;
  /** The cells of the standing furnaces that refused a smelt or could not be reached: the rest of the gathering passes them over. */
  readonly refusedFurnaces: Set<string>;
  /** The cells of the placed crafting tables no walk reached: the rest of the gathering passes them over and makes a table to carry (plan 2026-12-22-live-run5-fixes Task T5). */
  readonly refusedTables: Set<string>;
  /** Why the last of them was not used, while something is left to smelt: a failed gathering names it. */
  furnaceRefusal?: string | undefined;
}

interface RareFetch {
  readonly block: string;
  readonly item: string;
  readonly chance: number;
  readonly blocks: readonly string[];
  /** Blocks broken for it since it was last gained. */
  broken: number;
  /** How many of the item were carried when `broken` started (-1: not looked yet). */
  had: number;
}

/** "rare (0.5% of breaks)": how a rare drop is told. */
export function rareNote(chance: number): string {
  return `rare (${Math.round(chance * 1000) / 10}% of breaks)`;
}

/**
 * Says so once a rare drop has cost {@link RARE_DROP_BREAKS} blocks without being gained; null while it is still worth
 * trying. A gain starts the count again.
 */
export function rareFruitless(knowledge: Knowledge, inventory: Stacks): string | null {
  for (const fetch of knowledge.rare.values()) {
    const now = carried(inventory, fetch.item);
    if (now > fetch.had && fetch.had >= 0) fetch.broken = 0;
    fetch.had = now;
    if (fetch.broken >= RARE_DROP_BREAKS) {
      return `broke ${fetch.broken} ${fetch.block} without gaining ${fetch.item}: it drops from ${fetch.blocks.join(", ")} but the drop is ${rareNote(fetch.chance)}, so this fetch stops here; decide whether more of it is worth the time, or do something else`;
    }
  }
  return null;
}

/**
 * Where a block-only item comes from, in words, for a refusal that sends the model to get_items: "apple drops from
 * oak_leaves, dark_oak_leaves, and the drop is rare (0.5% of breaks)"; null when no block drops it.
 */
export async function dropSourcesNote(runtime: BotRuntime, item: string): Promise<string | null> {
  const sources = ((await runtime.blockSources([item]).catch(() => ({})))[item] ?? []).filter((source) => !source.planted && source.block !== item);
  if (sources.length === 0) return null;
  const rare = sources[0]!.chance < RARE_DROP_CHANCE ? `, and the drop is ${rareNote(sources[0]!.chance)}` : "";
  return `${item} drops from ${sources.map((source) => source.block).join(", ")}${rare}`;
}

/** `lost`: the tool classes broken earlier in the objective, shared with the next gathering of it. */
export function newKnowledge(lost: Set<string> = new Set()): Knowledge {
  return { avoid: new Set(), craftable: new Map(), smelted: new Map(), fuels: {}, harvest: new Map(), toolClass: new Map(), sealedBy: new Map(), lost, lostItems: new Map(), losses: new Map(), dryLosses: new Map(), lostOn: new Map(), source: new Map(), mob: new Map(), huntFailed: new Map(), inputRefused: new Map(), refusedItems: new Set(), cropOnly: new Set(), woods: null, rare: new Map(), refusedFurnaces: new Set(), refusedTables: new Set() };
}

/** How a player gets an item, as `get_items` would: crafted, smelted, grown on a farm, broken from `block`, or hunted. */
type ObtainedBy =
  | { readonly way: "craft" | "smelt" | "farm" | "none" }
  | { readonly way: "gather"; readonly block: string }
  | { readonly way: "hunt"; readonly mob: string };

/** How `get_items` would get `item` (the runtime's game data: recipes, furnace recipes, loot tables). */
export async function obtainedBy(runtime: BotRuntime, item: string): Promise<ObtainedBy> {
  const knowledge = newKnowledge();
  const how = await howToGet(runtime, item, knowledge);
  if (how === null) return { way: "none" };
  if (how !== "gather") return { way: how };
  const from = await gatherFrom(runtime, item, knowledge);
  if (from !== null) return "mob" in from ? { way: "hunt", mob: from.mob } : { way: "gather", block: from.block };
  return { way: knowledge.cropOnly.has(item) ? "farm" : "none" };
}

/** How a food is got from nothing: fetched, farmed from a crop someone plants, found only rarely, or not got at all. */
export type FoodWay =
  | { readonly way: "fetch" }
  | { readonly way: "farm"; readonly crop: string; readonly seed: string; readonly seedFetch: boolean; readonly via?: string }
  | { readonly way: "rare" }
  | { readonly way: "none" };

type FarmWay = Extract<FoodWay, { readonly way: "farm" }>;

/** Craft and smelt levels `foodWay` follows before it gives up: an item one level deeper is `none`. */
export const FOOD_WAY_DEPTH = 3;

/** How `item` is got from nothing, from the game data alone: `fetch` (a wild block or a mob), `farm` (a crop someone plants) or `rare`. */
export async function foodWay(runtime: BotRuntime, item: string): Promise<FoodWay> {
  return foodWayAt(runtime, item, FOOD_WAY_DEPTH, new Set());
}

/**
 * `foodWay` of one item, with the `onPath` items above it (met again on the path: `none`) and `levels` craft or smelt levels
 * left. A craft or an own-block item reads the planner twice (`obtainedBy` keeps no answer), once for each of its two checks.
 */
async function foodWayAt(runtime: BotRuntime, item: string, levels: number, onPath: ReadonlySet<string>): Promise<FoodWay> {
  if (onPath.has(item)) return { way: "none" };
  const path = new Set([...onPath, item]);
  // `obtainedBy`'s hunt reads drop a failed mob read (`huntSources`): this read is the one that lets a throw reach the caller.
  await runtime.mobSources([item]);
  const how = await obtainedBy(runtime, item);
  switch (how.way) {
    case "none":
      return { way: "none" };
    case "hunt":
      return { way: "fetch" };
    case "farm":
      return farmWay(runtime, item, path);
    case "gather":
      // An item its own block drops is made by its recipe when it has one (a hay bale); any other block fetches it.
      return how.block === item ? ownBlockWay(runtime, item, levels, path) : fetchOrRare(runtime, item);
    case "craft":
      // No level left is none, so the planner is not read for it.
      if (levels === 0) return { way: "none" };
      return craftWay(runtime, item, await runtime.craftingNeeds([{ item, count: 1 }]), levels, path);
    case "smelt": {
      if (levels === 0) return { way: "none" };
      // The same furnace recipes `howToGet` reads (`smeltRecipesOf`).
      const recipes = smeltRecipesOf((await runtime.smeltingRecipes([item])).recipes, item);
      const inputs = [...new Set(recipes.flatMap((recipe) => recipe.inputs))];
      return combine(item, await foodWaysOf(runtime, inputs, levels - 1, path), true);
    }
  }
}

/** The ways of several items on one path, in order. */
async function foodWaysOf(runtime: BotRuntime, items: readonly string[], levels: number, path: ReadonlySet<string>): Promise<FoodWay[]> {
  const ways: FoodWay[] = [];
  for (const item of items) ways.push(await foodWayAt(runtime, item, levels, path));
  return ways;
}

/** A crop someone plants: the seed it is planted from (its own when it is its own seed), and whether that seed is fetched. */
async function farmWay(runtime: BotRuntime, item: string, path: ReadonlySet<string>): Promise<FoodWay> {
  const sources = (await runtime.blockSources([item]))[item] ?? [];
  const seed = sources.find((source) => source.planted && source.seed !== undefined)?.seed ?? item;
  const seedFetch = seed !== item && (await foodWayAt(runtime, seed, FOOD_WAY_DEPTH, path)).way === "fetch";
  return { way: "farm", crop: item, seed, seedFetch };
}

/** A wild block gives it: `rare` when the likeliest wild block drops it below `RARE_DROP_CHANCE`, else `fetch`. */
async function fetchOrRare(runtime: BotRuntime, item: string): Promise<FoodWay> {
  const chances = ((await runtime.blockSources([item]))[item] ?? []).filter((source) => !source.planted).map((source) => source.chance);
  return chances.length > 0 && Math.max(...chances) < RARE_DROP_CHANCE ? { way: "rare" } : { way: "fetch" };
}

/** An item its own block drops: the recipe decides when the planner names ingredients for it, else a wild block fetches it. */
async function ownBlockWay(runtime: BotRuntime, item: string, levels: number, path: ReadonlySet<string>): Promise<FoodWay> {
  const needs = await runtime.craftingNeeds([{ item, count: 1 }]);
  if (needs.ingredients === undefined || needs.ingredients.length === 0) return fetchOrRare(runtime, item);
  return recipeWay(runtime, item, needs, levels, path);
}

/**
 * The way of a crafted item. A crop someone plants (wheat) whose recipe way is `none` is not stuck there: the item's loop
 * back to the crop is no way out. A planner ready from what is carried (a hay bale in hand) crafts it at once: fetched.
 * Otherwise a block to gather among its missing leaves (the seen hay bale) fetches it, and any other missing leaf is the
 * farm (s5 S1).
 */
async function craftWay(runtime: BotRuntime, item: string, needs: CraftingNeeds, levels: number, path: ReadonlySet<string>): Promise<FoodWay> {
  const way = await recipeWay(runtime, item, needs, levels, path);
  if (way.way !== "none" || !onlyPlanted((await runtime.blockSources([item]))[item] ?? [])) return way;
  if (needs.status === "ready") return { way: "fetch" };
  for (const missing of needs.missing) {
    if (await isGatheredBlock(runtime, missing.item)) return { way: "fetch" };
  }
  return farmWay(runtime, item, path);
}

/** Whether only planted crops give an item: at least one source, and none of them a wild block (the loot tables, as `sourceBlock` reads them). */
export function onlyPlanted(sources: readonly DropSource[]): boolean {
  return sources.length > 0 && sources.every((source) => source.planted);
}

/**
 * The furnace recipes of `item` that `howToGet` and the walks read. Ore blocks only cook into what mining them drops (coal,
 * diamond…): a player mines those, it smelts raw iron, so a recipe whose inputs are all ore is no way to get the item.
 */
export function smeltRecipesOf(recipes: Readonly<Record<string, readonly SmeltingRecipe[]>>, item: string): readonly SmeltingRecipe[] {
  return (recipes[item] ?? []).filter((recipe) => recipe.inputs.some((input) => !isOre(input)));
}

/** Whether a wild block gives `item` (a bale drops itself, a fern drops a seed): the loot tables. */
export async function isGatheredBlock(runtime: BotRuntime, item: string): Promise<boolean> {
  return ((await runtime.blockSources([item]))[item] ?? []).some((source) => !source.planted);
}

/** The way of an item its recipe makes, from the way of each of the recipe's leaves (one level of `levels` spent). */
async function recipeWay(runtime: BotRuntime, item: string, needs: CraftingNeeds, levels: number, path: ReadonlySet<string>): Promise<FoodWay> {
  if (levels === 0) return { way: "none" };
  return combine(item, await foodWaysOf(runtime, recipeLeaves(needs), levels - 1, path), false);
}

/**
 * The items a recipe takes that no edge of the recipe makes: its `recipes` edges, else the planner's `ingredients`, else
 * what it is missing.
 */
export function recipeLeaves(needs: CraftingNeeds): string[] {
  const edges = needs.recipes ?? [];
  if (edges.length > 0) {
    const made = new Set(edges.map((edge) => edge.result));
    return [...new Set(edges.flatMap((edge) => edge.ingredients.map((ingredient) => ingredient.item)).filter((name) => !made.has(name)))];
  }
  return [...new Set(needs.ingredients?.length ? needs.ingredients : needs.missing.map((missing) => missing.item))];
}

/**
 * The way of a made item from the ways of its parts: `fetch` when all of them are fetched (any one, for a smelt), else
 * farmed through the first farm part; none without parts or with neither.
 */
function combine(item: string, ways: readonly FoodWay[], anyFetch: boolean): FoodWay {
  if (ways.length === 0) return { way: "none" };
  const fetched = anyFetch ? ways.some((way) => way.way === "fetch") : ways.every((way) => way.way === "fetch");
  if (fetched) return { way: "fetch" };
  const farm = ways.find((way): way is FarmWay => way.way === "farm");
  return farm === undefined ? { way: "none" } : { ...farm, via: item };
}

/** Woods loaded around her, looked at for the nearest logs of any kind. */
const WOOD_SCAN = 48;

/**
 * Loaded logs, open hits first then other hits, nearest within each group, once per gathering for wooden crafts.
 * Carrying no wood, the crafting planner otherwise named the first wood in registry order (live 2026-10-03: Vex walked
 * 900 blocks, across an ocean, for pale oak, with oak and birch all around).
 */
export async function nearbyWoods(runtime: BotRuntime, knowledge: Knowledge): Promise<readonly string[]> {
  if (knowledge.woods === null) {
    const found = await runtime.findBlocks("logs", WOOD_SCAN);
    knowledge.woods = [...new Set([...found.filter((block) => block.situation === undefined), ...found].map((block) => block.name))];
  }
  return knowledge.woods;
}

/** How `item` is obtained: crafted, smelted (with its recipes), or gathered as it is; null when it is no item. */
export async function howToGet(runtime: BotRuntime, item: string, knowledge: Knowledge): Promise<"craft" | "smelt" | "gather" | null> {
  let craftable = knowledge.craftable.get(item);
  if (craftable === undefined) {
    const needs = await runtime.craftingNeeds([{ item, count: 1 }]);
    if (needs.status === "unknown") return null;
    // A recipe the planner cannot turn into a plan is no way to get it: coal and iron ingots only craft back out of
    // their own storage blocks (live 2026-10-02: "cannot work out how to craft 1 coal").
    craftable = needs.status === "ready" || needs.status === "missing_materials";
    knowledge.craftable.set(item, craftable);
  }
  // What an animal gives for sure is taken from it, as a player would, not crafted the long way (live 2026-10-04: a
  // bed's wool planned from string, 4 string a wool; a fight or a rare drop is no such source: arrows are crafted).
  if (craftable) return (await huntedFrom(runtime, item, knowledge))?.hostile === false ? "gather" : "craft";
  let recipes = knowledge.smelted.get(item);
  if (recipes === undefined) {
    const smelting = await runtime.smeltingRecipes([item]);
    recipes = smeltRecipesOf(smelting.recipes, item);
    if (Object.keys(smelting.fuels).length > 0) knowledge.fuels = smelting.fuels;
    knowledge.smelted.set(item, recipes);
  }
  return recipes.length > 0 ? "smelt" : "gather";
}

/** What the brain adds to a farm animal's answer ("alive: lead_animals ..."): the pen that leads it in (`pen do:"bring"`). */
const PEN_BRING = `; with your pen, pen do:"bring" leads them in`;

/**
 * Why `item` is no item id, in the runtime's words: they name the registry ids close to it ("sticks": stick). A farm
 * animal the runtime says is alive with lead_animals also gets the pen's bring, before the answer's closing period.
 */
export async function unknownItem(runtime: BotRuntime, item: string): Promise<string> {
  const answer = (await runtime.craftingNeeds([{ item, count: 1 }])).error ?? `${item} is not a Minecraft item id`;
  if (!answer.includes(`${item} is a mob, not an item: alive: lead_animals`)) return answer;
  const period = answer.endsWith(".") ? "." : "";
  return `${period === "" ? answer : answer.slice(0, -1)}${PEN_BRING}${period}`;
}

/** How many kills the asked count takes, in words, for a drop a kill may not give; "" for a sure drop. */
export function killsWords(count: number, chance: number): string {
  if (chance >= 1) return "";
  const kills = Math.max(1, Math.round(count / chance));
  return `, about ${kills} ${kills === 1 ? "kill" : "kills"} for ${count}`;
}

/**
 * Where the first one of a crop that is its own seed (carrot, potato) comes from, in the game's data: no wild block
 * drops it, a farm plants the ones carried, so a mob's drop or a find starts the farm. Null for any other item (a
 * crop with a seed of its own, or a wild source, is fetched or farmed as usual). `count`: how many were asked for.
 */
export async function firstOfOwnSeed(runtime: BotRuntime, item: string, count = 1): Promise<string | null> {
  const sources = (await runtime.blockSources([item]).catch(() => ({})))[item] ?? [];
  if (sources.some((source) => !source.planted) || !sources.some((source) => source.planted && source.seed === item)) return null;
  const mobs = ((await runtime.mobSources([item]).catch(() => ({})))[item] ?? []).slice().sort((a, b) => Number(a.hostile) - Number(b.hostile) || b.chance - a.chance);
  const first = mobs[0];
  const from = first === undefined
    ? "no mob drops it"
    : `a ${first.mob} drops it ${(first.chance * 100).toFixed(1)}% of the time${killsWords(count, first.chance)} (hunt ${first.mob} for ${item}${mobs.length > 1 ? `; others: ${mobs.slice(1).map((mob) => mob.mob).join(", ")}` : ""})`;
  return `${item} is its own seed, so no block gives it and a farm plants the ones you carry (one per cell): a first one comes from ${from}, or a chest, a village or another player; with one in hand, farm ${item}`;
}

/** Why `item` comes from no block to gather and no mob to hunt, and what gets it; `count`: how many were asked for. */
export async function notDropped(runtime: BotRuntime, item: string, knowledge: Knowledge, count = 1): Promise<string> {
  const failed = knowledge.huntFailed.get(item);
  if (failed?.status === "failed") return failed.detail;
  // A farm's crops are someone's work, and routes never break them: gathering would only fail at them.
  if (knowledge.cropOnly.has(item)) {
    const first = await firstOfOwnSeed(runtime, item, count);
    if (first !== null) return `${item} grows as a crop: ${first}`;
    // A crop with a seed of its own is planted from it: the farm step takes the seed, never a fetch of the crop (live 2026-12-20: Ayla's wheat farm read as "get wheat").
    const seed = ((await runtime.blockSources([item]).catch(() => ({})))[item] ?? []).find((source) => source.planted && source.seed !== undefined && source.seed !== item)?.seed;
    if (seed === undefined) return `${item} grows as a crop: farm it (harvest a farm of yours, or make one), then use it`;
    return `${item} grows as a crop planted from ${seed}: get_items never gathers it; a farm of it is made with the farm step ("crop":"${seed}"), which needs ${seed}, none of ${item}; or harvest a farm of yours, then use it`;
  }
  // A block that drops something else is asked for by its drop (live 2026-10-07: Vex asked for iron_ore, which drops
  // raw_iron without silk touch).
  const known: Readonly<Record<string, readonly string[]>> = await runtime.blockDrops([item]).catch(() => ({}));
  const drops = (known[item] ?? []).filter((drop) => drop !== item);
  if (drops.length > 0) return `${item} is never got as itself: broken, it drops ${drops.join(", ")}; get_items ${drops[0]}`;
  const sources = await huntSources(runtime, item);
  if (sources.length > 0) {
    const hostile = sources.find((source) => source.hostile);
    if (hostile !== undefined && sources.every((source) => source.hostile) && (await runtime.status()).difficulty === "peaceful") {
      return `no ${hostile.mob} spawns on this peaceful server: ${item} cannot be hunted here`;
    }
    return `no mob to hunt here for ${item}: ${describeSources(sources, "")}`;
  }
  return `no block or mob drops ${item}, and it is not crafted or smelted`;
}

/**
 * `item` is crafted from a crop (its planner names an ingredient that `obtainedBy` says a farm gives): the refusal says so,
 * in the crop's own words (`notDropped`); null when no ingredient is a crop. Its one write is `knowledge.cropOnly`, which
 * the refusal reads; both callers pass a throwaway `newKnowledge()`, so that mark never outlives the refusal.
 */
export async function craftedFromCrop(runtime: BotRuntime, item: string, knowledge: Knowledge): Promise<string | null> {
  const needs = await runtime.craftingNeeds([{ item, count: 1 }]);
  for (const ingredient of needs.ingredients ?? []) {
    if ((await obtainedBy(runtime, ingredient)).way !== "farm") continue;
    // The mark `gatherFrom` leaves for a crop only (`notDropped` reads it): set here too, as `obtainedBy` keeps its own.
    knowledge.cropOnly.add(ingredient);
    return `${item} is crafted from ${ingredient}: ${await notDropped(runtime, ingredient, knowledge)}`;
  }
  return null;
}

/** A drop this likely, or more, makes a mob a source to hunt (cod drop bone meal 5% of the time: no source). */
export const HUNT_CHANCE = 0.5;

/** The mobs worth hunting for `item`, in the runtime's preference order (loaded, spawns here, chance, name). */
export async function huntSources(runtime: BotRuntime, item: string): Promise<readonly MobSource[]> {
  return ((await runtime.mobSources([item]).catch(() => ({})))[item] ?? []).filter((source) => source.chance >= HUNT_CHANCE);
}

/** Whether the bot can fight a source: no species estimate (offered), or a priced margin that reaches the fight margin; an unpriced margin is not offered. */
export function canFight(source: { readonly fight?: MobSource["fight"] }): boolean {
  return source.fight === undefined || (source.fight.margin !== null && source.fight.margin >= source.fight.fightMargin);
}

/** The first local non-hostile source the bot can fight; only successful hunts enter the cache. */
async function huntedFrom(runtime: BotRuntime, item: string, knowledge: Knowledge): Promise<MobSource | null> {
  const known = knowledge.mob.get(item);
  if (known !== undefined) return known;
  const sources = await huntSources(runtime, item);
  return sources.find((source) => !source.hostile && ((source.loaded ?? 0) > 0 || (source.biomes?.length ?? 0) > 0) && canFight(source)) ?? null;
}

/**
 * Where `item` is gathered: the block to break for it, else the mob to hunt; a block that only drops itself (a wool block
 * someone placed) comes after a mob that drops it. Null when neither.
 */
export async function gatherFrom(runtime: BotRuntime, item: string, knowledge: Knowledge): Promise<{ readonly block: string } | { readonly mob: string } | null> {
  const block = await sourceBlock(runtime, item, knowledge);
  const mob = await huntedFrom(runtime, item, knowledge);
  if (block !== null && (block !== item || mob === null)) return { block };
  if (mob !== null) {
    // Not a crop after all: an animal gives it.
    knowledge.cropOnly.delete(item);
    return { mob: mob.mob };
  }
  return null;
}

/**
 * The block to break for `item`, from the game's loot tables (`view_block_drops`): a wild block before a crop someone
 * planted (grass, not a farm's wheat, for seeds), the likeliest drop first, and among equally likely ones the nearest
 * loaded (fern beside her rather than grass far off); null when no block drops it.
 */
async function sourceBlock(runtime: BotRuntime, item: string, knowledge: Knowledge): Promise<string | null> {
  const known = knowledge.source.get(item);
  if (known !== undefined) return known;
  const sources = (await runtime.blockSources([item]))[item] ?? [];
  const wild = sources.filter((source) => !source.planted);
  if (onlyPlanted(sources)) {
    knowledge.cropOnly.add(item);
    knowledge.source.set(item, null);
    return null;
  }
  const pool = wild;
  const tied = pool.filter((source) => source.chance === pool[0]?.chance).map((source) => source.block);
  let block = tied[0] ?? null;
  if (tied.length > 1) {
    const at = (await runtime.status()).position;
    let nearest = Number.POSITIVE_INFINITY;
    for (const candidate of tied) {
      const entries = await runtime.findBlocks(candidate, 8);
      const found = entries.find((entry) => entry.situation === undefined) ?? entries[0];
      const distance = found === undefined ? Number.POSITIVE_INFINITY : Math.hypot(found.x - at.x, found.y - at.y, found.z - at.z);
      if (distance < nearest) [nearest, block] = [distance, candidate];
    }
  }
  knowledge.source.set(item, block);
  const chosen = pool.find((source) => source.block === block);
  if (block !== null && block !== item && chosen !== undefined && chosen.chance < RARE_DROP_CHANCE) {
    // `had` starts at what she carries now, so the first check already sees a gain.
    const had = carried((await runtime.status()).inventory, item);
    knowledge.rare.set(`${block}>${item}`, { block, item, chance: chosen.chance, blocks: pool.filter((source) => source.chance === chosen.chance).map((source) => source.block), broken: 0, had });
  }
  return block;
}

/** An ore block: it drops its own item (raw iron, coal…), it is smelted whole only when silk-touched. */
export function isOre(item: string): boolean {
  return item.endsWith("_ore");
}
