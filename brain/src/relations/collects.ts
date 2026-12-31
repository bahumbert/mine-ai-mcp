// What arrives for a trade without a partner the bot saw hand it over: the per-trade baseline of what was carried at agreement, and the collect fallback's start.
import { DROPPED_ITEM_LIMIT } from "#src/actions/view-status/nearby-lines.js";
import { HOSTILE_CONTACT_RANGE } from "../../../src/survival/perception/combat/threats.ts";
import { manhattan } from "../conversation/state.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { distanceBetween } from "../skills/positions.ts";
import { type Dropped, holdsFor, lyingOf } from "./collect-hold.ts";
import { COLLECT_RADIUS, type Handoff } from "./handoff.ts";
import { carriedOf } from "./items.ts";
import { type Answered, type NotMine, OwnTakings } from "./own-takings.ts";
import type { PickupAllowance } from "./pickup-allowance.ts";
import { creditTrade, isOpen, lessCounts, mergeCounts, owedItems, partnerPosition } from "./trade.ts";
import { type Clocks, type ItemCount, MINUTE_MS, type Trade } from "./types.ts";

/** A partner's line after agreement starts this watch for their payment before the collect fallback. */
export const COLLECT_WATCH_MS = 5_000;
/** How long a dropped item lies before the game takes it away: 5 game minutes (`pick_up_items`' own words). */
const DROP_LIFE_MS = 5 * MINUTE_MS;
/** How many ticks a gain still counts as a collect's after it ended: the tick that reads its last pick-up may run late. */
const TICKS_AFTER_COLLECT = 2;

/** What the bag held of an item when a trade was agreed (my own items back in it since among it), and the explained total then. */
interface Baseline {
  carried: number;
  readonly explained: number;
  /** Of `carried`, the goods no pickup brought in: counted no longer once the bag loses them. */
  unpicked: number;
}

/**
 * A gift's collect that brought nothing is tried again only after this long, each wait twice the last: goods that stay
 * lying are out of reach, and each collect cuts the step she is on (`Agent.takeHandoff`). On a runtime that lists no
 * dropped items these are the turns themselves, from the agreement on.
 */
const GIFT_LOOK_AGAIN_MS = 15_000;

/**
 * A gift still to come: when its collect may be tried again (never, past its time), the wait after that, when the turns
 * stop, and what lay of its goods and what had come at the last collect. Monotonic readings.
 */
interface GiftLook { readonly at: number; readonly wait: number; readonly until: number; readonly tried: number; readonly had: number }

/**
 * One item on the ground as the status lists it: how many lie within the pick-up radius now and did the tick before,
 * how many lie anywhere loaded, and how many of those are hers.
 */
interface Lying { readonly near: number; readonly before: number; readonly total: number; readonly own: number }

const receivedOf = (trade: Trade): number => trade.received.reduce((sum, r) => sum + r.count, 0);

/** The items the open gifts among `trades` still await. */
const awaitedItems = (trades: readonly Trade[]): ReadonlySet<string> =>
  new Set(trades.filter((t) => isOpen(t) && t.give.length === 0).flatMap(owedItems).map((o) => o.item));

/** A status that listed every dropped item, kept for a gift tossed before it is agreed. Monotonic `at`. */
interface Kept { readonly at: number; readonly dropped: Dropped; readonly inventory: BotSnapshot["inventory"] }

/** How long a list is kept: what appeared within this time before a gift is agreed, and her bag did not lose, is the gift. */
const KEPT_MS = 60_000;
/** A read every 500 ms fills `KEPT_MS`; other reads come between. */
const KEPT_LISTS = 128;

/** An older runtime lists no dropped item, and a full list may lack some. */
const complete = (dropped: BotSnapshot["droppedItems"]): dropped is Dropped => dropped !== undefined && dropped.length < DROPPED_ITEM_LIMIT;

