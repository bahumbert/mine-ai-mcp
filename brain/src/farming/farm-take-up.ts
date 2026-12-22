/**
 * A farm of the bot's own is taken up, never made again (plan 2026-12-22-level6-d-fixes-brain Task B7): the farms it keeps
 * in mind, why no new one may be made, and an own farm plot with no note read back from what stands on it.
 */
import { KNOWN_FARMS } from "../agent/agent-memory.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { insideColumns, landNear, landOutOfReach, ownPlots, protectBuilt, type Plot } from "../land/plots.ts";
import type { KnownFarm } from "../memory.ts";
import type { BlockArea, BotRuntime, BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import { areaKey } from "../runtime-types.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { homeOutOfReach } from "../skills/light-zone.ts";
import { navigateInput } from "../skills/positions.ts";
import { builtBoxesOf, keptCells } from "./farm-growth.ts";
import { carried, makeFarm, plantingItem, tendPlot } from "./farm-skill.ts";
import { farmBox, farmPlot, FARM_SIZES, type FarmPlot, type FarmSize } from "./plot.ts";
import { farmStandsOnSoil } from "./site.ts";

/** Farther than this from a farm's middle, she walks there before working it. */
export const WALK_RANGE = 8;
/** The one clause the far texts of a new farm say (spec D2): what the farm skill does there. */
const FARM_WORKS = "a farm is made close to your home, never elsewhere";

/** A farm to make; `keep`: the farmland of a dry farm taken up, which the leveling leaves, its plot never given back. */
export type MadePlot = FarmPlot & { readonly keep?: ReadonlySet<string> };

/**
 * The answer in place of a new farm once {@link KNOWN_FARMS} farms are kept, naming them; null while fewer are. A farm
 * counts when it is on the land a new one would go on (the nearest) and its ground is still soil: one of another land or
 * dimension, or on dead ground, cannot be tended from here and does not count.
 */
export async function keptFarmsText(
  context: Pick<SkillContext, "runtime" | "soil" | "self" | "farms">,
  areas: readonly ProtectedArea[],
  at: Pick<BotSnapshot, "position" | "dimension">,
): Promise<string | null> {
  const farms = context.farms ?? [];
  // Fewer notes than the limit: nothing to read.
  if (farms.length < KNOWN_FARMS) return null;
  const land = landNear(ownPlots(areas, context.self ?? "", at.dimension), at.position);
  const kept: KnownFarm[] = [];
  for (const farm of farms) {
    if (farm.dimension !== undefined && !sameDimension(farm.dimension, at.dimension)) continue;
    if (!land.some((plot) => insideColumns({ min: farm.centre, max: farm.centre }, plot))) continue;
    if (await farmStandsOnSoil(context.runtime, farmPlot(farm.centre, farm.size as FarmSize), context.soil)) kept.push(farm);
  }
  if (kept.length < KNOWN_FARMS) return null;
  const named = kept.map((farm) => `${farm.crop} farm around ${farm.centre.x} ${farm.centre.y} ${farm.centre.z}`).join(", ");
  return `you keep ${KNOWN_FARMS} farms in mind: tend those: ${named}; go_to one, then farm`;
}

/**
 * Why no new farm may be made from where the bot stands: no house of its own, its nearest land (with no plot yet, its
 * home; a home not wired, as in a bare test context, is not checked) out of reach, or {@link KNOWN_FARMS} farms kept
 * (one more would push the oldest out of mind while its plot stays reserved). Asked before anything is reserved.
 */
export async function newFarmRefusal(context: SkillContext, snapshot: BotSnapshot): Promise<string | null> {
  if (context.ownHouses?.().length === 0) return "a new farm needs a house of your own first: build one (a temporary one counts), then farm again";
  const areas = await context.runtime.protectedRegions();
  const land = landNear(ownPlots(areas, context.self ?? "", snapshot.dimension), snapshot.position);
  const home = context.home?.();
  const far = land.length > 0 ? landOutOfReach(land, snapshot, FARM_WORKS) : home === undefined ? null : homeOutOfReach(home, snapshot, FARM_WORKS);
  return far ?? keptFarmsText(context, areas, snapshot);
}

/** What stands on a farm plot: the size its farmland reaches, that farmland (`x,z`), and the blocks over it, counted. */
interface Field {
  readonly size: FarmSize;
  readonly farmland: ReadonlySet<string>;
  readonly over: ReadonlyMap<string, number>;
}

/** How far the largest farm reaches from its middle. */
const REACH = (FARM_SIZES[FARM_SIZES.length - 1]! - 1) / 2;

/**
 * The field around `centre` (soil on its row or one under it). Its size is that of the outermost ring holding farmland,
 * never its built box: a stopped growth leaves a box larger than its field. Null with no farmland.
 */
function readField(area: BlockArea, centre: Position): Field | "unloaded" | null {
  const farmland = new Set<string>();
  const over = new Map<string, number>();
  let ring = 0;
  for (let dx = -REACH; dx <= REACH; dx += 1) for (let dz = -REACH; dz <= REACH; dz += 1) {
    const [x, z] = [centre.x + dx, centre.z + dz];
    const column = [-1, 0, 1].map((up) => area.blocks.get(areaKey(x, centre.y + up, z)));
    if (column.some((block) => block === undefined || block === "unloaded")) return "unloaded";
    const [under, level, above] = column as [string, string, string];
    const top = level === "farmland" ? above : under === "farmland" ? level : null;
    if (top === null || (dx === 0 && dz === 0)) continue;
    farmland.add(`${x},${z}`);
    if (top !== "air") over.set(top, (over.get(top) ?? 0) + 1);
    ring = Math.max(ring, Math.abs(dx), Math.abs(dz));
  }
  return ring === 0 ? null : { size: (2 * ring + 1) as FarmSize, farmland, over };
}

/**
 * The item the most frequent crop over the farmland is planted from, read from the runtime's drop data: the seed of the
 * planted source that is that block. Null when nothing there is a crop.
 */
async function standingCrop(runtime: BotRuntime, over: ReadonlyMap<string, number>): Promise<string | null> {
  const blocks = [...over].sort(([nameA, countA], [nameB, countB]) => countB - countA || nameA.localeCompare(nameB)).map(([name]) => name);
  if (blocks.length === 0) return null;
  const drops = await runtime.blockDrops(blocks);
  const items = [...new Set(blocks.flatMap((block) => drops[block] ?? []))];
  const sources = items.length === 0 ? {} : await runtime.blockSources(items);
  for (const block of blocks) {
    const planted = (drops[block] ?? []).flatMap((item) => sources[item] ?? []).find((source) => source.planted && source.block === block && source.seed !== undefined);
    if (planted?.seed !== undefined) return planted.seed;
  }
  return null;
}

/** Walks within {@link WALK_RANGE} of the farm's middle when farther: null once there, else what the step answers. */
async function walkToFarm(context: SkillContext, snapshot: BotSnapshot, centre: Position, where: string): Promise<SkillResult | null> {
  if (Math.hypot(snapshot.position.x - centre.x, snapshot.position.z - centre.z) <= WALK_RANGE) return null;
  context.progress?.(`walking to ${where}`);
  const there = await context.body.act("navigate", navigateInput({ x: centre.x, y: centre.y + 1, z: centre.z }, 3), `Walk to ${where}.`, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  return there.status === "succeeded" ? null : { status: "failed", detail: `could not reach ${where}: ${there.error ?? there.status}` };
}

/** A watered farm tended as it stands: its box protected unless one that large is held, then one tend and its note. */
async function tendTakenUp(context: SkillContext, held: Plot, farm: FarmPlot, crop: string): Promise<SkillResult> {
  const { water } = farm;
  const self = context.self ?? "";
  if (!builtBoxesOf(await context.runtime.protectedRegions(), self, held, water).some((box) => box.size >= farm.size)) {
    const box = await protectBuilt(context, held, farmBox(farm), `farm ${crop}`, `Keep my own digging out of my ${crop} farm.`, context.self);
    if (box.status === "failed") return { status: "failed", detail: `could not protect your ${crop} farm: ${box.error}` };
  }
  const plant = carried(await context.runtime.status(), crop) > 0 ? crop : null;
  if (context.signal.aborted) return { status: "stopped" };
  context.progress?.(`tending your ${crop} farm: harvesting what is ripe and replanting`);
  const made = { madeAt: new Date().toISOString(), standing: true };
  return (await tendPlot(context, farm, crop, plant, made, `found your ${crop} farm again around ${water.x} ${water.y} ${water.z}`)).result;
}

/**
 * An own farm plot with no note, read after the walk there. Watered, its field is tended as it stands, with no leveling
 * and none of a new farm's items. Dry, it is made again at its size with its farmland kept. Its crop is the one standing,
 * else the step's. Null when no farmland stands there: a new farm is made on it.
 */
export async function takeUpFarm(context: SkillContext, held: Plot, crop: string, land: readonly Plot[]): Promise<SkillResult | null> {
  const { centre } = held;
  const where = `your farm plot around ${centre.x} ${centre.y} ${centre.z}`;
  const walked = await walkToFarm(context, await context.runtime.status(), centre, where);
  if (walked !== null) return walked;
  const area = await context.runtime.blocksIn({ x: centre.x - REACH, y: centre.y - 1, z: centre.z - REACH }, { x: centre.x + REACH, y: centre.y + 1, z: centre.z + REACH });
  // Before "no farmland": a stopped step must not go on to a new farm, which would reserve and then release this plot.
  if (context.signal.aborted) return { status: "stopped" };
  const field = readField(area, centre);
  if (field === "unloaded") return { status: "failed", detail: `${where} is not all loaded: go_to it, then farm` };
  if (field === null) return null;
  const standing = await standingCrop(context.runtime, field.over);
  // A stop that came while the field and its crop were read: nothing is protected, made or tended after it.
  if (context.signal.aborted) return { status: "stopped" };
  const plot = farmPlot(centre, field.size);
  if (area.blocks.get(areaKey(centre.x, centre.y, centre.z)) !== "water") {
    const kept = { ...plot, keep: keptCells(field.farmland, centre) };
    return makeFarm(context, await context.runtime.status(), kept, standing ?? crop, land);
  }
  if (standing !== null) return tendTakenUp(context, held, plot, standing);
  const planting = await plantingItem(context.runtime, crop);
  return "failure" in planting ? { status: "failed", detail: planting.failure } : tendTakenUp(context, held, plot, planting.item);
}
