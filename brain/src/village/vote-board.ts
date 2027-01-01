// The village's votes (collaboration S4, spec D2-D4): the open votes between the bots of this process, what a closed vote
// keeps (a refused candidate, the door of a passed claim) and the newcomers agreed and not yet signed. One `VoteBook` per
// `VillageBoard` (`board.votes`), which gives it the bots' peers and lapses it; `vote.ts` holds a vote's shape and count.
import { sameOwner } from "../../../src/world/plots.ts";
import type { Position } from "../runtime-client.ts";
import type { VillagePeer } from "./board.ts";
import type { VillageOffer } from "./offer.ts";
import { actingBot, countAnswers, doorKey, tally, type OpenVote, type Vote, type VoteResult, type VoteSpec } from "./vote.ts";

/** What the votes need of their board: its bots, and its lapse. */
export interface VoteBoardSeats {
  /** The peer of a bot on the board, undefined when it is not on it. */
  readonly peerOf: (name: string) => VillagePeer | undefined;
  /** Runs one call on a bot's peer: nothing when the bot is not on the board, a call that throws is logged. */
  readonly telling: (name: string, what: string, action: (peer: VillagePeer) => void) => void;
  /** The board's lapse (votes, offers, needs): a vote call first ends what its clock ended. */
  readonly lapse: (now: number) => void;
  /** The board's monotonic clock, for the calls that are not given the time. */
  readonly now: () => number;
}

export interface VoteBookOptions {
  /** A vote waits this long from its opening, and again from its whisper (relation settings `startMinutes`). */
  readonly startMs: number;
  /** How long a refused candidate stays refused, and a passed claim holds its door (relation settings `offersForgetMinutes`). */
  readonly forgetMs: number;
  /** When this brain's board started (wall time): in each vote id, as the journal and the monitor outlast a restart. */
  readonly startedAt: number;
  readonly board: VoteBoardSeats;
}

/** A refusal kept: when, and how the voters said. */
interface Refusal {
  readonly at: number;
  readonly yes: number;
  readonly no: number;
}

export class VoteBook {
  /** The open votes by id; a closed vote is removed at once (its result is passed to its acting bot). */
  private readonly open = new Map<string, Vote>();
  private voteSeq = 0;
  private readonly startedAt: string;
  /** Each refusal of a candidate that asked (to join, to claim), by each member asked and by the host, keyed by `refusalKey`. */
  private readonly refusals = new Map<string, Refusal>();
  /** The same for an invitation voted down, keyed alike: its candidate asked nothing and was told nothing. */
  private readonly turnedDown = new Map<string, Refusal>();
  /** The passed claim holding each door: its claimant and when it passed (`passedClaim`, `doorHeld`). */
  private readonly holds = new Map<string, { readonly by: string; readonly at: number }>();
  /**
   * The closed votes still being told. A join's offer waits until its host has read the result: several votes are told at
   * once when a `voteClosed` reads the board and so closes the next overdue one.
   */
  private readonly closing = new Set<Vote>();
  /** The newcomers agreed with a member and not yet signed, each with the members it agreed with (`voteSize`). */
  private readonly agreed = new Map<string, Set<string>>();
  private readonly startMs: number;
  private readonly forgetMs: number;
  private readonly board: VoteBoardSeats;

  constructor(options: VoteBookOptions) {
    this.startMs = options.startMs;
    this.startedAt = options.startedAt.toString(36);
    this.forgetMs = options.forgetMs;
    this.board = options.board;
  }

