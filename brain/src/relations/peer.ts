// What a trade controller answers to the board: the partner's answers to a proposal it posted, the end of an agreed trade, what its hand-off says, its answer to an ask of mine, and what it leaves in my chest.
import type { Position } from "../runtime-client.ts";
import type { BoardPeer, TradeEndWhy } from "./board.ts";
import type { RelationBook } from "./book.ts";
import { sideText } from "./items.ts";
import type { Place } from "./partner-chest.ts";
import { scoredUpdate } from "./record.ts";
import { answerHeard, type RequestAnswer } from "./requests.ts";
import { agreeTrade, cancelTrade, creditTrade, endedByPartner, isOpen } from "./trade.ts";
import type { ItemCount, RelationEvent, Trade } from "./types.ts";

/** What the board's answers need of the controller that owns them. */
export interface PeerHost {
  readonly self: string;
  /** Wall time: what a trade's own times are written on. */
  readonly wallNow: () => number;
  readonly log: (line: string) => void;
  /** My records (their scoring too), and the journal the rows a score change adds go to. */
  readonly book: RelationBook;
  readonly journal: (e: RelationEvent) => void;
  /** Code closed one of my requests to `partner` at `now`: the model's own answer to it is not counted for a while. */
  codeClosed(partner: string, now: number): void;
  find(tradeId: string): Trade | undefined;
  /** An exclusive controller step that `settled()` and `busy()` see. */
  tracked(step: () => Promise<void>): Promise<void>;
  record(trade: Trade, event: "agreed" | "cancelled" | "broken"): Promise<void>;
  startAgreed(agreed: Trade, partner: string): Promise<void>;
  /** Why the accept of my proposal cannot be paid, or null (also with no bag known). */
  whyUnpayable(trade: Trade): string | null;
  /** Tells the partner bot that the trade ended on my side. */
  tellEnd(trade: Trade, why: TradeEndWhy): void;
  /** Whether my wait for the partner's side of that trade is on the agent's stack. */
  waiting(tradeId: string): boolean;
  /** My wait for that trade walks to the partner, once. */
  comeTo(tradeId: string): void;
  /** The partner waits at `at` for my side of that trade. */
  keepSpot(tradeId: string, at: Position): void;
  /** The partner walks to where I wait for it. */
  holdWait(tradeId: string): void;
  /** The partner pauses the trade's pay-back clock, being away (`why`), or ends its pause (null). */
  partnerPause(trade: Trade, why: string | null, clockOnly?: boolean): Promise<void>;
  /** One of my own chests for a giver who cannot see me. */
  ownChest(from: Place): Promise<Position | null>;
  /** Saves a trade their side was credited to. */
  received(trade: Trade): Promise<void>;
  /** Items to take out of my chest when I can. */
  toFetch(tradeId: string, chest: Position, items: readonly ItemCount[]): void;
}

/** The trade `by` speaks of, when it is mine with `by`; else it is logged (`says`: what `by` said) and there is none. */
function tradeWith(host: PeerHost, tradeId: string, by: string, says: string): Trade | undefined {
  const trade = host.find(tradeId);
  if (trade === undefined) return void host.log(`trade: ${by} ${says} ${tradeId}, which is no trade of mine`);
  if (trade.partner.toLowerCase() !== by.toLowerCase()) return void host.log(`trade: ${by} ${says} ${tradeId}, but ${by} is not my partner in it`);
  return trade;
}

/**
 * The partner accepted my proposal: agreed on the terms it holds, unless my bag no longer pays it. Its record is agreed
 * already, so one cancelled here (now, or before the accept was read) is told the end before it pays for nothing.
 */
async function accepted(host: PeerHost, tradeId: string, by: string): Promise<void> {
  const trade = host.find(tradeId);
  if (trade === undefined || trade.state !== "proposed") {
    host.log(`trade: ${by} accepted ${tradeId}, which is no longer a proposal of mine`);
    if (trade?.state === "cancelled") host.tellEnd(trade, "cancelled");
    return;
  }
  const now = host.wallNow();
  const agreed = agreeTrade(trade, { self: host.self, partner: trade.partner, give: trade.give, get: trade.get, first: trade.first, now });
  const short = host.whyUnpayable(trade);
  if (short !== null) {
    // Agreed and over in one moment, as the partner's record has it: who asked for the trade hears of the yes and why it came to nothing.
    const ended = cancelTrade(agreed, now, short);
    await host.record(ended, "cancelled");
    host.tellEnd(ended, "cancelled");
    return;
  }
  await host.record(agreed, "agreed");
  await host.startAgreed(agreed, trade.partner);
}

