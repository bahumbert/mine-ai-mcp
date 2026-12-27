// What the trade controller reads out of its live state for others: the adapters crediting and the collects read, and the questions the agent asks of a trade.
import type { Position } from "../runtime-client.ts";
import type { CollectView } from "./collects.ts";
import type { TradeControllerDeps } from "./controller-deps.ts";
import type { CreditHost } from "./credits.ts";
import type { GiveBook } from "./gives.ts";
import type { HandoffQueue } from "./handoff-queue.ts";
import { heldOwed } from "./held.ts";
import type { OwedItem } from "./items.ts";
import type { TradeLedgers } from "./ledgers.ts";
import type { PayBackPauses } from "./pay-back-pause.ts";
import { payRequests } from "./requests.ts";
import { type HeldWindow, heldPayment, isOpen, owedItems } from "./trade.ts";
import { type ItemCount, MINUTE_MS, type Trade, type TradeEvent, type TradeState } from "./types.ts";

/** What a trade event is called in the journal and in `recordStep`. */
export type TradeEventName = TradeEvent["event"];

/** The controller's live state a read goes through: each call answers what the controller holds now, never a copy taken earlier. */
export interface ViewHost {
  readonly deps: TradeControllerDeps;
  readonly gives: GiveBook;
  readonly queue: HandoffQueue;
  readonly ledgers: TradeLedgers;
  readonly pauses: PayBackPauses;
  partners(): ReadonlyMap<string, Position | null>;
  position(): Position | null;
  find(tradeId: string): Trade | undefined;
  heldWindow(): HeldWindow;
  recordStep(trade: Trade, event: TradeEventName, note?: string): Promise<void>;
  codeClosed(partner: string, now: number): void;
}

/** Goods of these items came in from `partner`: my requests they pay are closed, by code. A failed save is logged. */
export function paidFor(host: ViewHost, partner: string, items: readonly string[]): Promise<void> {
  return payRequests(host.deps.book, partner, items, () => host.codeClosed(partner, host.deps.wallNow()))
    .catch((error: unknown) => host.deps.log(`could not close my paid requests to ${partner}: ${String(error)}`));
}

export function collectViewOf(host: ViewHost): CollectView {
  return { pending: host.queue.pending, find: (id) => host.find(id), partners: host.partners(), position: host.position() };
}

/** What crediting reads: the book as it stands now and the controller's ledgers. */
export function creditHostOf(host: ViewHost): CreditHost {
  return { trades: host.deps.book.trades(), settings: host.deps.settings, pending: host.queue.pending, partners: host.partners(), near: host.ledgers.near, earlier: host.ledgers.earlier, collects: host.ledgers.collects, log: host.deps.log,
    recordReceived: (trade) => host.recordStep(trade, "received"), paid: (partner, items) => paidFor(host, partner, items),
    giveRunning: (id) => giveRunning(host, id), pausedMs: (trade) => host.pauses.pausedMs(trade), collectView: () => collectViewOf(host) };
}

/** What of my side the partner already took, per item: the credit of `open`, my trade with them, and the earlier gives still inside the window. */
export function creditedTo(host: ViewHost, partner: string, open: Trade | undefined): ReadonlyMap<string, number> {
  const credited = new Map<string, number>(open === undefined ? [] : host.gives.givenOf(open.id) ?? []);
  if (open === undefined || open.state === "proposed") for (const e of host.ledgers.earlier.givesTo(partner, host.deps.now())) credited.set(e.item, (credited.get(e.item) ?? 0) + e.count);
  return credited;
}

/** Whether a give for the trade is pending and still inside its pay-back time, its pauses aside (`GiveBook.running`). */
export function giveRunning(host: ViewHost, tradeId: string): boolean {
  const trade = host.find(tradeId);
  return host.gives.running(tradeId, host.queue.givePending(tradeId), trade === undefined ? 0 : host.pauses.pausedMs(trade));
}

/** What of my side is still to give for a trade: null when it is not open or my side was given. */
export function leftToGive(host: ViewHost, tradeId: string): ItemCount[] | null {
  const trade = host.find(tradeId);
  return trade === undefined ? null : host.gives.leftOf(trade);
}

