// A need on the village board (collaboration S2b, spec D4): a member asks the village for items of an activity it
// dislikes, a member that likes it takes the need, and the need ends by its bounds. This module holds the record and its
// pure rules (the clocks, the progress, the coverage); `board.ts` keeps the needs and tells the members.
import type { Activity } from "../activities.ts";
import { describeItemList } from "../actions.ts";
import type { Spot } from "../give-result.ts";
import type { ItemCount, Position } from "../runtime-client.ts";

/** Why a need ended. */
export type NeedEnd = "delivered" | "lapsed" | "declined" | "failed" | "cancelled";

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

/**
 * A posted need. Times are monotonic milliseconds. `postedAt` is the last whisper sent (null until one is sent: nothing
 * lapses before it); `taker` is the member that said yes; `high` is the most of the needed items the taker has carried
 * or given at once; `taken` and `received` are what each side reports given, per item, never past the item's count;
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
  /** The item a hand-over of the taker's errand is giving right now (`errand.ts`); absent between gives. */
  readonly handing?: string;
  /**
   * Set when a toss of the taker was left lying at the poster's feet: per item, how much is given once that is picked up.
   * `atFeetAt` is where it lies, `atFeetSince` when the last toss was left there.
   */
  readonly dueAtFeet?: readonly ItemCount[];
  readonly atFeetAt?: Spot;
  readonly atFeetSince?: number;
  /** The poster's own chest the taker put items in, when the poster was not there to take them, and what it put there. */
  readonly chest?: { readonly at: Position; readonly items: readonly ItemCount[] };
  /** The taker's errand is over with items still lying: the need ends once they are picked up or gone. */
  readonly givenUp?: true;
}

/** A dropped item lives 6000 ticks, 5 minutes at 20 tps. */
const DESPAWN_MS = 5 * 60_000;

/** The need without its claim on what lies at the poster's feet, once that is gone at `now`; else the need itself. */
export function despawned(need: Need, now: number): Need {
  if (need.atFeetSince === undefined || now - need.atFeetSince <= DESPAWN_MS) return need;
  const { dueAtFeet: _due, atFeetAt: _at, atFeetSince: _since, ...rest } = need;
  return rest;
}

/** Whether the need's clock ends it at `now`: no yes within its answer bound, no first step within its start bound, or no
 *  new high within its quiet bound. An unwhispered need never lapses, and a need holding its items is not ended by the clock. */
export function clockLapsed(need: Need, now: number): boolean {
  if (need.taker === null) return need.postedAt !== null && now - need.postedAt > need.bounds.answerMs;
  if (need.startedAt === null) return need.takenAt !== null && now - need.takenAt > need.bounds.startMs;
  if (need.holding || need.progressAt === null) return false;
  return now - need.progressAt > need.bounds.quietMs;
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

/** What either side reports given of `item`, the higher of the two. */
export function givenOf(need: Need, item: string): number {
  return Math.max(countOf(need.taken, item), countOf(need.received, item));
}

/** What of the need either side has reported given. */
export function cameSoFar(need: Need): ItemCount[] {
  return need.items.map(({ item }) => ({ item, count: givenOf(need, item) })).filter(({ count }) => count > 0);
}

/** What of the need neither side has reported given. */
export function stillOwed(need: Need): ItemCount[] {
  return need.items.map(({ item, count }) => ({ item, count: count - givenOf(need, item) })).filter(({ count }) => count > 0);
}

/**
 * How much of `item` the poster's bag may show for this need: `wanted` with the taker near (0 with it away), and at least
 * what the taker left at the poster's feet. While a trade has the taker owe the item too (`owed`) and no hand-over of the
 * errand runs, only what was reported or left.
 */
export function mostReceived(need: Need, item: string, wanted: number, owed?: (taker: string, item: string) => boolean): number {
  const due = countOf(need.dueAtFeet ?? [], item);
  if (wanted > 0 && need.handing !== item && owed?.(need.taker!, item) === true) return Math.max(countOf(need.taken, item), due);
  return Math.max(wanted, due);
}

/** What the taker left at the poster's feet that neither side has reported given yet. */
export function lyingAtFeet(need: Need): ItemCount[] {
  return need.items.map(({ item }) => ({ item, count: countOf(need.dueAtFeet ?? [], item) - givenOf(need, item) })).filter(({ count }) => count > 0);
}

/** What of the need the taker has still to hand over: neither given nor left at the poster's feet. */
export function stillToGive(need: Need): ItemCount[] {
  return need.items.map(({ item, count }) => ({ item, count: count - Math.max(givenOf(need, item), countOf(need.dueAtFeet ?? [], item)) })).filter(({ count }) => count > 0);
}

/** What came and what is still missing, to follow the items asked for; empty while nothing came. */
export function progressText(need: Need): string {
  const came = cameSoFar(need);
  return came.length === 0 ? "" : `${describeItemList(came)} came, ${describeItemList(stillOwed(need))} still missing`;
}

/** Why the taker's help scores, as its score event records it. */
export function helpedText(need: Need): string {
  const { chest } = need;
  const stored = chest === undefined ? "" : `, and put ${describeItemList(chest.items)} of that in your chest at ${chest.at.x} ${chest.at.y} ${chest.at.z}`;
  return `fetched ${describeItemList(cameSoFar(need))} for you${stored}`;
}

/** The list with `item` raised to `count` when that is higher than it was, never past the need's count for the item. */
export function raiseCount(need: Need, list: readonly ItemCount[], item: string, count: number): ItemCount[] {
  const wanted = need.items.find((entry) => entry.item === item);
  if (wanted === undefined) return [...list];
  const raised = Math.min(count, wanted.count);
  if (raised <= countOf(list, item)) return [...list];
  return [...list.filter((entry) => entry.item !== item), { item, count: raised }];
}

/** The total of the needed items given so far: per item the higher of the two sides' counts (spec D5), never past its count. */
export function givenTotal(need: Need): number {
  return need.items.reduce((sum, wanted) => sum + Math.max(countOf(need.taken, wanted.item), countOf(need.received, wanted.item)), 0);
}

/** Whether every needed item is covered by the higher of the two sides' counts. */
export function covered(need: Need): boolean {
  return need.items.every((wanted) => Math.max(countOf(need.taken, wanted.item), countOf(need.received, wanted.item)) >= wanted.count);
}

/** Whether any item has been given (by either side): a lapse after a part is not counted as a failure of the offer. */
export function partGiven(need: Need): boolean {
  return need.taken.some((entry) => entry.count > 0) || need.received.some((entry) => entry.count > 0);
}

/** A need that failed before any whisper was sent asked nobody: its end says nothing of the members or of the offer. */
export function askedNobody(need: Need, why: NeedEnd): boolean {
  return why === "failed" && need.postedAt === null && need.taker === null;
}

/** Whether the end left the poster's work undone: somebody was asked, and it was not delivered nor lapsed after a part. */
export function endedUndone(need: Need, why: NeedEnd): boolean {
  return !askedNobody(need, why) && why !== "delivered" && !(why === "lapsed" && partGiven(need));
}