  /**
   * Opens a vote about `spec.candidate`. Its voters are the local bots of the owner's land (the host's, else the asker's)
   * but never the candidate. Refused, with the open vote it clashes with, when the asker, candidate, host or door is
   * already in one. `nobody` when no bot of this process is in that land to ask.
   */
  openVote(spec: VoteSpec, now: number): OpenVote {
    this.board.lapse(now);
    const clash = this.clashOf(spec);
    if (clash !== null) return clash;
    const land = this.board.peerOf(spec.host ?? spec.asker)?.members?.() ?? [];
    const asked = land.filter((name) => !sameOwner(name, spec.candidate) && this.board.peerOf(name) !== undefined);
    if (asked.length === 0) return { nobody: true };
    const vote: Vote = {
      id: `vote-${this.startedAt}-${++this.voteSeq}`, kind: spec.kind, asker: spec.asker, candidate: spec.candidate, host: spec.host, door: spec.door,
      size: this.voteSize(land, spec.candidate), asked, answers: new Map(), deadline: now + this.startMs, result: null,
    };
    this.open.set(vote.id, vote);
    return { vote };
  }

  /**
   * The whispers went out: `to` are the voters whose whisper was not refused. The deadline restarts from now. With nobody
   * left to ask, the vote closes silent at once. Null when no such vote is open; otherwise the vote as it now stands.
   */
  whisperedVote(id: string, to: readonly string[], now: number): Vote | null {
    this.board.lapse(now);
    const vote = this.open.get(id);
    if (vote === undefined) return null;
    const next: Vote = {
      ...vote,
      asked: vote.asked.filter((name) => vote.answers.has(name) || to.some((other) => sameOwner(name, other))),
      deadline: now + this.startMs,
    };
    this.open.set(id, next);
    return this.settle(next, now, false);
  }

  /**
   * A voter's answer. "taken" once; "not_asked" for a name that is not asked or already answered; "closed" for a vote that
   * is not open (an unknown id, or one that closed). The asker hears each answer; the vote closes as soon as its answers decide it.
   */
  answerVote(id: string, by: string, yes: boolean, now: number = this.board.now()): "taken" | "not_asked" | "closed" {
    this.board.lapse(now);
    const vote = this.open.get(id);
    if (vote === undefined) return "closed";
    const voter = vote.asked.find((name) => sameOwner(name, by));
    if (voter === undefined || vote.answers.has(voter)) return "not_asked";
    const next: Vote = { ...vote, answers: new Map(vote.answers).set(voter, yes) };
    this.open.set(id, next);
    this.board.telling(next.asker, "telling of a vote answer", (peer) => peer.voteAnswered?.(next, voter, yes));
    // The asker may have answered from inside `voteAnswered`: settle the vote as it stands now, not the copy above.
    const current = this.open.get(id);
    if (current !== undefined) this.settle(current, now, false);
    return "taken";
  }

  /** The open vote of `asker` that still waits for `voter`'s answer: none once it answered, or when it was not asked. */
  voteAsking(voter: string, asker: string): Vote | undefined {
    const vote = this.openVoteOf(asker);
    const asked = vote?.asked.find((name) => sameOwner(name, voter));
    return asked === undefined || vote?.answers.has(asked) === true ? undefined : vote;
  }

  /** The vote `asker` has open, if any. */
  openVoteOf(asker: string): Vote | undefined {
    this.board.lapse(this.board.now());
    return this.askedBy(asker);
  }

  /** The open vote about `candidate`, whoever asks it, if any: one at most (`clashOf`). */
  openVoteOn(candidate: string): Vote | undefined {
    return [...this.open.values()].find((vote) => sameOwner(vote.candidate, candidate));
  }

  /** The open claim vote of the house at `door`, if any. */
  openVoteOfDoor(door: Position): Vote | undefined {
    this.board.lapse(this.board.now());
    return [...this.open.values()].find((vote) => vote.door !== null && doorKey(vote.door) === doorKey(door));
  }

  /** Ends an open vote its asker no longer wants: its journal line says `cancelled`, nobody acts, nothing is kept. */
  cancelVote(id: string): void {
    const now = this.board.now();
    this.board.lapse(now);
    const vote = this.open.get(id);
    if (vote !== undefined) this.close(vote, "cancelled", now);
  }

  /**
   * Cancels each vote that a bot leaving the board asks or would act on (a join's host), before anything is lapsed: an
   * overdue one must not pass for it or by its hand.
   */
  cancelLeaver(name: string): void {
    for (const vote of [...this.open.values()]) {
      if (sameOwner(vote.asker, name) || sameOwner(actingBot(vote), name)) this.close(vote, "cancelled", this.board.now());
    }
  }

