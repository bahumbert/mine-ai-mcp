/** After a night slept to the morning, the bed `sleep` placed outside every protected region is broken and carried again (spec 2026-12-07-l4b-bed-take-back D1-D3, an owner exception to Rule #0). */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { createMovements, type NavigationRuntime } from "../../navigation/index.js";
import { hasInventorySpaceFor } from "../../world/inventory-capacity.js";
import { carriedCount } from "../../world/inventory-count.js";
import { findNewItemEntity, pickupObservedItem, snapshotEntityIds } from "../../world/item-pickup.js";
import { anyRegionAt, describeProtectedRegion } from "../../world/protected-regions.js";
import { MS_PER_ON_TIME_TICK, SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForWorldAge } from "../../world/world-age.js";
import type { WorldBlock } from "../../world/index.js";
import type { ActionContext } from "../action.js";
import { collectBlock } from "../collect-block/collect-block.js";
import { parseCollectBlockRequest } from "../collect-block/contract.js";
import { forgetPersonalRespawn } from "../portal-entry/respawn-knowledge.js";
import { isBedBlock } from "./bed-placement.js";
import { type BedTakeBack, sleepOutcomes } from "./contract.js";
import { type OwnBed, bedCells, forgetOwnBed, ownBedAt } from "./own-beds.js";
import { BED_ROUTE_TICKS_PER_BLOCK, approachBed } from "./sleep.js";

// Real 1.21.4 at 20 and 10 tps, 2026-12-07 (facts "Bed break", "Bed occupied at wake").
/** The half dug. Either half's break takes both and drops one bed item at the head cell (contract check `bed-break`). */
const BED_DROP_HALF: "head" | "foot" = "head";
/** Server ticks the drop may lead or trail the air change (contract check `bed-break`). */
export const BED_DROP_SPAWN_TICKS = 1;
/** Server ticks the bed still reads occupied after the wake (contract check `bed-wake-occupied`). */
export const BED_WAKE_OCCUPIED_TICKS = 1;
/** Farther than this from the bed's head, the bot walks back before it digs. */
const WALK_BACK_DISTANCE = 4;
const DROP_SEARCH_DISTANCE = 4;
const PICKUP_MIN_TIMEOUT_MS = 5_000;
const SERVER_WAIT = { wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS } as const;

/** What one take-back has done so far; `brokenAtAge` is the world age at which both halves were seen gone. */
export interface TakeBackState {
  readonly bed: OwnBed;
  carriedBefore: number | null;
  digStarted: boolean;
  brokenAtAge: number | null;
  /** The entities seen before the dig: an item among them is not the dropped bed. */
  baseline: ReadonlySet<number>;
}

export interface BedTakeBackOperations {
  takeBack(state: TakeBackState, context: ActionContext): Promise<BedTakeBack>;
}

/** What the sleep answer says of the slept bed. */
export interface SleptBedTakeBack {
  readonly takeBack: BedTakeBack;
  readonly sentence: string;
  /** False once the respawn record that named this bed is cleared. */
  readonly respawnKept: boolean;
}

function plainCell({ x, y, z }: Vec3) {
  return { x, y, z };
}

/** The bed is gone from the world: it is no longer ours, nor the respawn; true when the respawn record named it. */
function forgetBrokenBed(bot: Bot, bed: OwnBed): boolean {
  forgetOwnBed(bot, bed);
  return forgetPersonalRespawn(bot, [bed.head, bed.foot]);
}

/** The remembered bed that is exactly the slept one: both cells, since a bed sharing one cell is another bed. */
function ownBedSlept(bot: Bot, slept: WorldBlock): OwnBed | null {
  const { head, foot } = bedCells(slept);
  const own = ownBedAt(bot, head, slept.name);
  return own && own.head.equals(head) && own.foot.equals(foot) ? own : null;
}

/** Whether this very bed still stands; a cell that is not loaded says nothing (a dig then reports it). */
export function stillStands(bot: Bot, bed: OwnBed): boolean {
  const block = bot.blockAt(bed.head);
  if (block === null) return true;
  if (block.name !== bed.name) return false;
  const { head, foot } = bedCells(block);
  return head.equals(bed.head) && foot.equals(bed.foot);
}

/** Another player whose `sleeping_pos` names this head. The block's `occupied` flag is not read: ours may linger. */
function otherSleeperAt(bot: Bot, head: Vec3): string | null {
  const index = bot.registry.entitiesByName.player?.metadataKeys?.indexOf("sleeping_pos") ?? -1;
  if (index < 0) return null;
  for (const [username, player] of Object.entries(bot.players)) {
    if (username === bot.username) continue;
    const at = (player.entity?.metadata as unknown[] | undefined)?.[index] as { x: number; y: number; z: number } | null | undefined;
    if (at && at.x === head.x && at.y === head.y && at.z === head.z) return username;
  }
  return null;
}

