// A need on the village board (collaboration S2b, spec D4): a member asks the village for items of an activity it
// dislikes, a member that likes it takes the need, and the need ends by its bounds. This module holds the record and its
// pure rules (the clocks, the progress, the coverage); `need-board.ts` keeps the needs and tells the members.
import { sameOwner } from "../../../src/world/plots.ts";
import type { Activity } from "../activities.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { describeItemList } from "../actions.ts";
import type { Spot } from "../give-result.ts";
import type { ItemCount } from "../runtime-client.ts";

/** Why a need ended. `stalled`: the helper held the goods and took no errand step for {@link HELD_IDLE_MS}. `poster_left`:
 *  the taker has not seen the poster in the game for {@link SIDE_AWAY_MS}. */
export type NeedEnd = "delivered" | "lapsed" | "declined" | "failed" | "cancelled" | "stalled" | "poster_left";

/** The three bounds of a need, in milliseconds (settings `requestAnswerMinutes`, `payBackMinutes`, `helpQuietMinutes`). */
export interface NeedBounds {
  /** From the last whisper sent, with no yes. */
  readonly answerMs: number;
  /** From the yes, with no first step. */
  readonly startMs: number;
  /** From the first step, or from the last new high of the count; paused while the taker holds its items. */
  readonly quietMs: number;
}

/** What a poster posts: the need before anyone answers it. */
export interface NeedDraft {
  readonly id: string;
  readonly poster: string;
  readonly items: readonly ItemCount[];
  readonly activity: Activity;
  /** The members the need is asked of, before any whisper is refused. */
  readonly to: readonly string[];
  readonly bounds: NeedBounds;
}

/** Goods a taker put, or may have put, in one of the poster's chests. */
export interface ChestGoods {
  readonly at: Spot;
  readonly items: readonly ItemCount[];
}

/**
 * A posted need. Times are monotonic milliseconds. `postedAt` is the last whisper sent (null until one is sent: nothing
 * lapses before it); `taker` is the member that said yes; `high` is the most of the needed items the taker has carried
 * or given at once; `taken` and `received` are what each side reports given hand to hand, per item, never past the item's count;
 * `heldSince` is when the current holding began (null when not holding), so the quiet clock can pause for it.
 */
export interface Need extends NeedDraft {
  readonly postedAt: number | null;
  readonly taker: string | null;
  readonly takenAt: number | null;
  readonly startedAt: number | null;
  readonly progressAt: number | null;
  readonly high: number;
  readonly taken: readonly ItemCount[];
  readonly received: readonly ItemCount[];
  readonly holding: boolean;
  readonly heldSince: number | null;
  /** When the taker's errand last stepped (the poster's receipt is no step of it); a holding need's bound counts from it ({@link clockEnd}). */
  readonly steppedAt?: number;
  /** The item a hand-over of the taker's errand is giving right now (`errand.ts`); absent between gives. */
  readonly handing?: string;
  /**
   * Set when a toss of the taker was left lying at the poster's feet: per item, how much is given once that is picked up.
   * `atFeetAt` is where it lies, `atFeetSince` when the last toss was left there, `atFeetAge` the world age then.
   */
  readonly dueAtFeet?: readonly ItemCount[];
  readonly atFeetAt?: Spot;
  readonly atFeetSince?: number;
  readonly atFeetAge?: number | undefined;
  /** The poster's own chests the taker put items in, when the poster was not there to take them, and what it put in each. */
  readonly chests?: readonly ChestGoods[];
  /** What deposits nobody counted may have put in the poster's chests: not given, and not asked of the taker again ({@link stillToGive}). */
  readonly unsure?: readonly ChestGoods[];
  /** The taker's errand is over with items still lying: the need ends once they are picked up or gone. */
  readonly givenUp?: true;
  /** Since when the poster's status has not listed the taker; absent while it does ({@link notedAway}). */
  readonly helperAwaySince?: number;
  /** Since when the taker's status has not listed the poster; absent while it does. */
  readonly posterAwaySince?: number;
}

