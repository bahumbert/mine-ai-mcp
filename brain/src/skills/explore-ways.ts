// What explore knows about the ways around her: unseen land each way, seas already sailed, whether she is on water, and the nearest place of a block or a biome.
import { COMPASS_HEADINGS } from "../actions.ts";
import { isBoatName } from "../boats.ts";
import { isAir, isLiquid } from "../../../src/world/block-classification.ts";
import { MOSTLY_WATER } from "../bot-data-sql.ts";
import { boatToMake } from "../gathering/boat-wood.ts";
import { FETCH_RANGE } from "../gathering/limits.ts";
import { carriesFamily } from "../inventory-room.ts";
import { withPeerAreas } from "../protected-areas.ts";
import { areaKey, type BotRuntime, type FoundBlock, type Position, type ProtectedArea, type SeenBlock } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";

/** How far ahead unseen land is looked for, along each way. */
export const EXPLORE_REACH = 512;

/** How near where a way was sailed without land it counts as the same way. */
export const OPEN_SEA_NEAR = 256;

/** A leg that ends over known water is shortened to this, so the land before the shore is still walked. */
export const SHORE_LEG = 32;

/**
 * Whether she stands in or on water: a mostly-water chunk is not enough (live 2026-10-07: Ayla, on a hill by the sea,
 * was told she was "out on the water").
 */
export async function onWater(runtime: BotRuntime, at: Position): Promise<boolean> {
  const x = Math.floor(at.x);
  const y = Math.floor(at.y);
  const z = Math.floor(at.z);
  const area = await runtime.blocksIn({ x, y: y - 1, z }, { x, y, z }).catch(() => null);
  if (area === null) return true;
  const names = [y, y - 1].map((level) => area.blocks.get(areaKey(x, level, z)));
  return names.every((name) => name === undefined) || names.includes("water");
}

/**
 * Whether water lies under her, below a bridge or a floor she stands on: the first block under her feet that is neither
 * absent nor air of any kind is a liquid (a bridge on the sea counts; a hill reads its dirt). A failed read is no water.
 */
export async function overWater(runtime: BotRuntime, at: Position): Promise<boolean> {
  const x = Math.floor(at.x);
  const y = Math.floor(at.y);
  const z = Math.floor(at.z);
  const area = await runtime.blocksIn({ x, y: y - 32, z }, { x, y: y - 2, z }).catch(() => null);
  if (area === null) return false;
  for (let level = y - 2; level >= y - 32; level--) {
    const name = area.blocks.get(areaKey(x, level, z));
    if (name === undefined || isAir({ name })) continue;
    return isLiquid({ name });
  }
  return false;
}
/** A way sailed without finding land: where the ride started, where it ended (at sea), and how far no land was found. */
interface OpenSeaWay {
  readonly toward: string;
  readonly from: { readonly x: number; readonly z: number };
  readonly to: { readonly x: number; readonly z: number };
  readonly blocks: number;
}

/** Ways sailed without finding land, by bot, this run. */
const openSeas = new WeakMap<object, OpenSeaWay[]>();

export function openSeaWays(runtime: object): OpenSeaWay[] {
  const ways = openSeas.get(runtime) ?? [];
  openSeas.set(runtime, ways);
  return ways;
}

/** "north 180 blocks, east 40 blocks; all seen: south, west": how far unseen land is each way, and the ways seen all the way out to {@link EXPLORE_REACH}. */
export async function unseenWays(context: SkillContext, from: Position, markWater = false): Promise<string> {
  const { near, none } = await unseenWayList(context, from, markWater);
  return [near.join(", "), none.length === 0 ? "" : `all seen: ${none.join(", ")}`].filter((part) => part !== "").join("; ");
}

/**
 * Land ahead along a way from `from` (dx, dz: its unit step): the first point `first` blocks out, then every 16 blocks,
 * out to {@link EXPLORE_REACH}, whose chunk is not mostly water. A failed or unknown read is no land; null when none.
 */
export async function landAhead(runtime: BotRuntime, from: Position, dx: number, dz: number, first: number): Promise<{ readonly x: number; readonly z: number; readonly distance: number } | null> {
  for (let distance = first; distance <= EXPLORE_REACH; distance += 16) {
    const x = Math.floor(from.x) + Math.round(dx * distance);
    const z = Math.floor(from.z) + Math.round(dz * distance);
    const share = await runtime.chunkWater({ x, y: from.y, z }).catch(() => null);
    if (share !== null && share <= MOSTLY_WATER) return { x, z, distance };
  }
  return null;
}

/** The point `blocks` out from `from` along a compass way (0 north, 90 east). */
function pointAlong(from: Position, degrees: number, blocks: number): Position {
  const radians = (degrees * Math.PI) / 180;
  return { x: from.x + Math.sin(radians) * blocks, y: from.y, z: from.z - Math.cos(radians) * blocks };
}

/** Whether the first {@link SHORE_LEG} blocks of a way from `from` are mostly water; a failed read is no. */
async function startsOnWater(runtime: BotRuntime, from: Position, degrees: number): Promise<boolean> {
  const shore = await runtime.waterAlong(from, pointAlong(from, degrees, SHORE_LEG)).catch(() => null);
  return shore !== null && shore.share > MOSTLY_WATER;
}