/** Whether the own bed may be broken now, else why it is left (D1). Gone is asked first: a broken bed does not "stay" anywhere. */
export function judgeTakeBack(bot: Bot, bed: OwnBed): BedTakeBack | "take" {
  const position = plainCell(bed.head);
  if (!stillStands(bot, bed)) return { outcome: "gone", position };
  const region = anyRegionAt(bot, bed.head) ?? anyRegionAt(bot, bed.foot);
  if (region) return { outcome: "kept_region", position, region: describeProtectedRegion(region) };
  const sleeper = otherSleeperAt(bot, bed.head);
  if (sleeper !== null) return { outcome: "kept_occupied", position, detail: sleeper };
  if (!hasInventorySpaceFor(bot.inventory, new Set([bed.name]))) return { outcome: "kept_no_room", position };
  return "take";
}

/** The answer's sentence for one outcome; a failed take-back says whether the bed still stands (`broken`). */
function takeBackSentence(name: string, done: BedTakeBack, broken: boolean): string {
  const { takeBack } = sleepOutcomes;
  switch (done.outcome) {
    case "taken": return takeBack.taken(name, done.position);
    case "kept_region": return takeBack.keptRegion(name, done.position, done.region ?? "a protected region");
    case "kept_occupied": return takeBack.keptOccupied(name, done.position, done.detail ?? "another player");
    case "kept_no_room": return takeBack.keptNoRoom(name, done.position);
    case "gone": return takeBack.gone(name, done.position);
    case "failed": return (broken ? takeBack.failedBroken : takeBack.failed)(name, done.position, done.detail ?? "no cause was given");
  }
}

/** The take-back of the bed just slept in to the morning; null when it is not one this bot placed. */
export async function takeBackSleptBed(
  bot: Bot,
  slept: WorldBlock,
  operations: BedTakeBackOperations,
  context: ActionContext,
): Promise<SleptBedTakeBack | null> {
  const bed = ownBedSlept(bot, slept);
  if (!bed) return null;
  const judged = judgeTakeBack(bot, bed);
  if (judged !== "take") {
    const cleared = judged.outcome === "gone" && forgetBrokenBed(bot, bed);
    return { takeBack: judged, sentence: takeBackSentence(bed.name, judged, false), respawnKept: !cleared };
  }
  return finishTakeBack({ bed, carriedBefore: null, digStarted: false, brokenAtAge: null, baseline: new Set() }, operations, context);
}

/** Run the take-back of one state, a fresh one or one run again, and say what became of the bed. */
export async function finishTakeBack(state: TakeBackState, operations: BedTakeBackOperations, context: ActionContext): Promise<SleptBedTakeBack> {
  const done = await operations.takeBack(state, context);
  const broken = state.brokenAtAge !== null;
  const cleared = done.outcome === "taken" || (done.outcome === "failed" && broken);
  return { takeBack: done, sentence: takeBackSentence(state.bed.name, done, broken), respawnKept: !cleared };
}

/** Whether the cell holds a bed; one that is not loaded cannot be read as cleared. */
function mayHoldBed(bot: Bot, cell: Vec3): boolean {
  const block = bot.blockAt(cell);
  return block === null || isBedBlock(bot, block.name);
}

/**
 * The dug half clears at once on the client's own prediction, the other only on the server's answer, so with one half
 * cleared this waits that answer out.
 */
async function awaitOtherHalf(bot: Bot, bed: OwnBed, signal?: AbortSignal): Promise<void> {
  const cells = [bed.head, bed.foot];
  if (cells.every((cell) => mayHoldBed(bot, cell))) return;
  await waitForWorldAge(bot, SERVER_ANSWER_TICKS, { ...SERVER_WAIT, signal, until: () => !cells.some((cell) => mayHoldBed(bot, cell)) });
}

/** Record the break once both halves read gone: from then the bed is neither ours nor the respawn, however the call ends. */
function noteBreak(bot: Bot, state: TakeBackState): void {
  const { head, foot } = state.bed;
  if (state.brokenAtAge !== null || mayHoldBed(bot, head) || mayHoldBed(bot, foot)) return;
  state.brokenAtAge = bot.time.age;
  forgetBrokenBed(bot, state.bed);
}