/** A side of a need the other has not listed this long has left: well past a reconnect, or a rejoin after a kick (tens of seconds). */
export const SIDE_AWAY_MS = 2 * 60_000;

/** What each side's status says of the other: whether it lists it as in the game; undefined with no taker, or nothing said. */
export interface ListedSides {
  readonly helper?: boolean | undefined;
  readonly poster?: boolean | undefined;
}

/** A helper that holds the goods is waited for this long after its own last errand step, whatever the poster receives:
 *  past a night in a shelter (20 min at 10 tps) and an ordinary order of a player, so that a need cannot live for ever
 *  (spec D4). */
export const HELD_IDLE_MS = 30 * 60_000;

/**
 * The need with each side's absence noted (`listed`), and how it ends at `now`, null while it stays open. `parted`: a side
 * is off the board, or the poster no longer asks the taker.
 */
export function needEnd(need: Need, parted: boolean, listed: ListedSides, now: number): { readonly watched: Need; readonly end: "lapsed" | "stalled" | "poster_left" | null } {
  const watched = notedAway(notedAway(need, "helperAwaySince", listed.helper, now), "posterAwaySince", listed.poster, now);
  if (parted || leftForGood(watched, watched.helperAwaySince, now)) return { watched, end: "lapsed" };
  return { watched, end: clockEnd(watched, now) ?? (leftForGood(watched, watched.posterAwaySince, now) ? "poster_left" : null) };
}

/** The need with since when a side has not been `listed` in the game; unchanged while the other side says nothing. */
function notedAway(need: Need, since: "helperAwaySince" | "posterAwaySince", listed: boolean | undefined, now: number): Need {
  if (listed === undefined || listed === (need[since] === undefined)) return need;
  if (!listed) return { ...need, [since]: now };
  const { [since]: _back, ...rest } = need;
  return rest;
}

/** Whether a side away `since` then has left for good; what lies at the poster's feet is still awaited, until that despawns. */
function leftForGood(need: Need, since: number | undefined, now: number): boolean {
  return since !== undefined && now - since > SIDE_AWAY_MS && lyingAtFeet(need).length === 0;
}

/** A dropped item lives this many server ticks (the vanilla despawn age, unverified here): 5 minutes at 20 tps, 10 at 10. */
const DESPAWN_TICKS = 6_000;
/** With no world age read at the toss (an older runtime): the 5 minutes of 20 tps. */
const DESPAWN_MS = 5 * 60_000;
/** The backstop of a world age read at the toss that no status moves on, or reads any more: the 6000 ticks at 5 tps. */
const DESPAWN_BACKSTOP_MS = 4 * DESPAWN_MS;

/** What the board reads of one of a need's two bots to tell the world's age: its age and where it stands. */
export interface AgeReader {
  worldAge?(): number | undefined;
  position?(): { readonly dimension?: string } | null;
}

/**
 * The newest of the world ages the need's two bots read in `dimension`, the goods' own: undefined when neither read one.
 * A bot in another dimension reads that world's age, which a server may count apart (CraftBukkit worlds keep their own
 * level data, unverified here); one that does not say where it is counts.
 */
export function latestAge(dimension: string | undefined, ...bots: readonly (AgeReader | undefined)[]): number | undefined {
  const read = bots.flatMap((bot) => {
    const where = bot?.position?.()?.dimension;
    if (dimension !== undefined && where !== undefined && !sameDimension(where, dimension)) return [];
    return bot?.worldAge?.() ?? [];
  });
  return read.length === 0 ? undefined : Math.max(...read);
}

/** Whether an item left `lain` ms ago is gone: by the world's ticks since `leftAt` while `worldAge` is read, else by real time. */
function despawnedAfter(lain: number, leftAt: number | undefined, worldAge: number | undefined): boolean {
  if (leftAt === undefined) return lain > DESPAWN_MS;
  return lain > DESPAWN_BACKSTOP_MS || (worldAge !== undefined && worldAge - leftAt >= DESPAWN_TICKS);
}

