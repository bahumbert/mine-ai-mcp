import type { Bot } from "mineflayer";
import type { SqlBotData } from "../../bot-data/index.js";
import { blockDropsData, sourcesOf } from "../../world/block-drops.js";
import { hasSpawnData, spawnBiomesIn, spawnDimensionsOf } from "../../world/mob-spawns.js";
import { assessSpecies } from "../../survival/control/combat/observation.js";
import { isHostileSpecies } from "../../survival/perception/combat/threats.js";
import { rankedMobSources, unknownItemAnswer, type RankedMobSource } from "../../world/mob-drops.js";
import { mobSightingsOf } from "../../world/mob-sightings.js";
import { speciesFight } from "../hunt-mob/margin-gate.js";
import { type ActionContext } from "../action.js";
import { defineSqlAction, sqlActionSource, type SqlAction } from "../sql-action.js";
import { exploredBiomeQuery, nearestExploredBiome } from "./explored-biome.js";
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

/** Add the remembered location and fresh-species melee assessment to one mob source. */
function assessMobSource(bot: Bot, data: SqlBotData, fightMargin: number, source: RankedMobSource) {
  const dimension = bot.game.dimension;
  const biomes = spawnBiomesIn(source.mob, dimension, bot.version);
  const elsewhere = spawnDimensionsOf(source.mob, bot.version).filter((name) => name !== dimension?.replace(/^minecraft:/u, ""));
  const fight = speciesFight(assessSpecies(bot, source.mob), fightMargin);
  return { ...source, hostile: isHostileSpecies(bot, source.mob), spawnData: hasSpawnData(bot.version),
    ...(source.loaded === 0 && mobSightingsOf(bot) ? { lastSeen: mobSightingsOf(bot)!.lastSeen(source.mob, bot.time.age) } : {}),
    biomes: [...biomes], elsewhere, explored: nearestExploredBiome(data, dimension, biomes, bot.entity.position),
    ...(fight === undefined ? {} : { fight }) };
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
    const id = bot.registry.entitiesByName[mob]?.id;
    return id === undefined ? 0 : Object.values(bot.entities).filter((entity) => entity.entityType === id && entity.isValid).length;
  };
  const drops = {
    version: bot.version,
    dataVersion: data?.version ?? null,
    items: request.items
      .filter((item) => !unknown.includes(item))
      .map((item) => ({
        item,
        sources: data === null ? [] : sourcesOf(item, data.version).map((source) => ({ ...source })),
        mobs: rankedMobSources(item, bot.version, bot.game.dimension, loaded).map((source) => assessMobSource(bot, botData, fightMargin, source)),
      })),
    blocks: request.blocks
      .filter((block) => !unknown.includes(block))
      .map((block) => ({ block, drops: (data?.blocks[block] ?? []).map((drop) => ({ ...drop, ...(drop.state && { state: { ...drop.state } }) })) })),
  };
  if (unknown.length > 0) {
    const names = [...new Set([...Object.keys(bot.registry.itemsByName), ...Object.keys(bot.registry.blocksByName)])];
    return { status: "failed", error: viewBlockDropsOutcomes.unknownNames(unknown.map((name) => unknownItemAnswer(name, names, bot.registry.entitiesByName, bot.version))), drops, source: sqlActionSource(QUERIES) };
  }
  if (data === null) return { status: "failed", error: viewBlockDropsOutcomes.dataUnavailable(bot.version), drops, source: sqlActionSource(QUERIES) };
  return { status: "succeeded", drops, source: sqlActionSource(QUERIES) };
}

function describeChance(chance: number): string {
  return chance === 1 ? "" : ` (${Math.round(chance * 1000) / 10}%)`;
}

/** Where a mob source can be found now: how many are loaded, else whether it spawns in the bot's dimension. */
function describeWhere(source: ViewBlockDropsResult["drops"]["items"][number]["mobs"][number]): string {
  if (source.loaded > 0) return ` (${source.loaded} loaded)`;
  if (!source.spawnData) return " (none loaded; no spawn data for this version)";
  if (source.biomes.length > 0) {
    const explored = source.explored;
    return ` (none loaded; spawns in ${source.biomes.join(", ")}, ${explored ? `nearest explored ${explored.biome} ${explored.distance} blocks away at ${explored.x} ${explored.z}` : "none explored"})`;
  }
  return source.elsewhere.length > 0 ? ` (none loaded; spawns only in ${source.elsewhere.join(", ")})`
    : " (none loaded; no biome spawner lists it: it may spawn only in structures)";
}

/** Describe a species estimate, including hostile attacks without a melee price. */
function describeFight(source: ViewBlockDropsResult["drops"]["items"][number]["mobs"][number]): string {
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
  return lines.join("\n");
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
