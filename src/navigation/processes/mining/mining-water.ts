import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { waitForServerTicks } from "../../../world/world-age.js";
import type { useItemAt } from "../../../world/item-use.js";
import { HORIZONTAL, sourceFeeding, sourceInSight, USE_RAY_REACH } from "../../../world/liquid.js";
import { findPlacementSupport, type PlaceIntoCell } from "../../../world/placement.js";
import { isReplaceableForPlacement } from "../../../world/block-classification.js";
import { cellIntersectsBody } from "../../../utils/index.js";
import { holdWaterPosition, stanceFloorAt } from "../../steering/hold-water-position.js";
import type { BlockPosition } from "../../world/world.js";
import { liveBlockReader } from "../../mineflayer/world.js";
import { isWater } from "../../world/block-geometry.js";
import { waterMiningStance } from "../../world/water.js";

/** World ticks a removed source's spread takes to drain (seven cells, a water update every 5 ticks, and a margin). */
const DRAIN_TICKS = 40;

/** The drain's answer when the server clock stood still while unfed flow decayed: nothing was placed or swung. */
const STILL_CLOCK_REFUSAL = "the server clock stood still while flow over the target decayed";

export const touching = (cell: Vec3) => [
  cell.offset(0, 1, 0),
  cell.offset(0, -1, 0),
  ...HORIZONTAL.map((offset) => cell.plus(offset)),
];

/** Blocks spent beside a hanging source so that it can be plugged: a source two cells up from a floor needs two. */
const MAX_SOURCE_SUPPORTS = 2;

/** Whether a click on `cell` is within the arm's reach of the eye: the server drops one further off in silence. */
function inArmReach(bot: Bot, cell: Vec3): boolean {
  return bot.entity.position.offset(0, 1.62, 0).distanceTo(cell.offset(0.5, 0.5, 0.5)) <= USE_RAY_REACH;
}

/** Each chain one cell longer, through the replaceable cells in reach and outside the body that no shorter chain has. */
function longerChains(bot: Bot, chains: readonly Vec3[][], seen: Set<string>): Vec3[][] {
  return chains.flatMap((chain) => touching(chain[0]!).flatMap((cell) => {
    if (seen.has(String(cell)) || cellIntersectsBody(cell, bot.entity) || !inArmReach(bot, cell) ||
      !isReplaceableForPlacement(bot.blockAt(cell), bot.version)) return [];
    seen.add(String(cell));
    return [[cell, ...chain]];
  }));
}

/**
 * The cells to fill, in order, so that a source with no solid face beside it gets one: a shortest chain of replaceable
 * cells, none in the body, from a solid face to a neighbour of the source. Among chains of one length, one that starts
 * at a face of the target comes first: that cell is plugged anyway. Empty when the source can be placed into as it is,
 * or when no chain within `MAX_SOURCE_SUPPORTS` reaches it (plan 2026-12-28-collab-poured-column).
 */
function sourceSupports(bot: Bot, source: Vec3, targetFaces: readonly Vec3[]): readonly Vec3[] {
  if (findPlacementSupport(bot, source)) return [];
  const faces = new Set(targetFaces.map(String));
  const seen = new Set([String(source)]);
  let chains: Vec3[][] = [[source]];
  for (let length = 1; length <= MAX_SOURCE_SUPPORTS; length += 1) {
    chains = longerChains(bot, chains, seen);
    const supported = chains.filter((chain) => findPlacementSupport(bot, chain[0]!));
    const chosen = supported.find((chain) => faces.has(String(chain[0]))) ?? supported[0];
    if (chosen) return chosen.slice(0, -1);
  }
  return [];
}

/** Put a block into a source, its supports first. */
async function plugSource(
  bot: Bot,
  source: Vec3,
  supports: readonly Vec3[],
  place: PlaceIntoCell,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  for (const cell of supports) {
    signal?.throwIfAborted();
    if ((await place(bot, cell, { ...(signal && { signal }) })).kind === "failed") break;
  }
  signal?.throwIfAborted();
  return (await place(bot, source, { ...(signal && { signal }) })).kind !== "failed";
}

/**
 * Scoop the source into a carried bucket, else put a block into it; whether it is gone. Only a scoop needs to see it:
 * from a wet stance, where only a drained source lets the dig start, a source in reach the target hides is plugged all
 * the same, and a hanging one gets its supports first. A dry stance spends none: plugging the target's faces serves it.
 */
