// Crediting what reached the bag to the trades it pays: gains seen between two ticks, and items that arrived unseen.
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { CollectFallback, CollectView } from "./collects.ts";
import { EARLIER_GIVE_MS, type EarlierLedger, type NearLedger, nearPlayers } from "./earlier.ts";
import { sideText } from "./items.ts";
import { attributeGains, creditTrade, inventoryGains, isOpen, ownGains, settleTrade } from "./trade.ts";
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
  giveRunning(tradeId: string): boolean;
  collectView(): CollectView;
  /** What the tick's gains pay of the needs the bot posted (spec collab-s2b-needs D5): their items, and taking them. */
  readonly receipts?: { readonly items: ReadonlySet<string>; receive(gains: readonly ItemCount[], near: ReadonlySet<string>): readonly ItemCount[] };
}

/** `items` less `taken`, item by item; what is left above zero. */
function lessCounts(items: readonly ItemCount[], taken: readonly ItemCount[]): ItemCount[] {
  return items
    .map(({ item, count }) => ({ item, count: count - taken.filter((c) => c.item === item).reduce((sum, c) => sum + c.count, 0) }))
    .filter((g) => g.count > 0);
}

/**
 * `attributeGains`, run twice: a trade I give something in is paid first, and what it does not take goes to the rest. A
 * gift to me is owed by nobody, so an older one never takes the payment of a swap that owes the same item.
 */
function attributePaymentsFirst(o: Parameters<typeof attributeGains>[0]): Map<string, ItemCount[]> {
  const owing = (t: Trade): boolean => isOpen(t) && t.give.length > 0;
  const paid = attributeGains({ ...o, trades: o.trades.filter(owing) });
  const left = lessCounts(o.gains, [...paid.values()].flat());
  return new Map([...paid, ...attributeGains({ ...o, gains: left, trades: o.trades.filter((t) => !owing(t)) })]);
}

/** What the bag gained since the last tick goes to the trades it pays (or to the earlier ledger, or to nobody). `at`: the ledgers' windows read `now`, a credit is written on `wallNow`. */
export async function creditGains(host: CreditHost, snapshot: BotSnapshot, previous: { readonly inventory: BotSnapshot["inventory"]; readonly partners: ReadonlyMap<string, Position | null> }, ownStepYields: ReadonlySet<string>, at: Clocks, ownWork: boolean): Promise<void> {
  const { earlier, collects } = host;
  // Seen at every tick, gain or none: her own goods picked up again are no part of what anyone handed over.
  const again = collects.seeGround(host.trades, previous.inventory, snapshot);
  const gained = lessCounts(inventoryGains(previous.inventory, snapshot.inventory), again);
  const fetched = collects.fetches.take(gained);
  collects.arrivals.explain(fetched);
  const gains = lessCounts(gained, fetched);
  if (gains.length === 0) return;
  // A player's gift is paid by its own collect, or by what comes while no step of mine runs: never by my work. A collect
  // of it asked for and not run yet (queued behind an order) takes nothing.
  const trades = host.trades.filter((t) => !collects.isPlayersGift(t.id) || !ownWork || collects.takes(t.id));
  // A collect picks up the partner's items from the ground wherever they have walked off to, and its own step yields them.
  const collecting = trades.filter((t) => host.pending.get(t.id) === "collect" && (!collects.isPlayersGift(t.id) || collects.takes(t.id)));
  const partners = new Map(host.partners);
  for (const t of collecting) partners.set(t.partner, snapshot.position);
  // A gift's collect starts only while no step of mine is out for its items (`CollectFallback.start`): a yield seen since is a later step's, so mine.
  const mined = ownGains(gains, ownStepYields, ownWork, trades, collecting.filter((t) => t.give.length > 0), host.receipts?.items);
  // What came for a posted need is no payment: it is taken off before a trade or the earlier ledger can claim it.
  const near = new Set(nearPlayers({ partners: host.partners, previous: previous.partners, self: snapshot.position, handoffDistance: host.settings.handoffDistance, recentlyNear: host.near.recently(at.now) }).keys());
  const delivered = host.receipts?.receive(gains.filter((g) => !mined.has(g.item)), near) ?? [];
  collects.arrivals.explain(delivered);
  const paying = lessCounts(gains, delivered);
  const credited = attributePaymentsFirst({ gains: paying, trades, partners, previous: previous.partners, self: snapshot.position, ownStepYields: mined, handoffDistance: host.settings.handoffDistance, recentlyNear: host.near.recently(at.now) });
  const crediting: Trade[] = [];
  for (const [id, items] of credited) {
    const trade = trades.find((t) => t.id === id);
    if (trade === undefined) continue;
    const { trade: next, used } = creditTrade(trade, items, at.wallNow);
    if (used.length === 0) continue;
    // A payment kept for this partner before this tick (a tick that had no baseline) must not stay kept for their next trade (review 2026-10-29 S1).
    earlier.consume(trade.partner, used, at.now);
    collects.arrivals.explain(used);
    collects.paid(id);
    crediting.push(next);
  }
  collects.arrivals.explain(paying.filter((g) => mined.has(g.item)));
  // The surplus of this tick is kept before any credited trade is written: a gift that ends with it counts what it kept (spec section 8).
  const kept = earlier.keepUnpaidFor({ gains: paying, credited, mined, partners, previous: previous.partners, self: snapshot.position, handoffDistance: host.settings.handoffDistance, recentlyNear: host.near.recently(at.now) }, at.now);
  // A kept payment is another player's (or this partner's later trade): no arrival for any trade open now.
  if (kept !== null) {
    collects.arrivals.explain(kept.items);
    host.log(`trade: ${sideText(kept.items)} picked up while a player talked to me (kept for ${kept.player}), with no trade agreed yet; kept for a trade agreed within ${EARLIER_GIVE_MS / MINUTE_MS} min`);
  }
  for (const next of crediting) await host.recordReceived(next);
}

/** Credits what reached the bag unseen (walked over after the agreement) to the trades whose collect ended, is about to start, or which the clock ends. */
export async function creditArrived(host: CreditHost, inventory: BotSnapshot["inventory"], ownStepYields: ReadonlySet<string>, at: Clocks): Promise<void> {
  const due = host.collects.readNow(host.collectView(), at.now);
  const ends = (t: Trade): boolean => !isOpen(settleTrade(t, at.wallNow, host.settings, { givePending: host.giveRunning(t.id) }).trade);
  for (const { trade, next, used } of host.collects.arrivals.credits(host.trades, { inventory, ownStepYields, wallNow: at.wallNow, wanted: (t) => due.has(t.id) || ends(t) })) {
    host.log(`trade: ${sideText(used)} from ${trade.partner} found in the bag, walked over after the agreement`);
    host.earlier.consume(trade.partner, used, at.now);
    await host.recordReceived(next);
  }
}
