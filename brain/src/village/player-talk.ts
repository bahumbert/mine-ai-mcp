// A player who asks to live on the village's land (spec players-in-villages D2, D4): what a bot's chat call is shown of
// them, what its answer keeps or puts to the vote, and the result whispered to them. The model reads the line and says
// yes or no; code keeps the word and tells it.
import { sameOwner } from "../../../src/world/plots.ts";
import { withoutOrder } from "../answer-reply.ts";
import { sameDimension } from "../land/plots.ts";
import { plotPlaces } from "../land/places.ts";
import type { ChatDecision, PlayerJoinInput } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { VillageDeps } from "./controller.ts";
import type { VillageKnowledge } from "./knowledge.ts";
import { villageLand, villageMembers } from "./land.ts";
import { wordOf } from "./player-words.ts";
import { acceptHint, PLAYER_VOTE_BUSY_TEXT, playerJoinText, playerResultText, type PlayerPlace } from "./prompts.ts";
import type { VillagePlayers } from "./village-players.ts";
import type { VoteAsker } from "./vote-asker.ts";
import { countAnswers, needsVote, type OpenVote, type Vote } from "./vote.ts";

/** What the talk with a player reads of its controller, and does through it. */
export interface PlayerTalkOwner {
  readonly deps: VillageDeps;
  readonly knows: VillageKnowledge;
  readonly asker: VoteAsker;
  readonly record: Pick<VillagePlayers, "keepWords">;
  /** The players the last status listed (lower case). */
  online(): ReadonlySet<string>;
  saw(snapshot: BotSnapshot): void;
}

/** A vote's result the player has not been told yet. */
interface Untold {
  readonly player: string;
  readonly answer: "yes" | "no";
  readonly counts: ReturnType<typeof countAnswers>;
}

/**
 * A reply that answers a player's asking is that answer and its words: it takes on no order, stop, trade, errand or
 * village move (D4). Any other reply is returned as it is.
 */
export function joinOnly(decision: ChatDecision, speaker: string, log: (line: string) => void): ChatDecision {
  if (decision.join === undefined) return decision;
  const { village, ...rest } = decision;
  const order = decision.route === "act" || decision.route === "later" || decision.route === "stop";
  const answer = withoutOrder(rest, order);
  if (answer === null && village === undefined) return decision;
  log(`the line answers ${speaker}'s asking to live here (${decision.join}): no order, trade or move is taken from it${decision.request === "" ? "" : ` (${JSON.stringify(decision.request)})`}`);
  return answer ?? rest;
}

export class PlayerTalk {
  /** The words of each open vote on a player, by its id: the voters are whispered them. */
  private readonly words = new Map<string, string>();
  /** The results not told yet, by the player's name (lower case). A restart drops them: asking again reads the word. */
  private readonly untold = new Map<string, Untold>();
  /** The players a result is being whispered to now. */
  private readonly telling = new Set<string>();

  constructor(private readonly owner: PlayerTalkOwner) {}

  /** What a chat call of `speaker` is shown: nothing for an agent, for a member, or while this bot can take nobody in. */
  chatInput(speaker: string, snapshot: BotSnapshot): PlayerJoinInput | undefined {
    this.owner.saw(snapshot);
    const { knows } = this.owner;
    if (!this.owner.online().has(speaker.toLowerCase()) || !knows.isNoAgent(speaker) || !knows.keepsPlayers()) return undefined;
    const kind = this.kindFor(speaker);
    if (kind === undefined) return undefined;
    const facts = playerJoinText(kind, speaker, this.placeFor(speaker), knows.facts(speaker).members);
    const hint = kind === "ask" || kind === "vote" ? acceptHint(knows.bandOf(speaker), speaker) : null;
    return { kind, facts, ...(hint !== null && { hint }) };
  }

  /**
   * The model answered `join` to a line of `speaker`, by the kind the call was `shown`: alone or in two, that is the
   * word; in a village of three or more it is this bot's vote, and `say` asks the members. Returns what is left to say to
   * the player: nothing when another bot took their line, or the village votes on someone else.
   */
  async apply(speaker: string, join: "yes" | "no", say: string, shown: PlayerJoinInput): Promise<{ readonly say: string }> {
    const { board, self, log } = this.owner.deps;
    if (shown.kind !== "ask" && shown.kind !== "vote") return { say };
    if (shown.kind === "vote" && say.trim() === "") {
      log(`village: no vote opens on ${speaker}: the reply has no words for the members`);
      return { say };
    }
    if (!board.takePlayerAnswer(speaker, self)) {
      log(`village: another bot answers ${speaker}'s line: the ${join} and its words are dropped`);
      return { say: "" };
    }
    if (shown.kind === "vote") return this.putToVote(speaker, join, say);
    this.keep(speaker, join);
    return { say };
  }

  /** The words of the vote on a player under `voteId`; undefined when that vote is none of these. */
  wordsOf(voteId: string): string | undefined {
    return this.words.get(voteId);
  }