/** The need without its claim on what lies at the poster's feet, once that is gone (`worldAge`: now's); else the need itself. */
export function despawned(need: Need, now: number, worldAge: number | undefined): Need {
  if (need.atFeetSince === undefined) return need;
  const lain = now - need.atFeetSince;
  if (!despawnedAfter(lain, need.atFeetAge, worldAge)) return need;
  const { dueAtFeet: _due, atFeetAt: _at, atFeetSince: _since, atFeetAge: _age, ...rest } = need;
  return rest;
}

/** How many open needs `name` holds as taker; one it has nothing left to hand over for is not held. */
export function heldCount(needs: Iterable<Need>, name: string): number {
  return [...needs].filter((need) => need.taker !== null && sameOwner(need.taker, name) && !need.givenUp && stillToGive(need).length > 0).length;
}

/** How the need's clocks end it at `now`, null while it stays open: `lapsed` with no yes within its answer bound, no first
 *  step within its start bound, or no new high within its quiet bound; `stalled` for a need holding its items, whose only
 *  clock is {@link HELD_IDLE_MS}. An unwhispered need never ends by a clock. */
function clockEnd(need: Need, now: number): "lapsed" | "stalled" | null {
  if (need.holding) return need.steppedAt !== undefined && now - need.steppedAt > HELD_IDLE_MS ? "stalled" : null;
  return clockLapsed(need, now) ? "lapsed" : null;
}

function clockLapsed(need: Need, now: number): boolean {
  if (need.taker === null) return need.postedAt !== null && now - need.postedAt > need.bounds.answerMs;
  if (need.startedAt === null) return need.takenAt !== null && now - need.takenAt > need.bounds.startMs;
  return need.progressAt !== null && now - need.progressAt > need.bounds.quietMs;
}

/**
 * One step of the taker's errand: the first step starts the quiet clock; a carried count above the last high (`high`)
 * restarts it. Holding pauses it: when a holding stops, the time held is not counted, so the clock resumes where it was
 * (`progressAt` moves forward by the held time). Only a new high restarts it (spec D4).
 */
export function reachStep(need: Need, carried: number, holding: boolean, now: number): Need {
  let next = need.startedAt === null ? { ...need, startedAt: now, progressAt: now } : need;
  if (carried > next.high) next = { ...next, high: carried, progressAt: now };
  if (holding && !next.holding) next = { ...next, heldSince: now };
  if (!holding && next.holding && next.heldSince !== null && next.progressAt !== null) {
    const resumed = next.progressAt + now - Math.max(next.heldSince, next.progressAt);
    next = { ...next, progressAt: resumed, heldSince: null };
  }
  return { ...next, holding };
}

/** The count of `item` in a list of counts, 0 when it is not there. */
export function countOf(list: readonly ItemCount[], item: string): number {
  return list.find((entry) => entry.item === item)?.count ?? 0;
}

/** What of `item` the taker put in the poster's chest: it never shows in the poster's bag as something that came. */
export function storedOf(need: Need, item: string): number {
  return inChests(need.chests, item);
}

/** What either side reports given of `item` hand to hand, the higher of the two (the poster's bag shows this much). */
export function bagGivenOf(need: Need, item: string): number {
  return Math.max(countOf(need.taken, item), countOf(need.received, item));
}

/** What of `item` is given: what is in the poster's chest and what reached its bag, never past the need's count. */
export function givenOf(need: Need, item: string): number {
  return Math.min(countOf(need.items, item), storedOf(need, item) + bagGivenOf(need, item));
}

/** What of the need either side has reported given. */
export function cameSoFar(need: Need): ItemCount[] {
  return need.items.map(({ item }) => ({ item, count: givenOf(need, item) })).filter(({ count }) => count > 0);
}

