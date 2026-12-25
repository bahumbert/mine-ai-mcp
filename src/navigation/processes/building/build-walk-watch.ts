// Ends a build whose route walks to and fro with nothing placed or dug: the build's idle rule counts passes, and one route can be all of them.
import type { Bot } from "mineflayer";
import type { BuildRequest } from "./build-process.js";

interface Column {
  readonly x: number;
  readonly z: number;
}

/** Changes into one column, with no progress between, that make a walk to and fro: 8 leaves room for replans after world changes. */
const ENTRIES_OF_A_LOOP = 8;

/**
 * Counts the changes into each x/z column the body stands in since the progress count last changed. A count, not a
 * time: a long dig enters no column, and a walk to a far cell enters each column once (run 64, Theo: 8 minutes).
 */
export class BuildWalkWatch {
  #progress: number | undefined;
  #at: Column | undefined;
  readonly #entries = new Map<string, number>();

  /** The body stands at `x`, `z` with this much done: the column just entered and the one left, on the eighth entry of one. */
  stood(x: number, z: number, progress: number): { a: Column; b: Column } | null {
    const column = { x: Math.floor(x), z: Math.floor(z) };
    const left = this.#at;
    this.#at = column;
    if (progress !== this.#progress) {
      this.#progress = progress;
      this.#entries.clear();
      return null;
    }
    if (left === undefined || (left.x === column.x && left.z === column.z)) return null;
    const key = `${column.x},${column.z}`;
    const entries = (this.#entries.get(key) ?? 0) + 1;
    this.#entries.set(key, entries);
    return entries < ENTRIES_OF_A_LOOP ? null : { a: column, b: left };
  }
}

/**
 * The request of one build attempt with its routes watched: a walk to and fro aborts the request's stop signal with
 * what was counted, so every stop path of the build ends it as it ends on a caller's stop; `looped` says that it did.
 * `done` is the build's own progress count; the route's placements and digs are counted here. In the air or in water
 * (a bob) nothing is counted.
 */
export function watchWalk(bot: Bot, request: BuildRequest, done: () => number): { readonly request: BuildRequest; looped(): boolean } {
  const watch = new BuildWalkWatch();
  const loop = new AbortController();
  const stopSignal = request.stopSignal ? AbortSignal.any([request.stopSignal, loop.signal]) : loop.signal;
  let routeChanges = 0;
  const look = () => {
    if (!bot.entity.onGround || (bot.entity as { isInWater?: boolean }).isInWater === true) return;
    const found = watch.stood(bot.entity.position.x, bot.entity.position.z, done() + routeChanges);
    if (found === null) return;
    const { a, b } = found;
    // What was counted only: the next step depends on who asked for the build.
    loop.abort(`walked to and fro: entered column ${a.x},${a.z} ${ENTRIES_OF_A_LOOP} times, last from ${b.x},${b.z}, with nothing placed or dug`);
  };
  const watched: BuildRequest = {
    ...request,
    stopSignal,
    route: async (options) => {
      bot.on("physicsTick", look);
      try {
        return await request.route({
          ...options,
          onPlacement: (placement) => {
            routeChanges += 1;
            options.onPlacement?.(placement);
          },
          onBreakConfirmed: (position, stateId) => {
            routeChanges += 1;
            options.onBreakConfirmed?.(position, stateId);
          },
        });
      } finally {
        bot.removeListener("physicsTick", look);
      }
    },
  };
  // The walk's stop only when it came first: after a caller's stop the build ends with the caller's reason.
  return { request: watched, looped: () => loop.signal.aborted && stopSignal.reason === loop.signal.reason };
}