async function removeSource(
  bot: Bot,
  source: Vec3,
  targetFaces: readonly Vec3[],
  place: PlaceIntoCell,
  use: typeof useItemAt | null,
  blocks: () => number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  signal?.throwIfAborted();
  const fromWater = Reflect.get(bot.entity, "isInWater") === true && inArmReach(bot, source);
  const inSight = sourceInSight(bot, bot.entity.position.offset(0, 1.62, 0), source);
  if (!inSight && !fromWater) return false;
  const bucket = bot.inventory.items().find((item) => item.name === "bucket");
  if (bucket && use && inSight) {
    const scooped = await use(bot, {
      item: bucket,
      lookAt: source.offset(0.5, 0.9, 0.5),
      expectedHeldItem: "water_bucket",
      ...(signal && { signal }),
    });
    if (scooped.kind !== "failed") return true;
  }
  const supports = fromWater ? sourceSupports(bot, source, targetFaces) : [];
  // A chain the carried blocks cannot finish, the source included, would only spend them.
  return plugSource(bot, source, supports.length < blocks() ? supports : [], place, signal);
}

/**
 * Remove feeding sources first; otherwise isolate the target's local water faces. `blocks` counts the carried blocks
 * `place` may spend.
 */
export async function clearMiningWater(
  bot: Bot,
  position: BlockPosition,
  place: PlaceIntoCell,
  use: typeof useItemAt | null,
  signal?: AbortSignal,
  blocks: () => number = () => Number.POSITIVE_INFINITY,
): Promise<string | null> {
  const target = new Vec3(position.x, position.y, position.z);
  const read = liveBlockReader(bot);
  const holdsWaterAt = (cell: Vec3) => isWater(read(cell.x, cell.y, cell.z));
  if (waterMiningStance(read, bot.entity.position.floored(), bot.entity.onGround)) return null;
  // The target's own faces: water beside the cell over it reaches the target only through that cell, sealed first.
  const wetFaces = () => touching(target).filter(holdsWaterAt);
  // Plain flowing water: not a source, not a plant or block holding water (those keep the plug-at-once path).
  const isLoadedPlainFlow = (cell: Vec3) => {
    const block = read(cell.x, cell.y, cell.z);
    return block.kind === "loaded" && block.traits.liquid === "water" && !block.traits.liquidSource && !block.traits.waterlogged;
  };
  const seeds = [...wetFaces(), bot.entity.position.floored()];
  if (!seeds.some(holdsWaterAt)) return null;
  // Isolating the water from a stance over a solid floor keeps the body on it, where the dig after it is priced.
  const release = holdWaterPosition(bot, signal, undefined, stanceFloorAt(read, bot.entity.position.floored()));
  const lifetime = signal ?? new AbortController().signal;
  try {
    const sources = new Map<string, Vec3>();
    for (const cell of seeds) {
      const source = sourceFeeding(bot, cell, "water");
      if (source) sources.set(source.toString(), source);
    }
    let removedSource = false;
    for (const source of sources.values()) {
      if (await removeSource(bot, source, wetFaces(), place, use, blocks, signal)) removedSource = true;
    }
    // Flow no source feeds (a scooped cast, a receding pool) decays by itself: a plug over it would hide the dig ray (D38).
    const faces = wetFaces();
    const orphanFlow = sources.size === 0 && faces.length > 0 && faces.every(isLoadedPlainFlow);
    // Scheduled water updates follow world age; only a still server clock ends the wait early (scenario-ticks C8, 2026-11-15).
    if (removedSource || orphanFlow) {
      const waited = await waitForServerTicks(bot, DRAIN_TICKS, { signal: lifetime,
        until: () => wetFaces().length === 0 && !holdsWaterAt(bot.entity.position.floored()) });
      if (orphanFlow && waited === "stalled") return STILL_CLOCK_REFUSAL;
    }
    for (const cell of wetFaces()) {
      const placed = await place(bot, cell, { ...(signal && { signal }) });
      if (placed.kind === "failed") return `water at ${cell} could not be isolated: ${placed.error}`;
    }
    if (Reflect.get(bot.entity, "isInWater") === true)
      return "the mining stance is still in water after isolating the target";
    return wetFaces().length === 0 ? null : "water returned to the target before mining";
  } finally {
    release();
  }
}
