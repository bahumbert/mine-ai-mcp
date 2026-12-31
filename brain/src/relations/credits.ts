// Crediting what reached the bag to the trades it pays: gains seen between two ticks, and items that arrived unseen.
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { CollectFallback, CollectView } from "./collects.ts";
import { EARLIER_GIVE_MS, type EarlierLedger, type NearLedger, nearPlayers } from "./earlier.ts";
import { sideText } from "./items.ts";
import type { PickupAllowance } from "./pickup-allowance.ts";
import { attributeGains, creditTrade, inventoryGains, isOpen, lessCounts, owedItems, ownGains, settleTrade } from "./trade.ts";
import { type Clocks, type ItemCount, MINUTE_MS, type Trade, type TradeSettings } from "./types.ts";

/** What the controller holds that crediting reads and writes. */
export interface CreditHost {
  readonly trades: readonly Trade[];
  readonly settings: TradeSettings;
  readonly pending: ReadonlyMap<string, "give" | "collect">;
  readonly partners: ReadonlyMap<string, Position | null>;
  readonly near: NearLedger;
  readonly earlier: EarlierLedger;
  readonly collects: CollectFallback;
  readonly log: (line: string) => void;
  recordReceived(trade: Trade): Promise<void>;
  /** Goods of these items came from the partner outside any trade: my requests for them are paid. */
  paid(partner: string, items: readonly string[]): Promise<void>;
  giveRunning(tradeId: string): boolean;
  pausedMs(trade: Trade): number;
  collectView(): CollectView;
  /** What of the tick's gains is no payment: what pays the needs the bot posted (spec collab-s2b-needs D5; their items, and taking them), and what a member's care brought (collaboration S3 D8). */
  readonly receipts?: {
    readonly items: ReadonlySet<string>;
    receive(gains: readonly ItemCount[], near: ReadonlySet<string>): readonly ItemCount[];
    care(gains: readonly ItemCount[], near: ReadonlySet<string>, awaited: (carer: string, item: string) => number): readonly ItemCount[];
  };
}

/** How much of `item` my trades with `partner` still await from them: the open ones, proposed too, and one they broke that may be paid late. */
function awaitedFrom(trades: readonly Trade[], partner: string, item: string): number {
  return trades.filter((t) => t.partner.toLowerCase() === partner.toLowerCase() && (isOpen(t) || (t.state === "broken" && t.brokenBy === "them")))
    .flatMap(owedItems).reduce((sum, owed) => sum + (owed.item === item ? owed.count : 0), 0);
}

/** The host with what pickups cover: nothing more than that is credited as a payment. */
export type CappedCreditHost = CreditHost & { readonly allowance: PickupAllowance };

type Attribution = Parameters<typeof attributeGains>[0];

/** `attribute` in two turns: the trades `first` picks take the gains, and what they do not take goes to the rest. */
function attributeInTurns(o: Attribution, first: (t: Trade) => boolean, attribute: (o: Attribution) => Map<string, ItemCount[]>): Map<string, ItemCount[]> {
  const paid = attribute({ ...o, trades: o.trades.filter(first) });
  const left = lessCounts(o.gains, [...paid.values()].flat());
  return new Map([...paid, ...attribute({ ...o, gains: left, trades: o.trades.filter((t) => !first(t)) })]);
}

/**
 * A trade I give something in is paid first, and what it does not take goes to the rest; within each, the `likely` payers
 * (lower case) come first. A gift to me is owed by nobody, so it never takes the payment of a swap that owes the same
 * item, however likely its partner.
 */
function attributePaymentsFirst(o: Attribution, likely: ReadonlySet<string>): Map<string, ItemCount[]> {
  const isLikely = (t: Trade): boolean => likely.has(t.partner.toLowerCase());
  return attributeInTurns(o, (t) => isOpen(t) && t.give.length > 0, (turn) => attributeInTurns(turn, isLikely, attributeGains));
}

/** What the bag gained since the last tick goes to the trades it pays (or to the earlier ledger, or to nobody). `at`: the ledgers' windows read `now`, a credit is written on `wallNow`. */
export async function creditGains(host: CappedCreditHost, snapshot: BotSnapshot, previous: Previous, ownStepYields: ReadonlySet<string>, at: Clocks, ownWork: boolean): Promise<void> {
  const { collects } = host;
  // Seen at every tick, gain or none: her own goods picked up again are no part of what anyone handed over.
  const again = collects.seeGround(host.trades, previous.inventory, snapshot);
  const near = host.near.recently(at.now);
  collects.arrivals.gone(inventoryGains(snapshot.inventory, previous.inventory)); // what the bag lost since the last tick
  // Goods an action of mine did not bring after all: whoever paid them stood near when they came in, and may be gone by now.
  for (const { item, count, near: then, likely, unread } of collects.arrivals.notMine()) {
    // Goods no tick has read may have come just now: who is near now counts with who was.
    const nearNow = unread ? near : [];
    const who = { recentlyNear: new Set([...then, ...nearNow]), likely: likely.size > 0 ? new Set([...likely, ...nearNow]) : likely };
    await creditThese(host, [{ item, count }], { self: snapshot.position, partners: new Map(), previous: new Map(), ...who, bag: snapshot.inventory }, { yields: new Set(), work: false }, at);
  }
  const gains = collects.arrivals.withoutOwn(inventoryGains(previous.inventory, snapshot.inventory), previous.inventory, at.now, { again, near });
  await creditThese(host, gains, { self: snapshot.position, partners: host.partners, previous: previous.partners, recentlyNear: near, bag: snapshot.inventory }, { yields: ownStepYields, work: ownWork }, at);
}

