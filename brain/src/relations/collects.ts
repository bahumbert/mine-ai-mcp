// What arrives for a trade without a partner the bot saw hand it over: the per-trade baseline of what was carried at agreement, and the collect fallback's start.
import { HOSTILE_CONTACT_RANGE } from "../../../src/survival/perception/combat/threats.ts";
import { manhattan } from "../conversation/state.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { distanceBetween } from "../skills/positions.ts";
import { ChestTakings } from "./chest-takings.ts";
import { COLLECT_RADIUS, type Handoff } from "./handoff.ts";
import { carriedOf } from "./items.ts";
import { creditTrade, isOpen, mergeCounts, owedItems, partnerPosition } from "./trade.ts";
import { type Clocks, type ItemCount, MINUTE_MS, type Trade } from "./types.ts";

/** A partner's line after agreement starts this watch for their payment before the collect fallback. */
export const COLLECT_WATCH_MS = 5_000;
/** How long a dropped item lies before the game takes it away: 5 game minutes (`pick_up_items`' own words). */
const DROP_LIFE_MS = 5 * MINUTE_MS;

/** What the bag held of an item when a trade was agreed (my own items back in it since among it), and the explained total then. */
interface Baseline {
  carried: number;
  readonly explained: number;
}

/**
 * Receipt read from the inventory, not from an action's answer. At agreement each trade notes how much of each owed item
 * the bag holds and how much every credit since the start explained; later, what the bag gained beyond the credits made
 * after that point is what arrived unseen (items walked over after the partner tossed them). Memory only: a restart
 * loses the baselines, and a trade with none is credited nothing here.
 */
export class Arrivals {
  /** Item -> everything credited to any trade, or explained by my own step, so far. */
  private readonly explained = new Map<string, number>();
  /** Trade id -> item -> its baseline. */
  private readonly baselines = new Map<string, Map<string, Baseline>>();
  private readonly fromChests = new ChestTakings();
  /** Item -> how many my own dug doorway gives back that the bag has not gained yet, what it holds without them, and when the game takes a drop away. */
  private readonly ownDrops = new Map<string, { count: number; held: number; until: number }>();

  /** My doorway was dug: what it gives back is mine, never a payment. `carried`: the bag before the dig. */
  dugBack(items: readonly ItemCount[], carried: BotSnapshot["inventory"], now: number): void {
    for (const { item, count } of mergeCounts([], items)) {
      const kept = this.ownDrops.get(item);
      const waited = kept !== undefined && kept.until > now ? kept : { count: 0, held: carriedOf(carried, item) };
      this.ownDrops.set(item, { count: waited.count + count, held: waited.held, until: now + DROP_LIFE_MS });
    }
  }

  /** I take items out of a chest: they are mine, never a payment ({@link ChestTakings.begin}). */
  takingOut(asked: readonly ItemCount[], carried: BotSnapshot["inventory"]): (gave: readonly ItemCount[]) => void {
    return this.fromChests.begin(asked, carried);
  }

  /** A tick's gains without my own: my doorway's blocks and what I took out of a chest. `before`: the bag they were gained on. */
  withoutOwn(gains: readonly ItemCount[], before: BotSnapshot["inventory"], now: number): ItemCount[] {
    const back = this.fromChests.takeBack();
    for (const { item, count } of back) for (const at of this.baselinesOf(item)) at.carried -= count;
    const left = mergeCounts(gains, back).flatMap(({ item, count }) => {
      const dug = this.ofDoorway(item, count, now);
      const own = dug + this.fromChests.ofGain(item, count - dug);
      if (own > 0) this.countAsCarried(item, own, before);
      return count > own ? [{ item, count: count - own }] : [];
    });
    this.fromChests.tickOver();
    return left;
  }

  /** How many of a gain my own dug doorway gave back. */
  private ofDoorway(item: string, count: number, now: number): number {
    const own = this.ownDrops.get(item);
    if (own === undefined || own.until <= now) return 0;
    const taken = Math.min(count, own.count);
    own.count -= taken;
    own.held += taken;
    return taken;
  }

  /** Items of my own back in the bag count as carried at each agreement, but for those I put away after it. */
  private countAsCarried(item: string, count: number, before: BotSnapshot["inventory"]): void {
    for (const at of this.baselinesOf(item)) {
      const missing = at.carried + (this.explained.get(item) ?? 0) - at.explained - carriedOf(before, item);
      at.carried += count - Math.min(count, Math.max(0, missing));
    }
  }

