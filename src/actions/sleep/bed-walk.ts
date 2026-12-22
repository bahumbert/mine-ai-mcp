/**
 * Getting to a standing bed: whether it is used from where the bot stands, the walk up to it (enough to dig it) and, for a
 * use, the walk on to a spot that sees it (owner 2026-12-21: nothing through walls and doors, floors included).
 */
import type { Bot } from "mineflayer";
import { createMovements, nearGoal, type Goal, type NavigationRuntime } from "../../navigation/index.js";
import type { Position3 } from "../../utils/index.js";
import { waitForWorldAge } from "../../world/world-age.js";
import type { WorldBlock } from "../../world/index.js";
import { approachInSight, seenFromHere, type SightApproach, type SightWalk } from "../block-in-sight.js";
import { describeNavigation } from "../navigation-result.js";
import { bedHead } from "./bed-head.js";
import { findUnoccupiedBed } from "./bed-site.js";
import { bedCells } from "./own-beds.js";

export const BED_USE_DISTANCE = 3.2;
/**
 * A free bed is used from where the bot stands when its head lies within this many blocks of the bot in x and z, and in
 * y. Mineflayer's click box (`node_modules/mineflayer/lib/plugins/bed.js`, clickRange [2, -3, -3, 2] by facing) holds at
 * least -3..+2 in x and z for every facing, and -2..+2 in y. The server measured 2.0 blocks above the bed: slept 3/3;
 * 2.5 above: refused 0/3 (`.agent/plans/2026-11-08-p4-10-upkeep-purpose-a6.md`, Cause; `.agent/reports/2026-11-29-sleep-far-bed-analysis.md`).
 * The x and z limits and the bot below the bed are not measured on the server **(unverified)**.
 */
const BED_USABLE_RANGE = 2;
const BED_ROUTE_TIMEOUT_MS = 30_000;
/** Complete cave walks' worst ticks/block x 1.5, rounded up (bed-walks report, B1, 2026-12-05). */
export const BED_ROUTE_TICKS_PER_BLOCK = 14.41;
const BED_ROUTE_BACKSTOP_TPS = 5;
/**
 * Server ticks the walk to a spot that sees a bed may take. The way round a wall has no tie to the straight line to the
 * bed, so it is the 30 s of `BED_ROUTE_TIMEOUT_MS` at 20 tps rather than a rate per block: ten times the 60 ticks
 * measured on the fake round a wall 17 blocks long, at 20 tps (20 ticks at 10 tps; world age moves in steps of 20).
 */
const BED_SIGHT_WALK_TICKS = 600;

/** Whether feet at `feet` are in the click range of the bed with its head at `head`: x and z on the floored cell, y unfloored. */
export function inBedClickRange(feet: Position3, head: Position3): boolean {
  return (
    Math.abs(Math.floor(feet.x) - head.x) <= BED_USABLE_RANGE &&
    Math.abs(Math.floor(feet.z) - head.z) <= BED_USABLE_RANGE &&
    Math.abs(feet.y - head.y) <= BED_USABLE_RANGE
  );
}

/** Whether either half of the bed stands in the bot's sight from where it stands: a bed behind a wall is not used from here. */
export function bedSeenFromHere(bot: Bot, bed: WorldBlock): boolean {
  const { foot, head } = bedCells(bed);
  return seenFromHere(bot, foot) || seenFromHere(bot, head);
}

/**
 * A bed the bot can sleep in from where it stands: in its click range, the block itself clickable (`bot.canDigBlock`,
 * `digging.js`, which `bed.js` asks of the block it is given: the foot of a resumed sleep), and a half of it in sight.
 */
export function usableFromHere(bot: Bot, block: WorldBlock): boolean {
  return inBedClickRange(bot.entity.position, bedHead(block)) && bot.canDigBlock(block) && bedSeenFromHere(bot, block);
}

const isNear = (bot: Bot, bed: WorldBlock) => bot.entity.position.distanceTo(bed.position) <= BED_USE_DISTANCE;

/** Whether using `bed` means walking first: not usable from here, and beyond `BED_USE_DISTANCE` or out of sight. */
export function needsWalkTo(bot: Bot, bed: WorldBlock): boolean {
  return !usableFromHere(bot, bed) && !(isNear(bot, bed) && bedSeenFromHere(bot, bed));
}

