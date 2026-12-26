import type { Bot } from "mineflayer";
import minecraftData from "minecraft-data";
import type { SqlBotData } from "../../bot-data/index.js";
import { foodsOfAnimal, tagsOfItemFor, temptsOfAnimal } from "../../world/animal-food.js";
import { blockDropsData, sourcesOf } from "../../world/block-drops.js";
import { biomeDimension, hasSpawnData, spawnBiomesIn, spawnDimensionsOf, spawnsIn } from "../../world/mob-spawns.js";
import { livingWaysOf } from "../../world/protected-animals.js";
import { assessSpecies } from "../../survival/control/combat/observation.js";
import { isHostileSpecies } from "../../survival/perception/combat/threats.js";
import { dropsOfMob, rankedMobSources, unknownItemAnswer, type RankedMobSource } from "../../world/mob-drops.js";
import { describePlaces, mobSightingsOf } from "../../world/mob-sightings.js";
import { exploredLead } from "../../world/sighting-words.js";
import { similarNames } from "../../world/similar-names.js";
import { listBiomes } from "../../world/spawn-biome-words.js";
import { speciesFight } from "../hunt-mob/margin-gate.js";
import { loadedQuarryCount } from "../../world/protected-animals.js";
import { type ActionContext } from "../action.js";
import { defineSqlAction, sqlActionSource, type SqlAction } from "../sql-action.js";
import { exploredBiomeQuery, nearestExploredBiome } from "./explored-biome.js";
import { foodFacts, type FoodFact } from "./foods.js";
import {
  parseViewBlockDropsRequest,
  VIEW_BLOCK_DROPS,
  VIEW_BLOCK_DROPS_DESCRIPTION,
  viewBlockDropsAnnotations,
  viewBlockDropsInputSchema,
  viewBlockDropsOutcomes,
  viewBlockDropsResultSchema,
  type ViewBlockDropsRequest,
  type ViewBlockDropsResult,
} from "./contract.js";

/** Where each requested item drops from and what each requested block drops, from the data shipped for the bot's version. */
const QUERIES = [exploredBiomeQuery] as const;

/** How many of a mob's drops its text line names. */
const MAX_NAMED_DROPS = 5;

/** A mob's whereabouts: where it is found, without a drop chance. */
type MobWhereabouts = Omit<RankedMobSource, "chance">;

/** Add the remembered location and fresh-species melee assessment to one mob's whereabouts. */
async function assessMobSource(bot: Bot, data: SqlBotData, fightMargin: number, source: MobWhereabouts) {
  const dimension = bot.game.dimension;
  const biomes = spawnBiomesIn(source.mob, dimension, bot.version);
  const elsewhere = spawnDimensionsOf(source.mob, bot.version).filter((name) => name !== dimension?.replace(/^minecraft:/u, ""));
  const fight = speciesFight(assessSpecies(bot, source.mob), fightMargin);
  return { ...source, hostile: isHostileSpecies(bot, source.mob), spawnData: hasSpawnData(bot.version),
    ...(source.loaded === 0 && mobSightingsOf(bot) ? { sightings: [...mobSightingsOf(bot)!.places(source.mob, bot.time.age)] } : {}),
    biomes: [...biomes], elsewhere, explored: await nearestExploredBiome(data, dimension, biomes, bot.entity.position),
    ...(fight === undefined ? {} : { fight }) };
}

/** What `mob` drops for the bot's version, each with its food points from the registry (null when the item is no food). */
function mobDrops(bot: Bot, mob: string) {
  return dropsOfMob(mob, bot.version).map((drop) => ({
    item: drop.item,
    chance: drop.chance,
    food: registered(bot.registry.foodsByName, drop.item) ? bot.registry.foodsByName[drop.item]!.foodPoints : null,
  }));
}

/** What `mob` eats: the items of its food tag for the bot's version, null when the game has no food tag for it. */
function mobFoods(bot: Bot, mob: string): string[] | null {
  const foods = foodsOfAnimal(mob, Object.keys(bot.registry.itemsByName), tagsOfItemFor(bot));
  return foods === null ? null : [...foods];
}

