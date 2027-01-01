// A join put to the vote (collaboration S4, spec D1-D6, D9): from three members on, the proposer opens the vote and
// whispers the voters, the host casts its answer and acts on the result, and both are told what the vote changes in the
// move. The controller (controller.ts) holds the note and answers the offers; this file holds what a vote adds to them.
// The count, the deadline and what a closed vote keeps are the board's (vote-board.ts); asking the voters and the own
// answer are every asker's (vote-asker.ts).
import { sameOwner } from "../../../src/world/plots.ts";
import type { ChatInput } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { VillageDeps } from "./controller.ts";
import type { VillageKnowledge } from "./knowledge.ts";
import type { VillageMove, VillageNote } from "./memory-note.ts";
import { acceptRefusal, joinRefusal, proposalRefusal, type VillageFacts, type VillageOffer } from "./offer.ts";
import { MEMBERS_VOTING_TEXT, NOBODY_TO_ASK_TEXT, refusedFact, villageSizeFact, voteClashText, votingFact } from "./prompts.ts";
import type { ProposedToVote, VoteAsker } from "./vote-asker.ts";
import { countAnswers, needsVote, type Vote } from "./vote.ts";

const MINUTE_MS = 60_000;

/** What the join votes of one bot read of its controller, and do through it. */
export interface JoinVoteOwner {
  readonly deps: VillageDeps;
  readonly asker: VoteAsker;
  readonly knows: VillageKnowledge;
  note(): VillageNote;
  /** Agrees to an offer this bot hosts: notes the move and tells the proposer. */
  agree(offer: VillageOffer): void;
  journal(event: "proposed" | "refused" | "lapsed", partner: string, detail?: string): void;
}

export class JoinVotes {
  /** The words of each open proposal, by the offer's id: what the voters are whispered. */
  private readonly words = new Map<string, string>();
  /** The numbers of the latest join vote refused, until its refusal is noted. */
  private refused: { readonly host: string; readonly yes: number; readonly no: number } | null = null;

  constructor(private readonly owner: JoinVoteOwner) {}

  // --- the proposer ---

  /** Keeps the words of a posted proposal: a village grown before its host's accept is asked with them. */
  proposed(offerId: string, words: string): void {
    this.words.set(offerId, words);
  }

  offerEnded(offerId: string): void {
    this.words.delete(offerId);
  }

  /** The words of the proposal a join vote of this asker is on; undefined when no offer carries them. */
  wordsOf(vote: Vote): string | undefined {
    const { board, self } = this.owner.deps;
    const offer = vote.kind === "join" && vote.host !== null ? board.offerBetween(self, vote.host) : null;
    return offer === null ? undefined : this.words.get(offer.id);
  }

  /**
   * Whether a vote of `host`'s village refused this bot's own asking lately: it is put to none of those members again
   * (spec S4 D4). An invitation of this bot voted down was never its asking.
   */
  refusedBy(host: string): boolean {
    const { board, self } = this.owner.deps;
    return [host, ...board.membersOf(host)].some((member) => board.votes.refusalOf(self, member, this.now()) !== undefined);
  }

  /** A proposal to a village of three or more: its checks, then the vote, then the offer the host reads. */
  propose(offer: VillageOffer, host: VillageFacts, words: string): ProposedToVote {
    const { board, self, memory } = this.owner.deps;
    const refusal = proposalRefusal(offer, host);
    if (refusal !== null) return { no: `${offer.partner} cannot take you now: ${refusal}.` };
    const opened = board.votes.openVote({ kind: "join", asker: self, candidate: self, host: offer.partner, door: null }, this.now());
    if (!("vote" in opened)) return { no: "open" in opened ? voteClashText(opened.why, offer.partner) : NOBODY_TO_ASK_TEXT };
    board.propose(offer);
    this.proposed(offer.id, words);
    this.owner.journal("proposed", offer.partner);
    memory.rememberOwnOutcome(MEMBERS_VOTING_TEXT);
    return { asking: board.askVoters(opened.vote) };
  }

  /** Keeps the numbers of a refused join vote of this asker, for the note of its refusal. */
  keepRefusal(vote: Vote): void {
    if (vote.kind !== "join" || vote.result !== "refused" || vote.host === null) return;
    this.refused = { host: vote.host, ...countAnswers(vote) };
  }

  /** The numbers of the refusing vote of `host`'s village, once; undefined when the host refused without a vote. */
  takeCounts(host: string): { readonly yes: number; readonly no: number } | undefined {
    const refused = this.refused;
    if (refused === null || !sameOwner(refused.host, host)) return undefined;
    this.refused = null;
    return { yes: refused.yes, no: refused.no };
  }

  // --- the host ---

  /** The open vote on `newcomer`'s proposal to live on `host`'s land, if any. */
  openOn(newcomer: string, host: string): Vote | undefined {
    const vote = this.owner.deps.board.votes.openVoteOf(newcomer);
    return vote?.kind === "join" && vote.host !== null && sameOwner(vote.host, host) ? vote : undefined;
  }

  /** Whether this offer to host, sound otherwise, needs a vote that none has passed: the village grew since it was made. */
  votesNow(offer: VillageOffer): boolean {
    const facts = this.owner.knows.facts(offer.proposer);
    return offer.mover === "proposer" && offer.voteId === undefined && needsVote(facts.members) && joinRefusal(offer, facts) === null;
  }