  /** Closes each vote past its deadline, by the answers it has, and drops what is kept longer than `offersForgetMinutes`. */
  lapse(now: number): void {
    for (const vote of [...this.open.values()]) {
      const current = this.open.get(vote.id);
      if (current !== undefined && now > current.deadline) this.settle(current, now, true);
    }
    for (const kept of [this.refusals, this.turnedDown]) {
      for (const [refused, { at }] of kept) {
        if (!this.stillKept(at, now)) kept.delete(refused);
      }
    }
    for (const [door, hold] of this.holds) {
      if (!this.stillKept(hold.at, now)) this.holds.delete(door);
    }
  }

  /** Whether this offer waits for a join vote: one between its proposer (the asker) and partner (the host), open or closing. */
  holdsOffer(offer: VillageOffer): boolean {
    return [...this.open.values(), ...this.closing].some((vote) =>
      vote.kind === "join" && vote.host !== null && sameOwner(vote.asker, offer.proposer) && sameOwner(vote.host, offer.partner));
  }

  /** The members a vote counts: `members` as listed (the candidate left out by `except`), each newcomer agreed with one of them once more. */
  voteSize(members: readonly string[], except?: string): number {
    const exceptKey = except === undefined ? null : key(except);
    const listed = members.filter((name) => key(name) !== exceptKey);
    let size = listed.length;
    for (const [newcomer, agreedWith] of this.agreed) {
      if (newcomer === exceptKey || members.some((name) => key(name) === newcomer)) continue;
      if (listed.some((name) => agreedWith.has(key(name)))) size += 1;
    }
    return size;
  }

  /** A newcomer agreed with a member (not yet signed). A second agreement with the same member changes nothing. */
  agreeNewcomer(newcomer: string, member: string): void {
    const agreedWith = this.agreed.get(key(newcomer)) ?? new Set<string>();
    agreedWith.add(key(member));
    this.agreed.set(key(newcomer), agreedWith);
  }

  /** The newcomer signed, or its agreement ended: it is no longer counted in `voteSize`. */
  forgetNewcomer(newcomer: string): void {
    this.agreed.delete(key(newcomer));
  }

  /**
   * Whether `candidate` was refused lately by `member` within `offersForgetMinutes`: a refused join or invitation (its host
   * or an asked member), or a refused claim of `door` (asked members only; pass the door it was claimed for).
   */
  refusedLately(candidate: string, member: string, now: number, door: Position | null = null): boolean {
    const key = refusalKey(candidate, member, door);
    return [this.refusals.get(key), this.turnedDown.get(key)].some((refused) => refused !== undefined && this.stillKept(refused.at, now));
  }

  /**
   * Whether `member` (asked, or the inviter) voted down an invitation of `candidate` lately, within `offersForgetMinutes`:
   * the candidate was told nothing of it, so while it is kept the candidate's own proposal to that member is not taken
   * either (spec S4 D4).
   */
  invitationRefused(candidate: string, member: string, now: number): boolean {
    const refused = this.turnedDown.get(refusalKey(candidate, member));
    return refused !== undefined && this.stillKept(refused.at, now);
  }

  /**
   * The vote by which `member` refused what `candidate` asked for itself (a join, or with `door` a claim), while it is
   * remembered: its numbers. An invitation voted down, which the candidate never heard of, is none of these.
   */
  refusalOf(candidate: string, member: string, now: number, door: Position | null = null): { readonly yes: number; readonly no: number } | undefined {
    const refused = this.refusals.get(refusalKey(candidate, member, door));
    return refused !== undefined && this.stillKept(refused.at, now) ? { yes: refused.yes, no: refused.no } : undefined;
  }

  /** Whether `name` holds the door by a passed claim, within `offersForgetMinutes` of the pass. */
  passedClaim(name: string, door: Position, now: number): boolean {
    const hold = this.holds.get(doorKey(door));
    return hold !== undefined && sameOwner(hold.by, name) && this.stillKept(hold.at, now);
  }