  /** The vote this bot asked on a player is closed: its word is kept, and the player is told. */
  voteClosed(vote: Vote): void {
    this.words.delete(vote.id);
    if (vote.result !== "passed" && vote.result !== "refused") return this.owner.deps.log(`village: the vote on ${vote.candidate} ended ${vote.result}: nothing is kept or told`);
    const answer = vote.result === "passed" ? "yes" : "no";
    this.keep(vote.candidate, answer);
    this.untold.set(vote.candidate.toLowerCase(), { player: vote.candidate, answer, counts: countAnswers(vote) });
    void this.atStatus();
  }

  /** Whispers each result not told to a player the last status listed; one whose word no longer holds is dropped. */
  async atStatus(): Promise<void> {
    await Promise.all([...this.untold].map(([key, result]) => this.tell(key, result)));
  }

  private async tell(key: string, result: Untold): Promise<void> {
    const { knows, asker } = this.owner;
    if (wordOf(knows.liveWords(), result.player)?.answer !== result.answer) {
      this.untold.delete(key);
      return;
    }
    if (!this.owner.online().has(key) || this.telling.has(key)) return;
    this.telling.add(key);
    try {
      const text = playerResultText(result.player, result.answer === "yes", result.counts, this.placeFor(result.player));
      // A newer result of the same player, kept while this one was being told, is left to be told.
      if (await asker.whisper(text, result.player) && this.untold.get(key) === result) this.untold.delete(key);
    } finally {
      this.telling.delete(key);
    }
  }

  private kindFor(speaker: string): "ask" | "vote" | "agreed" | "refused" | "deciding" | undefined {
    const { knows, deps: { board, memory, self } } = this.owner;
    const vote = board.votes.openVoteOf(self);
    if (vote !== undefined && (vote.kind === "ask" || vote.kind === "invite") && sameOwner(vote.candidate, speaker)) return "deciding";
    const answer = wordOf(knows.liveWords(), speaker)?.answer;
    if (answer === "no") return "refused";
    if (villageMembers(memory.areas, self).some((member) => sameOwner(member, speaker))) return undefined;
    if (answer === "yes") return "agreed";
    const mine = knows.facts(speaker);
    if (!mine.signedHome || mine.pending) return undefined;
    return needsVote(mine.members) ? "vote" : "ask";
  }

  /** `speaker`'s house when a village row of theirs is held already, else the spot nearest this bot's home where one would touch its land. */
  private placeFor(speaker: string): PlayerPlace {
    const { memory, self } = this.owner.deps;
    if (memory.areas.some((area) => area.village === true && sameOwner(area.owner, speaker))) return "held";
    const home = memory.home;
    if (home === null) return null;
    const { dimension, door } = home;
    const areas = memory.areas.filter((area) => sameDimension(area, dimension));
    const distance = (spot: { readonly x: number; readonly z: number }) => Math.hypot(spot.x - door.x, spot.z - door.z);
    const [nearest] = plotPlaces("home", villageLand(memory.areas, self, dimension, door), areas, door, self)
      .flatMap((place) => place.spots).sort((a, b) => distance(a) - distance(b));
    return nearest === undefined ? null : { x: nearest.x, z: nearest.z };
  }

  private async putToVote(speaker: string, join: "yes" | "no", say: string): Promise<{ readonly say: string }> {
    const { asker, deps: { board, self, now = monotonicNow } } = this.owner;
    const opened = board.votes.openVote({ kind: "ask", asker: self, candidate: speaker, host: self, door: null }, now());
    if (!("vote" in opened)) return this.refuseClash(speaker, opened);
    this.words.set(opened.vote.id, say);
    const asking = board.askVoters(opened.vote); // journals the opening before anything can close the vote
    asker.cast(opened.vote, join === "yes");
    await asking;
    return { say };
  }

  /** No vote opened: a player who waits behind another newcomer is told to ask again; one already voted on hears nothing more. */
  private async refuseClash(speaker: string, opened: Exclude<OpenVote, { vote: Vote }>): Promise<{ readonly say: string }> {
    if ("open" in opened && !sameOwner(opened.open.candidate, speaker)) await this.owner.asker.whisper(PLAYER_VOTE_BUSY_TEXT, speaker);
    else this.owner.deps.log(`village: no vote opens on ${speaker}: ${"open" in opened ? "one on them is open" : "no member can be asked"}`);
    return { say: "" };
  }

  /** Keeps the village's word on `player`, journals it, and tells the members through the note's own path. */
  private keep(player: string, answer: "yes" | "no"): void {
    const { knows, record, deps: { journal } } = this.owner;
    record.keepWords([{ name: player, answer, at: new Date(knows.wall()).toISOString() }]);
    journal({ kind: "village", event: answer === "yes" ? "player_yes" : "player_no", partner: player });
  }
}
