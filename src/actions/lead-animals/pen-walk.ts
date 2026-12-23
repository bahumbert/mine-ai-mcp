/**
 * The straight walk inside a pen (plan 2026-12-14-animal-farm-capture-a3 task b5a): one walk along one axis, forward held, sprint off, the look forced at the target, no
 * navigation route (a route could open a shut gate, `src/navigation/mineflayer/world.ts:121-137`). It is the walk the pen exit check measured (`walkAlong` of
 * `tests/minecraft/contract/checks/animal-follow-scene.ts`, facts `animal-pen-exit.md`): the key is lifted `PEN_STOP_SHORT` before the target and the body glides on.
 * With the food held the walk goes in legs of `LEAD_LEG` with a wait for the followers after each but the last: the bot's client ticks 20 a second whatever the server
 * rate, so at 10 tps a one-go walk of 12 blocks leaves a follower 11 behind, past the 10 blocks it still comes from (facts `animal-farm.md` "Tempt and follow").
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { walkStraightUntil } from "../../navigation/index.js";
import { observedEyeHeight } from "../../world/block-visibility.js";
import type { FollowerWait } from "./lead-animals.js";
import { LEAD_LEG } from "./lead-constants.js";

/** Blocks before the target the key is lifted at: the body glides on (the walk the exit check measured, `STOP_SHORT` there). */
export const PEN_STOP_SHORT = 0.2;
/** Server ticks one straight walk (a leg) may take: 5 blocks are 23 client ticks at the body's own pace, whatever the server rate (the exit check's `LEG_TICKS`). */
export const PEN_LEG_TICKS = 60;

type Axis = "x" | "z";

/** One leg of a walk: its planned length, whether the bot got there within the budget, and the wait for the followers after it (null: none, it was the last). */
export interface PenLegRow {
  readonly length: number;
  readonly reached: boolean;
  readonly wait: FollowerWait | null;
}

/** How a walk ended: at the target (`reached`), or short of it at the budget or because the server's clock stopped (`stalled`), with the feet and each leg. */
export interface PenWalkEnd {
  readonly reached: boolean;
  readonly stalled: boolean;
  readonly feet: Vec3;
  readonly legs: readonly PenLegRow[];
}

const rounded = (blocks: number): number => Math.round(blocks * 1e6) / 1e6;

/**
 * One straight walk to a point along `axis` in the direction `sign`: done when the feet pass the point less `PEN_STOP_SHORT` on that axis, else at the budget (world ticks).
 * The key is lifted on the physics tick that passes it (not on the wait's own look), and on every way out.
 */
async function walkStraight(bot: Bot, point: { readonly x: number; readonly z: number }, axis: Axis, sign: number, budgetTicks: number, signal: AbortSignal | undefined): Promise<{ readonly reached: boolean; readonly stalled: boolean }> {
  const passed = () => sign * (bot.entity.position[axis] - point[axis]) >= -PEN_STOP_SHORT;
  if (passed()) return { reached: true, stalled: false };
  return await walkStraightUntil(bot, new Vec3(point.x, bot.entity.position.y + observedEyeHeight(bot.entity), point.z), passed, budgetTicks, signal);
}

/**
 * Walk from where the bot stands to `target` along `axis` (the other coordinate of the target is the look's, the walk is straight). With `afterLeg` (the food held) the walk
 * goes in legs of at most `LEAD_LEG` (5 is one leg, 5.01 two, the last the remainder) and each leg but the last is followed by `afterLeg`'s wait; a wait that ends on its bound
 * is no failure, the walk goes on. A leg that does not arrive within `budgetTicks` ends the walk with the feet reported. An abort rejects with its reason.
 */
export async function penWalk(
  bot: Bot,
  target: { readonly x: number; readonly z: number },
  axis: Axis,
  budgetTicks: number,
  signal: AbortSignal | undefined,
  afterLeg?: () => Promise<FollowerWait>,
): Promise<PenWalkEnd> {
  const start = bot.entity.position[axis];
  const sign = Math.sign(target[axis] - start);
  const count = Math.max(1, Math.ceil(Math.abs(target[axis] - start) / LEAD_LEG));
  const legs: PenLegRow[] = [];
  let planned = start;
  const end = (reached: boolean, stalled: boolean): PenWalkEnd => ({ reached, stalled, feet: bot.entity.position.clone(), legs });
  for (let leg = 1; leg <= count; leg += 1) {
    const last = leg === count;
    const coordinate = last ? target[axis] : start + sign * LEAD_LEG * leg;
    const point = axis === "x" ? { x: coordinate, z: target.z } : { x: target.x, z: coordinate };
    const length = rounded(Math.abs(coordinate - planned));
    planned = coordinate;
    const walked = await walkStraight(bot, point, axis, sign, budgetTicks, signal);
    if (!walked.reached) {
      legs.push({ length, reached: false, wait: null });
      return end(false, walked.stalled);
    }
    const wait = last || afterLeg === undefined ? null : await afterLeg();
    legs.push({ length, reached: true, wait });
    if (wait !== null && (wait.end === "stalled" || wait.end === "wall")) return end(false, true);
  }
  return end(true, false);
}