/** What makes `mob` follow when held: its tempt tag's items for the bot's version, else its food list; null when neither. */
function mobTempts(bot: Bot, mob: string): string[] | null {
  const tempts = temptsOfAnimal(mob, Object.keys(bot.registry.itemsByName), tagsOfItemFor(bot));
  return tempts === null ? null : [...tempts];
}

/** Whether a registry table names `name` (own keys only: `constructor` is no block). */
function registered(table: object, name: string): boolean {
  return Object.hasOwn(table, name);
}

/** The biome names the server sent at login (bare names, as `biomesArray` lists them): the list a biome is a biome by. */
function serverBiomeNames(bot: Bot): readonly string[] {
  return bot.registry.biomesArray.map((biome) => biome.name);
}

/** minecraft-data's biome records of the bot's version, for each biome's category and dimension (the server's entries carry no category). */
function biomesOf(bot: Bot): Readonly<Record<string, { readonly category?: string }>> {
  return minecraftData(bot.version)?.biomesByName ?? {};
}

/** Every registry name a word can close to: the blocks, items, entities and biomes of the bot's version. */
function nameUniverse(bot: Bot): readonly string[] {
  const { blocksByName, itemsByName, entitiesByName } = bot.registry;
  return [...new Set([...Object.keys(blocksByName), ...Object.keys(itemsByName), ...Object.keys(entitiesByName), ...serverBiomeNames(bot)])];
}

/** What the server's registries say `name` is; the closest registry names when it is none of the four kinds. */
function nameFacts(bot: Bot, name: string, universe: readonly string[]) {
  const { blocksByName, itemsByName, entitiesByName } = bot.registry;
  const biomesByName = biomesOf(bot);
  const block = registered(blocksByName, name);
  const item = registered(itemsByName, name);
  const mob = registered(entitiesByName, name);
  const biome = serverBiomeNames(bot).includes(name);
  return {
    name,
    block,
    item,
    mob,
    creature: mob && (entitiesByName[name]?.category ?? "").endsWith(" mobs"),
    biome,
    biomeDimension: biome ? biomeDimension(name, bot.version) : null,
    biomeCategory: biome ? (biomesByName[name]?.category ?? null) : null,
    closest: block || item || mob || biome ? [] : similarNames(name, universe),
  };
}

