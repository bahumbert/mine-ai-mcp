/** The order a build tries its workable cells in. */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { asVec3 } from "../../../utils/index.js";
import { liveBlockReader } from "../../mineflayer/world.js";
import { bodyDependsOnBlock } from "../../world/body-support.js";
import type { BuildCell } from "./build-cell.js";
import { keyOf, NEIGHBOURS, obstructs } from "./build-enclosure.js";
import type { BuildMode } from "./build-process.js";

/** The refill's cells not yet filled that a body could be in, by key. */
function holesOf(bot: Bot, wrong: readonly BuildCell[]): Map<number, Vec3> {
  const holes = new Map<number, Vec3>();
  for (const { position } of wrong) {
    if (!obstructs(bot, bot.blockAt(asVec3(position)))) holes.set(keyOf(position), asVec3(position));
  }
  return holes;
}

/**
 * Breadth first through the holes, from every cell of `queue` at once: each hole newly reached gets the value of the one
 * it is reached from plus `step`, and joins the queue (read as it grows).
 */
function spread(holes: ReadonlyMap<number, Vec3>, queue: Vec3[], values: Map<number, number>, step: number): void {
  for (const at of queue) {
    for (const way of NEIGHBOURS) {
      const key = keyOf(at.plus(way));
      const next = holes.get(key);
      if (next === undefined || values.has(key)) continue;
      values.set(key, values.get(keyOf(at))! + step);
      queue.push(next);
    }
  }
}

/**
 * The refill's cells worth going to: the deepest holes of each run of holes, a run being holes that touch. `wrong` are its
 * cells not yet filled. A hole beside a passable cell that is none of them is a mouth, each step through the holes from a
 * mouth is one deeper, and a pocket with no mouth has no depth. Filling the deepest of a run first shuts no other hole of
 * it in (rf-1: lowest first sealed those behind it); taken per run, the bot finishes one before it walks to the next.
 */
function deepest(bot: Bot, wrong: readonly BuildCell[], workable: readonly BuildCell[]): BuildCell[] {
  const holes = holesOf(bot, wrong);
  const mouths = [...holes.values()].filter((at) => NEIGHBOURS.some((way) => {
    const next = at.plus(way);
    return !holes.has(keyOf(next)) && !obstructs(bot, bot.blockAt(next));
  }));
  const depths = new Map<number, number>(mouths.map((at) => [keyOf(at), 0]));
  spread(holes, mouths, depths, 1);
  const runs = new Map<number, number>();
  for (const [key, at] of holes) {
    if (runs.has(key)) continue;
    runs.set(key, key);
    spread(holes, [at], runs, 0);
  }
  const depth = (cell: BuildCell) => depths.get(keyOf(cell.position)) ?? -1;
  const run = (cell: BuildCell) => runs.get(keyOf(cell.position)) ?? keyOf(cell.position);
  const most = new Map<number, number>();
  for (const cell of workable) most.set(run(cell), Math.max(most.get(run(cell)) ?? -1, depth(cell)));
  return workable.filter((cell) => depth(cell) === most.get(run(cell)));
}

/**
 * The height a refill steps out to: one above the highest hole of the run its `feet` are in, the mouth of that pit;
 * where the feet stand in no hole, their own.
 */
export function pitExit(bot: Bot, wrong: readonly BuildCell[], feet: Vec3): number {
  const holes = holesOf(bot, wrong);
  if (!holes.has(keyOf(feet))) return feet.y;
  const run = [feet];
  spread(holes, run, new Map([[keyOf(feet), 0]]), 0);
  return Math.max(...run.map((at) => at.y)) + 1;
}

/**
 * Lowest first and nearest on a tie, so a wall rises from its supports; a scaffold take-down highest first, as a pillar
 * comes down from its top, and at one height the block the body rests on last, so a bridge on a pillar comes down before
 * the pillar's top; a refill keeps to its deepest holes (`deepest`).
 */
export function inWorkOrder(bot: Bot, mode: BuildMode, workable: readonly BuildCell[], wrong: () => readonly BuildCell[]): BuildCell[] {
  const from = bot.entity.position;
  const rise = mode === "scaffold" ? -1 : 1;
  const read = liveBlockReader(bot);
  const underBody = (cell: BuildCell) => Number(mode === "scaffold" && bodyDependsOnBlock(from, false, cell.position, read));
  return (mode === "refill" ? deepest(bot, wrong(), workable) : [...workable]).sort(
    (left, right) =>
      rise * (left.position.y - right.position.y) ||
      underBody(left) - underBody(right) ||
      asVec3(left.position).distanceTo(from) - asVec3(right.position).distanceTo(from),
  );
}
