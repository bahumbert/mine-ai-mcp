// Writing a trade down and running its clock: a trade saved in its partner's record with its events journalled, and every open trade's deadlines settled.
import type { HandoffHost } from "./handoff-lifecycle.ts";
import { awaitsOnPaid, MAX_PAUSE_MS, owesOnPaid } from "./pay-back-pause.ts";
import { withTrade } from "./record.ts";
import { type KeptCount, scoreEndedTrade, uncountedGift } from "./trade-score.ts";
import { giveLate, isOpen, owedItems, settleTrade } from "./trade.ts";
import type { RelationEvent, Trade, TradeState } from "./types.ts";
import { giveRunning, paidFor, type TradeEventName } from "./views.ts";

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
  // Read before the write: only what this one adds to their side is paid now, not what an earlier one paid.
  const had = host.find(trade.id)?.received ?? [];
  const added = trade.received.filter(({ item, count }) => count > (had.find((kept) => kept.item === item)?.count ?? 0)).map(({ item }) => item);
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
  // What their side brought pays my requests for it: a later no of theirs must find none to refuse.
  if (events.includes("received")) await paidFor(host, trade.partner, added);
  // The partner's told place, while it is held (task 8b), goes on each row of the trade.
  const place = host.deps.told?.(trade.partner) ?? null;
  for (const event of events) host.deps.journal({ kind: "trade", event, partner: trade.partner, tradeId: trade.id, give: trade.give, get: trade.get, first: trade.first, note: event === "done" ? note : trade.note, ...(place !== null && { place }) });
  if (!ended) return;
  host.ledgers.tradeEnded(trade, host.deps.now());
  host.nobodyGave.delete(trade.id);
  host.gives.forget(trade.id);
}

/** Saves a trade's pause (`pay-back-pause.ts`) on its record; nothing else of the trade moves. */
export async function savePause(host: HandoffHost, { id, partner, pausedMs, pausedSince }: Trade): Promise<void> {
  await host.deps.book.update(partner, (r) => ({ ...r, trades: r.trades.map((t) => (t.id === id ? { ...t, pausedMs, pausedSince } : t)) }));
}

/** What has me away from my trades now, each null or false while it does not. */
export interface Occupied {
  /** A situation, as partners are told it. */
  readonly busyWith: string | null;
  /** Shut in: why no giver can toss to me. */
  readonly cannotTake: string | null;
  /** On a player's order. */
  readonly onOrder: boolean;
}

/** What a payer's partner is told while the payer runs a player's order. */
const ON_ORDER = "is doing what a player asked";

/** How my side holds a trade's clock: what the partner is told, and whether the clock alone waits; null while it runs. */
function myPause(host: HandoffHost, trade: Trade, { busyWith, cannotTake, onOrder }: Occupied): { readonly why: string; readonly clockOnly: boolean } | null {
  if (cannotTake !== null && isOpen(trade) && trade.state !== "proposed" && owedItems(trade).length > 0) return { why: cannotTake, clockOnly: false };
  const owes = owesOnPaid(trade, host.gives.givenOf(trade.id));
  if (busyWith !== null && (owes || awaitsOnPaid(trade))) return { why: busyWith, clockOnly: false };
  // An order stops my clock only where I owe: what is owed to me still comes, and I still take it.
  return onOrder && owes ? { why: ON_ORDER, clockOnly: true } : null;
}

/**
 * Pauses the pay-back clock of each paid trade I still owe on or await (a gift to me too) while I am busy with a
 * situation, of each agreed trade that still brings me goods, paid or not, while I am shut in (no giver can toss to me),
 * and the clock alone of each paid trade I owe on while I run a player's order. Ends the pause once none holds, and tells
 * a partner of this brain of each change. A pause a restart left open ends, and the partner is told.
 */
export async function syncPauses(host: HandoffHost, occupied: Occupied): Promise<void> {
  for (const stored of host.deps.book.trades()) {
    const left = host.pauses.endLeftOpen(stored);
    if (left !== null) {
      await savePause(host, left);
      host.deps.board?.payBackPaused(left.id, host.deps.self, left.partner, null);
    }
    const trade = left ?? stored;
    // A pause used up is over: the partner is told the clock runs again, and no new one begins.
    const pause = host.pauses.pausedMs(trade) < MAX_PAUSE_MS ? myPause(host, trade, occupied) : null;
    if ((pause?.clockOnly ?? null) === host.pauses.clockOnlyOf(trade.id, "me")) continue;
    const moved = pause === null ? host.pauses.end(trade, "me") : host.pauses.begin(trade, "me", undefined, pause.clockOnly);
    if (moved !== null) await savePause(host, moved);
    host.deps.board?.payBackPaused(trade.id, host.deps.self, trade.partner, pause?.why ?? null, pause?.clockOnly);
  }
}

/** Runs every open trade's clock; a state the clock changed is saved, and a give that came due is handed to the agent. */
export async function settleOpenTrades(host: HandoffHost, now: number): Promise<void> {
  for (const trade of host.deps.book.trades().filter(isOpen)) {
    // Goods that may be their side came in while an action of mine runs: its answer, read at the next tick, says whose they are.
    if (host.ledgers.mayBePaid(trade)) continue;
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
    if (isOpen(settled.trade) && !host.pauses.holdsFully(trade.id, "them") && host.queue.awaitDue(settled.trade)) host.queue.takeAwait(settled.trade);
  }
}