/**
 * Of the hers that lie, after her bag changed by `gained` and the loaded total went from `was.total` to `total`: what
 * stays hers, and what of hers came back. A rise is her drop only when the bag lost as much: a larger one is a toss, and
 * what left the bag beside it was placed or stored. What went and did not reach her somebody else took: hers first, as it
 * is most often what she tossed to them.
 */
function herShare(was: { readonly total: number; readonly own: number }, total: number, gained: number): { own: number; back: number } {
  const rise = total - was.total;
  const hers = was.own + (rise > 0 && rise <= -gained ? rise : 0);
  const back = Math.max(0, Math.min(gained - Math.max(0, was.total - hers), was.total - total, hers));
  const others = Math.max(0, -rise - Math.max(0, gained));
  return { own: Math.max(0, Math.min(hers - back - others, total)), back };
}

/** What of `item` is hers at the last of `reads`: all that lay at the first, then what each later one shows she dropped or took back. */
function hersAfter(reads: readonly Kept[], item: string): { total: number; own: number } {
  const first = lyingOf(reads[0]!.dropped, item);
  return reads.slice(1).reduce((was, read, i) => {
    const total = lyingOf(read.dropped, item);
    return { total, own: herShare(was, total, carriedOf(read.inventory, item) - carriedOf(reads[i]!.inventory, item)).own };
  }, { total: first, own: first });
}

/**
 * The goods of the gifts still to come that lie around her, as the status counts them. Hers, and no gift: what lay loaded
 * in the oldest list kept when the gift was agreed (`KEPT_MS` before at most), and what appeared as her bag lost it (a
 * drop of hers). Counts only: one stack is not told from another. Memory only.
 */
export class GroundGoods {
  private readonly lying = new Map<string, Lying>();
  private readonly kept: Kept[] = [];
  /** Whether the latest status listed every dropped item. */
  listed = false;

  /** Every status read, a gift open or not: a gift is often said before it is agreed. */
  note({ droppedItems: dropped, inventory }: Pick<BotSnapshot, "droppedItems" | "inventory">, at: number): void {
    if (!complete(dropped)) return;
    this.kept.push({ at, dropped, inventory });
    while (this.kept.length > KEPT_LISTS || at - this.kept[0]!.at > KEPT_MS) this.kept.shift();
  }

  /**
   * A gift of these is agreed: what of them is hers is read over the lists kept, else from `dropped`, the status as the
   * line was read. An item another gift still awaits (`awaited`) keeps what is noted of it; any other starts anew, as
   * what was noted for an ended gift is stale.
   */
  lay(items: readonly ItemCount[], dropped: BotSnapshot["droppedItems"], awaited: ReadonlySet<string> = new Set()): void {
    for (const { item } of items) {
      if (awaited.has(item) && this.lying.has(item)) continue;
      const now = this.kept.at(-1)?.dropped ?? dropped ?? [];
      const near = lyingOf(now, item, COLLECT_RADIUS);
      const hers = this.kept.length === 0 ? { total: lyingOf(now, item), own: lyingOf(now, item) } : hersAfter(this.kept, item);
      this.lying.set(item, { near, before: near, ...hers });
    }
  }

  /**
   * A tick: notes what lies now of `items` (the others are forgotten); answers her own goods that came back into the bag:
   * what she gained beyond what lay there that was not hers.
   */
  see(items: ReadonlySet<string>, dropped: BotSnapshot["droppedItems"], previous: BotSnapshot["inventory"], carried: BotSnapshot["inventory"]): ItemCount[] {
    this.listed = complete(dropped);
    for (const item of this.lying.keys()) if (!items.has(item)) this.lying.delete(item);
    if (!complete(dropped)) return [];
    const again: ItemCount[] = [];
    for (const item of items) {
      const near = lyingOf(dropped, item, COLLECT_RADIUS);
      const total = lyingOf(dropped, item);
      const was = this.lying.get(item) ?? { near, before: near, total, own: 0 };
      const { own, back } = herShare(was, total, carriedOf(carried, item) - carriedOf(previous, item));
      this.lying.set(item, { near, before: was.near, total, own });
      if (back > 0) again.push({ item, count: back });
    }
    return again;
  }