export async function viewBlockDrops(
  bot: Bot,
  request: ViewBlockDropsRequest,
  context: ActionContext,
  botData: SqlBotData,
  fightMargin: number,
): Promise<ViewBlockDropsResult> {
  context.signal?.throwIfAborted();
  const data = blockDropsData(bot.version);
  const unknown = [
    ...request.items.filter((item) => bot.registry.itemsByName[item] === undefined),
    ...request.blocks.filter((block) => bot.registry.blocksByName[block] === undefined),
  ];
  const loaded = (mob: string) => {
    const entityType = bot.registry.entitiesByName[mob]?.id;
    return entityType === undefined ? 0 : loadedQuarryCount(bot, entityType);
  };
  const dimension = bot.game.dimension;
  const whereabouts = (mob: string): MobWhereabouts => ({ mob, spawnsInDimension: spawnsIn(mob, dimension, bot.version), loaded: loaded(mob) });
  const registryNames = nameUniverse(bot);
  const drops = {
    version: bot.version,
    dataVersion: data?.version ?? null,
    items: await Promise.all(request.items
      .filter((item) => !unknown.includes(item))
      .map(async (item) => ({
        item,
        sources: data === null ? [] : sourcesOf(item, data.version).map((source) => ({ ...source })),
        mobs: await Promise.all(rankedMobSources(item, bot.version, dimension, loaded).map(async ({ chance, ...source }) => ({
          chance,
          ...(await assessMobSource(bot, botData, fightMargin, source)),
        }))),
      }))),
    blocks: request.blocks
      .filter((block) => !unknown.includes(block))
      .map((block) => ({ block, drops: (data?.blocks[block] ?? []).map(({ most: _most, ...drop }) => ({ ...drop, ...(drop.state && { state: { ...drop.state } }) })) })),
    mobs: await Promise.all(request.mobs
      .filter((mob) => registered(bot.registry.entitiesByName, mob))
      .map(async (mob) => ({ ...(await assessMobSource(bot, botData, fightMargin, whereabouts(mob))), drops: mobDrops(bot, mob), eats: mobFoods(bot, mob), tempts: mobTempts(bot, mob) }))),
    names: request.names.map((name) => nameFacts(bot, name, registryNames)),
    ...(request.foods ? { foods: foodFacts(bot) } : {}),
  };
  if (unknown.length > 0) {
    const itemOrBlockNames = [...new Set([...Object.keys(bot.registry.itemsByName), ...Object.keys(bot.registry.blocksByName)])];
    return { status: "failed", error: viewBlockDropsOutcomes.unknownNames(unknown.map((name) => unknownItemAnswer(name, itemOrBlockNames, bot.registry.entitiesByName, bot.version, livingWaysOf(bot)))), drops, source: sqlActionSource(QUERIES) };
  }
  // Only items and blocks read the drop data: a names-only or mobs-only call succeeds on a version that ships none.
  if (data === null && (request.items.length > 0 || request.blocks.length > 0)) return { status: "failed", error: viewBlockDropsOutcomes.dataUnavailable(bot.version), drops, source: sqlActionSource(QUERIES) };
  return { status: "succeeded", drops, source: sqlActionSource(QUERIES) };
}

function describeChance(chance: number): string {
  return chance === 1 ? "" : ` (${Math.round(chance * 1000) / 10}%)`;
}

type MobEntry = ViewBlockDropsResult["drops"]["mobs"][number];
/** A mob's place and fight facts: a mob entry without its drops and foods (an item's mob source has neither). */
type MobPlace = Omit<MobEntry, "drops" | "eats" | "tempts">;

/** Whether a mob source spawns naturally here: the spawn data gap, the biomes, the other dimensions, or none. */
function describeSpawn(source: MobPlace): string {
  if (!source.spawnData) return "no spawn data for this version";
  if (source.biomes.length > 0) return `spawns in ${listBiomes(source.biomes)}${source.explored ? "" : ", none explored"}`;
  return source.elsewhere.length > 0 ? `spawns only in ${source.elsewhere.join(", ")}`
    : "no biome spawner lists it: it may spawn only in structures";
}

/** Where a mob source can be found now: how many are loaded, else its nearest explored biome, its kept sighting places, then its spawn. */
function describeWhere(source: MobPlace): string {
  if (source.loaded > 0) return ` (${source.loaded} loaded)`;
  const places = describePlaces(source.mob, source.sightings ?? []);
  const explored = source.explored;
  const nearest = source.biomes.length > 0 && explored ? exploredLead(explored) : "";
  return ` (${nearest}none loaded${places === "" ? "" : `; ${places}`}; ${describeSpawn(source)})`;
}