/** `goal` narrowed to cells in the click range of the bed with its head at `head`: a spot that only sees it from farther is no arrival. */
function withinBedClickRange(goal: Goal, head: Position3): Goal {
  return {
    resolve(observation) {
      const resolved = goal.resolve(observation);
      if (resolved.kind !== "active") return resolved;
      const { endpoints: _enumerated, ...rest } = resolved;
      return { ...rest, isSatisfied: (node, world) => resolved.isSatisfied(node, world) && inBedClickRange(node.feet, head) };
    },
  };
}

const UNSEEN = "the bed is behind a wall from every spot reached";

/** Why the bed could not be seen after the walk: the `approachInSight` answer that is not `in_sight`, as a reason. */
function unseenBedReason(approach: SightApproach): string {
  switch (approach.kind) {
    case "in_sight":
      return "the spot reached sees the bed from too far to use it";
    case "absent":
      return "the bed is no longer there";
    case "unloaded":
      return "the bed's cell is not loaded";
    case "not_in_sight":
      return UNSEEN;
    case "walk_failed":
      return `${UNSEEN} (${approach.route})`;
    case "route_stopped":
      return approach.route;
  }
}

/** The steps of one walk to a bed: they walk with `walk`, which `stopped` cuts, and answer why they failed, or null. */
type BedWalkSteps = (walk: SightWalk, stopped: AbortSignal) => Promise<string | null>;

/** How a walk to a bed ended: why it did not reach the bed (null: it did), and whether the real-time backstop cut it. */
interface BedWalkOutcome {
  readonly reason: string | null;
  /** The server did not tick the budget within the real-time bound (stopped, or very slow): a further walk would wait its own bound the same way. */
  readonly backstopped: boolean;
}

const ARRIVED: BedWalkOutcome = { reason: null, backstopped: false };

/** Run `steps` under a deadline of `ticks` server ticks, with a real-time backstop; their outcome, a throw's message as the reason. */
async function walkUnderDeadline(bot: Bot, navigation: NavigationRuntime, ticks: number, signal: AbortSignal | undefined, steps: BedWalkSteps): Promise<BedWalkOutcome> {
  const timeoutMs = Math.max(BED_ROUTE_TIMEOUT_MS, ticks * 1_000 / BED_ROUTE_BACKSTOP_TPS);
  const stopped = new AbortController();
  let backstopped = false;
  const deadline = waitForWorldAge(bot, ticks, { wallMs: timeoutMs, signal: stopped.signal }).then(
    (result) => {
      backstopped = result !== "moved";
      stopped.abort(backstopped ? "Bed walk real-time backstop expired." : `Bed walk exceeded ${ticks} server ticks.`);
    },
    () => undefined, // The route's finally aborts and joins this waiter on every exit.
  );
  const walk: SightWalk = (goal, { allowDigging }) =>
    navigation.navigate({
      movements: createMovements(bot, allowDigging ? undefined : { allowDigging: false }),
      goal,
      timeoutMs,
      stopSignal: stopped.signal,
      signal,
    });
  let reason: string | null;
  try {
    reason = await steps(walk, stopped.signal);
  } catch (cause) {
    signal?.throwIfAborted();
    reason = cause instanceof Error ? cause.message : String(cause);
  } finally {
    stopped.abort();
    await deadline;
  }
  return { reason, backstopped };
}

/**
 * Walk within use distance of the bed, what digging it needs; the deadline grows with the distance. The reason it could
 * not be reached, or null (at once when it is used from here).
 */
export async function walkToBed(bot: Bot, navigation: NavigationRuntime, bed: WorldBlock, signal?: AbortSignal): Promise<string | null> {
  return (await walkToBedOutcome(bot, navigation, bed, signal)).reason;
}