  /** How many of `item` lie near that may be a gift: listed two ticks in a row (a block she breaks drops one she takes at once), and not hers. */
  giftLying(item: string): number {
    const at = this.lying.get(item);
    return at === undefined ? 0 : Math.max(0, Math.min(at.near, at.before, at.total - at.own));
  }

  /** How many of `item` lie anywhere loaded that may be a gift: what a cut collect goes back for, from a few blocks away. */
  giftLoaded(item: string): number {
    const at = this.lying.get(item);
    return at === undefined ? 0 : Math.max(0, at.total - at.own);
  }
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
  private readonly takings = new OwnTakings();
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

  /** An action of mine brings items (a withdrawal, a gather, a craft): they are mine, never a payment ({@link OwnTakings.begin}). */
  takingOut(asked: readonly ItemCount[], carried: BotSnapshot["inventory"]): Answered {
    return this.takings.begin(asked, carried);
  }

  /** Whether goods an action of mine has not answered for yet may be `player`'s. */
  mayPay(item: string, player: string): boolean { return this.takings.mayBe(item, player.toLowerCase()); }

  /** What came in while an action of mine ran and it did not bring, once: read before a tick's own gains. */
  notMine(): readonly NotMine[] {
    const back = this.takings.takeBack();
    for (const { item, count } of back) for (const at of this.baselinesOf(item)) at.carried -= count;
    return back;
  }