/** What of the need neither side has reported given, nor may lie in the poster's chest from a deposit nobody counted. */
export function stillOwed(need: Need): ItemCount[] {
  return need.items.map(({ item, count }) => ({ item, count: count - givenOf(need, item) - inChests(need.unsure, item) })).filter(({ count }) => count > 0);
}

/**
 * How much of `item` the poster's bag may show for this need: `wanted` with the taker near (0 with it away), less what is
 * in the poster's chest, and at least what the taker left at the poster's feet. While a trade has the taker owe the item
 * too (`owed`) and no hand-over of the errand runs, only what was reported or left.
 */
export function mostReceived(need: Need, item: string, wanted: number, owed?: (taker: string, item: string) => boolean): number {
  const due = countOf(need.dueAtFeet ?? [], item);
  if (wanted > 0 && need.handing !== item && owed?.(need.taker!, item) === true) return Math.max(countOf(need.taken, item), due);
  return Math.max(wanted - storedOf(need, item), due);
}

/** What the taker left at the poster's feet that neither side has reported given yet. */
export function lyingAtFeet(need: Need): ItemCount[] {
  return need.items.map(({ item }) => ({ item, count: countOf(need.dueAtFeet ?? [], item) - bagGivenOf(need, item) })).filter(({ count }) => count > 0);
}

/** What of the need the taker has still to hand over: neither given, left at the poster's feet nor maybe in its chest. */
export function stillToGive(need: Need): ItemCount[] {
  return need.items.map(({ item, count }) => ({ item, count: count - inChests(need.unsure, item) - Math.max(givenOf(need, item), storedOf(need, item) + countOf(need.dueAtFeet ?? [], item)) })).filter(({ count }) => count > 0);
}

/** The need with `count` more of `item` that may be in the poster's chest at `at`, never past the need's count. */
export function withUnsure(need: Need, at: Spot, item: string, count: number): Need {
  return { ...need, unsure: withMoreAt(need, need.unsure ?? [], at, item, count) };
}

/** What came (and how much of it is in the poster's chests) with what is still missing; empty when nothing came. */
export function cameText(need: Need): string {
  const came = cameSoFar(need);
  if (came.length === 0) return "";
  const stored = need.chests === undefined ? "" : ` (${inChestsText(need.chests, " of it put")})`;
  const owed = stillOwed(need);
  const missing = owed.length === 0 ? "" : `, ${describeItemList(owed)} still missing`;
  return `${describeItemList(came)} came${stored}${missing}`;
}

/** {@link cameText}, then what deposits nobody counted may have put in the poster's chests, to follow the items asked for. */
export function progressText(need: Need): string {
  const { unsure } = need;
  const deposits = unsure !== undefined && unsure.length > 1 ? "those deposits were" : "the deposit was";
  const uncounted = unsure === undefined ? "" : `${JSON.stringify(need.taker)} may have put ${inChestsText(unsure)}: ${deposits} not counted`;
  return [cameText(need), uncounted].filter((text) => text !== "").join("; ");
}

/** Why the taker's help scores, as its score event records it. */
export function helpedText(need: Need): string {
  const stored = need.chests === undefined ? "" : `, and put ${inChestsText(need.chests, " of that")}`;
  return `fetched ${describeItemList(cameSoFar(need))} for you${stored}`;
}

/** Each chest's goods where they lie, as "3 oak_log in your chest at x y z and ..."; `first` follows the first count. */
export function inChestsText(chests: readonly ChestGoods[], first = ""): string {
  return chests.map(({ at, items }, n) => `${describeItemList(items)}${n === 0 ? first : ""} in your chest at ${at.x} ${at.y} ${at.z}`).join(" and ");
}

/** The list with `item` raised to `count` when that is higher than it was, never past the need's count for the item. */
export function raiseCount(need: Need, list: readonly ItemCount[], item: string, count: number): ItemCount[] {
  const wanted = need.items.find((entry) => entry.item === item);
  if (wanted === undefined) return [...list];
  const raised = Math.min(count, wanted.count);
  if (raised <= countOf(list, item)) return [...list];
  return [...list.filter((entry) => entry.item !== item), { item, count: raised }];
}

