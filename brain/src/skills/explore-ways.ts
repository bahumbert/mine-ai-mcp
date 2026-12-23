// What explore knows about the ways around her: unseen land each way, seas already sailed, whether she is on water, and the nearest place of a block or a biome.
import { COMPASS_HEADINGS } from "../actions.ts";
import { FETCH_RANGE } from "../gathering/limits.ts";
import { withPeerAreas } from "../protected-areas.ts";
import { areaKey, type BotRuntime, type FoundBlock, type Position, type ProtectedArea, type SeenBlock } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";

/** How far ahead unseen land is looked for, along each way. */
export const EXPLORE_REACH = 512;

/** How near where a way was sailed without land it counts as the same way. */
export const OPEN_SEA_NEAR = 256;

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

/** "north 180 blocks, east 40 blocks; seen as far as 512 blocks: south, west": how far unseen land is each way. */
export async function unseenWays(context: SkillContext, from: Position): Promise<string> {
  const { near, none } = await unseenWayList(context, from);
  return [near.join(", "), none.length === 0 ? "" : `seen as far as ${EXPLORE_REACH} blocks: ${none.join(", ")}`].filter((part) => part !== "").join("; ");
}

/** The ways with unseen land within reach ("north 180 blocks"), nearest first, and those seen all the way. */
export async function unseenWayList(context: SkillContext, from: Position): Promise<{ readonly near: readonly string[]; readonly none: readonly string[] }> {
  const near: string[] = [];
  const none: string[] = [];
  const ways = await Promise.all(Object.entries(COMPASS_HEADINGS).map(async ([way, degrees]) => {
    const radians = (degrees * Math.PI) / 180;
    const to = { x: from.x + Math.sin(radians) * EXPLORE_REACH, y: from.y, z: from.z - Math.cos(radians) * EXPLORE_REACH };
    return [way, await context.runtime.unseenAlong(from, to).catch(() => null)] as const;
  }));
  for (const [way, distance] of [...ways].sort((a, b) => (a[1] ?? Infinity) - (b[1] ?? Infinity))) {
    if (distance === null) none.push(way);
    else near.push(`${way} ${distance} blocks`);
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
