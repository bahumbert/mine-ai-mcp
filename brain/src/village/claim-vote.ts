// A claim of a free house put to the vote (collaboration S4, spec D1-D6): a member of a village of three or more asks
// its members before it takes the house. This file holds what a claim reads of the village's votes, the asking the
// `claim_house` step does and the result the work tier is told once; the rule is offer.ts (`claimRule`), the count and
// the deadline are the board's (vote-board.ts) and the voters are asked as for every vote (vote-asker.ts), as the
// board tells the asker to when the vote opens.
import { sameOwner } from "../../../src/world/plots.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { sameCentre } from "../land/plots.ts";
import type { Position } from "../runtime-client.ts";
import type { VillageDeps } from "./controller.ts";
import { villageMembers } from "./land.ts";
import type { ClaimVotes, DoorVote } from "./offer.ts";
import { CLAIM_STILL_OPEN_TEXT, CLAIM_UNASKED_TEXT, claimAskedText, claimLostFact, claimPassedFact, NOBODY_TO_ASK_TEXT, voteClashText } from "./prompts.ts";
import { countAnswers, type Vote } from "./vote.ts";

/** What a claim under a vote answers without doing anything: a thing told, or a refusal the model mends. */
export type ClaimAnswer = { readonly told: string } | { readonly refused: string };

/** The claim votes of one bot, as its claim step and its work call use them. */
export interface VillageClaimVotes {
  /** What a claim is judged on beside what the bot keeps: the village and each door's vote. */
  facts(): ClaimVotes;
  /** Asks the members about the house at `door` with the words `say`, or says why nothing was asked. */
  ask(door: Position, say: string | undefined): Promise<ClaimAnswer>;
  /** The result of a claim vote the work tier has not been told yet. */
  news(): string | undefined;
  /** The work tier was told `news`: it is told no more. */
  told(news: string): void;
}

export class ClaimVoting implements VillageClaimVotes {
  /** The words of each open claim vote, by its id: what the voters are whispered. */
  private readonly words = new Map<string, string>();
  private untold: { readonly door: Position; readonly fact: string } | null = null;

  constructor(private readonly deps: VillageDeps) {}

  facts(): ClaimVotes {
    const { board, self } = this.deps;
    const members = this.members();
    return {
      size: board.votes.voteSize([self, ...members], self),
      askable: members.some((member) => board.isLocal(member)),
      of: (door) => this.doorVote(door, members),
    };
  }

  private doorVote(door: Position, members: readonly string[]): DoorVote {
    const { board, self } = this.deps;
    const now = this.now();
    const open = board.votes.openVoteOfDoor(door);
    const mine = open !== undefined && sameOwner(open.asker, self);
    const refused = members.map((member) => board.votes.refusalOf(self, member, now, door)).find((counts) => counts !== undefined);
    return {
      held: board.votes.doorHeld(door, self, now) || (open !== undefined && !mine),
      passed: board.votes.passedClaim(self, door, now),
      ...(refused !== undefined && { refused }),
    };
  }

  async ask(door: Position, say: string | undefined): Promise<ClaimAnswer> {
    const { board, self } = this.deps;
    const open = board.votes.openVoteOfDoor(door);
    if (open !== undefined && sameOwner(open.asker, self)) return { told: CLAIM_STILL_OPEN_TEXT };
    if (say === undefined) return { refused: `the members of your village vote on this claim: send claim_house again with "say", your words to them.` };
    if (!this.members().some((member) => board.isLocal(member) && board.sees(self, member))) return { told: NOBODY_TO_ASK_TEXT };
    const opened = board.votes.openVote({ kind: "claim", asker: self, candidate: self, host: null, door }, this.now());
    if (!("vote" in opened)) return { told: "open" in opened ? voteClashText(opened.why, self) : NOBODY_TO_ASK_TEXT };
    this.words.set(opened.vote.id, say);
    await board.askVoters(opened.vote);
    return { told: this.asked(opened.vote.id, door) };
  }

  /** The words of the claim under the vote `voteId`; undefined when that vote is no claim. */
  wordsOf(voteId: string): string | undefined {
    return this.words.get(voteId);
  }

  /** The claim's vote is closed: its result waits to be told to the work tier. A silent vote decided nothing. */
  act(vote: Vote): void {
    this.words.delete(vote.id);
    if (vote.door === null) return;
    if (vote.result === "passed") this.untold = { door: vote.door, fact: claimPassedFact(vote.door) };
    else if (vote.result === "refused") this.untold = { door: vote.door, fact: claimLostFact(vote.door, countAnswers(vote)) };
  }

  news(): string | undefined {
    return this.untold?.fact;
  }

  told(news: string): void {
    if (this.untold?.fact === news) this.untold = null;
  }

  /** The house at `door` is claimed: its door is held no more, and no result of it is left to tell. */
  claimed(door: Position): void {
    this.deps.board.votes.endPassedClaim(door);
    if (this.untold !== null && sameCentre(this.untold.door, door)) this.untold = null;
  }

  /** What the step answers once the voters have their whisper: the wait, or the result of a vote that closed meanwhile. */
  private asked(voteId: string, door: Position): string {
    const open = this.deps.board.votes.openVoteOf(this.deps.self);
    if (open?.id === voteId) return claimAskedText(open.asked.length);
    return this.untold !== null && sameCentre(this.untold.door, door) ? this.untold.fact : CLAIM_UNASKED_TEXT;
  }

  private members(): string[] {
    return villageMembers(this.deps.memory.areas, this.deps.self);
  }

  private now(): number {
    return (this.deps.now ?? monotonicNow)();
  }
}
