// The talk with a player about living on the village's land (spec players-in-villages D2-D5). One who asks: what a bot's
// chat call is shown of them, what its answer keeps or puts to the vote, and the result whispered to them. One a bot
// invites: the invitation, the place whispered after it, their answer and how it ends. The model reads the lines and says
// yes or no; code keeps the word and tells it.
import { sameOwner } from "../../../src/world/plots.ts";
import { withoutOrder } from "../answer-reply.ts";
import { sameDimension } from "../land/plots.ts";
import { plotPlaces } from "../land/places.ts";
import type { ChatDecision, PlayerJoinInput } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { VillageDeps } from "./controller.ts";
import type { InviteVotes } from "./invite-vote.ts";
import type { VillageKnowledge } from "./knowledge.ts";
import { houseOnLand, villageLand, villageMembers } from "./land.ts";
import type { VillageLine } from "./move-talk.ts";
import type { PlayerInvite } from "./player-invites.ts";
import { wordOf, type PlayerWord } from "./player-words.ts";
import { acceptHint, inviteRefusedText, inviteUntoldText, PLAYER_VOTE_BUSY_TEXT, playerJoinText, playerPlaceText, playerResultText, voteClashText, type PlayerPlace } from "./prompts.ts";
import type { VillagePlayers } from "./village-players.ts";
import type { VoteAsker } from "./vote-asker.ts";
import { countAnswers, type OpenVote, type Vote } from "./vote.ts";

/** The journal line of each word kept of a player. */
const WORD_EVENTS = { yes: "player_yes", no: "player_no", declined: "player_no", unanswered: "player_lapsed" } as const;

/** What the talk with a player reads of its controller, and does through it. */
export interface PlayerTalkOwner {
  readonly deps: VillageDeps;
  readonly knows: VillageKnowledge;
  readonly asker: VoteAsker;
  readonly invites: Pick<InviteVotes, "putToVote">;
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

  /**
   * What a chat call of `speaker` is shown: the answer to this bot's invitation of them while it is open; else nothing for
   * an agent, for a member, or while this bot can take nobody in.
   */
  chatInput(speaker: string, snapshot: BotSnapshot): PlayerJoinInput | undefined {
    this.owner.saw(snapshot);
    this.endInvitation();
    const { knows } = this.owner;
    if (!this.owner.online().has(speaker.toLowerCase()) || !knows.isNoAgent(speaker) || !knows.keepsPlayers()) return undefined;
    const invite = this.invitationOf(speaker);
    if (invite !== undefined) return { kind: "answer", facts: playerJoinText("answer", speaker, this.placeFor(speaker), knows.facts(speaker).members), seenInviteId: invite.id };
    const kind = this.kindFor(speaker);
    if (kind === undefined) return undefined;
    const facts = playerJoinText(kind, speaker, this.placeFor(speaker), knows.facts(speaker).members);
    const hint = kind === "ask" || kind === "vote" ? acceptHint(knows.bandOf(speaker), speaker) : null;
    return { kind, facts, ...(hint !== null && { hint }) };
  }

  /**
   * The model answered `join` to a line of `speaker`, by the kind the call was `shown`: alone or in two, that is the
   * word; in a village of three or more it is this bot's vote, and `say` asks the members. A yes given without a vote is
   * followed, once the reply is out (`replied`), by the place and the sign words. Returns what is left to say to the
   * player: nothing when another bot took their line, or the village votes on someone else.
   */
  async apply(speaker: string, join: "yes" | "no", say: string, shown: PlayerJoinInput, replied: Promise<void> = Promise.resolve()): Promise<{ readonly say: string }> {
    const { log } = this.owner.deps;
    if (shown.kind === "answer") return this.answered(speaker, join, say, shown.seenInviteId, replied);
    if (shown.kind !== "ask" && shown.kind !== "vote") return { say };
    if (shown.kind === "vote" && say.trim() === "") {
      log(`village: no vote opens on ${speaker}: the reply has no words for the members`);
      return { say };
    }
    if (!this.takes(speaker, join)) return { say: "" };
    if (shown.kind === "vote") return this.putToVote(speaker, join, say);
    this.keep(speaker, join);
    if (join === "yes") void replied.then(() => this.tellPlace(speaker, false), () => undefined);
    return { say };
  }