  private baselinesOf(item: string): Baseline[] {
    return [...this.baselines.values()].flatMap((base) => base.get(item) ?? []);
  }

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
    this.foundBack(carried);
    this.fromChests.tickOver();
    for (const t of trades) if (this.baselines.has(t.id)) this.start(t, carried);
  }

  /** What of my own items on their way this bag already holds is waited for no longer: no tick will count it as a gain. */
  foundBack(carried: BotSnapshot["inventory"]): void {
    this.fromChests.foundBack(carried);
    for (const [item, own] of this.ownDrops) {
      const found = Math.min(own.count, Math.max(0, carriedOf(carried, item) - own.held));
      own.count -= found;
      own.held += found;
    }
  }

  /**
   * The open trades (oldest agreement first) the unseen arrivals pay, for those `wanted`: each credit is explained at once,
   * so a later trade owing the same item shares only what is left.
   */
  credits(trades: readonly Trade[], o: { readonly inventory: BotSnapshot["inventory"]; readonly ownStepYields: ReadonlySet<string>; readonly wallNow: number; readonly wanted: (t: Trade) => boolean }): { trade: Trade; next: Trade; used: readonly ItemCount[] }[] {
    const out: { trade: Trade; next: Trade; used: readonly ItemCount[] }[] = [];
    const open = trades.filter((t) => isOpen(t) && owedItems(t).length > 0).sort((a, b) => (a.agreedAt ?? a.createdAt) - (b.agreedAt ?? b.createdAt));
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
  /** Trade id -> the monotonic reading when the partner's line, or a cut, started the wait for their payment. */
  private readonly watches = new Map<string, number>();
  private readonly collected = new Set<string>();
  /** Trades whose collect ended: the next tick reads the bag for them. */
  private readonly recheck = new Set<string>();
  /** Trade id -> where I stood at the first cut of its collect (null: no tick had seen me) and when (monotonic). */
  private readonly cuts = new Map<string, { readonly spot: Position | null; readonly first: number }>();
  /** What the last tick showed of me: where I stand, and whether a hostile is within contact range. */
  private seen: { readonly at: Position; readonly hostileNear: boolean } | null = null;

  /** A tick: a cut collect goes back where it was cut, and not while a hostile is within contact range. */
  look(snapshot: Pick<BotSnapshot, "position" | "mobs" | "hostiles">): void {
    // `mobs` keeps the nearest of each species with its distance, `hostiles` every one with its place; an older runtime sends only the first.
    const hostileNear = snapshot.mobs.some((mob) => mob.hostile && mob.distance <= HOSTILE_CONTACT_RANGE)
      || (snapshot.hostiles ?? []).some((mob) => distanceBetween(snapshot.position, mob.position) <= HOSTILE_CONTACT_RANGE);
    this.seen = { at: snapshot.position, hostileNear };
  }

  /**
   * A line of the partner starts the watch of each agreed trade with them that is still owed and was agreed by then, once.
   * `at.wallNow`: the line's wall time, tested against the stored agreement; `at.now`: the monotonic reading the 5 s watch runs from.
   */
  heard(trades: readonly Trade[], speaker: string, at: Clocks): void {
    for (const t of trades) {
      const waiting = (t.state === "agreed" || t.state === "i_gave") && owedItems(t).length > 0 && (t.agreedAt ?? Infinity) <= at.wallNow;
      if (waiting && t.partner.toLowerCase() === speaker.toLowerCase() && !this.collected.has(t.id) && !this.watches.has(t.id)) this.watches.set(t.id, at.now);
    }
  }

  /**
   * The trade was paid in part or whole by a credit: its watch is over. A watch a cut re-armed stays while something is
   * still owed: the cut pick-up is yet to be done.
   */
  paid(tradeId: string, stillOwed: boolean): void {
    if (stillOwed && this.cuts.has(tradeId)) return;
    this.watches.delete(tradeId);
    this.cuts.delete(tradeId);
  }

  /** A collect ended, whatever its outcome. */
  collectEnded(tradeId: string): void { this.recheck.add(tradeId); }

  /**
   * A collect the survival reflex cut: the cut pick-up brought nothing, so it is tried again once the watch has run its 5 s
   * again (`now`: monotonic), where it was first cut, for as long as the dropped items lie.
   */
  cut(tradeId: string, now: number): void {
    this.collected.delete(tradeId);
    this.watches.set(tradeId, now);
    if (!this.cuts.has(tradeId)) this.cuts.set(tradeId, { spot: this.seen?.at ?? null, first: now });
  }

  /** The trade ended: everything held for it goes. */
  forget(tradeId: string): void {
    for (const held of [this.watches, this.collected, this.recheck, this.cuts]) held.delete(tradeId);
    this.arrivals.forget(tradeId);
  }

  /** The trades whose bag is read now: a collect just ended (once), or a watch is due (`due`). */
  readNow(view: CollectView, now: number): Set<string> {
    const ids = new Set([...this.recheck, ...this.due(view, now)]);
    this.recheck.clear();
    return ids;
  }

  /** Pick up what the partner may have dropped, once for each due watch: their line after agreeing, or a cut pick-up. */
  start(view: CollectView, now: number, take: (h: Handoff) => void): void {
    for (const id of this.due(view, now)) {
      const trade = view.find(id);
      if (trade === undefined) continue;
      this.watches.delete(id);
      this.collected.add(id);
      view.pending.set(id, "collect");
      const spot = this.cuts.get(id)?.spot ?? null;
      take({ kind: "collect", tradeId: id, items: owedItems(trade), ...(spot !== null && { spot }) });
    }
  }

  /** Watches due now; a watch of a closed or fully paid trade, or of a cut older than the game keeps a dropped item, is dropped. */
  private due(view: CollectView, now: number): string[] {
    const due: string[] = [];
    for (const [id, since] of this.watches) {
      const trade = view.find(id);
      const cut = this.cuts.get(id);
      if (trade === undefined || !isOpen(trade) || owedItems(trade).length === 0 || (cut !== undefined && now - cut.first >= DROP_LIFE_MS)) {
        this.watches.delete(id);
        this.cuts.delete(id);
        continue;
      }
      if (now - since >= COLLECT_WATCH_MS && !view.pending.has(id) && this.inReach(view, trade, cut)) due.push(id);
    }
    return due;
  }

  /**
   * A partner's line: they stand near. A cut pick-up: no hostile is within contact range and I stand near its spot, wherever
   * the partner is (with no known spot, as for a line).
   */
  private inReach(view: CollectView, trade: Trade, cut: { readonly spot: Position | null } | undefined): boolean {
    if (cut !== undefined && this.seen?.hostileNear === true) return false;
    const there = cut?.spot ?? partnerPosition(view.partners, trade.partner);
    return there !== null && view.position !== null && manhattan(view.position, there) <= COLLECT_RADIUS;
  }
}
