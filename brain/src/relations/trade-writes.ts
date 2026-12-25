// Writing a trade down and running its clock: a trade saved in its partner's record with its events journalled, and every open trade's deadlines settled.
import type { HandoffHost } from "./handoff-lifecycle.ts";
import { awaitsOnPaid, MAX_PAUSE_MS, owesOnPaid } from "./pay-back-pause.ts";
import { withTrade } from "./record.ts";
import { scoreEndedTrade } from "./trade-score.ts";
import { giveLate, isOpen, settleTrade } from "./trade.ts";
import type { Trade, TradeState } from "./types.ts";
import { giveRunning, type TradeEventName } from "./views.ts";

const EVENT_OF_STATE: Record<TradeState, TradeEventName> = { proposed: "proposed", agreed: "agreed", i_gave: "gave", they_gave: "received", done: "done", broken: "broken", cancelled: "cancelled" };

/** Saves the trade in its partner's record (counting an end into the facts) and journals the events. */
export async function recordTrade(host: HandoffHost, given: Trade, ...events: TradeEventName[]): Promise<void> {
  const ended = !isOpen(given);
  // What of my side was handed over when the trade ended (the credit of gives outside the hand-off and of tosses taken) goes on the ended trade: the line of a held payment says it.
  const credited = ended && given.gaveAt === null ? [...(host.gives.givenOf(given.id) ?? [])].map(([item, count]) => ({ item, count })) : [];
  const trade = credited.length === 0 ? given : giveLate(given, credited, null).trade;
  if (trade.state !== "proposed") host.deps.board?.withdraw(trade.id);
  // An end and its score are one write: a replayed end cannot be scored twice, a crash cannot store the end without its score.
  if (ended) {
    for (const row of await scoreEndedTrade(host.deps.book, trade, host.deps.wallNow())) host.deps.journal(row);
  } else {
    await host.deps.book.update(trade.partner, (r) => withTrade(r, trade, host.heldWindow()));
  }
  // The partner's told place, while it is held (task 8b), goes on each row of the trade.
  const place = host.deps.told?.(trade.partner) ?? null;
  for (const event of events) host.deps.journal({ kind: "trade", event, partner: trade.partner, tradeId: trade.id, give: trade.give, get: trade.get, first: trade.first, note: trade.note, ...(place !== null && { place }) });
  if (!ended) return;
  host.ledgers.tradeEnded(trade, host.deps.now());
  host.nobodyGave.delete(trade.id);
  host.gives.forget(trade.id);
}

/** Saves a trade's pause (`pay-back-pause.ts`) on its record; nothing else of the trade moves. */
export async function savePause(host: HandoffHost, { id, partner, pausedMs, pausedSince }: Trade): Promise<void> {
  await host.deps.book.update(partner, (r) => ({ ...r, trades: r.trades.map((t) => (t.id === id ? { ...t, pausedMs, pausedSince } : t)) }));
}

/**
 * Pauses the pay-back clock of each paid trade I still owe on or await (a gift to me too) while I am busy with a situation
 * (`busyWith`, null: with none), ends the pause once I am not, and tells a partner of this brain of both. A pause a
 * restart left open ends, and the partner is told.
 */
export async function syncPauses(host: HandoffHost, busyWith: string | null): Promise<void> {
  for (const stored of host.deps.book.trades()) {
    const left = host.pauses.endLeftOpen(stored);
    if (left !== null) {
      await savePause(host, left);
      host.deps.board?.payBackPaused(left.id, host.deps.self, left.partner, null);
    }
    const trade = left ?? stored;
    // A pause used up is over: the partner is told the clock runs again, and no new one begins.
    const held = busyWith !== null && (owesOnPaid(trade, host.gives.givenOf(trade.id)) || awaitsOnPaid(trade)) && host.pauses.pausedMs(trade) < MAX_PAUSE_MS;
    if (held === host.pauses.holds(trade.id, "me")) continue;
    const moved = held ? host.pauses.begin(trade, "me") : host.pauses.end(trade, "me");
    if (moved !== null) await savePause(host, moved);
    host.deps.board?.payBackPaused(trade.id, host.deps.self, trade.partner, held ? busyWith : null);
  }
}

/** Runs every open trade's clock; a state the clock changed is saved, and a give that came due is handed to the agent. */
export async function settleOpenTrades(host: HandoffHost, now: number): Promise<void> {
  for (const trade of host.deps.book.trades().filter(isOpen)) {
    const settled = settleTrade(trade, now, host.deps.settings, { givePending: giveRunning(host, trade.id), pausedMs: host.pauses.pausedMs(trade) });
    if (settled.nobodyGave) host.nobodyGave.add(trade.id);
    else host.nobodyGave.delete(trade.id);
    if (settled.trade.state !== trade.state) {
      await host.record(settled.trade, EVENT_OF_STATE[settled.trade.state]);
      if (settled.trade.state === "broken" && settled.trade.brokenBy === "me") host.tellEnd(settled.trade, "broke it");
    }
    // No give while the partner's situation pauses the clock: it could not take it.
    if (isOpen(settled.trade) && !host.pauses.partnerHeld(settled.trade) && host.queue.giveDue(settled.trade, () => host.retakeReady(settled.trade, host.position()))) host.queue.takeGive(settled.trade);
    // No wait while the partner's situation pauses the clock: their side cannot come now.
    if (isOpen(settled.trade) && !host.pauses.holds(trade.id, "them") && host.queue.awaitDue(settled.trade)) host.queue.takeAwait(settled.trade);
  }
}
