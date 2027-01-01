/** The falls that hurt a build's own body: how far it may drop, and the damage the server has not told yet. */
import type { Bot } from "mineflayer";
import { readCriticalHealth } from "../../../survival/state/combat-policy.js";
import { asVec3 } from "../../../utils/index.js";
import { SERVER_ANSWER_TICKS, serverPacedWallMs, waitForWorldAge } from "../../../world/world-age.js";
import { liveBlockReader } from "../../mineflayer/world.js";
import { DEFAULT_MAXIMUM_DROP } from "../../mineflayer/movement-policy.js";
import { breakWouldHurtByFall, standsOverDropOnlyOn } from "../../world/body-support.js";
import type { BlockPosition, Position3 } from "../../world/world.js";
import { digsClear, type BuildCell } from "./build-cell.js";
import { keyOf } from "./build-enclosure.js";
import type { BuildRequest } from "./build-process.js";

/** Server ticks from the dig to the damage: the longest fall lands in under 40, then the server answers. */
const FALL_AND_ANSWER_TICKS = 2 * SERVER_ANSWER_TICKS;

/** The longest fall, in blocks, that leaves the body its critical health: the game takes one health for each block past the safe drop. */
export function longestFall(bot: Bot): number {
  return DEFAULT_MAXIMUM_DROP + Math.max(0, Math.floor(bot.health - readCriticalHealth(bot)));
}

/**
 * Whether a dig cuts the way back: carried over too long a fall by nothing but what `comesOut` (in a take-down, what the
 * build placed), the body digs none of it. A cell asked to be air at the feet or over them is no floor of that way.
 */
export function cutsTheWayBack(
  bot: Bot, takingDown: BuildRequest["takingDown"], cell: BuildCell, standing: Position3, comesOut: (key: number) => boolean,
): boolean {
  if (takingDown ? !takingDown.cells.has(keyOf(cell.position)) : !digsClear(cell) || cell.position.y >= standing.y) return false;
  const own = (at: BlockPosition) => (takingDown ? takingDown.placed.has(keyOf(at)) : comesOut(keyOf(at)));
  return standsOverDropOnlyOn({ blockAt: liveBlockReader(bot) }, standing, own, longestFall(bot), bot.entity.position.y);
}

interface UntoldFall {
  readonly fromY: number;
  /** The world age when the block came out. */
  readonly age: number | undefined;
  /** The last health seen before the landing. */
  health: number;
}

/** Kept by bot: a reflex may cut the build during the fall, and each round of a take-down has its own `BuildProgress`. */
const untold = new WeakMap<Bot, UntoldFall>();

/** Whether a dig drops the body, from where it is or where it lands, more than `maximum` blocks. */
function dropsBody(bot: Bot, target: BlockPosition, maximum: number): boolean {
  return breakWouldHurtByFall({ blockAt: liveBlockReader(bot) }, bot.entity.position, target, maximum);
}

/**
 * Before a dig of the body's own floor, wait until the server has told the damage of the fall a dig just caused, so this
 * one is judged by the health that is left. False, at once, for any other dig and when no such fall is open. A fall
 * whose damage never comes (water, hay) ends by server ticks.
 */
export async function awaitFallDamage(bot: Bot, target: BlockPosition, stopSignal?: AbortSignal, signal?: AbortSignal): Promise<boolean> {
  const fall = untold.get(bot);
  if (!fall || !dropsBody(bot, target, 0)) return false;
  const told = () => {
    if (stopSignal?.aborted) return true;
    const landed = bot.entity.onGround && bot.entity.position.y < fall.fromY - DEFAULT_MAXIMUM_DROP;
    if (!landed) fall.health = bot.health;
    return landed && bot.health < fall.health;
  };
  const passed = fall.age === undefined ? 0 : (bot.time.age ?? fall.age) - fall.age;
  await waitForWorldAge(bot, Math.max(0, FALL_AND_ANSWER_TICKS - passed), { wallMs: serverPacedWallMs(FALL_AND_ANSWER_TICKS), signal, until: told });
  if (!stopSignal?.aborted) untold.delete(bot);
  return true;
}

/**
 * Run a dig. One that drops the body far enough to hurt it is cut (null) when health lost meanwhile makes the fall too
 * long, and leaves its fall for `awaitFallDamage`.
 */
export async function digWatchingFall<T>(
  bot: Bot, target: BlockPosition, signal: AbortSignal | undefined, dig: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T | null> {
  if (!dropsBody(bot, target, DEFAULT_MAXIMUM_DROP)) return dig(signal);
  const name = bot.blockAt(asVec3(target))?.name;
  const fromY = bot.entity.position.y;
  const tooLong = new AbortController();
  const look = () => {
    if (dropsBody(bot, target, longestFall(bot))) tooLong.abort(new Error("the fall is too long for the health that is left"));
  };
  bot.on("health", look);
  try {
    return await dig(signal ? AbortSignal.any([signal, tooLong.signal]) : tooLong.signal);
  } catch (error) {
    if (tooLong.signal.aborted && !signal?.aborted) return null;
    throw error;
  } finally {
    bot.removeListener("health", look);
    if (bot.blockAt(asVec3(target))?.name !== name) untold.set(bot, { fromY, age: bot.time.age, health: bot.health });
  }
}
