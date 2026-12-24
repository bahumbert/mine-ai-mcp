// What arrives for a trade without a partner the bot saw hand it over: the per-trade baseline of what was carried at agreement, and the collect fallback's start.
import { manhattan } from "../conversation/state.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { COLLECT_RADIUS, type Handoff } from "./handoff.ts";
import { carriedOf } from "./items.ts";
import { creditTrade, isOpen, owedItems, partnerPosition } from "./trade.ts";
import type { Clocks, ItemCount, Trade } from "./types.ts";

/** A partner's line after agreement starts this watch for their payment before the collect fallback. */
export const COLLECT_WATCH_MS = 5_000;

/**
 * An awaited gift is collected at once, then again this long after the collect before, each wait twice the last: a pick-up
 * takes only what already lies there, and each one cuts the step she is on (`Agent.takeHandoff`), so they grow rarer.
 */
const GIFT_LOOK_AGAIN_MS = 15_000;

/** A gift still to come: when its next collect is due (never, after the last turn), how long the one after waits, and when the turns stop. Monotonic readings. */
interface GiftLook { readonly at: number; readonly wait: number; readonly until: number }

/**
 * Receipt read from the inventory, not from an action's answer. At agreement each trade notes how much of each owed item
 * the bag holds and how much every credit since the start explained; later, what the bag gained beyond the credits made
 * after that point is what arrived unseen (items walked over after the partner tossed them). Memory only: a restart
 * loses the baselines, and a trade with none is credited nothing here.
 */
export class Arrivals {
  /** Item -> everything credited to any trade, or explained by my own step, so far. */
  private readonly explained = new Map<string, number>();
  /** Trade id -> item -> the carried count and the explained total when the trade was agreed. */
  private readonly baselines = new Map<string, Map<string, { readonly carried: number; readonly explained: number }>>();

  /** Counts credits (and my own step's yields) as accounted for: they are no arrival. */
  explain(items: readonly ItemCount[]): void {
    for (const { item, count } of items) this.explained.set(item, (this.explained.get(item) ?? 0) + Math.max(0, count));
  }

  /** The baseline of an agreed trade: what the bag holds of each owed item now, after the earlier ledger's credit. */
  start(trade: Trade, carried: BotSnapshot["inventory"]): void {
    const owed = owedItems(trade);
    if (owed.length === 0) return;
    this.baselines.set(trade.id, new Map(owed.map((o) => [o.item, { carried: carriedOf(carried, o.item), explained: this.explained.get(o.item) ?? 0 }])));
  }

  forget(tradeId: string): void { this.baselines.delete(tradeId); }

  /** A tick with no previous inventory counted no gain: what the bag gained meanwhile is nobody's payment, so the baselines start again from it. */
  rebase(trades: readonly Trade[], carried: BotSnapshot["inventory"]): void {
    for (const t of trades) if (this.baselines.has(t.id)) this.start(t, carried);
  }

  /**
   * The open trades the unseen arrivals pay, for those `wanted`: the ones I give something in before the gifts to me (a
   * gift is owed to nobody), oldest agreement first. Each credit is explained at once, so a later trade owing the same
   * item shares only what is left.
   */
  credits(trades: readonly Trade[], o: { readonly inventory: BotSnapshot["inventory"]; readonly ownStepYields: ReadonlySet<string>; readonly wallNow: number; readonly wanted: (t: Trade) => boolean }): { trade: Trade; next: Trade; used: readonly ItemCount[] }[] {
    const out: { trade: Trade; next: Trade; used: readonly ItemCount[] }[] = [];
    const open = trades.filter((t) => isOpen(t) && owedItems(t).length > 0)
      .sort((a, b) => Number(a.give.length === 0) - Number(b.give.length === 0) || (a.agreedAt ?? a.createdAt) - (b.agreedAt ?? b.createdAt));
    for (const trade of open.filter(o.wanted)) {
      const { trade: next, used } = creditTrade(trade, this.arrived(trade, o.inventory, o.ownStepYields), o.wallNow);
      if (used.length === 0) continue;
      this.explain(used);
      out.push({ trade, next, used });
    }
    return out;
  }

  /** Per owed item: what the bag gained since the agreement that no credit and none of my own steps explains, capped at what is still owed. */
  arrived(trade: Trade, carried: BotSnapshot["inventory"], ownStepYields: ReadonlySet<string>): ItemCount[] {
    const base = this.baselines.get(trade.id);
    if (base === undefined) return [];
    const out: ItemCount[] = [];
    for (const { item, count } of owedItems(trade)) {
      const at = base.get(item);
      if (at === undefined || ownStepYields.has(item)) continue;
      const gained = carriedOf(carried, item) - at.carried - ((this.explained.get(item) ?? 0) - at.explained);
      if (gained > 0) out.push({ item, count: Math.min(count, gained) });
    }
    return out;
  }
}

