// Writing a trade down and running its clock: a trade saved in its partner's record with its events journalled, and every open trade's deadlines settled.
import type { HandoffHost } from "./handoff-lifecycle.ts";
import { withTrade } from "./record.ts";
import { type KeptCount, scoreEndedTrade, uncountedGift } from "./trade-score.ts";
import { giveLate, isOpen, settleTrade } from "./trade.ts";
import type { RelationEvent, Trade, TradeState } from "./types.ts";
import type { TradeEventName } from "./views.ts";

const EVENT_OF_STATE: Record<TradeState, TradeEventName> = { proposed: "proposed", agreed: "agreed", i_gave: "gave", they_gave: "received", done: "done", broken: "broken", cancelled: "cancelled" };

/**
 * Scores an ended trade: a gift counts only with a stack or a useful piece (spec section 8), and what the partner gave that no trade took
 * counts toward it; a counted gift uses up those kept items. Returns the score rows and `uncounted`: the text the done row carries (`not scored: ...`) when a gift does not count, else null.
 */
async function scoreEnd(host: HandoffHost, trade: Trade): Promise<{ rows: RelationEvent[]; uncounted: string | null }> {
  const now = host.deps.now();
  const keptNow = host.ledgers.earlier.keptFrom(trade.partner, now);
  const kept: KeptCount = (item) => keptNow.find((k) => k.item === item)?.count ?? 0;
  const outclassed = host.previous()?.outclassed ?? [];
  const uncounted = uncountedGift(trade, outclassed, kept);
  const rows = await scoreEndedTrade(host.deps.book, trade, host.deps.wallNow(), outclassed, kept);
  // A counted gift uses up its kept items whether or not its score applies (a repeat that applies 0 writes no row).
  if (trade.state === "done" && trade.give.length === 0 && uncounted === null) host.ledgers.earlier.consume(trade.partner, keptNow.filter((k) => trade.get.some((w) => w.item === k.item)), now);
  return { rows, uncounted };
}

/** Saves the trade in its partner's record (counting an end into the facts) and journals the events. */
export async function recordTrade(host: HandoffHost, given: Trade, ...events: TradeEventName[]): Promise<void> {
  const ended = !isOpen(given);
  // What of my side was handed over when the trade ended (the credit of gives outside the hand-off and of tosses taken) goes on the ended trade: the line of a held payment says it.
  const credited = ended && given.gaveAt === null ? [...(host.gives.givenOf(given.id) ?? [])].map(([item, count]) => ({ item, count })) : [];
  const trade = credited.length === 0 ? given : giveLate(given, credited, null).trade;
  if (trade.state !== "proposed") host.deps.board?.withdraw(trade.id);
  // An end and its score are one write: a replayed end cannot be scored twice, a crash cannot store the end without its score.
  let note = trade.note;
  if (ended) {
    const { rows, uncounted } = await scoreEnd(host, trade);
    for (const row of rows) host.deps.journal(row);
    if (uncounted !== null) note = [trade.note, uncounted].filter((text) => text !== undefined && text !== "").join("; ");
  } else {
    await host.deps.book.update(trade.partner, (r) => withTrade(r, trade, host.heldWindow()));
  }
  for (const event of events) host.deps.journal({ kind: "trade", event, partner: trade.partner, tradeId: trade.id, give: trade.give, get: trade.get, first: trade.first, note: event === "done" ? note : trade.note });
  if (!ended) return;
  host.ledgers.tradeEnded(trade, host.deps.now());
  host.nobodyGave.delete(trade.id);
  host.gives.forget(trade.id);
}

/** Runs every open trade's clock; a state the clock changed is saved, and a give that came due is handed to the agent. */
export async function settleOpenTrades(host: HandoffHost, now: number): Promise<void> {
  for (const trade of host.deps.book.trades().filter(isOpen)) {
    const settled = settleTrade(trade, now, host.deps.settings, { givePending: host.gives.running(trade.id, host.queue.givePending(trade.id)) });
    if (settled.nobodyGave) host.nobodyGave.add(trade.id);
    else host.nobodyGave.delete(trade.id);
    if (settled.trade.state !== trade.state) {
      await host.record(settled.trade, EVENT_OF_STATE[settled.trade.state]);
      if (settled.trade.state === "broken" && settled.trade.brokenBy === "me") host.tellEnd(settled.trade, "broke it");
    }
    if (isOpen(settled.trade) && host.queue.giveDue(settled.trade, () => host.partnerNear(settled.trade, host.position()))) host.queue.takeGive(settled.trade);
    if (isOpen(settled.trade) && host.queue.awaitDue(settled.trade)) host.queue.takeAwait(settled.trade);
  }
}
