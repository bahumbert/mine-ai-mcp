// A join put to the vote (collaboration S4, spec D1-D6, D9): from three members on, the proposer opens the vote and
// whispers the voters, the host casts its answer and acts on the result, and both are told what the vote changes in the
// move. The controller (controller.ts) holds the note and answers the offers; this file holds what a vote adds to them.
// The count, the deadline and what a closed vote keeps are the board's (vote-board.ts). An invitation's vote
// (invite-vote.ts) asks its voters through this file too.
import { MAX_WHISPER_LENGTH } from "../../../src/actions/send-message/contract.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import { toChatLines } from "../body.ts";
import type { ChatInput } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { VillageDeps } from "./controller.ts";
import type { VillageKnowledge } from "./knowledge.ts";
import type { VillageMove, VillageNote } from "./memory-note.ts";
import { acceptRefusal, joinRefusal, proposalRefusal, type VillageFacts, type VillageOffer } from "./offer.ts";
import { MEMBERS_VOTING_TEXT, NOBODY_TO_ASK_TEXT, refusedFact, villageSizeFact, voteClashText, votingFact } from "./prompts.ts";
import { countAnswers, needsVote, type Vote } from "./vote.ts";

const MINUTE_MS = 60_000;

/** What the votes of one bot read of its controller, and do through it. */
export interface JoinVoteOwner {
  readonly deps: VillageDeps;
  readonly knows: VillageKnowledge;
  /** The players the last status listed (lower case). */
  online(): ReadonlySet<string>;
  note(): VillageNote;
  /** Agrees to an offer this bot hosts: notes the move and tells the proposer. */
  agree(offer: VillageOffer): void;
  /** Tells these bots this bot's card, as a line said to them does. */
  told(names: readonly string[]): void;
  journal(event: "proposed" | "refused" | "lapsed", partner: string, detail?: string): void;
}

/** What a proposal under a vote gave: the reason no vote was opened, or the whispering of its voters. */
export type ProposedToVote = { readonly no: string } | { readonly asking: Promise<void> };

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

  /** Whether a vote of `host`'s village refused this bot lately: it is put to none of those members again (spec S4 D4). */
  refusedBy(host: string): boolean {
    const { board, self } = this.owner.deps;
    return [host, ...board.membersOf(host)].some((member) => board.votes.refusedLately(self, member, this.now()));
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

  /**
   * Journals the opened vote of this asker, then whispers the proposal's line to each voter in the game but the host,
   * which gets it with the proposal (an invitation's host is the asker itself). The vote's clock starts at the end, over
   * those whose whisper was not refused; never rejects. `invitation`: the words of an invitation, which has no offer yet.
   */
  async ask(vote: Vote, invitation?: string): Promise<void> {
    const { board, self, journal } = this.owner.deps;
    const isHost = (name: string) => vote.host !== null && sameOwner(name, vote.host);
    const voters = vote.asked.filter((name) => isHost(name) || this.owner.online().has(name.toLowerCase()));
    journal({ kind: "village", event: "vote_opened", id: vote.id, voteKind: vote.kind, candidate: vote.candidate, voters, size: vote.size });
    const offer = vote.host === null ? null : board.offerBetween(self, vote.host);
    const words = invitation ?? (offer === null ? undefined : this.words.get(offer.id));
    const told = vote.asked.filter(isHost);
    try {
      for (const name of voters) {
        if (words === undefined || isHost(name)) continue;
        if (board.votes.openVoteOf(self)?.id !== vote.id) return; // closed or cancelled meanwhile: nobody else is asked
        if (!await this.whisper(words, name)) continue;
        told.push(name);
        this.owner.told([name]);
      }
    } finally {
      board.votes.whisperedVote(vote.id, told, this.now());
    }
  }

  answered(vote: Vote, by: string, yes: boolean): void {
    this.owner.deps.journal({ kind: "village", event: "vote_answered", id: vote.id, voter: by, answer: yes ? "yes" : "no" });
  }

  closed(vote: Vote): void {
    const { yes, no } = countAnswers(vote);
    this.owner.deps.journal({ kind: "village", event: "vote_closed", id: vote.id, result: vote.result!, yes, no, silent: vote.asked.length - yes - no });
    if (vote.kind === "join" && vote.result === "refused" && vote.host !== null) this.refused = { host: vote.host, yes, no };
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

  /** The host's answer as its vote, one among the others (spec S4 D2). */
  cast(vote: Vote, yes: boolean): void {
    const { board, self, log } = this.owner.deps;
    const cast = board.votes.answerVote(vote.id, self, yes, this.now());
    if (cast !== "taken") log(`village: the ${yes ? "yes" : "no"} on ${vote.candidate} is not counted: ${cast === "closed" ? "the vote is over" : "already answered"}`);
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
    this.cast(opened.vote, true);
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
    const theirs = this.factsInGame(newcomer);
    if (passed === null || theirs === null) return this.lapse(offer, `${newcomer} and its host are not both in the game`);
    const current: VillageOffer = { ...passed, proposerFacts: theirs };
    const refusal = acceptRefusal(current, this.owner.knows.facts(newcomer));
    if (refusal !== null) return this.lapse(offer, refusal);
    this.owner.agree(current);
  }

  /** `name`'s own facts about a move with this bot, while both are in the game; null otherwise. */
  factsInGame(name: string): VillageFacts | null {
    const { board, self } = this.owner.deps;
    // A bot's own list of players holds the others only: each side is asked whether it sees the other in the game.
    const together = this.owner.online().has(name.toLowerCase()) && board.sees(name, self);
    return together ? board.factsOf(name, self) : null;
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

  /** Whispers `words` to `to` (a voter, or the friend of a passed invitation): false, and logged, when a line did not go. */
  async whisper(words: string, to: string): Promise<boolean> {
    const { runtime, log, recordOwnWhisper } = this.owner.deps;
    try {
      for (const line of toChatLines(words, MAX_WHISPER_LENGTH)) {
        const said = await runtime.say(line, to);
        if (said.status === "succeeded") {
          recordOwnWhisper?.(line, to);
          continue;
        }
        log(`village: ${to} is not told: the whisper ${said.status} (${said.error ?? "no reason"})`);
        return false;
      }
      return true;
    } catch (error) {
      log(`village: ${to} is not told: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}