/** ", drops mutton, white_wool": the food drops first, at most 5 named, then "and N more"; empty when the mob drops nothing. */
function describeMobDrops(drops: MobEntry["drops"]): string {
  if (drops.length === 0) return "";
  const food = drops.filter((drop) => drop.food !== null);
  const ordered = [...food, ...drops.filter((drop) => drop.food === null)];
  const named = ordered.slice(0, MAX_NAMED_DROPS).map((drop) => drop.item);
  const rest = ordered.length - named.length;
  return `, drops ${named.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/** Describe a species estimate, including hostile attacks without a melee price. */
function describeFight(source: MobPlace): string {
  if (source.fight) return source.fight.margin === null ? "; margin unknown"
    : `; margin ${source.fight.margin.toFixed(2)} (fight_margin ${source.fight.fightMargin})`;
  return source.hostile ? "; melee margin not priced" : "";
}

export function formatViewBlockDropsResult(result: ViewBlockDropsResult): string {
  const { drops } = result;
  const lines = result.status === "succeeded" ? [] : [`**Observed stop:** ${result.error}`];
  for (const { item, sources, mobs } of drops.items) {
    const hunted = mobs.length === 0 ? "" : `; hunted from ${mobs.map((source) => `${source.mob}${source.hostile ? " (hostile)" : ""}${describeChance(source.chance)}${describeWhere(source)}${describeFight(source)}`).join(", ")}`;
    lines.push(sources.length === 0
      ? `- ${item}: no block drops it by an ordinary break${hunted}`
      : `- ${item}: from ${sources.map((source) => `${source.block}${source.planted ? ` (planted crop${source.seed === undefined ? "" : `, from ${source.seed}`})` : ""}${describeChance(source.chance)}`).join(", ")}${hunted}`);
  }
  for (const { block, drops: list } of drops.blocks) {
    lines.push(list.length === 0
      ? `- ${block}: drops nothing`
      : `- ${block}: ${list.map((drop) => `${drop.item}${describeChance(drop.chance)}${drop.tool === undefined ? "" : ` with ${drop.tool}`}${drop.state === undefined ? "" : ` when ${Object.entries(drop.state).map(([key, value]) => `${key}=${value}`).join(",")}`}`).join("; ")}`);
  }
  for (const source of drops.mobs) {
    lines.push(`- ${source.mob}${source.hostile ? " (hostile)" : ""}:${describeWhere(source)}${describeFight(source)}${describeMobDrops(source.drops)}`);
  }
  for (const fact of drops.names) lines.push(describeName(fact));
  if (drops.foods) lines.push(describeFoods(drops.foods));
  return lines.join("\n");
}

/** "- foods (points, cooked form): beef 3 (cooks into cooked_beef 8), bread 5": each food the automatic eaters may choose. */
function describeFoods(foods: readonly FoodFact[]): string {
  const named = foods.map((food) => `${food.name} ${food.points}${food.cooksInto === null ? "" : ` (cooks into ${food.cooksInto.name} ${food.cooksInto.points})`}`);
  return `- foods (points, cooked form): ${named.length === 0 ? "none" : named.join(", ")}`;
}

/** What the registries say a word is: "sheep: mob, creature"; "plains: biome (overworld, plains)"; a word that is none, with its closest names. */
function describeName(fact: ViewBlockDropsResult["drops"]["names"][number]): string {
  // The kinds are the reply's own flags that are set, in its field order; a biome also says its dimension and category.
  const kinds = Object.entries({ block: fact.block, item: fact.item, mob: fact.mob, creature: fact.creature })
    .filter(([, yes]) => yes)
    .map(([kind]) => kind);
  if (fact.biome) kinds.push(`biome (${fact.biomeDimension ?? "unknown dimension"}, ${fact.biomeCategory ?? "no category"})`);
  if (kinds.length > 0) return `- ${fact.name}: ${kinds.join(", ")}`;
  return fact.closest.length === 0 ? `- ${fact.name}: no Minecraft name` : `- ${fact.name}: no Minecraft name (closest: ${fact.closest.join(", ")})`;
}

export function createViewBlockDropsAction(bot: Bot, botData: SqlBotData, fightMargin: () => number): SqlAction<typeof VIEW_BLOCK_DROPS, ViewBlockDropsRequest, ViewBlockDropsResult> {
  return defineSqlAction({
    name: VIEW_BLOCK_DROPS,
    description: VIEW_BLOCK_DROPS_DESCRIPTION,
    inputSchema: viewBlockDropsInputSchema,
    resultSchema: viewBlockDropsResultSchema,
    formatResult: formatViewBlockDropsResult,
    execution: { kind: "information" },
    annotations: viewBlockDropsAnnotations,
    queries: QUERIES,
    parse: parseViewBlockDropsRequest,
    execute: (request, context) => viewBlockDrops(bot, request, context, botData, fightMargin()),
  });
}