  /**
   * A tick's gains without my own, each item counted once: my goods picked up again (`again`, as the ground showed them), my
   * doorway's blocks, and what my own actions bring. `before`: the bag they were gained on; `near`: who stood near me lately.
   */
  withoutOwn(gains: readonly ItemCount[], before: BotSnapshot["inventory"], now: number, { again = [], near = new Set() }: { readonly again?: readonly ItemCount[]; readonly near?: ReadonlySet<string> } = {}): ItemCount[] {
    const own = gains.map(({ item, count }) => {
      const pickedUp = again.filter((c) => c.item === item).reduce((sum, c) => sum + c.count, 0);
      // The goods the ground showed as mine may be my doorway's: those are waited for no longer.
      const lay = Math.max(this.ofDoorway(item, count, now), Math.min(count, pickedUp));
      return { item, count: lay + this.takings.ofGain(item, count, lay, near) };
    });
    this.takings.tickOver();
    for (const { item, count } of own) if (count > 0) this.countAsCarried(item, count, before);
    return lessCounts(gains, own);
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

  /** Goods no pickup brought in (made, handed back) are no arrival while the bag holds them: of `items`, what `bag` holds beyond each baseline. */
  notPickedUp(items: readonly ItemCount[], bag: BotSnapshot["inventory"]): void {
    for (const { item, count } of items) {
      for (const at of this.baselinesOf(item)) {
        const beyond = carriedOf(bag, item) - at.carried - ((this.explained.get(item) ?? 0) - at.explained);
        const held = Math.min(count, Math.max(0, beyond));
        at.carried += held;
        at.unpicked += held;
      }
    }
  }

  /** The bag lost these: the ones no pickup brought go first, so that as many picked up later still arrive. */
  gone(items: readonly ItemCount[]): void {
    for (const { item, count } of items) {
      for (const at of this.baselinesOf(item)) {
        const back = Math.min(count, at.unpicked);
        at.carried -= back;
        at.unpicked -= back;
      }
    }
  }

  private baselinesOf(item: string): Baseline[] {
    return [...this.baselines.values()].flatMap((base) => base.get(item) ?? []);
  }

  /** Counts credits (and my own step's yields) as accounted for: they are no arrival. */
  explain(items: readonly ItemCount[]): void {
    for (const { item, count } of items) this.explained.set(item, (this.explained.get(item) ?? 0) + Math.max(0, count));
  }

  /**
   * The baseline of an agreed trade: what the bag holds of each owed item now, after the earlier ledger's credit. One
   * started again still knows which of those no pickup brought.
   */
  start(trade: Trade, carried: BotSnapshot["inventory"]): void {
    const owed = owedItems(trade);
    if (owed.length === 0) return;
    const before = this.baselines.get(trade.id);
    this.baselines.set(trade.id, new Map(owed.map(({ item }) => {
      const now = carriedOf(carried, item);
      return [item, { carried: now, explained: this.explained.get(item) ?? 0, unpicked: Math.min(before?.get(item)?.unpicked ?? 0, now) }];
    })));
  }

  forget(tradeId: string): void { this.baselines.delete(tradeId); }

  /** A tick with no previous inventory counted no gain: what the bag gained meanwhile is nobody's payment, so the baselines start again from it. */
  rebase(trades: readonly Trade[], carried: BotSnapshot["inventory"]): void {
    this.foundBack(carried);
    this.takings.tickOver();
    for (const t of trades) if (this.baselines.has(t.id)) this.start(t, carried);
  }

  /** What of my own items on their way this bag already holds is waited for no longer: no tick will count it as a gain. */
  foundBack(carried: BotSnapshot["inventory"]): void {
    this.takings.foundBack(carried);
    for (const [item, own] of this.ownDrops) {
      const found = Math.min(own.count, Math.max(0, carriedOf(carried, item) - own.held));
      own.count -= found;
      own.held += found;
    }
  }

  /**
   * The open trades the unseen arrivals pay, for those `wanted`: the ones I give something in before the gifts to me (a
   * gift is owed to nobody), oldest agreement first. Each credit is explained at once, so a later trade owing the same
   * item shares only what is left. `allowance`: no more than pickups cover, spent as each trade takes it.
   */
  credits(trades: readonly Trade[], o: { readonly inventory: BotSnapshot["inventory"]; readonly ownStepYields: ReadonlySet<string>; readonly wallNow: number; readonly wanted: (t: Trade) => boolean; readonly allowance?: Pick<PickupAllowance, "cap" | "spend"> }): { trade: Trade; next: Trade; used: readonly ItemCount[] }[] {
    const out: { trade: Trade; next: Trade; used: readonly ItemCount[] }[] = [];
    const open = trades.filter((t) => isOpen(t) && owedItems(t).length > 0)
      .sort((a, b) => Number(a.give.length === 0) - Number(b.give.length === 0) || (a.agreedAt ?? a.createdAt) - (b.agreedAt ?? b.createdAt));
    for (const trade of open.filter(o.wanted)) {
      const arrived = this.arrived(trade, o.inventory, o.ownStepYields);
      const covered = o.allowance?.cap(arrived) ?? arrived;
      const { trade: next, used } = creditTrade(trade, covered, o.wallNow);
      if (used.length > 0) {
        o.allowance?.spend(used);
        this.explain(used);
        out.push({ trade, next, used });
      }
      this.notPickedUp(lessCounts(arrived, covered), o.inventory); // as at a tick: what no pickup covers arrives no more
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
  readonly ground = new GroundGoods();
  /** Trade id -> ticks for which what reaches the bag is still taken by its collect (no end while it runs). */
  private readonly taking = new Map<string, number>();
  /** Trade id -> the monotonic reading when the partner's line, or a cut, started the wait for their payment. */
  private readonly watches = new Map<string, number>();
  private readonly collected = new Set<string>();
  /** Trades whose collect ended: the next tick reads the bag for them. */
  private readonly recheck = new Set<string>();
  /** Trade id -> where I stood at the first cut of its collect (null: no tick had seen me) and when (monotonic). */
  private readonly cuts = new Map<string, { readonly spot: Position | null; readonly first: number }>();
  /** What the last tick showed of me: where I stand, and whether a hostile is within contact range. */
  private seen: { readonly at: Position; readonly hostileNear: boolean; readonly dropped: BotSnapshot["droppedItems"] } | null = null;
  /** The gifts collected with no line of the giver's (`expect`), by trade id. */
  private readonly gifts = new Map<string, GiftLook>();
  /** Trades whose watch ran out with no owed goods lying within reach: their bag was read then, and no collect until goods lie or they speak. */
  private readonly held = new Set<string>();
  /** Trade id -> the monotonic reading when some, not all, of its owed goods first lay: held for 10 s more from then. */
  private readonly partly = new Map<string, number>();

  /** A tick: a cut collect goes back where it was cut, and not while a hostile is within contact range; the dropped items as the status lists them. */
  look(snapshot: Pick<BotSnapshot, "position" | "mobs" | "hostiles" | "droppedItems">): void {
    // `mobs` keeps the nearest of each species with its distance, `hostiles` every one with its place; an older runtime sends only the first.
    const hostileNear = snapshot.mobs.some((mob) => mob.hostile && mob.distance <= HOSTILE_CONTACT_RANGE)
      || (snapshot.hostiles ?? []).some((mob) => distanceBetween(snapshot.position, mob.position) <= HOSTILE_CONTACT_RANGE);
    this.seen = { at: snapshot.position, hostileNear, dropped: snapshot.droppedItems };
  }

  /** A gift was agreed, or said again: collected from `now` on as its goods lie there, and by no turn after `until`. */
  expect(tradeId: string, now: number, until: number): void {
    this.gifts.set(tradeId, { at: now, wait: GIFT_LOOK_AGAIN_MS, until, tried: 0, had: 0 });
  }

  /** `gift`, one of `trades`, is agreed: what of its goods lies as hers is noted for `ground`. */
  lay(gift: Trade, trades: readonly Trade[], dropped: BotSnapshot["droppedItems"]): void {
    this.ground.lay(gift.get, dropped, awaitedItems(trades.filter((t) => t.id !== gift.id)));
  }

  /** A collect runs. */
  receiving(tradeId: string): void { this.taking.set(tradeId, Infinity); }

  /** That collect ended or was dropped: its gains may still be read for a tick or two. */
  handoffOver(tradeId: string): void { if (this.taking.has(tradeId)) this.taking.set(tradeId, TICKS_AFTER_COLLECT); }

  /** Whether what reaches the bag now may be what a collect for this trade took. */
  takes(tradeId: string): boolean { return this.taking.has(tradeId); }

  /** Whether the trade is a player's gift still to come: a bot's gift is waited for, never collected from here. */
  isPlayersGift(tradeId: string): boolean { return this.gifts.has(tradeId); }

  /** A tick's ground and bag, gain or none: her own goods picked up again are no part of a gift, and are answered. */
  seeGround(trades: readonly Trade[], previous: BotSnapshot["inventory"], snapshot: BotSnapshot): ItemCount[] {
    return this.ground.see(awaitedItems(trades), snapshot.droppedItems, previous, snapshot.inventory);
  }

  /**
   * A line of the partner starts the watch of each agreed trade with them that is still owed and was agreed by then, once
   * (a gift of theirs: again after each collect). A watch held for its goods is run again from each later line; a partly
   * lying one keeps its 10 s from when some goods first lay.
   * `at.wallNow`: the line's wall time, tested against the stored agreement; `at.now`: the monotonic reading the 5 s watch runs from.
   */
  heard(trades: readonly Trade[], speaker: string, at: Clocks): void {
    for (const t of trades) {
      const waiting = (t.state === "agreed" || t.state === "i_gave") && owedItems(t).length > 0 && (t.agreedAt ?? Infinity) <= at.wallNow;
      if (!waiting || t.partner.toLowerCase() !== speaker.toLowerCase() || this.collected.has(t.id) || (this.watches.has(t.id) && !this.held.has(t.id))) continue;
      this.watches.set(t.id, at.now);
      this.cuts.delete(t.id); // a cut of an earlier collect of the gift, tried again since
      this.held.delete(t.id); // a held watch is run again from this line; the 10 s of a partly lying one keeps running
    }
  }

  /** The cut a collect of the trade is still to be taken again after. */
  private cutOf(tradeId: string): { readonly spot: Position | null; readonly first: number } | undefined {
    return this.watches.has(tradeId) ? this.cuts.get(tradeId) : undefined;
  }

  /**
   * The trade was paid in part or whole by a credit: its watch is over. A watch a cut re-armed stays while something is
   * still owed: the cut pick-up is yet to be done.
   */
  paid(tradeId: string, stillOwed: boolean): void {
    if (stillOwed && this.cuts.has(tradeId)) return;
    this.watches.delete(tradeId);
    this.cuts.delete(tradeId);
    this.unhold(tradeId);
  }

  /** The trade's watch is no longer held for goods: the next watch decides afresh. */
  private unhold(tradeId: string): void {
    this.held.delete(tradeId);
    this.partly.delete(tradeId);
  }

  /** A collect ended, whatever its outcome. */
  collectEnded(tradeId: string): void {
    this.recheck.add(tradeId);
    this.handoffOver(tradeId);
  }

  /**
   * A collect the survival reflex cut: the cut pick-up brought nothing, so it is tried again once the watch has run its 5 s
   * again (`now`: monotonic), where it was first cut, for as long as the dropped items lie.
   */
  cut(tradeId: string, now: number): void {
    this.collected.delete(tradeId);
    this.watches.set(tradeId, now);
    this.unhold(tradeId);
    if (!this.cuts.has(tradeId)) this.cuts.set(tradeId, { spot: this.seen?.at ?? null, first: now });
  }

  /** The trade ended: everything held for it goes. */
  forget(tradeId: string): void {
    for (const held of [this.watches, this.collected, this.recheck, this.cuts, this.gifts, this.taking, this.held, this.partly]) held.delete(tradeId);
    this.arrivals.forget(tradeId);
  }

  /** The trades whose bag is read now: a collect just ended (once), a collect is due, or a watch was just held (once). Called once a tick. */
  readNow(view: CollectView, now: number): Set<string> {
    const { take, read } = this.due(view, now);
    const ids = new Set([...this.recheck, ...take, ...read]);
    this.recheck.clear();
    for (const [id, ticks] of this.taking) {
      if (ticks <= 1) this.taking.delete(id);
      else this.taking.set(id, ticks - 1);
    }
    return ids;
  }

  /**
   * Picks up what the partner may have dropped, with them near: once when they spoke after agreeing and nothing came in
   * 5 s, unless its goods are not yet lying within reach (`holds`); a gift when its goods lie near; and again a pick-up the reflex cut. A trade I give nothing in waits while my own
   * step is out to get an item of it (`ownStepYields`): a collect of it then, queued behind that step, would pass my own
   * gain for theirs. While a step of mine runs (`ownWork`), only a gift's first collect comes at once: goods that keep
   * appearing would cut it at each sight. Later ones wait for their turn, and on a runtime that lists no dropped items for
   * the step to end.
   */
  start(view: CollectView, now: number, take: (h: Handoff) => void, ownStepYields: ReadonlySet<string> = new Set(), ownWork = false): void {
    for (const id of this.due(view, now).take) {
      const trade = view.find(id);
      if (trade === undefined) continue;
      if (trade.give.length === 0 && owedItems(trade).some((owed) => ownStepYields.has(owed.item))) continue;
      const look = this.gifts.get(id);
      const laterCollect = look !== undefined && look.wait > GIFT_LOOK_AGAIN_MS && !this.watched(id, now);
      if (laterCollect && ownWork && (!this.ground.listed || now < look.at)) continue;
      const spot = this.cutOf(id)?.spot ?? null;
      if (this.watches.delete(id) && !this.gifts.has(id)) this.collected.add(id);
      this.unhold(id);
      this.lookAgain(trade, now, ownWork);
      view.pending.set(id, "collect");
      take({ kind: "collect", tradeId: id, items: owedItems(trade), ...(spot !== null && { spot }) });
    }
  }

  /** A collect of a gift starts now: the next one waits longer, from the start again when something came since the last while no step of mine runs. */
  private lookAgain(trade: Trade, now: number, ownWork: boolean): void {
    const look = this.gifts.get(trade.id);
    if (look === undefined) return;
    const had = receivedOf(trade);
    const wait = had > look.had && !ownWork ? GIFT_LOOK_AGAIN_MS : look.wait;
    const at = now + wait > look.until ? Infinity : now + wait;
    this.gifts.set(trade.id, { at, wait: wait * 2, until: look.until, tried: this.lyingFor(trade), had });
  }

  private lyingFor(trade: Trade): number {
    return owedItems(trade).reduce((sum, { item }) => sum + this.ground.giftLying(item), 0);
  }

  /** The partner's line has run its watch. */
  private watched(tradeId: string, now: number): boolean {
    return now - (this.watches.get(tradeId) ?? Infinity) >= COLLECT_WATCH_MS;
  }

  /**
   * Whether a collect of the trade is due: a line's watch ran out, or a gift's turn came. A gift is collected only with
   * goods of it lying near (when the status lists them): at once when more lie there than the last collect found or
   * something came since (`start` holds that back while a step of mine runs), else at its turn, and by no turn past its time.
   * One the reflex cut waits for its watch, and its goods may lie as far as I was driven off.
   */
  private ready(trade: Trade, now: number): boolean {
    const watched = this.watched(trade.id, now);
    const look = this.gifts.get(trade.id);
    if (look === undefined) return watched;
    if (this.cutOf(trade.id) !== undefined) return watched && (!this.ground.listed || owedItems(trade).some(({ item }) => this.ground.giftLoaded(item) > 0));
    if (!this.ground.listed) return watched || (now >= look.at && now <= look.until);
    const lying = this.lyingFor(trade);
    return lying > 0 && (watched || (now <= look.until && (now >= look.at || lying > look.tried || receivedOf(trade) > look.had)));
  }

  /**
   * The trades to collect now and those whose bag is read now. A watch that ran out may be held for its goods (`holds`);
   * its bag is read once, as it is first held. What is held for a closed or fully paid trade is dropped, and so is a cut
   * older than the game keeps a dropped item.
   */
  private due(view: CollectView, now: number): { take: string[]; read: string[] } {
    const take: string[] = [];
    const read: string[] = [];
    for (const id of new Set([...this.watches.keys(), ...this.gifts.keys()])) {
      const trade = view.find(id);
      const over = trade === undefined || !isOpen(trade) || owedItems(trade).length === 0;
      if (over || now - (this.cutOf(id)?.first ?? now) >= DROP_LIFE_MS) {
        this.watches.delete(id);
        this.cuts.delete(id);
        this.unhold(id);
      }
      if (over) {
        this.gifts.delete(id);
        continue;
      }
      if (view.pending.has(id) || !this.ready(trade, now) || !this.inReach(view, trade, this.cutOf(id))) continue;
      if (this.holds(trade, now)) {
        if (!this.held.has(id)) read.push(id);
        this.held.add(id);
      } else {
        this.held.delete(id);
        take.push(id);
      }
    }
    return { take, read };
  }

  /**
   * Whether a partner's watch that ran out waits for its goods: the status lists them and none of the owed goods lies
   * within the pick-up radius; or only some do, for 10 s more from when some first did (`holdsFor`, `collect-hold.ts`). A gift
   * and a cut collect are never held. Keeps `partly`.
   */
  private holds(trade: Trade, now: number): boolean {
    if (this.gifts.has(trade.id) || this.cutOf(trade.id) !== undefined) {
      this.partly.delete(trade.id);
      return false;
    }
    const { hold, since } = holdsFor(owedItems(trade), this.seen?.dropped, this.partly.get(trade.id), now, 2 * COLLECT_WATCH_MS);
    if (since === undefined) this.partly.delete(trade.id);
    else this.partly.set(trade.id, since);
    return hold;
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
