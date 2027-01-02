// A hand-over is thrown at a recipient who stands still within reach: a tossed item can be taken only after its 40-tick
// pickup delay, so a recipient who is walking is elsewhere when it can be picked up
// (facts/relations-hand-off-2026-11.md "Hand-over hold").
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { observeMineflayerBlock } from "../../navigation/mineflayer/world.js";

/** World-age ticks the recipient must stay still for. The age moves in jumps of 20 with the server's time packets, so a stalled server never moves it. */
export const RECIPIENT_STILL_TICKS = 10;
/** The most (blocks: 3-D on land, across the plane over water) the recipient may be from the window's first sample and still count as still: an idle player's position packets jitter. */
export const RECIPIENT_STILL_EPSILON = 0.1;
/** The wall-clock bound of the whole approach and wait. */
export const RECIPIENT_WAIT_MS = 10_000;

export interface StillWait {
  /** Beyond this 3-D distance from the bot the recipient is `away`, unless `inStance` judges reach. */
  readonly range: number;
  /** Reach judged by the caller (the bot's feet, the recipient's feet): a hand-over weighs height, which a 3-D range does not. */
  readonly inStance?: (bot: Vec3, recipient: Vec3) => boolean;
  readonly stillTicks: number;
  readonly epsilon: number;
  readonly maxWallMs: number;
  readonly signal?: AbortSignal;
  /** Written by each wait: the feet heights it read over water at the end of its window (`StillStanding`), else null. */
  readonly standing?: StillStanding;
}

/** Where a recipient over water stands: the window's lowest feet height, as the last wait read it. */
export interface StillStanding {
  /** Of a wait that ended `still`; null until one has. */
  feetY: number | null;
  /** Of a wait that ended `away` because that height is out of the stance: the walk up goes there (review 2027-01-02). */
  awayFeetY?: number | null;
}

/**
 * Whether the feet cell or the one below the position holds water. A recipient over water bobs with the swell, so it is
 * judged in the plane and at the bottom of its bob (`awaitStillRecipient`, `trackRecipientMoves`).
 */
export function overWater(bot: Bot, position: Vec3): boolean {
  const feet = position.floored();
  return isWaterCell(bot, feet) || isWaterCell(bot, feet.offset(0, -1, 0));
}

function isWaterCell(bot: Bot, cell: Vec3): boolean {
  const block = bot.blockAt(cell);
  return block !== null && observeMineflayerBlock(block).traits.liquid === "water";
}

/** A water source block's surface sits this far above its floor: the vanilla fluid height, 8/9 of a block. */
const WATER_SURFACE_HEIGHT = 8 / 9;

/**
 * The height an item tossed onto the water over `position` floats at: the surface of the water column over its feet cell (or
 * the cell below, for feet in the air above the water), read up to the column's last water cell however deep it is. Null when
 * the position is not over water. An item floats, so a toss rests here, not at the bottom of the recipient's bob (review
 * 2027-01-02, watch line 2). **(unverified)** that a dropped item rests at this height: not measured; the surface is the
 * vanilla fluid height.
 */
export function waterSurfaceOver(bot: Bot, position: { readonly x: number; readonly y: number; readonly z: number }): number | null {
  const at = new Vec3(position.x, position.y, position.z);
  return overWater(bot, at) ? waterColumnEnd(bot, at, 1).y + WATER_SURFACE_HEIGHT : null;
}

/** The last water cell up (`step` 1) or down (-1) the column from the feet cell of a position over water, or the cell below it. */
function waterColumnEnd(bot: Bot, position: Vec3, step: 1 | -1): Vec3 {
  const feet = position.floored();
  let end = isWaterCell(bot, feet) ? feet : feet.offset(0, -1, 0);
  while (isWaterCell(bot, end.offset(0, step, 0))) end = end.offset(0, step, 0);
  return end;
}

/** The recipient's position at a standing feet height (`feetY`, null: where it is): the stance is judged there, not at the bob's peak. */
export function atStandingHeight(position: Vec3, feetY: number | null): Vec3 {
  return feetY === null ? position : position.offset(0, feetY - position.y, 0);
}

/**
 * Where a recipient's stance is judged: over water, at the standing feet height the last still wait read (the bottom of
 * its bob); on land, where it stands now. A recipient that left the water since then is judged where it is.
 */
export function standingFeet(bot: Bot, position: Vec3, standing: StillStanding): Vec3 {
  return overWater(bot, position) ? atStandingHeight(position, standing.feetY) : position;
}

/** The height a wait has read for a recipient over water, out of the stance or in it; null with none read. */
export function readFeetY(standing: StillStanding): number | null {
  return standing.feetY ?? standing.awayFeetY ?? null;
}

/**
 * The feet a walk up judges: over water, the height a wait read. Before any has, the bob's height is the wait's to judge, so
 * only the plane counts, at the giver's own height (a recipient at the peak is not walked away from).
 */
export function walkFeet(bot: Bot, position: Vec3, standing: StillStanding): Vec3 {
  return overWater(bot, position) ? atStandingHeight(position, readFeetY(standing) ?? bot.entity.position.y) : position;
}

/** Feet farther above the giver's than this are no peak of a bob: the widest in the tests is 1.9, none measured on a server. */
const BOB_RISE_MAX = 2;