/** What the collect fallback reads of the controller. */
export interface CollectView {
  /** The hand-offs asked for and not ended, by trade id: a collect started here is added. */
  readonly pending: Map<string, "give" | "collect">;
  readonly find: (tradeId: string) => Trade | undefined;
  readonly partners: ReadonlyMap<string, Position | null>;
  readonly position: Position | null;
}

/**
 * The fallback for a partner who paid by dropping items: a line of theirs after the agreement starts a short watch, a
 * collect picks up what they left, and the bag is read for what arrived unseen (`arrivals`). Memory only.
 */
export class CollectFallback {
  readonly arrivals = new Arrivals();
  /** Trade id -> the monotonic reading when the partner's line started the wait for their payment. */
  private readonly watches = new Map<string, number>();
  private readonly collected = new Set<string>();
  /** Trades whose collect ended: the next tick reads the bag for them. */
  private readonly recheck = new Set<string>();
  /** The gifts collected with no line of the giver's (`expect`), by trade id. */
  private readonly gifts = new Map<string, GiftLook>();

  /** A gift was agreed, or said again: collected from `now` on, and no more after `until`. */
  expect(tradeId: string, now: number, until: number): void {
    this.gifts.set(tradeId, { at: now, wait: GIFT_LOOK_AGAIN_MS, until });
  }

  /**
   * A line of the partner starts the watch of each agreed trade with them that is still owed and was agreed by then, once
   * (a gift of theirs: again after each collect).
   * `at.wallNow`: the line's wall time, tested against the stored agreement; `at.now`: the monotonic reading the 5 s watch runs from.
   */
  heard(trades: readonly Trade[], speaker: string, at: Clocks): void {
    for (const t of trades) {
      const waiting = (t.state === "agreed" || t.state === "i_gave") && owedItems(t).length > 0 && (t.agreedAt ?? Infinity) <= at.wallNow;
      if (waiting && t.partner.toLowerCase() === speaker.toLowerCase() && !this.collected.has(t.id) && !this.watches.has(t.id)) this.watches.set(t.id, at.now);
    }
  }

  /** The trade was paid in part or whole by a credit: its watch is over. */
  paid(tradeId: string): void { this.watches.delete(tradeId); }

  /** A collect ended, whatever its outcome. */
  collectEnded(tradeId: string): void { this.recheck.add(tradeId); }

  /** The trade ended: everything held for it goes. */
  forget(tradeId: string): void {
    for (const held of [this.watches, this.collected, this.recheck, this.gifts]) held.delete(tradeId);
    this.arrivals.forget(tradeId);
  }

  /** The trades whose bag is read now: a collect just ended (once), or one is due (a watch run its 5 s, a gift's turn) with the partner in reach and no hand-off pending. */
  readNow(view: CollectView, now: number): Set<string> {
    const ids = new Set([...this.recheck, ...this.due(view, now)]);
    this.recheck.clear();
    return ids;
  }

  /**
   * Picks up what the partner may have dropped, with them near: once when they spoke after agreeing and nothing came in
   * 5 s; a gift also at each of its turns. A trade I give nothing in waits while my own step is out to get an item of it
   * (`ownStepYields`): a collect of it then, queued behind that step, would pass my own gain for theirs.
   */
  start(view: CollectView, now: number, take: (h: Handoff) => void, ownStepYields: ReadonlySet<string> = new Set()): void {
    for (const id of this.due(view, now)) {
      const trade = view.find(id);
      if (trade === undefined) continue;
      if (trade.give.length === 0 && owedItems(trade).some((owed) => ownStepYields.has(owed.item))) continue;
      if (this.watches.delete(id) && !this.gifts.has(id)) this.collected.add(id);
      this.lookAgain(id, now);
      view.pending.set(id, "collect");
      take({ kind: "collect", tradeId: id, items: owedItems(trade) });
    }
  }

  /** A collect of a gift starts now: the next one waits, or there is none past its time. */
  private lookAgain(tradeId: string, now: number): void {
    const look = this.gifts.get(tradeId);
    if (look === undefined) return;
    if (now + look.wait > look.until) this.gifts.set(tradeId, { ...look, at: Infinity });
    else this.gifts.set(tradeId, { at: now + look.wait, wait: look.wait * 2, until: look.until });
  }

  /** The trades to collect now; what is held for a closed or fully paid trade is dropped. */
  private due(view: CollectView, now: number): string[] {
    const ready = (id: string): boolean => now - (this.watches.get(id) ?? Infinity) >= COLLECT_WATCH_MS || now >= (this.gifts.get(id)?.at ?? Infinity);
    const due: string[] = [];
    for (const id of new Set([...this.watches.keys(), ...this.gifts.keys()])) {
      const trade = view.find(id);
      if (trade === undefined || !isOpen(trade) || owedItems(trade).length === 0) {
        this.watches.delete(id);
        this.gifts.delete(id);
        continue;
      }
      const there = partnerPosition(view.partners, trade.partner);
      const near = there !== null && view.position !== null && manhattan(view.position, there) <= COLLECT_RADIUS;
      if (ready(id) && near && !view.pending.has(id)) due.push(id);
    }
    return due;
  }
}
