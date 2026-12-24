// What a trade controller answers to the board: the partner's answers to a proposal it posted, the end of an agreed trade, and what its hand-off says.
import type { Position } from "../runtime-client.ts";
import type { BoardPeer } from "./board.ts";
import { agreeTrade, cancelTrade, endedByPartner, isOpen } from "./trade.ts";
import type { Trade } from "./types.ts";

/** What the board's answers need of the controller that owns them. */
export interface PeerHost {
  readonly self: string;
  /** Wall time: what a trade's own times are written on. */
  readonly wallNow: () => number;
  readonly log: (line: string) => void;
  find(tradeId: string): Trade | undefined;
  /** An exclusive controller step that `settled()` and `busy()` see. */
  tracked(step: () => Promise<void>): Promise<void>;
  record(trade: Trade, event: "agreed" | "cancelled" | "broken"): Promise<void>;
  startAgreed(agreed: Trade, partner: string): Promise<void>;
  /** Whether my wait for the partner's side of that trade is on the agent's stack. */
  waiting(tradeId: string): boolean;
  /** My wait for that trade walks to the partner, once. */
  comeTo(tradeId: string): void;
  /** The partner waits at `at` for my side of that trade. */
  keepSpot(tradeId: string, at: Position): void;
  /** The partner walks to where I wait for it. */
  holdWait(tradeId: string): void;
}

/** The trade `by` speaks of, when it is mine with `by`; else it is logged (`says`: what `by` said) and there is none. */
function tradeWith(host: PeerHost, tradeId: string, by: string, says: string): Trade | undefined {
  const trade = host.find(tradeId);
  if (trade === undefined) return void host.log(`trade: ${by} ${says} ${tradeId}, which is no trade of mine`);
  if (trade.partner.toLowerCase() !== by.toLowerCase()) return void host.log(`trade: ${by} ${says} ${tradeId}, but ${by} is not my partner in it`);
  return trade;
}

/** The partner accepted or declined a proposal I posted (my record moves to agreed on the terms it already holds, or is cancelled), ended an agreed trade, is asked what my record holds, cannot reach me, waits for my side or comes to me. */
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
  };
}
