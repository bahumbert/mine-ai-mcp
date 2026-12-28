// For build tests where the stance matters: a walk that ends only where the goal accepts, and a dig that drops the body.
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { Navigate } from "../navigation/index.js";
import { liveBlockReader } from "../navigation/mineflayer/world.js";
import type { BuildRequest } from "../navigation/processes/building/build-process.js";
import { bodyDependsOnBlock } from "../navigation/world/body-support.js";
import { flatWorld, observation } from "./navigation.js";

/** A walk that ends at the first of `stances` the goal accepts, working there; no accepted stance is no path. */
export function walkToStance(bot: Bot, stances: readonly Vec3[]): Navigate {
  return async ({ goal, onArrival }) => {
    const resolved = goal.resolve({ ...observation(), position: bot.entity.position });
    if (resolved.kind !== "active") return { status: "stopped", reason: resolved.observation, elapsedMs: 0 };
    const stance = stances.find((feet) => resolved.isSatisfied({ feet, remainingScaffolds: 0, overlayId: "" }, flatWorld()));
    if (stance === undefined) return { status: "stopped", reason: "no path", elapsedMs: 0 };
    bot.entity.position = stance.offset(0.5, 0, 0.5);
    await onArrival?.({ signal: undefined } as never);
    return { status: "completed", elapsedMs: 0 };
  };
}

export interface RecordedDig {
  readonly cell: string;
  /** Whether the body rested on the dug block. */
  readonly underBody: boolean;
}

/** `breakInPlace` recording each dig into `digs`. The fake has no gravity: a dug support brings the body one block down. */
export function fallingDig(bot: Bot, breakInPlace: BuildRequest["breakInPlace"], digs: RecordedDig[]): BuildRequest["breakInPlace"] {
  return async (options) => {
    const { x, y, z } = options.position;
    const underBody = bodyDependsOnBlock(bot.entity.position, false, options.position, liveBlockReader(bot));
    digs.push({ cell: `${x},${y},${z}`, underBody });
    const answer = await breakInPlace(options);
    if (underBody) bot.entity.position.y -= 1;
    return answer;
  };
}
