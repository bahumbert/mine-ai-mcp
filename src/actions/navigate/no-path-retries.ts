/**
 * What a navigate route with no path tries before it gives up (spec 2026-11-29-destructive-orders-rest, Design C): once
 * more with a fallback scaffold block, then, for a held walk (its search stayed within 5 blocks of its start) with no common
 * block, once more with the logs it carries as its last step; then, for a bot shut in by protected regions not its own, a
 * leg out of them. The leg out first keeps every region refused (a room with an open door is walked out of); only when
 * that finds no path either does it open the regions holding the start, for that one leg, then plan the asked route again
 * with them refused. Once per leg of the call; the result says what was opened.
 */
import type { Bot } from "mineflayer";
import { outsideRegionsGoal, type Goal, type MovementPolicy, type Navigate, type NavigationResult } from "../../navigation/index.js";
import type { MineflayerMovementPolicyOptions } from "../../navigation/mineflayer/movement-policy.js";
import { openRegionKey } from "../../navigation/mineflayer/movement-policy.js";
import { navigationFeet } from "../../navigation/world/block-geometry.js";
import { protectedRegionAt, readProtectedRegions, type ProtectedRegion } from "../../world/protected-regions.js";
import { describeOpenedRegion, navigateOutcomes, type NavigateRequest, type NavigateResult, type OpenedRegion } from "./contract.js";
import type { ScaffoldFallback } from "../../navigation/mineflayer/movement-policy-options.js";
import { keptScaffoldOption, logsStepFor, scaffoldFallbackFor } from "./keep-items.js";

/** What the retries read and record on the navigate leg. */
export interface NoPathLeg {
  readonly bot: Bot;
  readonly request: NavigateRequest;
  readonly dependencies: { readonly createMovements: (bot: Bot, options?: MineflayerMovementPolicyOptions) => MovementPolicy };
  /** The navigate call's lifetime, shared by its legs: what a leg out opens is recorded for the whole call. */
  readonly lifetime: AbortSignal;
  /** Scaffold stock before the route, by item: the fallback block is added when it is used. */
  readonly scaffoldInventoryBefore: Map<string, number>;
  /** The leg out of foreign regions was tried: never twice in one leg. */
  regionExitTried: boolean;
}

const openedByCall = new WeakMap<AbortSignal, readonly OpenedRegion[]>();

/**
 * The regions the legs out of one navigate call opened (by its lifetime), for every leg's evidence: a call that goes on
 * through a further leg (a climb, a crossing) still says what it opened, as its digs (`digCounterOf`).
 */
export function regionsOpenedBy(lifetime: AbortSignal): readonly OpenedRegion[] {
  return openedByCall.get(lifetime) ?? [];
}

const heldByCall = new WeakSet<AbortSignal>();

/** `navigate` noting the held routes of one navigate call (by its lifetime): every route of its legs, a swim to land included. */
export function recordingHeldRoutes(navigate: Navigate, lifetime: AbortSignal): Navigate {
  return async (options) => {
    const route = await navigate(options);
    if (route.status === "stopped" && route.held === true) heldByCall.add(lifetime);
    return route;
  };
}

/** The call's result with `held` when one of its routes was held, whichever leg or stop it came from (as `regionsOpenedBy`). */
export function withHeldMark(result: NavigateResult, lifetime: AbortSignal): NavigateResult {
  return heldByCall.has(lifetime) ? { ...result, navigation: { ...result.navigation, held: true as const } } : result;
}

/**
 * One planned and walked route of the leg to `goal`: with the request's movements (plus the fallback scaffold), or with
 * `movements`. `logsStepFollows`: a no-path held here is followed by its logs attempt (only the leg's first asked route).
 */
export type RouteAttempt = (goal: Goal, options: { readonly scaffoldFallback: ScaffoldFallback; readonly movements?: MovementPolicy; readonly logsStepFollows?: boolean }) => Promise<NavigationResult>;

/** The movement options a navigate request asks for: its dig and scaffold switches, its kept and reserved items, and its own plots when asked open. */
export function requestMovementOptions(request: NavigateRequest): MineflayerMovementPolicyOptions {
  return { scaffolding: request.scaffold, allowDigging: request.dig, ...keptScaffoldOption(request), ...(request.openOwnPlots && { openOwnPlots: true }) };
}

type StoppedRoute = Extract<NavigationResult, { status: "stopped" }>;
const noPath = (route: NavigationResult): route is StoppedRoute => route.status === "stopped" && route.calculationFailed === true;
const withElapsed = (route: NavigationResult, earlierMs: number): NavigationResult => ({ ...route, elapsedMs: route.elapsedMs + earlierMs });