/** My side not yet given of every agreed trade (`agreed`, `they_gave`): a proposal holds nothing back, `i_gave` has nothing left to give. A payment held for an ended trade is listed too, for its window. */
export function owedBy(host: ViewHost): OwedItem[] {
  const trades = host.deps.book.trades();
  return [...trades.filter((t) => t.state === "agreed" || t.state === "they_gave")
    .flatMap((t) => (host.gives.leftOf(t) ?? []).map((g) => ({ ...g, partner: t.partner, tradeId: t.id }))), ...heldOwed(trades, host.heldWindow())];
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The oldest trade with `partner` whose side of mine has `item` still to give, where a `give_item` outside the hand-off is counted:
 * a proposed one too, unless `due` (the give is asked to run now, so only a trade that is agreed counts).
 */
export function outsideGiveTarget(trades: readonly Trade[], partner: string, item: string, due: boolean): Trade | undefined {
  const states: readonly TradeState[] = due ? ["agreed", "they_gave"] : ["proposed", "agreed", "they_gave"];
  return trades.filter((t) => same(t.partner, partner) && states.includes(t.state) && t.gaveAt === null && t.give.some((g) => g.item === item))
    .sort((a, b) => a.createdAt - b.createdAt)[0];
}

/**
 * How much of `item` my side still owes `partner` for something back: what their agreed trade (with something back) lacks, and
 * what my side still gives late on an ended trade whose payment is held (the room `giveToHeldTrades` matches a give against).
 */
export function owedTo(host: ViewHost, partner: string, item: string): number {
  const trades = host.deps.book.trades();
  const paying = new Set(trades.filter((t) => t.get.length > 0).map((t) => t.id));
  const agreed = owedBy(host).filter((o) => same(o.partner, partner) && o.item === item && paying.has(o.tradeId)).reduce((sum, o) => sum + o.count, 0);
  const within = host.heldWindow();
  const late = trades.filter((t) => same(t.partner, partner) && heldPayment(t, within).length > 0)
    .reduce((sum, t) => sum + Math.max(0, (t.give.find((g) => g.item === item)?.count ?? 0) - (t.gaveSome.find((g) => g.item === item)?.count ?? 0)), 0);
  return agreed + late;
}

/** The trade with `partner` that ended last; undefined when none has ended. */
function lastEnded(trades: readonly Trade[], partner: string): Trade | undefined {
  return trades.filter((t) => !isOpen(t) && t.endedAt !== null && same(t.partner, partner)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];
}

/** One they broke and have not made good: it is not over between us. */
function stillOwedByThem(t: Trade): boolean {
  return t.state === "broken" && t.brokenBy === "them" && owedItems(t).length > 0;
}

/**
 * Whether the trade with `partner` that ended last was agreed (a proposal only declined is no trade), did so at or
 * after the wall time `wallMs` and left nothing to hand over either way: nothing they still owe, nothing of theirs I
 * hold. Open trades are `TradeController.openWith`'s.
 */
export function endedSince(host: ViewHost, partner: string, wallMs: number): boolean {
  const last = lastEnded(host.deps.book.trades(), partner);
  return last !== undefined && last.agreedAt !== null && (last.endedAt ?? 0) >= wallMs && !stillOwedByThem(last) && !owedBy(host).some((o) => same(o.partner, partner));
}

/**
 * How long my give for the trade may still run before the pay-back clock ends the trade: from the agreement while
 * nothing was given, from my give once I paid first, from when the give was taken once they paid (`settleTrade`); 0 for a trade that is not open.
 */
export function payBackLeftMs(host: ViewHost, tradeId: string): number {
  const trade = host.find(tradeId);
  if (trade === undefined || !isOpen(trade)) return 0;
  const since = trade.state === "they_gave" ? host.gives.takenSince(tradeId) ?? trade.receivedAt ?? trade.agreedAt ?? trade.createdAt : trade.state === "i_gave" ? trade.gaveAt ?? trade.createdAt : trade.agreedAt ?? trade.createdAt;
  return Math.max(0, host.deps.settings.payBackMinutes * MINUTE_MS - Math.max(0, host.deps.wallNow() - since - host.pauses.pausedMs(trade)));
}

/** Whether their payment is still to come for a trade: it is agreed and nothing came yet, or I gave first and some is still owed (the wait for their side ends otherwise). */
export function awaitsTheirSide(host: ViewHost, tradeId: string): boolean {
  const trade = host.find(tradeId);
  return trade !== undefined && (trade.state === "i_gave" || (trade.state === "agreed" && trade.received.length === 0)) && owedItems(trade).length > 0;
}
