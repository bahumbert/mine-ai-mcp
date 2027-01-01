// An invitation put to the vote (collaboration S4, spec D1-D6): a member of a village of three or more that proposes to a
// friend asks its members first, its own yes counted, and the friend hears nothing until the vote passes. The passed vote
// posts the offer and whispers the friend the line. The voters are asked as for every vote (vote-asker.ts); the count and
// the deadline are the board's (vote-board.ts).
import { sameOwner } from "../../../src/world/plots.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { VillageDeps } from "./controller.ts";
import type { VillageKnowledge } from "./knowledge.ts";
import { invitationRefusal, type VillageFacts, type VillageOffer } from "./offer.ts";
import { inviteCancelledText, inviteLapsedText, inviteUnfriendedText, inviteUntoldText, inviteVotedNoText, OWN_VILLAGE_VOTING_TEXT, voteClashText, votesFirstFact } from "./prompts.ts";
import type { ProposedToVote, VoteAsker } from "./vote-asker.ts";
import { countAnswers, needsVote, type OpenVote, type Vote } from "./vote.ts";

/** What the invitations of one bot read of its controller, and do through it. */
export interface InviteVoteOwner {
  readonly deps: VillageDeps;
  readonly knows: VillageKnowledge;
  readonly asker: VoteAsker;
  /** Tells these bots this bot's card, as a line said to them does. */
  told(names: readonly string[]): void;
  journal(event: "invited" | "refused" | "lapsed" | "cancelled", partner: string, detail?: string): void;
  /** Tells an invited player, once the vote passed; why the invitation lapses instead, or null. */
  playerInvited(player: string, words: string): string | null;
}

export class InviteVotes {
  /** The words of each open invitation, by its vote's id: the voters are whispered them, and the friend once it passed. */
  private readonly words = new Map<string, string>();

  constructor(private readonly owner: InviteVoteOwner) {}

  /** The words of the invitation under the vote `voteId`; undefined when that vote is no invitation. */
  wordsOf(voteId: string): string | undefined {
    return this.words.get(voteId);
  }

  /** Whether an invitation of `partner` would be put to a vote first: this bot is a member of a village of three or more. */
  votesOn(partner: string): boolean {
    const mine = this.owner.knows.facts(partner);
    return mine.member && needsVote(mine.members);
  }

  /** Whether that vote sends this bot's words to members first: with none to ask, its own yes passes it at once. */
  tellsMembers(partner: string): boolean {
    return this.votesOn(partner) && this.hasVoters(partner);
  }

  /** Whether a member other than this bot and `partner` can be asked: a bot of this board, in the game. */
  private hasVoters(partner: string): boolean {
    const { board, self } = this.owner.deps;
    return board.membersOf(self).some((name) => !sameOwner(name, self) && !sameOwner(name, partner) && board.isLocal(name) && board.sees(self, name));
  }

  /** The open vote on inviting `partner` (on inviting anybody when not named), if any. */
  openOn(partner?: string): Vote | undefined {
    const vote = this.owner.deps.board.votes.openVoteOf(this.owner.deps.self);
    return vote?.kind === "invite" && (partner === undefined || sameOwner(vote.candidate, partner)) ? vote : undefined;
  }

  /** The checks of a move on a bot, then the vote on inviting it. */
  invite(offer: VillageOffer, invited: VillageFacts, words: string): ProposedToVote {
    const refusal = invitationRefusal(offer, invited);
    return refusal === null ? this.putToVote(offer.partner, words) : { no: `${offer.partner} cannot move beside you now: ${refusal}.` };
  }

  /** The vote on inviting `partner` with this bot's yes; nothing is posted and nothing is said to them before it passes. */
  putToVote(partner: string, words: string): ProposedToVote {
    const { board, self, memory } = this.owner.deps;
    const opened = board.votes.openVote({ kind: "invite", asker: self, candidate: partner, host: self, door: null }, this.now());
    if (!("vote" in opened)) return { no: clashText(opened, partner) };
    this.words.set(opened.vote.id, words);
    if (this.hasVoters(partner)) memory.rememberOwnOutcome(votesFirstFact(partner));
    const asking = board.askVoters(opened.vote); // journals the opening before anything can close the vote
    this.owner.asker.cast(opened.vote, true);
    return { asking };
  }

