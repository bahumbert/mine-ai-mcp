// The line that answers an offer to live together (collaboration S1, spec D4): it is an answer, not an order, and it is
// never a yes the code refused. The chat call is given the reason, and the model writes the line again (plan Task 5d).
import { sameOwner } from "../../../src/world/plots.ts";
import { answerFields, carriesTrade, type ChatReply } from "../chat-reply.ts";
import type { ChatDecision, ChatInput } from "../mind.ts";
import type { VillageBoard } from "./board.ts";
import type { JoinVotes } from "./join-vote.ts";
import { acceptRefusal, type VillageFacts } from "./offer.ts";

/**
 * The reply to an open offer is an answer, not an order: its `act`/`later` route, the request, the trade and what it asks
 * of others (`asksOf`) are dropped (logged); its words are sent as any line's. Any other reply is returned as it is.
 */
export function answerOnly(decision: ChatDecision, village: ChatInput["village"], log: (line: string) => void): ChatDecision {
  const action = decision.village?.action;
  if (village?.offered !== true || village.seenOfferId === undefined || (action !== "accept" && action !== "refuse")) return decision;
  const order = decision.route === "act" || decision.route === "later";
  if (!order && decision.trade === undefined && decision.errand === undefined && decision.asksOf === undefined && decision.request === "") return decision;
  log(`the line answers the village offer (${action}): its ${order ? "request" : "trade"} is not taken${decision.request === "" ? "" : ` (${JSON.stringify(decision.request)})`}`);
  const { trade: _trade, errand: _errand, asksOf: _asksOf, asksWhat: _asksWhat, ...rest } = decision;
  return { ...rest, route: order ? "talk" : decision.route, request: "" };
}

/** What the check of an accept reads of the bot's village part. */
export interface AnswerView {
  readonly self: string;
  readonly board: VillageBoard;
  readonly joins: Pick<JoinVotes, "openOn" | "votesNow">;
  facts(partner: string): VillageFacts;
  /** Whether a move with `speaker` stands: agreed and pending, or its house already on the land. */
  stands(speaker: string): boolean;
}

/**
 * Why the code would not agree an accept of `speaker`'s offer as the facts are now, or null: the yes counts (the offer is
 * sound, or a vote takes it), or the move it speaks of already stands. `seenOfferId`: the offer the call was shown;
 * `aboutElse`: the line carries a trade or an order, so a yes with no offer shown may be to that.
 */
export function acceptProblem(view: AnswerView, speaker: string, seenOfferId: string | undefined, aboutElse: boolean): string | null {
  const { self, board, joins } = view;
  if (joins.openOn(speaker, self) !== undefined) return null;
  const offer = board.offerBetween(self, speaker);
  if (seenOfferId === undefined) {
    const own = offer !== null && sameOwner(offer.proposer, self);
    return own || aboutElse || view.stands(speaker) ? null : `${speaker} has no proposal to live together open to you`;
  }
  if (offer === null || offer.id !== seenOfferId || !sameOwner(offer.partner, self)) return view.stands(speaker) ? null : `${speaker}'s proposal is no longer open`;
  return joins.votesNow(offer) ? null : acceptRefusal(offer, view.facts(offer.proposer));
}

/** The decision said as nothing: the line goes, and with it what it asks, its goodbye and its trade. */
export function unsaid(decision: ChatDecision): ChatDecision {
  const { asksOf: _asksOf, asksWhat: _asksWhat, close: _close, trade: _trade, ...rest } = decision;
  return { ...rest, say: "" };
}

/** What the model is told of a yes the code refuses; with no offer shown it may also ask. */
function sendBackText(why: string, speaker: string, shown: boolean): string {
  const answer = shown
    ? `{"action": "refuse"} and a "say" that tells ${speaker} so in your own words`
    : `{"action": "propose"} to ask them, or {"action": "refuse"} and a "say" in your own words`;
  return `your "village" "accept" cannot be done: ${why}. That accept agrees nothing, so do not say yes. Answer with "village": ${answer}, or an empty "say"`;
}

/** One chat call's yes the code refuses: sent back once, and what the reply that follows may still say. */
export class AcceptHold {
  private refused: { readonly why: string; readonly shown: boolean } | null = null;

  /** The send-back of the first reply that says a yes the code would not agree; null to read the reply on. */
  check(input: ChatInput, reply: ChatReply): string | null {
    const { village } = input;
    if (this.refused !== null || village === undefined || reply.say.trim() === "" || answerFields(input, reply).village?.action !== "accept") return null;
    const why = village.acceptProblem?.(carriesTrade(input, reply) || reply.route === "act" || reply.route === "later") ?? null;
    if (why === null) return null;
    this.refused = { why, shown: village.seenOfferId !== undefined };
    return sendBackText(why, input.message.username, this.refused.shown);
  }

  /** The decision the call resolves to. After a send-back with an offer shown, the offer is refused and only a refusal is said. */
  apply(decision: ChatDecision): ChatDecision {
    if (this.refused === null) return decision;
    const action = decision.village?.action;
    if (this.refused.shown) return { ...(action === "refuse" ? decision : unsaid(decision)), village: { action: "refuse" }, acceptRefused: this.refused.why };
    return action === "refuse" || action === "propose" ? decision : unsaid(decision);
  }
}