  /**
   * This bot's line `say` invites `player` (D3): a village that votes is asked first; else the line goes to them and,
   * once it is out, the place follows.
   */
  invite(player: string, say: string): VillageLine {
    const { knows, invites, deps: { board, self, log } } = this.owner;
    if (knows.votedOut(player)) return this.unsent(inviteRefusedText(player));
    const partner = knows.offerPartner();
    if (partner === null || !sameOwner(partner, player)) {
      log(`village: ${player} cannot be invited now: the line is a plain one`);
      return { say, whisper: false };
    }
    if (board.votes.openVoteOf(self) !== undefined) return this.unsent(voteClashText("asker", player));
    if (knows.votesOnPlayer(player)) {
      const opened = invites.putToVote(player, say);
      return "no" in opened ? this.unsent(opened.no) : { say: "", whisper: false, asking: opened.asking };
    }
    const invite = this.openInvitation(player, false);
    if (invite === null) return { say, whisper: false };
    return {
      say, whisper: true,
      said: (line) => void line.then(() => this.tellPlace(player, true), () => board.playerInvites.close(invite.id)),
    };
  }

  /** The members passed the invitation of `player`: they are told `words` and the place. Why it lapses instead, or null. */
  inviteVoted(player: string, words: string): string | null {
    if (!this.owner.online().has(player.toLowerCase())) return `${player} is not in the game`;
    if (wordOf(this.owner.knows.liveWords(), player) !== undefined) return "what was said of them meanwhile stands";
    const invite = this.openInvitation(player, true);
    if (invite === null) return "an invitation is open already";
    void this.whisperInvitation(invite, words);
    return null;
  }

