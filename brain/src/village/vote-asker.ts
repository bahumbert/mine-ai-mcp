// The asker's side of a village vote (collaboration S4, spec D2-D4, D9), the same for a join (join-vote.ts), an
// invitation (invite-vote.ts) and a claim: the journal lines of its own vote, the whisper to each voter and the own
// answer. The count, the deadline and what a closed vote keeps are the board's (vote-board.ts).
import { MAX_WHISPER_LENGTH } from "../../../src/actions/send-message/contract.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import { toChatLines } from "../body.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { VillageDeps } from "./controller.ts";
import type { VillageFacts } from "./offer.ts";
import { countAnswers, type Vote } from "./vote.ts";

/** What the votes of one bot read of its controller, and do through it. */
export interface VoteAskerOwner {
  readonly deps: VillageDeps;
  /** The players the last status listed (lower case). */
  online(): ReadonlySet<string>;
  /** Tells these bots this bot's card, as a line said to them does. */
  told(names: readonly string[]): void;
}

/** What a proposal under a vote gave: the reason no vote was opened, or the whispering of its voters. */
export type ProposedToVote = { readonly no: string } | { readonly asking: Promise<void> };

export class VoteAsker {
  constructor(private readonly owner: VoteAskerOwner) {}

  /**
   * Journals the opened vote of this asker, then whispers `words` to each voter in the game but the host, which gets them
   * with the proposal (an invitation's host is the asker itself). The vote's clock starts at the end, over those whose
   * whisper was not refused; never rejects. Without words nobody is whispered.
   */
  async ask(vote: Vote, words: string | undefined): Promise<void> {
    const { board, self, journal } = this.owner.deps;
    const isHost = (name: string) => vote.host !== null && sameOwner(name, vote.host);
    const voters = vote.asked.filter((name) => isHost(name) || this.owner.online().has(name.toLowerCase()));
    journal({ kind: "village", event: "vote_opened", id: vote.id, voteKind: vote.kind, candidate: vote.candidate, voters, size: vote.size });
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
  }

  /** This bot's answer as one vote among the others (spec S4 D2); a late or repeated one is dropped and logged. */
  cast(vote: Vote, yes: boolean): void {
    const { board, self, log } = this.owner.deps;
    const cast = board.votes.answerVote(vote.id, self, yes, this.now());
    if (cast !== "taken") log(`village: the ${yes ? "yes" : "no"} on ${vote.candidate} is not counted: ${cast === "closed" ? "the vote is over" : "already answered"}`);
  }

  /** `name`'s own facts about a move with this bot, while both are in the game; null otherwise. */
  factsInGame(name: string): VillageFacts | null {
    const { board, self } = this.owner.deps;
    // A bot's own list of players holds the others only: each side is asked whether it sees the other in the game.
    const together = this.owner.online().has(name.toLowerCase()) && board.sees(name, self);
    return together ? board.factsOf(name, self) : null;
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

  private now(): number {
    return (this.owner.deps.now ?? monotonicNow)();
  }
}