/** The tick before: the bag, and where the partners stood. */
interface Previous { readonly inventory: BotSnapshot["inventory"]; readonly partners: ReadonlyMap<string, Position | null> }

/**
 * Who may have handed over some gains: where I and the partners stand, and who was near me when they came in, of whom the
 * `likely` payers are paid first and, when there are any, alone can have the rest kept for them; `bag`: what I hold now.
 */
type Around = Pick<Attribution, "self" | "partners" | "previous" | "recentlyNear"> & { readonly likely?: ReadonlySet<string>; readonly bag: BotSnapshot["inventory"] };

/** Credits `gains`, none of them brought by an action of mine that answers for them, to who may have handed them over. `own`: what my own step yields, and whether one runs. */
async function creditThese(host: CappedCreditHost, gained: readonly ItemCount[], around: Around, own: { readonly yields: ReadonlySet<string>; readonly work: boolean }, at: Clocks): Promise<void> {
  const { earlier, collects, allowance } = host;
  const { yields: ownStepYields, work: ownWork } = own;
  // What no pickup brought in (made, or handed back by a furnace) pays nothing, and is no unseen arrival later either.
  const gains = allowance.cap(gained);
  collects.arrivals.notPickedUp(lessCounts(gained, gains), around.bag);
  if (gains.length === 0) return;
  // A player's gift is paid by its own collect, or by what comes while no step of mine runs: never by my work. A collect
  // of it asked for and not run yet (queued behind an order) takes nothing.
  const trades = host.trades.filter((t) => !collects.isPlayersGift(t.id) || !ownWork || collects.takes(t.id));
  // A collect picks up the partner's items from the ground wherever they have walked off to, and its own step yields them.
  const collecting = trades.filter((t) => host.pending.get(t.id) === "collect" && (!collects.isPlayersGift(t.id) || collects.takes(t.id)));
  const partners = new Map(around.partners);
  for (const t of collecting) partners.set(t.partner, around.self);
  // A gift's collect starts only while no step of mine is out for its items (`CollectFallback.start`): a yield seen since is a later step's, so mine.
  const mined = ownGains(gains, ownStepYields, ownWork, trades, collecting.filter((t) => t.give.length > 0), host.receipts?.items);
  const where = { ...around, partners, handoffDistance: host.settings.handoffDistance };
  const likely = around.likely ?? new Set<string>();
  const recentlyNear = likely.size > 0 ? likely : where.recentlyNear;
  // What came for a posted need is no payment: it is taken off before a trade or the earlier ledger can claim it.
  const near = new Set(nearPlayers({ ...around, recentlyNear, handoffDistance: host.settings.handoffDistance }).keys());
  const delivered = host.receipts?.receive(gains.filter((g) => !mined.has(g.item)), near) ?? [];
  const cared = host.receipts?.care(lessCounts(gains, delivered).filter((g) => !mined.has(g.item)), near, (carer, item) => awaitedFrom(host.trades, carer, item)) ?? [];
  const received = [...delivered, ...cared];
  allowance.spend(received);
  collects.arrivals.explain(received);
  const paying = lessCounts(gains, received);
  const credited = attributePaymentsFirst({ gains: paying, trades, ownStepYields: mined, ...where }, likely);
  const crediting: Trade[] = [];
  for (const [id, items] of credited) {
    const trade = trades.find((t) => t.id === id);
    if (trade === undefined) continue;
    const { trade: next, used } = creditTrade(trade, items, at.wallNow);
    if (used.length === 0) continue;
    // A payment kept for this partner before this tick (a tick that had no baseline) must not stay kept for their next trade (review 2026-10-29 S1).
    earlier.consume(trade.partner, used, at.now);
    allowance.spend(used);
    collects.arrivals.explain(used);
    collects.paid(id, owedItems(next).length > 0);
    crediting.push(next);
  }
  collects.arrivals.explain(paying.filter((g) => mined.has(g.item)));
  // The surplus of this tick is kept before any credited trade is written: a gift that ends with it counts what it kept (spec section 8).
  const kept = earlier.keepUnpaidFor({ gains: paying, credited, mined, ...where, recentlyNear }, at.now);
  // A kept payment is another player's (or this partner's later trade): no arrival for any trade open now.
  if (kept !== null) {
    allowance.spend(kept.items);
    collects.arrivals.explain(kept.items);
    host.log(`trade: ${sideText(kept.items)} picked up while a player talked to me (kept for ${kept.player}), with no trade agreed yet; kept for a trade agreed within ${EARLIER_GIVE_MS / MINUTE_MS} min`);
    await host.paid(kept.player, kept.items.map(({ item }) => item));
  }
  for (const next of crediting) await host.recordReceived(next);
}

/** Credits what reached the bag unseen (walked over after the agreement) to the trades whose collect ended, is about to start, or which the clock ends. */
export async function creditArrived(host: CappedCreditHost, inventory: BotSnapshot["inventory"], ownStepYields: ReadonlySet<string>, at: Clocks): Promise<void> {
  const due = host.collects.readNow(host.collectView(), at.now);
  const ends = (t: Trade): boolean => !isOpen(settleTrade(t, at.wallNow, host.settings, { pausedMs: host.pausedMs(t), givePending: host.giveRunning(t.id) }).trade);
  for (const { trade, next, used } of host.collects.arrivals.credits(host.trades, { inventory, ownStepYields, wallNow: at.wallNow, wanted: (t) => due.has(t.id) || ends(t), allowance: host.allowance })) {
    host.log(`trade: ${sideText(used)} from ${trade.partner} found in the bag, walked over after the agreement`);
    host.earlier.consume(trade.partner, used, at.now);
    await host.recordReceived(next);
  }
}