  /** Opens the vote on an offer this host accepts, has the proposer ask the voters, and casts the host's yes. */
  async openForHost(offer: VillageOffer): Promise<void> {
    const { board, self, memory, log } = this.owner.deps;
    const opened = board.votes.openVote({ kind: "join", asker: offer.proposer, candidate: offer.proposer, host: self, door: null }, this.now());
    if (!("vote" in opened)) {
      // The host is always asked, so a clash is the only reason: its village's other vote, or the newcomer's own.
      const why = "open" in opened && opened.why === "host"
        ? `Your village is voting on another newcomer: answer ${offer.proposer} again when that vote is over, if the offer still stands.`
        : `${offer.proposer} has a vote open elsewhere: answer it again when that vote is over, if the offer still stands.`;
      memory.rememberOwnOutcome(why);
      log(`village: no vote opens on ${offer.proposer}'s offer: ${why}`);
      return;
    }
    await board.askVoters(opened.vote);
    this.owner.asker.cast(opened.vote, true);
  }

  /** The vote this bot acts on is closed: as the host of a join it accepts, refuses or lapses the offer. */
  act(vote: Vote): void {
    const { board, self, log } = this.owner.deps;
    if (vote.kind !== "join") return;
    const offer = board.offerBetween(self, vote.asker);
    if (offer === null || !sameOwner(offer.partner, self)) return log(`village: the vote on ${vote.candidate} ended ${vote.result} with no offer left`);
    if (vote.result === "passed") return this.accept(offer, vote.id);
    const outcome = vote.result === "refused" ? "refused" : "lapsed";
    board.end(offer.id, self, outcome);
    this.owner.journal(outcome, offer.proposer);
  }

  /** The passed vote runs the accept with every check, on the newcomer's facts as they are now; a failure lapses the offer. */
  private accept(offer: VillageOffer, voteId: string): void {
    const { board } = this.owner.deps;
    const newcomer = offer.proposer;
    const passed = board.passOffer(offer.id, voteId);
    const theirs = this.owner.asker.factsInGame(newcomer);
    if (passed === null || theirs === null) return this.lapse(offer, `${newcomer} and its host are not both in the game`);
    const current: VillageOffer = { ...passed, proposerFacts: theirs };
    const refusal = acceptRefusal(current, this.owner.knows.facts(newcomer));
    if (refusal !== null) return this.lapse(offer, refusal);
    this.owner.agree(current);
  }

  private lapse(offer: VillageOffer, why: string): void {
    const { board, self, log } = this.owner.deps;
    log(`village: ${offer.proposer} passed the vote, but the move lapses: ${why}`);
    board.end(offer.id, self, "lapsed");
    this.owner.journal("lapsed", offer.proposer, why);
  }

  /** Whether this host answered the vote on `newcomer` that is still open. */
  counted(newcomer: string): boolean {
    const { board, self } = this.owner.deps;
    return this.openOn(newcomer, self) !== undefined && board.votes.voteAsking(self, newcomer) === undefined;
  }

  // --- both sides ---

  /** Whether this bot may cancel the open offer: the host of a vote has its vote, not a cancel, and is told so. */
  mayCancel(offer: VillageOffer): boolean {
    const { self, memory } = this.owner.deps;
    if (sameOwner(offer.proposer, self) || this.openOn(offer.proposer, offer.partner) === undefined) return true;
    memory.rememberOwnOutcome(`${offer.proposer}'s proposal is being voted on: you cannot cancel it, your accept or refuse is your vote.`);
    return false;
  }

  /**
   * A cancelled offer leaves no vote behind, whether a side cancelled it or left the board. Called once the offer is
   * gone: a vote cancelled first would leave an offer past its clock to lapse instead.
   */
  withdraw(offer: VillageOffer): void {
    const vote = this.openOn(offer.proposer, offer.partner);
    if (vote !== undefined) this.owner.deps.board.votes.cancelVote(vote.id);
  }

  /** Agreed and not yet signed, the mover counts in the size of the host's village (spec S4 D1). */
  agreed(role: VillageMove["role"], partner: string): void {
    const { board, self } = this.owner.deps;
    const [mover, host] = role === "mover" ? [self, partner] : [partner, self];
    board.votes.agreeNewcomer(mover, host);
  }

  /** The agreement ended, or its mover signed: the mover is no longer counted as a newcomer. */
  ended(pending: VillageMove): void {
    const { board, self } = this.owner.deps;
    board.votes.forgetNewcomer(pending.role === "mover" ? self : pending.partner);
  }

  /**
   * What a vote changes in the move as `speaker` is answered about it (spec S4 D5, D6): a host that voted is no longer
   * asked to accept or refuse; a proposer is told the size of a village that votes, the vote open on its proposal, or the
   * vote that refused it.
   */
  facts(speaker: string, move: ChatInput["village"]): ChatInput["village"] {
    const { board, self } = this.owner.deps;
    if (move?.offered === true) return this.counted(speaker) ? { facts: move.facts, offered: false } : move;
    if (move === undefined) return this.refusal(speaker);
    if (this.owner.note().pending !== null) return move;
    const size = villageSizeFact(board.votes.voteSize(board.membersOf(speaker), self));
    const voting = this.openOn(self, speaker) === undefined ? "" : votingFact(speaker);
    return { ...move, facts: [move.facts, size, voting].filter((fact) => fact !== "").join(" ") };
  }

  /** The refusal by vote of `speaker`'s village, while it is remembered; undefined when there is none to tell. */
  private refusal(speaker: string): ChatInput["village"] {
    const refused = this.owner.note().refusedBy;
    if (refused?.yes === undefined || refused.no === undefined || !sameOwner(refused.partner, speaker)) return undefined;
    const since = this.owner.knows.wall() - Date.parse(refused.at);
    if (since >= this.owner.deps.settings.offersForgetMinutes * MINUTE_MS) return undefined;
    return { facts: refusedFact(speaker, Math.floor(since / MINUTE_MS), { yes: refused.yes, no: refused.no }), offered: false };
  }

  private now(): number {
    return (this.owner.deps.now ?? monotonicNow)();
  }
}
