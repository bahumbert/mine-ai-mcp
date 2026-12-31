/**
 * The drop into deep water before a boat goes in (spec 2026-12-26-l7-find-words-a2, task 9). A bot high over a lake (on a
 * bridge tip, a perch) has no shore at the water's level within reach of a boat, so none is put in from there: it falls
 * into the water first, to a column over the deep water, and the boat goes in from the water.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isWater, liveBlockReader, type NavigationResult } from "../../navigation/index.js";
import { DEFAULT_MAXIMUM_DROP } from "../../navigation/mineflayer/movement-policy.js";
import { isDeepOpenWater, waterAtOf, type WaterAt } from "../../navigation/world/deep-water.js";
import { dropColumn } from "../../navigation/world/block-geometry.js";
import type { WorldView } from "../../navigation/world/world.js";
import type { DeepWaterLine } from "./boat-crossing.js";
import type { NavigateRequest, NavigateResult } from "./contract.js";

/** Deep-water crossings one request makes by boat: there and on to the far side, then once more at most. */
export const MAX_CROSSINGS = 2;

/** How far round the feet a column over the deep water is looked for (the reach of a boat's launch spot, boat-crossing.ts). */
const DROP_REACH = 12;

/** A walk of the same navigate call to a cell, with the crossings it has made (the caller's `nextLeg`). */
export type DropWalk = (request: NavigateRequest, options: { readonly crossings: number }) => Promise<NavigateResult>;

/** A column over deep open water: the cell at its surface, where the fall lands. */
export interface DropColumn {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/**
 * Perched high over deep water with no way down but the fall into it (live 2026-10-10: Lena, on a furnace 23 blocks
 * up): the planner offers the landing but never plans on from it, because swimming deep water is for a bot already
 * out on it. So the fall is made first, to the node the search reached, and the way on is planned from the sea.
 * Null when that does not apply or the fall did not succeed.
 */
export async function fallIntoTheWaterFirst(
  bot: Bot,
  request: NavigateRequest,
  walk: DropWalk,
  crossings: number,
  stopped: NavigateResult,
  route: NavigationResult | undefined,
  here: Vec3,
): Promise<NavigateResult | null> {
  const landing = route?.status === "stopped" ? route.closest : undefined;
  if (landing === undefined || landing.y >= Math.floor(here.y) - DEFAULT_MAXIMUM_DROP ||
    !isWater(liveBlockReader(bot)(landing.x, landing.y, landing.z))) return null;
  const fell = await walk({ ...request, x: landing.x, y: landing.y, z: landing.z, range: 0 }, { crossings: MAX_CROSSINGS });
  if (fell.status !== "succeeded") return null;
  const onward = await walk(request, { crossings: crossings + 1 });
  return { ...onward, navigation: { ...onward.navigation, start: stopped.navigation.start } };
}

/**
 * The columns the fall into the deep water can land in, nearest ring first (square rings 1 to {@link DROP_REACH} round
 * the feet): a column whose drop reaches deep open water at the surface where the deep water starts. Empty when that
 * start is out of reach of the feet.
 */
export function boatDropColumns(bot: Bot, feet: Vec3, water: DeepWaterLine): DropColumn[] {
  if (Math.hypot(water.start.x - feet.x, water.start.z - feet.z) > DROP_REACH) return [];
  // A reader only: a MineflayerWorldView subscribes to the bot's block events until it is closed.
  const world: WorldView = { blockAt: liveBlockReader(bot), revision: 0, subscribe: () => () => {} };
  const waterAt = waterAtOf(world.blockAt);
  const floorY = Math.floor(feet.y);
  const columns: DropColumn[] = [];
  for (const [x, z] of ringCells(Math.floor(feet.x), Math.floor(feet.z))) {
    const column = dropColumnAt(world, waterAt, x, floorY, z, water.start.y);
    if (column !== null) columns.push(column);
  }
  return columns;
}

/** The cells of the square rings 1 to {@link DROP_REACH} round (fx, fz): nearest ring first, then by x, then by z. */
function ringCells(fx: number, fz: number): Array<[number, number]> {
  const cells: Array<[number, number, number]> = [];
  for (let dx = -DROP_REACH; dx <= DROP_REACH; dx += 1) {
    for (let dz = -DROP_REACH; dz <= DROP_REACH; dz += 1) {
      const ring = Math.max(Math.abs(dx), Math.abs(dz));
      if (ring >= 1) cells.push([ring, fx + dx, fz + dz]);
    }
  }
  return cells.sort((a, b) => a[0] - b[0]).map(([, x, z]) => [x, z]);
}

/** The column at (x, z) when a drop from floorY lands on deep open water at surfaceY, else null. */
function dropColumnAt(world: WorldView, waterAt: WaterAt, x: number, floorY: number, z: number, surfaceY: number): DropColumn | null {
  const { depth, deepWater } = dropColumn(world, x, floorY, z);
  const surface = floorY - depth;
  return deepWater && surface === surfaceY && isDeepOpenWater(waterAt, x, surface, z) ? { x, y: surface, z } : null;
}

/**
 * Walks the bot into the deep water at the nearest drop column, the walk ending in range 1 of the surface cell. A column
 * whose walk is refused with no move is followed by the next one of its ring; a walk that moved the bot and failed ends
 * the search (the columns were chosen from where it stood). Null when no walk succeeds (the caller refuses as before).
 */
export async function dropIntoWaterForBoat(
  bot: Bot,
  request: NavigateRequest,
  walk: DropWalk,
  water: DeepWaterLine,
  signal: AbortSignal | undefined,
): Promise<NavigateResult | null> {
  // A copy: the rings are counted from where the columns were chosen, not from where a walk left the bot.
  const feet = bot.entity.position.clone();
  const columns = boatDropColumns(bot, feet, water);
  if (columns.length === 0) return null;
  const ring = ringOf(columns[0]!, feet);
  const from = feet.floored();
  for (const column of columns) {
    if (ringOf(column, feet) !== ring) break;
    signal?.throwIfAborted();
    const landed = await walk({ ...request, x: column.x, y: column.y, z: column.z, range: 1 }, { crossings: MAX_CROSSINGS });
    // A walk can finish in the same tick as the cancel: no boat is put in for a stopped request.
    signal?.throwIfAborted();
    if (landed.status === "succeeded") return landed;
    const here = bot.entity.position.floored();
    if (here.x !== from.x || here.y !== from.y || here.z !== from.z) break;
  }
  return null;
}

/** The square ring round the feet's cell that a column is on (1 for the eight cells next to it). */
function ringOf(column: DropColumn, feet: Vec3): number {
  return Math.max(Math.abs(column.x - Math.floor(feet.x)), Math.abs(column.z - Math.floor(feet.z)));
}
