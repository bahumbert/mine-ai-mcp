// Whether an order from a speaker is taken while a trade is open with them (or their line's trade came to nothing), and why not.
import type { Activity } from "../activities.ts";
import type { Step } from "../actions.ts";
import type { ChatDecision, Objective } from "../mind.ts";
import { isHandOver } from "../village/errand.ts";
import type { AgentRelations } from "./agent-relations.ts";

/** The code a `give_item` step's failure starts with when a give to the requester is outside any trade that counts it (spec 2026-11-08-trading-p2-fixes D2). */
export const GIVE_OUTSIDE_TRADE = "[GIVE_OUTSIDE_TRADE]";

/**
 * Why a `give_item` step of an order to its own requester must not run, else null: no trade of mine counts it (spec
 * 2026-11-08-trading-p2-fixes D2). An own goal's give is refused only when it hands over again the very item an open trade
 * has me give (live t27d, 2026-12-22). Never the trade's own hand-off or another player's order. The requester is named as
 * the order's speaker spelled it, whatever case the step used.
 */
export function stepGiveRefusal(relations: AgentRelations | null, objective: Objective, step: Step): string | null {
  const { requester } = objective;
  if (relations === null || step.skill !== "give_item" || objective.handoff !== undefined || isHandOver(objective, step)) return null;
  if (requester === null) return relations.myOpenSideHas(step.player, step.item) ? relations.giveOutsideTrade(step.player, step.item, step.count, false) : null;
  if (requester.toLowerCase() !== step.player.toLowerCase()) return null;
  return relations.giveOutsideTrade(requester, step.item, step.count, objective.tradeCameToNothing === true);
}

/**
 * Why a `give_item` step that says it wants something back ends its objective, else null: a give gets nothing back, and a
 * swap is agreed in talk (live t27a-t27d, 2026-12-22: "I'll offer my beef for his iron" was a give, and the items were
 * lost). What it wants is the model's own word (`in_return`); saying nothing makes it a gift, which runs. A give a trade
 * counts runs too, and so does another player's order. The reason names the swap, for the next choice of objective.
 */
export function swapMeant(relations: AgentRelations | null, objective: Objective, step: Step): string | null {
  if (relations === null || step.skill !== "give_item" || !step.in_return || objective.handoff !== undefined) return null;
  const { requester } = objective;
  if (requester !== null && requester.toLowerCase() !== step.player.toLowerCase()) return null;
  if (relations.tradeCounts(step.player, step.item, step.count)) return null;
  return `you want ${step.in_return} back for ${step.count} ${step.item}, and a give gets nothing back: agree a trade with ${step.player} in talk, or give it for nothing`;
}

/** Whether the roll made for the speaker's line turned their requests down: never for a name in `authority`, which is not rolled. */
export function turnedDown(relations: AgentRelations | null, speaker: string): boolean {
  return relations?.obeys(speaker)?.obeys === false;
}

/**
 * The decision of a turned-down speaker's line: a "yes" to lend or help is a "no", and its words, which promised it, are
 * not said. Unchanged with no such yes. `ownBack`: the "lend" gives the speaker their own goods back, which no roll decides.
 */
export function refuseAsks(decision: ChatDecision, ownBack = false): ChatDecision {
  const lend = decision.lend === "yes" && !ownBack;
  const help = decision.help === "yes";
  if (!lend && !help) return decision;
  const refusedByCode = { ...decision.refusedByCode, ...(lend && { lend: true as const }), ...(help && { help: true as const }) };
  return { ...decision, say: "", ...(lend && { lend: "no" as const }), ...(help && { help: "no" as const }), refusedByCode };
}

/** An order is refused with the log line saying why, or taken, with a log line and the marks the agent keeps when the trade made it special. */
export type OrderVerdict =
  | { readonly kind: "refused"; readonly log: string; readonly byMood?: true }
  | { readonly kind: "taken"; readonly log?: string; readonly tradeCameToNothing?: true; readonly duringTrade?: string };

/**
 * Whether an order (an `act`, a `later`, the request of a stop) from `speaker` is taken (spec 2026-11-08-trading-p2-fixes D1).
 * The line's own trade, when it made one, was handled before (`tradeId`: its id, null when none came of it). While a trade or
 * offer is open with the speaker, or the line carried a trade that came to nothing or only repeated one of the book (a done
 * one asks for that trade again, an agreed one asks for its hand-off), only an order the model read as an
 * activity other than trading (`purpose`, from the chat tier's `work`) is taken: every give and every narration of the partner's
 * act is read as no work, and a give outside the trade is a second hand-off it never sees (s3h). A give inside a taken order
 * is guarded at its step instead (`AgentRelations.giveOutsideTrade`). Then the roll made for the speaker's mood decides
 * (owner 2026-10-31; the model was told before it answered). No relations: taken.
 */
export function orderVerdict(relations: AgentRelations | null, decision: ChatDecision, speaker: string, purpose: Activity | null, tradeId: string | null): OrderVerdict {
  if (relations === null) return { kind: "taken" };
  const request = JSON.stringify(decision.request);
  const action = decision.trade?.action;
  // Propose and accept lines whose trade the checks refused (a decline or cancel line made no promise to break: no mark).
  const came = decision.tradeDropped === true || (tradeId === null && (action === "propose" || action === "accept"));
  const tradeLine = decision.trade !== undefined || decision.tradeDropped === true;
  const open = relations.tradeOpenWith(speaker);
  // A swap with someone else is no part of the speaker's trade.
  const activity = decision.errand !== undefined || (purpose !== null && purpose !== "trading");
  if (!activity) {
    if (tradeLine) return { kind: "refused", log: `not taken: the line's trade with ${speaker} came to nothing (${request})` };
    if (open !== null) return { kind: "refused", log: `not taken: ${speaker} and I have trade ${open} open; its hand-off is how items move (${request})` };
    const repeated = decision.tradeRestated;
    if (repeated !== undefined) return { kind: "refused", log: `not taken: the line repeats trade ${repeated.id} with ${repeated.partner}, which is ${repeated.state} (${request})` };
  }
  // K2b: a bot's line restating its own trade with me, not yet done, is no order whatever its activity (plan 2026-12-26-l7-trade-talk T2).
  const restated = decision.tradeRestated;
  if (restated !== undefined && restated.state !== "done" && restated.partner.toLowerCase() === speaker.toLowerCase() && relations.trades.walksTo(speaker) && decision.errand === undefined && decision.tradeDropped === undefined) {
    return { kind: "refused", log: `not taken: the line repeats trade ${restated.id} with ${restated.partner}, which is ${restated.state} (${request})` };
  }
  if (turnedDown(relations, speaker)) {
    return { kind: "refused", log: `not taken: ${speaker} rated ${Math.round(relations.rating(speaker))}, chance ${Math.round(relations.obeys(speaker)!.chance * 100)} %, rolled no (${request})`, byMood: true };
  }
  if (came) {
    return { kind: "taken", log: `taken after the line's trade with ${speaker} came to nothing: its gives to ${speaker} are refused (${request})`, tradeCameToNothing: true, duringTrade: "came to nothing" };
  }
  if (open !== null) {
    return { kind: "taken", log: `taken during trade ${open} with ${speaker}: its gives to ${speaker} wait for the trade's hand-off (${request})`, duringTrade: open };
  }
  return { kind: "taken" };
}