/**
 * The feet a refusal names: over water, the height a wait read. With none read, the height nearest the giver's that a
 * floating recipient can come down to: their own when below the giver or more than a bob above, never under the water's
 * bottom.
 */
export function refusalFeet(bot: Bot, position: Vec3, standing: StillStanding): Vec3 {
  if (!overWater(bot, position)) return position;
  const read = readFeetY(standing);
  if (read !== null) return atStandingHeight(position, read);
  if (position.y - bot.entity.position.y > BOB_RISE_MAX) return position;
  const lowest = Math.max(waterColumnEnd(bot, position, -1).y, Math.min(position.y, bot.entity.position.y));
  return atStandingHeight(position, lowest);
}

/** How far the recipient moved from `from` to `to`: across the plane alone over water, where a bob is no move; in 3-D on land. */
function movedBetween(from: Vec3, to: Vec3, over: boolean): number {
  return over ? Math.hypot(to.x - from.x, to.z - from.z) : from.distanceTo(to);
}

/** `still`: moved no more than `epsilon` over `stillTicks` of world age; `away`: beyond `range`; `left`: not observed; `timeout`: the wall bound. */
export type StillOutcome = "still" | "away" | "left" | "timeout";

/**
 * Wait, one client tick at a time, for the named player to stand still within `range`. A sample beyond `epsilon` of the
 * window's first one starts a new window there, so a slow drift never adds up to stillness. The world age moves in jumps of 20,
 * so a window must also span `stillTicks` client ticks: one begun just before a time packet is not ten ticks of stillness. The wall-clock timer, not the
 * ticks, ends a wait on a client whose ticks stopped or a server whose age does not move.
 */
export function awaitStillRecipient(bot: Bot, name: string, wait: StillWait): Promise<StillOutcome> {
  const { signal } = wait;
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<StillOutcome>((resolve, reject) => {
    // Written again by this wait: one that reads no height leaves none behind.
    if (wait.standing) Object.assign(wait.standing, { feetY: null, awayFeetY: null });
    let window: { readonly position: Vec3; readonly age: number; ticks: number; lowestY: number } | null = null;
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      bot.off("physicsTick", onTick);
      signal?.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = () => finish(() => reject(signal?.reason));
    const timer = setTimeout(() => finish(() => resolve("timeout")), wait.maxWallMs);
    const inReachOf = (feet: Vec3): boolean =>
      wait.inStance ? wait.inStance(bot.entity.position, feet) : bot.entity.position.distanceTo(feet) <= wait.range;
    const onTick = () => {
      const entity = bot.players[name]?.entity;
      if (!entity) return finish(() => resolve("left"));
      const over = overWater(bot, entity.position);
      // Over water the bob's height is not judged sample by sample (the bob passes the peak): only the plane is, and the
      // height is judged once, at the window's lowest feet height, when the window completes.
      if (!inReachOf(over ? atStandingHeight(entity.position, bot.entity.position.y) : entity.position)) return finish(() => resolve("away"));
      const age = bot.time.age;
      if (age === null || age === undefined) return; // no time packet yet: nothing counts as time passed
      if (window === null || movedBetween(window.position, entity.position, over) > wait.epsilon) {
        window = { position: entity.position.clone(), age, ticks: 0, lowestY: entity.position.y };
        return;
      }
      window.lowestY = Math.min(window.lowestY, entity.position.y);
      if (++window.ticks >= wait.stillTicks && age - window.age >= wait.stillTicks) {
        const feetY = over ? window.lowestY : null;
        if (!inReachOf(atStandingHeight(entity.position, feetY))) {
          if (wait.standing) wait.standing.awayFeetY = feetY;
          return finish(() => resolve("away"));
        }
        if (wait.standing) wait.standing.feetY = feetY;
        finish(() => resolve("still"));
      }
    };
    bot.on("physicsTick", onTick);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** How long after a move the recipient still counts as moving: one who stepped and then stood still for longer is a still one. */
export const RECIPIENT_MOVED_RECENTLY_MS = 2_000;

/**
 * Whether the named player moved more than `epsilon` within the last `RECIPIENT_MOVED_RECENTLY_MS`, sampled each physics
 * tick and at the asking: a recipient who paces is moving even when back where they began, one who jitters, or who stepped
 * once and then stood still, is not. Released with `using`.
 */
export function trackRecipientMoves(bot: Bot, name: string, epsilon: number): { readonly moved: boolean } & Disposable {
  let origin: Vec3 | null = null;
  let lastMoveAt: number | null = null;
  const sample = () => {
    const entity = bot.players[name]?.entity;
    if (!entity) return;
    if (origin === null) origin = entity.position.clone();
    else if (movedBetween(origin, entity.position, overWater(bot, entity.position)) > epsilon) {
      origin = entity.position.clone();
      lastMoveAt = performance.now();
    }
  };
  sample();
  bot.on("physicsTick", sample);
  return {
    get moved() {
      sample();
      return lastMoveAt !== null && performance.now() - lastMoveAt < RECIPIENT_MOVED_RECENTLY_MS;
    },
    [Symbol.dispose]: () => void bot.off("physicsTick", sample),
  };
}