/** The need with `count` more of `item` in the poster's chest at `at`, never past the need's count. */
export function putInChest(need: Need, at: Spot, item: string, count: number): Need {
  return { ...need, chests: withMoreAt(need, need.chests ?? [], at, item, count) };
}

/** The total of `item` over `chests`. */
function inChests(chests: readonly ChestGoods[] | undefined, item: string): number {
  return (chests ?? []).reduce((sum, chest) => sum + countOf(chest.items, item), 0);
}

/** `chests` with `count` more of `item` in the one at `at`, never past the need's count over all of them. */
function withMoreAt(need: Need, chests: readonly ChestGoods[], at: Spot, item: string, count: number): ChestGoods[] {
  const here = chests.findIndex((chest) => chest.at.x === at.x && chest.at.y === at.y && chest.at.z === at.z && sameDimension(chest.at.dimension, at.dimension));
  const held = chests[here]?.items ?? [];
  const room = countOf(need.items, item) - inChests(chests, item);
  const items = raiseCount(need, held, item, countOf(held, item) + Math.min(count, room));
  if (items.length === 0) return [...chests];
  return here < 0 ? [...chests, { at, items }] : chests.with(here, { at: chests[here]!.at, items });
}

/**
 * The need with one side's running total of `item`; `isStep`: the report raised it and is a step of the errand (the
 * poster's receipt counts as one from the first step on).
 */
export function reportGiven(need: Need, side: "taker" | "poster", item: string, count: number): { readonly need: Need; readonly isStep: boolean } {
  const field = side === "taker" ? "taken" : "received";
  const list = raiseCount(need, need[field], item, count);
  const raised = countOf(list, item) > countOf(need[field], item);
  return { need: { ...need, [field]: list }, isStep: raised && (side === "taker" || need.startedAt !== null) };
}

/**
 * What a need with a count just reported comes to at `now`: delivered once all is given, lapsed once its errand is over
 * with nothing left lying, else open, a step (`isStep`) read by its quiet clock.
 */
export function afterCount(reported: Need, isStep: boolean, now: number): { readonly need: Need; readonly end: "delivered" | "lapsed" | null } {
  if (covered(reported)) return { need: reported, end: "delivered" };
  if (reported.givenUp && lyingAtFeet(reported).length === 0) return { need: reported, end: "lapsed" };
  return { need: isStep ? reachStep(reported, givenTotal(reported), reported.holding, now) : reported, end: null };
}

/** The total of the needed items given so far ({@link givenOf}). */
export function givenTotal(need: Need): number {
  return need.items.reduce((sum, wanted) => sum + givenOf(need, wanted.item), 0);
}

/** Whether every needed item is given in full. */
export function covered(need: Need): boolean {
  return need.items.every((wanted) => givenOf(need, wanted.item) >= wanted.count);
}

/** Whether any item has been given: a lapse after a part is not counted as a failure of the offer. */
export function partGiven(need: Need): boolean {
  return cameSoFar(need).length > 0;
}

/** A need that failed before any whisper was sent asked nobody: its end says nothing of the members or of the offer. */
export function askedNobody(need: Need, why: NeedEnd): boolean {
  return why === "failed" && need.postedAt === null && need.taker === null;
}

/** Whether nothing more is to be handed over only because a deposit nobody counted may hold the rest. */
export function maybeStored(need: Need): boolean {
  return need.unsure !== undefined && stillToGive(need).length === 0;
}

/** Whether the end left the poster's work undone: somebody was asked, and it was not delivered, maybe stored in its
 *  chest, nor ended by time after a part. */
export function endedUndone(need: Need, why: NeedEnd): boolean {
  const byTime = why === "lapsed" || why === "stalled" || why === "poster_left";
  return !askedNobody(need, why) && why !== "delivered" && !maybeStored(need) && !(byTime && partGiven(need));
}
