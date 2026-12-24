// What a trade controller answers to the board: the partner's answers to a proposal it posted, and the end of an agreed trade.
import type { BoardPeer } from "./board.ts";
import type { RelationBook } from "./book.ts";
import { scoredUpdate } from "./record.ts";
import { answerHeard, type RequestAnswer } from "./requests.ts";
import { agreeTrade, cancelTrade, endedByPartner } from "./trade.ts";
import type { RelationEvent, Trade } from "./types.ts";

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
  /** Whether my wait for the partner's side of that trade is on the agent's stack. */
  waiting(tradeId: string): boolean;
  /** My wait for that trade walks to the partner, once. */
  comeTo(tradeId: string): void;
}

/** The partner accepted or declined a proposal I posted (my record moves to agreed on the terms it already holds, or is cancelled), ended an agreed trade, is asked what my record holds, or cannot reach me. */
export function boardPeerHandlers(host: PeerHost): BoardPeer {
  return {
    offerAccepted: (tradeId, by) => host.tracked(async () => {
      const trade = host.find(tradeId);
      if (trade === undefined || trade.state !== "proposed") return void host.log(`trade: ${by} accepted ${tradeId}, which is no longer a proposal of mine`);
      const agreed = agreeTrade(trade, { self: host.self, partner: trade.partner, give: trade.give, get: trade.get, first: trade.first, now: host.wallNow() });
      await host.record(agreed, "agreed");
      await host.startAgreed(agreed, trade.partner);
    }),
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
      const trade = host.find(tradeId);
      if (trade === undefined) return void host.log(`trade: ${by} cannot reach me for ${tradeId}, which is no trade of mine`);
      if (trade.partner.toLowerCase() !== by.toLowerCase()) return void host.log(`trade: ${by} cannot reach me for ${tradeId}, but ${by} is not my partner in it`);
      if (!host.waiting(tradeId)) return void host.log(`trade: ${by} cannot reach me for ${tradeId}, and I am not waiting for it; nothing to do`);
      host.comeTo(tradeId);
    }),
    askAnswered: (by, heard, answer, what) => scoreAnswer(host, by, heard, answer, what),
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
