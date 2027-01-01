// A voter's side of a village vote (collaboration S4, spec D2-D4): the whisper of a bot whose vote asks this one is heard,
// the chat call answering that bot is shown the vote, and what the model answers is the only answer counted: no vote is
// answered by code. A reply that answers a vote is an answer, not a line or an order.
import { sameOwner } from "../../../src/world/plots.ts";
import type { ChatDecision, ChatInput } from "../mind.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import type { HelpHost } from "./help.ts";
import { acceptHint } from "./prompts.ts";

/** What voting reads of the bot it belongs to: the board, its name, and how it rates another now. */
type Voter = Pick<HelpHost, "board" | "self" | "bandOf">;

/** Whether `speaker` has an open vote that still waits for this bot's answer: its whisper is heard though it names nobody. */
export function asksMyVote(voter: Voter | undefined, speaker: string): boolean {
  return voter !== undefined && voter.board.votes.voteAsking(voter.self, speaker) !== undefined;
}

/** The vote of `speaker` that asks this bot, as its chat call shows it, with its feeling for the candidate. */
export function shownVote(voter: Voter | undefined, relations: Pick<AgentRelations, "rating"> | null, speaker: string): ChatInput["vote"] {
  const vote = voter?.board.votes.voteAsking(voter.self, speaker);
  if (voter === undefined || relations === null || vote === undefined) return undefined;
  const { id, kind, asker, candidate, size, door } = vote;
  const band = voter.bandOf(candidate);
  const hint = acceptHint(band, candidate);
  return {
    id, kind, asker, candidate, size,
    ...(door !== null && { door }),
    // The speaker's own rating is on the relations lines already; another candidate's is stated here.
    ...(!sameOwner(candidate, speaker) && { feeling: `${band} (${Math.round(relations.rating(candidate))})` }),
    ...(hint !== null && { hint }),
  };
}

/**
 * The reply's answer to the vote the call was shown: its "vote", else, from the host of a join, its village accept or
 * refuse (it sees the vote line in place of the accept-or-refuse line).
 */
function answerOf(decision: ChatDecision, input: Pick<ChatInput, "vote" | "village">): ChatDecision["vote"] {
  if (input.vote === undefined) return undefined;
  if (decision.vote !== undefined) return decision.vote;
  if (input.vote.kind !== "join" || input.village?.offered !== true) return undefined;
  const action = decision.village?.action;
  if (action === "accept") return "yes";
  return action === "refuse" ? "no" : undefined;
}

/**
 * A reply that answers a vote is an answer only: its words are not sent (the candidate would learn who said what), and no
 * order, trade, ask, village move or goodbye is taken from it (a stop included: it would end what this bot is doing).
 * A "help" or "lend" answer of the same line stands. Any other reply is returned as it is.
 */
export function voteOnly(decision: ChatDecision, input: Pick<ChatInput, "vote" | "village">, speaker: string, log: (line: string) => void): ChatDecision {
  const vote = answerOf(decision, input);
  if (vote === undefined) return decision;
  const { trade, errand, village, asksOf, asksWhat, close, shout, ...rest } = decision;
  const order = decision.route === "act" || decision.route === "later" || decision.route === "stop";
  const only: ChatDecision = { ...rest, vote, say: "", route: order ? "talk" : decision.route, request: "" };
  const extra = [trade, errand, village, asksOf, asksWhat, close, shout].some((value) => value !== undefined);
  if (!extra && !order && decision.say === "" && decision.request === "") return only;
  log(`the line answers ${speaker}'s vote (${vote}): its words, order and trade are not sent or taken (say ${JSON.stringify(decision.say)}, request ${JSON.stringify(decision.request)})`);
  return only;
}

/** Counts the answer to the vote the call was shown (`seenVoteId`), and no other. True when the board took it. */
export function castShownVote(voter: Voter | undefined, answer: ChatDecision["vote"], seenVoteId: string | undefined, speaker: string, log: (line: string) => void): boolean {
  if (voter === undefined || answer === undefined || seenVoteId === undefined) return false;
  const cast = voter.board.votes.answerVote(seenVoteId, voter.self, answer === "yes");
  if (cast === "taken") return true;
  const why = cast === "closed" ? "is over" : "takes no answer from me now";
  log(`village: the vote ${speaker} asked ${why}: the ${answer} is not counted`);
  return false;
}