/** Dig the drop half, noting the break on every exit, a cancel or a throw included; the collect's error, or null. */
async function digBed(bot: Bot, navigation: NavigationRuntime, state: TakeBackState, context: ActionContext): Promise<string | null> {
  const { bed } = state;
  const { x, y, z } = bed[BED_DROP_HALF];
  state.digStarted = true;
  const request = { ...parseCollectBlockRequest({ block_name: bed.name, x, y, z, scaffold: false }), maxBreaks: 1 };
  try {
    // With one break allowed the collect ends before the drop can be picked up: its `partial` is no verdict here.
    const collected = await collectBlock(bot, navigation, request, context);
    context.signal?.throwIfAborted();
    await awaitOtherHalf(bot, bed, context.signal);
    return collected.status === "succeeded" ? null : collected.error;
  } finally {
    noteBreak(bot, state);
  }
}

/** Walk back when far, then dig; why it ended short, or null. */
async function breakBed(bot: Bot, navigation: NavigationRuntime, state: TakeBackState, context: ActionContext): Promise<string | null> {
  const block = bot.blockAt(state.bed.head);
  if (block && bot.entity.position.distanceTo(state.bed.head) > WALK_BACK_DISTANCE) {
    const routeFailure = await approachBed(bot, navigation, block, context.signal);
    if (routeFailure !== null) return `could not walk back to the bed: ${routeFailure}`;
  }
  const cause = await digBed(bot, navigation, state, context);
  return cause ?? (state.brokenAtAge === null ? "the server did not show both halves broken" : null);
}

/** Why a step ended short, returned or thrown; a cancel is thrown on. */
async function causeOf(step: Promise<string | null>, signal?: AbortSignal): Promise<string | null> {
  try {
    return await step;
  } catch (error) {
    signal?.throwIfAborted();
    return error instanceof Error ? error.message : String(error);
  }
}

/** The walk onto the drop, a few blocks: the bed walk's measured rate over the distance, never under the minimum. */
export function pickupTimeoutMs(distance: number): number {
  return Math.max(PICKUP_MIN_TIMEOUT_MS, Math.ceil(distance * BED_ROUTE_TICKS_PER_BLOCK) * MS_PER_ON_TIME_TICK);
}

/** Wait for the dropped bed, counted from the break, and walk onto it; why it did not reach the inventory, or null. */
async function carryDrop(bot: Bot, navigation: NavigationRuntime, state: TakeBackState, context: ActionContext): Promise<string | null> {
  const { bed, baseline } = state;
  const { signal } = context;
  const carries = () => carriedCount(bot, bed.name) > state.carriedBefore!;
  const findDrop = () =>
    findNewItemEntity(bot, { baseline, itemName: bed.name, source: bed.head, maxDistance: DROP_SEARCH_DISTANCE });
  const bound = BED_DROP_SPAWN_TICKS + SERVER_ANSWER_TICKS;
  const waited = await waitForWorldAge(bot, Math.max(0, state.brokenAtAge! + bound - bot.time.age), {
    ...SERVER_WAIT, signal, until: () => carries() || findDrop() !== null,
  });
  if (carries()) return null;
  const drop = findDrop();
  if (!drop) {
    return waited === "stalled"
      ? `the server clock stopped before the dropped ${bed.name} appeared`
      : `the dropped ${bed.name} never appeared within ${bound} server ticks`;
  }
  const picked = await pickupObservedItem(bot, {
    entityId: drop.id,
    navigate: navigation.navigate,
    movements: createMovements(bot),
    hasArrived: carries,
    timeoutMs: pickupTimeoutMs(bot.entity.position.distanceTo(drop.position)),
    signal,
  });
  return picked.kind === "collected" ? null : `the pickup of the dropped ${bed.name} ended ${picked.kind}`;
}

/** Break the bed and carry it; `taken` only with both halves seen gone and one more of it in the inventory. */
async function breakAndCarry(bot: Bot, navigation: NavigationRuntime, state: TakeBackState, context: ActionContext): Promise<BedTakeBack> {
  const { bed } = state;
  const position = plainCell(bed.head);
  // A state run again keeps what it saw before its first dig, and may find the break done.
  if (state.digStarted) noteBreak(bot, state);
  else {
    state.baseline = snapshotEntityIds(bot);
    state.carriedBefore = carriedCount(bot, bed.name);
  }
  let cause = state.brokenAtAge === null ? await causeOf(breakBed(bot, navigation, state, context), context.signal) : null;
  if (state.brokenAtAge !== null) cause = (await causeOf(carryDrop(bot, navigation, state, context), context.signal)) ?? cause;
  context.signal?.throwIfAborted();
  if (state.brokenAtAge === null) return { outcome: "failed", position, detail: cause ?? "the break was not seen" };
  if (carriedCount(bot, bed.name) > state.carriedBefore!) return { outcome: "taken", position };
  return { outcome: "failed", position, detail: cause ?? `the dropped ${bed.name} is not carried` };
}

export function bedTakeBackOperations(bot: Bot, navigation: NavigationRuntime): BedTakeBackOperations {
  return { takeBack: (state, context) => breakAndCarry(bot, navigation, state, context) };
}