/** The regions holding the bot's feet or head cell that are not its own (own: stored by it, for itself, as `movement-policy.ts`). */
function foreignRegionsHolding(bot: Bot): ProtectedRegion[] {
  const feet = navigationFeet(bot.entity.position, bot.entity.onGround);
  const cells = [feet, { x: feet.x, y: feet.y + 1, z: feet.z }];
  return readProtectedRegions(bot).filter((region) =>
    cells.some((cell) => protectedRegionAt([region], bot.game.dimension, cell.x, cell.y, cell.z, bot.username) !== null));
}

/**
 * After the asked route (`route`) found no path: once more with the fallback scaffold when the request's list holds no
 * block carried; a held walk with no common block either is planned once more with a carried log as its last step
 * (`"with_logs"`); then the leg out of foreign regions. Returns the last asked route, its time summed with the legs'.
 */
export async function retryAfterNoPath(leg: NoPathLeg, route: NavigationResult, attempt: RouteAttempt, goal: Goal): Promise<NavigationResult> {
  const { bot, request } = leg;
  // No path and none of the policy's scaffold blocks carried (a bot stranded on a perch with only stone): plan
  // once more with the common block it holds the most of, and report the stock it spends beside the others.
  let made: ScaffoldFallback = false;
  const fallback = noPath(route) ? scaffoldFallbackFor(bot, request) : null;
  if (fallback !== null) {
    leg.scaffoldInventoryBefore.set(fallback.name, bot.inventory.count(fallback.type, null));
    route = withElapsed(await attempt(goal, { scaffoldFallback: true }), route.elapsedMs);
    made = true;
  }
  // A held walk (no move of more than 5 blocks from where it stands) with no common block: its last step is the log it carries.
  const logs = noPath(route) && route.held === true ? logsStepFor(bot, request) : null;
  if (logs !== null) {
    leg.scaffoldInventoryBefore.set(logs.name, bot.inventory.count(logs.type, null));
    route = withElapsed(await attempt(goal, { scaffoldFallback: "with_logs" }), route.elapsedMs);
    made = "with_logs";
  }
  if (!noPath(route) || leg.regionExitTried) return route;
  const foreign = foreignRegionsHolding(bot);
  if (foreign.length === 0) return route;
  leg.regionExitTried = true;
  return leaveForeignRegions(leg, { route, goal, scaffoldFallback: made }, foreign, attempt);
}

/**
 * Leg A with every region refused, then, when it finds no path, leg B with `foreign` opened; after either reaches
 * outside, the asked route (`asked`: its failed result, its goal and its scaffold fallback) once more. A leg out that
 * ends otherwise leaves the asked failure, with the leg's reason appended.
 */
async function leaveForeignRegions(
  leg: NoPathLeg,
  asked: { readonly route: StoppedRoute; readonly goal: Goal; readonly scaffoldFallback: ScaffoldFallback },
  foreign: readonly ProtectedRegion[],
  attempt: RouteAttempt,
): Promise<NavigationResult> {
  const { bot, request } = leg;
  const out = outsideRegionsGoal(foreign, bot.game.dimension);
  // A region with no `heldBy` or `peer` is one this bot stored (`ProtectedRegion`).
  const opened = foreign.map(({ heldBy = bot.username, regionId, owner, peer = false, village, seen }) => ({
    heldBy, regionId: peer ? null : regionId, owner, peer, ...(village === true && { village: true as const }), ...(seen === true && { seen: true as const }),
  }));
  let spentMs = asked.route.elapsedMs;
  let legOut = await attempt(out, { scaffoldFallback: false });
  spentMs += legOut.elapsedMs;
  if (noPath(legOut)) {
    const movements = leg.dependencies.createMovements(bot, { ...requestMovementOptions(request), openRegions: new Set(foreign.map(openRegionKey)) });
    legOut = await attempt(out, { scaffoldFallback: false, movements });
    spentMs += legOut.elapsedMs;
    if (legOut.status === "completed") openedByCall.set(leg.lifetime, [...regionsOpenedBy(leg.lifetime), ...opened]);
  }
  if (legOut.status === "completed") return withElapsed(await attempt(asked.goal, { scaffoldFallback: asked.scaffoldFallback }), spentMs);
  const area = opened.map(describeOpenedRegion).join(", ");
  return { ...asked.route, reason: `${asked.route.reason}${navigateOutcomes.regionNotLeft(area, legOut.reason)}`, elapsedMs: spentMs };
}
