// The hand-offs a trade controller asked the agent for: which are on its stack, which are due to be taken, when a dropped one is taken again, and what the partner's hand-off told (where it waits, that it comes).
import type { Position } from "../runtime-client.ts";
import { RETAKE_AFTER_MS, type GiveBook } from "./gives.ts";
import { awaitKey, type Handoff } from "./handoff.ts";
import { owedItems } from "./trade.ts";
import type { Trade } from "./types.ts";
import { sameBlock } from "./walk-to-waiter.ts";

export class HandoffQueue {
  /** Hand-offs the agent was asked for and has not ended, by trade id. */
  readonly pending = new Map<string, "give" | "collect">();
  /** Trades whose wait for their side was taken and not dropped (a wait that ended is not taken again). */
  private readonly awaited = new Set<string>();
  /** Trades whose wait is on the agent's stack now. */
  readonly awaiting = new Set<string>();
  /** When (monotonic reading) each dropped wait for a partner's side was dropped (keyed by `awaitKey`). */
  private readonly awaitDroppedAt = new Map<string, number>();
  /** Where each partner said it waits for my side, by trade id (plan 2026-12-24-wild-trade Task 9). */
  private readonly spots = new Map<string, Position>();
  /** Trades whose giver said it walks to where I wait. */
  private readonly coming = new Set<string>();
  /** One for each trade whose walk asked to hear the end of it. */
  private readonly closings = new Map<string, AbortController>();
  /** When my last give for a trade failed, by trade id; gone once one finds the recipient moving or nobody there. */
  private readonly failedAt = new Map<string, number>();
  /** The spot (walked to, told or held) my give found the recipient moving, or nobody, at; by trade id, until it is taken again. */
  private readonly missedSpot = new Map<string, Position | null>();
  /** The last spot my pending give walked to, by trade id. */
  private readonly walkedSpot = new Map<string, Position>();

  /** `now`: the monotonic clock (the retake wait). */
  constructor(private readonly gives: GiveBook, private readonly now: () => number, private readonly take: (h: Handoff) => void) {}

  /** They are to pay first, or I paid first, and nothing came: wait near them, once (a dropped wait after a while). */
  awaitDue(t: Trade): boolean {
    const owedFirst = (t.state === "agreed" && t.first === "them") || (t.state === "i_gave" && t.first === "me");
    if (!owedFirst || owedItems(t).length === 0 || this.awaited.has(t.id)) return false;
    const dropped = this.awaitDroppedAt.get(awaitKey(t.id));
    return dropped === undefined || this.now() - dropped >= RETAKE_AFTER_MS;
  }

  /** The wait is no pending hand-off: a collect or a give that comes due goes on top of it. */
  takeAwait(t: Trade): void {
    this.awaited.add(t.id);
    this.awaiting.add(t.id);
    this.take({ kind: "await", tradeId: t.id, partner: t.partner });
  }

  /** A wait ended for good: it is no longer on the stack. */
  awaitOver(tradeId: string): void { this.awaiting.delete(tradeId); }

  /** A wait was dropped (a stop, a reflex): it is taken again after a while. */
  awaitDropped(tradeId: string): void {
    this.awaited.delete(tradeId);
    this.awaitDroppedAt.set(awaitKey(tradeId), this.now());
  }

  /** My side is due: they paid first, or I go first; a failed or dropped give waits for its retry condition (`retakeReady` is asked only then). */
  giveDue(t: Trade, retakeReady: () => boolean): boolean {
    const mineToGive = t.gaveAt === null && t.give.length > 0 && (t.state === "they_gave" || (t.state === "agreed" && t.first === "me"));
    if (!mineToGive || this.pending.has(t.id)) return false;
    if (this.gives.waitingToRetake(t.id)) return false;
    return !this.gives.retakeNeedsPartner(t.id) || retakeReady();
  }