/** The partner accepted or declined a proposal I posted (my record moves to agreed on the terms it already holds, or is cancelled), ended an agreed trade, is asked what my record holds, cannot reach me, waits for my side or comes to me, or asks for my chest and leaves its side there. */
export function boardPeerHandlers(host: PeerHost): BoardPeer {
  return {
    offerAccepted: (tradeId, by) => host.tracked(() => accepted(host, tradeId, by)),
    offerDeclined: (tradeId, by, why) => host.tracked(async () => {
      const trade = host.find(tradeId);
      if (trade === undefined || trade.state !== "proposed") return;
      await host.record(cancelTrade(trade, host.wallNow(), `${by} ${why}`), "cancelled");
    }),
    // No tell back: only the side that ended the trade tells, so two bots ending at once cannot loop.
    partnerEnded: (tradeId, by, why) => host.tracked(async () => {
      const trade = host.find(tradeId);
      if (trade === undefined) return void host.log(`trade: ${by} ended ${tradeId}, which is no trade of mine`);
      if (trade.partner.toLowerCase() !== by.toLowerCase()) return void host.log(`trade: ${by} says ${tradeId} ${why}, but ${by} is not my partner in it`);
      const ended = endedByPartner(trade, host.wallNow(), by, why);
      if (ended === null) return void host.log(`trade: ${by} says ${tradeId} ${why}; it is ${trade.state}, nothing to end`);
      await host.record(ended, ended.state === "broken" ? "broken" : "cancelled");
    }),
    receivedFor: (tradeId) => host.find(tradeId)?.received ?? null,
    cannotReach: (tradeId, by) => host.tracked(async () => {
      if (tradeWith(host, tradeId, by, "cannot reach me for") === undefined) return;
      if (!host.waiting(tradeId)) return void host.log(`trade: ${by} cannot reach me for ${tradeId}, and I am not waiting for it; nothing to do`);
      host.comeTo(tradeId);
    }),
    waitsAt: (tradeId, by, at) => host.tracked(async () => {
      const trade = tradeWith(host, tradeId, by, "waits for me for");
      if (trade !== undefined && isOpen(trade)) host.keepSpot(tradeId, at);
    }),
    onItsWay: (tradeId, by) => host.tracked(async () => {
      const trade = tradeWith(host, tradeId, by, "comes to me for");
      if (trade !== undefined && isOpen(trade)) host.holdWait(tradeId);
    }),
    payBackPaused: (tradeId, by, why, clockOnly) => host.tracked(async () => {
      const trade = tradeWith(host, tradeId, by, why === null ? "is back for" : "pauses");
      // An end comes to a trade that may be over here already: its pause is closed all the same.
      if (trade !== undefined && (why === null || isOpen(trade))) await host.partnerPause(trade, why, clockOnly);
    }),
    askAnswered: (by, heard, answer, what) => scoreAnswer(host, by, heard, answer, what),
    ownChest: (from) => host.ownChest(from),
    // Counted on the giver's word (a character of this brain, its bag read before and after): the items are in my chest, whenever I take them out.
    leftInChest: (tradeId, by, at, items) => host.tracked(async () => {
      const trade = host.find(tradeId);
      const mine = trade?.partner.toLowerCase() === by.toLowerCase() ? trade : undefined;
      const { trade: next, used } = mine === undefined ? { trade: mine, used: [] } : creditTrade(mine, items, host.wallNow());
      host.log(`trade: ${by} left ${sideText(items)} in my chest at ${at.x} ${at.y} ${at.z} for ${tradeId}${used.length === 0 ? ", which awaits none of it" : ""}`);
      host.toFetch(tradeId, at, items);
      if (next !== undefined && used.length > 0) await host.received(next);
    }),
  };
}

/** The other bot of this brain answered my ask, `heard` being the text it heard: my record of it takes the answer in one update, the rows it scores are journalled, and an answer that closed a request is noted for the model's own answer. `what`: as `answerHeard`. */
async function scoreAnswer(host: PeerHost, by: string, heard: string, answer: RequestAnswer, what?: string): Promise<void> {
  // An agreement can open a request (my line was not marked as asking), so a partner with no record yet gets one, as `asked` does.
  if (answer !== "agreed" && host.book.get(by) === null) return void host.log(`trade: ${by} answered my ask, but I hold no record of it: nothing to score`);
  const now = host.wallNow();
  let closed = false;
  await scoredUpdate(host.book, by, (r) => {
    const next = answerHeard(r, heard, answer, now, host.book.scoring, what);
    closed = next.requests.length < r.requests.length;
    return next;
  }, host.journal);
  if (closed) host.codeClosed(by, now);
}