  /** A vote this bot asked was cancelled: its words are dropped. */
  voteCancelled(voteId: string): void {
    this.words.delete(voteId);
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

  /**
   * Ends this bot's invitation when it is over, then whispers each result not told to a player the last status listed; one
   * whose word no longer holds is dropped.
   */
  async atStatus(): Promise<void> {
    this.endInvitation();
    await Promise.all([...this.untold].map(([key, result]) => this.tell(key, result)));
  }

  private invitationOf(player: string): PlayerInvite | undefined {
    const { board, self } = this.owner.deps;
    const invite = board.playerInvites.of(player);
    return invite !== undefined && sameOwner(invite.host, self) ? invite : undefined;
  }

  private openInvitation(player: string, voted: boolean): PlayerInvite | null {
    const { board, self, journal } = this.owner.deps;
    const invite = board.playerInvites.open(self, player, voted);
    if (invite !== null) journal({ kind: "village", event: "player_invited", partner: player });
    return invite;
  }

  /** Whether an invitation of `player` cannot stand whatever its time: their word is known, or this bot moves off the land it offered. */
  private withdrawn(player: string): boolean {
    return wordOf(this.owner.knows.liveWords(), player) !== undefined || this.owner.knows.movingAway();
  }

  /**
   * Ends this bot's invitation once it can no longer wait (D3): it is {@link withdrawn}, they are a friend no more, or
   * its time is over, when a player still in the game is kept as not answering.
   */
  private endInvitation(): void {
    const { knows, deps: { board, self } } = this.owner;
    const invite = board.playerInvites.by(self);
    if (invite === undefined) return;
    const dropped = this.withdrawn(invite.player) || knows.bandOf(invite.player) !== "friend";
    if (!dropped && !board.playerInvites.over(invite)) return;
    board.playerInvites.close(invite.id);
    if (!dropped && this.owner.online().has(invite.player.toLowerCase())) this.keep(invite.player, "unanswered");
  }

  /**
   * Their answer to this bot's invitation: a yes is the village's word, or its vote when the village has come to vote
   * since; a no is kept as declined. A word known of them meanwhile stands, and nothing of the answer is kept.
   */
  private async answered(speaker: string, join: "yes" | "no", say: string, seenInviteId: string | undefined, replied: Promise<void>): Promise<{ readonly say: string }> {
    const { knows, deps: { board, log } } = this.owner;
    const invite = this.invitationOf(speaker);
    if (invite === undefined || invite.id !== seenInviteId) {
      // Its time ran out while the model read the line: a yes is still taken, as one to their asking.
      const late = invite === undefined && join === "yes" && wordOf(knows.liveWords(), speaker)?.answer === "unanswered" ? this.kindFor(speaker) : undefined;
      if (late === "ask" || late === "vote") return this.apply(speaker, join, say, { kind: late, facts: "" }, replied);
      log(`village: the invitation of ${speaker} is over: their ${join} is not read`);
      return { say };
    }
    if (this.withdrawn(speaker)) {
      board.playerInvites.close(invite.id);
      return { say };
    }
    const toVote = join === "yes" && !invite.voted && knows.votesOnPlayer(speaker);
    if (toVote && say.trim() === "") {
      log(`village: no vote opens on ${speaker}: the reply has no words for the members`);
      return { say };
    }
    if (!this.takes(speaker, join)) return { say: "" };
    if (toVote) return this.putToVote(speaker, "yes", say);
    board.playerInvites.close(invite.id);
    this.keep(speaker, join === "yes" ? "yes" : "declined");
    return { say };
  }

  /** Whether this bot answers `speaker`'s line: one bot of the brain does (D4). */
  private takes(speaker: string, join: "yes" | "no"): boolean {
    const { board, self, log } = this.owner.deps;
    if (board.takePlayerAnswer(speaker, self)) return true;
    log(`village: another bot answers ${speaker}'s line: the ${join} and its words are dropped`);
    return false;
  }

  /** Whispers the line that invited them, once the members passed it, then the place. */
  private async whisperInvitation(invite: PlayerInvite, words: string): Promise<void> {
    if (await this.owner.asker.whisper(words, invite.player)) return this.tellPlace(invite.player, true);
    this.dropUntold(invite);
  }

  /** A player who cannot be whispered has no invitation. */
  private dropUntold(invite: PlayerInvite): void {
    const { board, memory, journal } = this.owner.deps;
    board.playerInvites.close(invite.id);
    memory.rememberOwnOutcome(inviteUntoldText(invite.player));
    journal({ kind: "village", event: "player_lapsed", partner: invite.player, detail: "the invitation could not be whispered" });
  }

  /**
   * Whispers where to build and how to sign; the time to answer an open invitation counts from here. A server that
   * refuses the whisper refused the line before it too: the send of a chat line does not say so.
   */
  private async tellPlace(player: string, invited: boolean): Promise<void> {
    const invite = this.invitationOf(player);
    if (invite !== undefined) this.owner.deps.board.playerInvites.restart(invite.id);
    const told = await this.owner.asker.whisper(playerPlaceText(player, this.placeFor(player), invited), player);
    if (!told && invite !== undefined) this.dropUntold(invite);
  }

  private unsent(why: string): VillageLine {
    this.owner.deps.memory.rememberOwnOutcome(why);
    return { say: "", whisper: false };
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
    return knows.votesOnPlayer(speaker) ? "vote" : "ask";
  }

  /** `player`'s house when one of theirs is on the land already, else the spot nearest this bot's home where one would touch it. */
  placeFor(player: string): PlayerPlace {
    const { memory, self } = this.owner.deps;
    const home = memory.home;
    if (home === null) return null;
    if (houseOnLand(memory.areas, player, self, home)) return "held";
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
    const invite = this.invitationOf(speaker); // their yes to it is what the members vote on
    if (invite !== undefined) board.playerInvites.close(invite.id);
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

  /** Keeps a word of `player`, journals it, and tells the members through the note's own path. */
  private keep(player: string, answer: PlayerWord["answer"]): void {
    const { knows, record, deps: { journal } } = this.owner;
    record.keepWords([{ name: player, answer, at: new Date(knows.wall()).toISOString() }]);
    journal({ kind: "village", event: WORD_EVENTS[answer], partner: player });
  }
}