  takeGive(t: Trade): void {
    this.missedSpot.delete(t.id);
    this.walkedSpot.delete(t.id);
    this.pending.set(t.id, "give");
    this.gives.taken(t.id);
    this.take({ kind: "give", tradeId: t.id, partner: t.partner, items: t.give });
  }

  /** A hand-off was dropped (a stop, a reflex): the trade stays due and the give is taken again after a while. */
  dropped(tradeId: string): void {
    this.pending.delete(tradeId);
    this.gives.dropped(tradeId);
  }

  /** Whether the agent holds a give for the trade now. */
  givePending(tradeId: string): boolean { return this.pending.get(tradeId) === "give"; }

  /** The partner waits there for my side. */
  keepSpot(tradeId: string, at: Position): void { this.spots.set(tradeId, at); }

  /** Where the partner said it waits, if it did. */
  spotOf(tradeId: string): Position | null { return this.spots.get(tradeId) ?? null; }

  /** The giver walks to where I wait: a wait that ended is taken again (one on the stack is not taken twice). */
  giverComing(tradeId: string): void {
    this.coming.add(tradeId);
    this.retakeWait(tradeId);
  }

  /** A wait that ended is taken again when next due (one on the stack is not taken twice). */
  retakeWait(tradeId: string): void {
    if (!this.awaiting.has(tradeId)) this.awaited.delete(tradeId);
  }

  isGiverComing(tradeId: string): boolean { return this.coming.has(tradeId); }

  /** My give for the trade failed, or the reflex cut it: the give walks to its partner itself, so it may be taken again without seeing them. */
  giveFailed(tradeId: string): void { this.failedAt.set(tradeId, this.now()); }

  /** My give walks to `spot`, where the partner said it waits. */
  walkingTo(tradeId: string, spot: Position): void { this.walkedSpot.set(tradeId, spot); }

  /** My give found the recipient moving, or nobody there (at the spot walked to, else the told one, else `place`): it waits to see them or to hear of another spot, whatever failed before. */
  giveMissed(tradeId: string, place: Position | null): void {
    this.failedAt.delete(tradeId);
    this.missedSpot.set(tradeId, this.walkedSpot.get(tradeId) ?? this.spots.get(tradeId) ?? place);
  }

  /** The partner is free again: the wait after a drop is over. One my give walks to (`walks`) need not be seen first, and may be at any spot it tells. */
  giveAgain(tradeId: string, walks: boolean): void {
    this.gives.undrop(tradeId);
    if (!walks) return;
    this.gives.clearBusy(tradeId);
    this.failedAt.delete(tradeId);
    this.missedSpot.set(tradeId, null);
  }

  /** The partner has told, since my give missed it, a spot in another block. */
  toldElsewhere(tradeId: string): boolean {
    const spot = this.spots.get(tradeId);
    const missed = this.missedSpot.get(tradeId);
    return spot !== undefined && missed !== undefined && (missed === null || !sameBlock(missed, spot));
  }

  /** Whether the last such end of my give was a failure. */
  lastGiveFailed(tradeId: string): boolean { return this.failedAt.has(tradeId); }

  /** My give failed less than the retake wait ago. */
  failedLately(tradeId: string): boolean { return this.now() - (this.failedAt.get(tradeId) ?? -Infinity) < RETAKE_AFTER_MS; }

  /** Aborted when the open trade ends. */
  closing(tradeId: string): AbortSignal {
    const closing = this.closings.get(tradeId) ?? new AbortController();
    this.closings.set(tradeId, closing);
    return closing.signal;
  }

  /** The trade ended: its walk stops, and what was told for it goes. */
  tradeClosed(tradeId: string): void {
    this.closings.get(tradeId)?.abort();
    this.closings.delete(tradeId);
    this.spots.delete(tradeId);
    this.coming.delete(tradeId);
    this.failedAt.delete(tradeId);
    this.missedSpot.delete(tradeId);
    this.walkedSpot.delete(tradeId);
  }
}