  /** Whether the door is held against `name`: a passed claim by another bot, within `offersForgetMinutes` of the pass. */
  doorHeld(door: Position, name: string, now: number): boolean {
    const hold = this.holds.get(doorKey(door));
    return hold !== undefined && !sameOwner(hold.by, name) && this.stillKept(hold.at, now);
  }

  /** Ends the hold of a door (the claim is told done). */
  endPassedClaim(door: Position): void {
    this.holds.delete(doorKey(door));
  }

  /** The open vote a new one clashes with: the asker's own is named first, whatever the order the votes were opened in. */
  private clashOf(spec: VoteSpec): Extract<OpenVote, { why: unknown }> | null {
    const own = this.askedBy(spec.asker);
    if (own !== undefined) return { open: own, why: "asker" };
    for (const open of this.open.values()) {
      if (sameOwner(open.candidate, spec.candidate)) return { open, why: "candidate" };
      if (spec.host !== null && open.host !== null && sameOwner(open.host, spec.host)) return { open, why: "host" };
      if (spec.door !== null && open.door !== null && doorKey(open.door) === doorKey(spec.door)) return { open, why: "door" };
    }
    return null;
  }

  private askedBy(asker: string): Vote | undefined {
    return [...this.open.values()].find((vote) => sameOwner(vote.asker, asker));
  }

  /** Whether something kept since `at` is still remembered: `offersForgetMinutes`, the boundary included. */
  private stillKept(at: number, now: number): boolean {
    return now - at <= this.forgetMs;
  }

  /** Closes the vote once its answers decide it; `over` is the deadline having passed (a missing answer is no answer). */
  private settle(vote: Vote, now: number, over: boolean): Vote {
    const { yes, no } = countAnswers(vote);
    const result = tally(vote.asked.length, yes, no, over);
    return result === null ? vote : this.close(vote, result, now);
  }

  /** Ends a vote: it leaves the board, what it leaves behind is kept, the asker's journal line, then the acting bot is told. */
  private close(vote: Vote, result: VoteResult, now: number): Vote {
    const closed: Vote = { ...vote, result };
    // A vote closes once: a copy closed again (from inside a `voteClosed` that reads the board) is not closed a second time.
    if (!this.open.delete(vote.id)) return closed;
    this.remember(closed, now);
    this.closing.add(closed);
    try {
      this.board.telling(closed.asker, "telling of a vote result", (peer) => peer.voteLogged?.(closed));
      // A cancelled vote has no result to act on: its asker ended it.
      if (result !== "cancelled") this.board.telling(actingBot(closed), "telling of a vote result", (peer) => peer.voteClosed?.(closed));
    } finally {
      this.closing.delete(closed);
    }
    return closed;
  }

  /**
   * What a closed vote keeps for `offersForgetMinutes`: a refused join's or invitation's candidate (by its host and asked
   * members), a refused claim's candidate for its door, a passed claim's door.
   */
  private remember(vote: Vote, now: number): void {
    if (vote.result === "refused") {
      const door = vote.kind === "claim" ? vote.door : null;
      const kept = vote.kind === "invite" ? this.turnedDown : this.refusals;
      for (const member of [...vote.asked, ...(vote.host === null ? [] : [vote.host])]) {
        kept.set(refusalKey(vote.candidate, member, door), { at: now, ...countAnswers(vote) });
      }
    }
    if (vote.result === "passed" && vote.kind === "claim" && vote.door !== null) {
      this.holds.set(doorKey(vote.door), { by: vote.asker, at: now });
    }
  }
}

/** One map key per Minecraft name: names are case-insensitive (`sameOwner`). */
function key(name: string): string {
  return name.toLowerCase();
}

function refusalKey(candidate: string, member: string, door: Position | null = null): string {
  return `${key(candidate)}\u0000${key(member)}${door === null ? "" : `\u0000${doorKey(door)}`}`;
}