/** `walkToBed` with whether the real-time backstop cut it. */
async function walkToBedOutcome(bot: Bot, navigation: NavigationRuntime, bed: WorldBlock, signal?: AbortSignal): Promise<BedWalkOutcome> {
  if (usableFromHere(bot, bed) || isNear(bot, bed)) return ARRIVED;
  const ticks = Math.ceil(bot.entity.position.distanceTo(bed.position) * BED_ROUTE_TICKS_PER_BLOCK);
  return walkUnderDeadline(bot, navigation, ticks, signal, async (walk) => {
    const route = await walk(nearGoal({ x: bed.position.x, y: bed.position.y, z: bed.position.z }, 2), { allowDigging: true });
    return isNear(bot, bed) ? null : describeNavigation(route);
  });
}

/**
 * From near the bed, walk with no digging to a spot that sees one of its halves and is in its click range: the half the
 * scan found first, then the other. The outcome: the reason no such spot was reached, or null, and the backstop's cut.
 */
async function walkToSeeBed(bot: Bot, navigation: NavigationRuntime, bed: WorldBlock, signal?: AbortSignal): Promise<BedWalkOutcome> {
  if (!needsWalkTo(bot, bed)) return ARRIVED;
  const { foot, head } = bedCells(bed);
  const halves = bed.position.equals(head) ? [head, foot] : [foot, head];
  return walkUnderDeadline(bot, navigation, BED_SIGHT_WALK_TICKS, signal, async (walk, stopped) => {
    const toUseSpot: SightWalk = (goal, options) => walk(options.allowDigging ? goal : withinBedClickRange(goal, bedHead(bed)), options);
    let reason: string | null = null;
    for (const half of halves) {
      const approach = await approachInSight(bot, half, toUseSpot);
      if (!needsWalkTo(bot, bed)) return null;
      // A walk the deadline cut tells nothing of the wall.
      if (stopped.aborted) return String(stopped.reason);
      reason ??= unseenBedReason(approach);
    }
    return reason;
  });
}

/** Walk to the bed to use it: up to it, then to a spot that sees it. The reason it could not be reached and seen, or null. */
export async function approachBed(bot: Bot, navigation: NavigationRuntime, bed: WorldBlock, signal?: AbortSignal): Promise<string | null> {
  return (await approachBedOutcome(bot, navigation, bed, signal)).reason;
}

/** `approachBed` with whether the real-time backstop cut the walk that failed. */
async function approachBedOutcome(bot: Bot, navigation: NavigationRuntime, bed: WorldBlock, signal?: AbortSignal): Promise<BedWalkOutcome> {
  const toBed = await walkToBedOutcome(bot, navigation, bed, signal);
  return toBed.reason === null ? walkToSeeBed(bot, navigation, bed, signal) : toBed;
}

/**
 * `approachBed`; when `first` is not reached and seen, then each further free bed `takes` accepts, nearest first and each
 * once (the scan is `findUnoccupiedBed`'s, each walk keeps `approachBed`'s own bounds). A walk the real-time backstop cut
 * ends the search: the server did not tick the budget within the real-time bound (stopped, or very slow), so each further
 * bed would wait its backstop the same way. The bed reached, or why `first` was not.
 */
export async function approachFreeBed(
  bot: Bot,
  navigation: NavigationRuntime,
  first: WorldBlock,
  takes: ((block: WorldBlock) => boolean) | undefined,
  signal?: AbortSignal,
): Promise<{ readonly reached: WorldBlock } | { readonly unreached: string }> {
  const firstWalk = await approachBedOutcome(bot, navigation, first, signal);
  if (firstWalk.reason === null) return { reached: first };
  const unreached = firstWalk.reason;
  if (firstWalk.backstopped) return { unreached };
  const tried = new Set<string>();
  const markTried = (bed: WorldBlock) => {
    const { foot, head } = bedCells(bed);
    tried.add(String(foot)).add(String(head));
  };
  markTried(first);
  for (;;) {
    // A bed no spot sees is refused with no walk, so nothing else in this loop would see the stop.
    signal?.throwIfAborted();
    const bed = takes ? findUnoccupiedBed(bot, (block) => !tried.has(String(block.position)) && takes(block)) : null;
    if (!bed) return { unreached };
    markTried(bed);
    const walk = await approachBedOutcome(bot, navigation, bed, signal);
    if (walk.reason === null) return { reached: bed };
    if (walk.backstopped) return { unreached };
  }
}