  /** The invitation's vote is closed: passed, the offer is posted and the friend told; else the friend hears nothing. */
  act(vote: Vote): void {
    const words = this.words.get(vote.id);
    this.words.delete(vote.id);
    if (words === undefined) return this.owner.deps.log(`village: the vote on inviting ${vote.candidate} ended ${vote.result} with no invitation left`);
    if (vote.result === "passed") return this.post(vote, words);
    // Refused: never silent, the inviter's own yes is counted; a cancelled vote is not acted on.
    this.owner.deps.memory.rememberOwnOutcome(inviteVotedNoText(vote.candidate, countAnswers(vote)));
    this.owner.journal("refused", vote.candidate);
  }

  /** Cancels the open vote on inviting `partner`, when there is one (true): the friend was told nothing, and is not. */
  cancel(partner: string): boolean {
    const vote = this.openOn(partner);
    if (vote === undefined) return false;
    this.drop(vote);
    this.owner.deps.memory.rememberOwnOutcome(inviteCancelledText(vote.candidate));
    this.owner.journal("cancelled", vote.candidate, "cancelled by me");
    return true;
  }

  /** At each status: a friend that fell under the friend band is invited no more, and its vote is cancelled. */
  dropUnfriended(): void {
    const vote = this.openOn();
    if (vote === undefined || this.owner.knows.bandOf(vote.candidate) === "friend") return;
    this.drop(vote);
    this.unfriended(vote.candidate);
  }

  private drop(vote: Vote): void {
    this.words.delete(vote.id);
    this.owner.deps.board.votes.cancelVote(vote.id);
  }

  private unfriended(partner: string): void {
    this.owner.deps.memory.rememberOwnOutcome(inviteUnfriendedText(partner));
    this.owner.journal("cancelled", partner, `I no longer count ${partner} a friend`);
  }

  /** The passed vote posts the offer, with every check run again on both sides' facts as they are now. */
  private post(vote: Vote, words: string): void {
    const { board, self } = this.owner.deps;
    const partner = vote.candidate;
    if (this.owner.knows.bandOf(partner) !== "friend") return this.unfriended(partner);
    if (this.owner.knows.isNoAgent(partner)) {
      const why = this.owner.playerInvited(partner, words);
      if (why !== null) this.lapse(partner, why);
      return;
    }
    const invited = this.owner.asker.factsInGame(partner);
    if (invited === null) return this.lapse(partner, `${partner} is not in the game`);
    const offer: VillageOffer = {
      id: `${self}-${partner}-${Math.round(this.owner.knows.wall())}`, proposer: self, partner, mover: "partner",
      postedAt: this.now(), proposerFacts: this.owner.knows.facts(partner), voteId: vote.id,
    };
    const refusal = invitationRefusal(offer, invited);
    if (refusal !== null) return this.lapse(partner, refusal);
    // `invited.partnerIsBest` holds, so the only other answer is a proposal of theirs already open.
    if (board.propose(offer) !== "posted") return this.lapse(partner, "a proposal between you is already open");
    this.owner.journal("invited", partner);
    this.owner.told([partner]);
    void this.tellFriend(offer, words);
  }

  /** Whispers the friend the line that proposed it, once the offer is posted; a friend that cannot be told has no offer. */
  private async tellFriend(offer: VillageOffer, words: string): Promise<void> {
    const { board, self, memory } = this.owner.deps;
    if (await this.owner.asker.whisper(words, offer.partner)) return;
    if (board.offerBetween(self, offer.partner)?.id !== offer.id) return; // answered or ended meanwhile
    board.end(offer.id, self, "lapsed");
    memory.rememberOwnOutcome(inviteUntoldText(offer.partner));
    this.owner.journal("lapsed", offer.partner, "the invitation could not be whispered");
  }

  private lapse(partner: string, why: string): void {
    this.owner.deps.log(`village: the vote to invite ${partner} passed or ended, but the invitation lapses: ${why}`);
    this.owner.deps.memory.rememberOwnOutcome(inviteLapsedText(partner, why));
    this.owner.journal("lapsed", partner, why);
  }

  private now(): number {
    return (this.owner.deps.now ?? monotonicNow)();
  }
}

/** Why no vote opens on inviting `partner`; `self` is always in its own land, so only a clash can stop it. */
function clashText(opened: Exclude<OpenVote, { vote: Vote }>, partner: string): string {
  if (!("open" in opened)) return voteClashText("candidate", partner);
  return opened.why === "host" ? OWN_VILLAGE_VOTING_TEXT : voteClashText(opened.why, partner);
}