/** The ways whose first {@link SHORE_LEG} blocks are mostly water, in compass order: the report names them after the unseen land. */
export async function waterFirstWays(context: SkillContext, from: Position): Promise<string[]> {
  const ways = await Promise.all(Object.entries(COMPASS_HEADINGS).map(async ([way, degrees]) =>
    (await startsOnWater(context.runtime, from, degrees)) ? way : null));
  return ways.filter((way): way is string => way !== null);
}

/**
 * The ways with unseen land within reach ("north 180 blocks"), nearest first, and those seen all the way. With `markWater`,
 * a way whose first {@link SHORE_LEG} blocks are mostly water is marked "(water first)": the refusals set it, so the model
 * does not walk into the sea (live 2026-10-07 and 2026-12-25: the listed ways did not say which begin on water).
 */
export async function unseenWayList(context: SkillContext, from: Position, markWater = false): Promise<{ readonly near: readonly string[]; readonly none: readonly string[] }> {
  const near: string[] = [];
  const none: string[] = [];
  const ways = await Promise.all(Object.entries(COMPASS_HEADINGS).map(async ([way, degrees]) => {
    const distance = await context.runtime.unseenAlong(from, pointAlong(from, degrees, EXPLORE_REACH)).catch(() => null);
    const mark = markWater && await startsOnWater(context.runtime, from, degrees) ? " (water first)" : "";
    return { way, distance, mark } as const;
  }));
  for (const { way, distance, mark } of [...ways].sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity))) {
    if (distance === null) none.push(`${way}${mark}`);
    else near.push(`${way} ${distance} blocks${mark}`);
  }
  return { near, none };
}

/** A chunk of a biome: where it is, and how far from the bot it stands. */
export interface BiomePlace {
  readonly x: number;
  readonly z: number;
  readonly distance: number;
}

/** The nearest chunk of a biome from `from`, or null when none is known or the read fails. */
export async function nearestBiomeAt(context: SkillContext, biome: string, from: Position): Promise<BiomePlace | null> {
  const place = await context.runtime.nearestBiome(biome, from).catch(() => null);
  return place === null ? null : { x: place.x, z: place.z, distance: Math.hypot(place.x - from.x, place.z - from.z) };
}

/** Whether a biome chunk is within fetching range: the walk stops there, and the report says go_to stands in it. */
export const inReach = (place: BiomePlace): boolean => place.distance <= FETCH_RANGE;

/** How many of the nearest blocks of a name are looked through for one outside every protected area. */
const FREE_SCAN = 64;

/** Nearest known block and the first one in the open, retaining non-open facts for the model. */
export interface FreeBlocks {
  readonly nearest: FoundBlock | SeenBlock | undefined;
  readonly open: FoundBlock | SeenBlock | undefined;
}

/**
 * The nearest block of this name outside every protected area: one she may take (live 2026-10-04: "the nearest
 * oak_log is 22 blocks" was a wall of her own house; all 48 logs near were, and she walked to them for 40 steps).
 */
export async function nearestFree(context: SkillContext, name: string, from: Position): Promise<FreeBlocks> {
  const own = context.areas ?? [];
  const inside = (areas: readonly ProtectedArea[], block: FoundBlock) => areas.some((area) =>
    block.x >= area.min.x && block.x <= area.max.x && block.y >= area.min.y && block.y <= area.max.y && block.z >= area.min.z && block.z <= area.max.z);
  // Her own areas first: the other bots' are read only when a block is left to judge, within the distance of the
  // farthest one (plan 2026-11-28-sign-claims-a5 T19: a log in another bot's house is not "the nearest").
  const left = (await context.runtime.findBlocks(name, FREE_SCAN)).filter((block) => !inside(own, block));
  if (left.length === 0) return { nearest: undefined, open: undefined };
  const at = { x: Math.floor(from.x), z: Math.floor(from.z) };
  const radius = Math.max(1, Math.ceil(Math.max(...left.map((block) => Math.hypot(block.x - at.x, block.z - at.z)))));
  const areas = await withPeerAreas(own, context.runtime, from, radius);
  const found = left.filter((block) => !inside(areas, block));
  return { nearest: found[0], open: found.find((block) => block.situation === undefined) };
}

/**
 * The words a `go_to` across deep water needs, appended to the `go_to` they belong to: the boat to get, by the name
 * `boatToMake` gives. "" when she carries a boat or rides one (live 2026-12-27, vg5 Anselm and Brea: the go_to was
 * named with no word of the boat its crossing needed, and refused). "" too when a read of her status or of the boat's
 * ingredients fails: the words are an extra, and the explore's own answer or report must not be lost with them.
 */
export async function boatNote(runtime: BotRuntime): Promise<string> {
  try {
    const { inventory, vehicle } = await runtime.status();
    if (carriesFamily(inventory, "boat") || (vehicle != null && isBoatName(vehicle.name))) return "";
    return ` (deep water on the way needs a boat: get_items ${await boatToMake(runtime)})`;
  } catch {
    return "";
  }
}

/**
 * {@link boatNote} for the way from `from` to `place`, when that way straight across is mostly water (`waterAlong`); "" when
 * the read fails or the way is not mostly water.
 */
export async function boatNoteTo(runtime: BotRuntime, from: Position, place: { readonly x: number; readonly z: number }): Promise<string> {
  const water = await runtime.waterAlong(from, { x: place.x, y: from.y, z: place.z }).catch(() => null);
  return water === null || water.share <= MOSTLY_WATER ? "" : await boatNote(runtime);
}
