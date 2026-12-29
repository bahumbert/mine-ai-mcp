// The village board (collaboration S1 and S2b, spec D4): the open moves between bots of this process, the land cards each
// bot told the others, and the lapse of a move nobody answers. One board per brain process, beside the trade board; a
// restart loses its open moves, its needs and its cards (the village rows and notes stay, spec D4 "restart"). The wall
// columns a bot claims (`claimColumns`) and the warehouse job are in memory too: a restart frees them.
// The needs posted for items of an activity are kept by `need-board.ts`, the village's votes by its `votes` member
// (`vote-board.ts`): this board gives both its bots' peers and lapses them.
import type { Activity } from "../activities.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { Place } from "../relations/partner-chest.ts";
import type { Spot } from "../give-result.ts";
import type { ItemCount, Position } from "../runtime-client.ts";
import type { LandCard } from "./card.ts";
import { CareBook } from "./care.ts";
import { NeedBoard, type NeedPeer } from "./need-board.ts";
import type { Need, NeedDraft, NeedEnd } from "./need.ts";
import type { VillageFacts, VillageOffer } from "./offer.ts";
import { PlayerInvites } from "./player-invites.ts";
import type { AwaitedReceipts } from "./receipts.ts";
import type { NeedJournalEvent } from "./notes.ts";
import type { Column } from "./wall-line.ts";
import type { Vote } from "./vote.ts";
import { VoteBook } from "./vote-board.ts";
import { claimWallColumns, heldWallColumns, releaseWallColumns, type WallClaims } from "./wall-claims.ts";
import { WarehouseJobs } from "./warehouse-jobs.ts";

/** A wall column held by a bot, in one dimension (`claimColumns`). */
export interface ColumnClaim extends Column {
  readonly by: string;
}

export type VillageOutcome = "accepted" | "refused" | "cancelled" | "lapsed";
export type Proposed = "posted" | "answer_theirs" | "not_best_friend";

/** A bot's handle on the board. Each call is its own fact, never read from another bot's record. What its needs read and tell it is `NeedPeer`. */
export interface VillagePeer extends NeedPeer {
  /** Its best-liked friend at the friend band (its own score), null when there is none. */
  bestFriend?(): string | null;
  /** The move ended: accepted, refused, cancelled or lapsed. */
  offerClosed?(offer: VillageOffer, outcome: VillageOutcome): void;
  /** The other side of an agreed move ended it (the offer is gone from the board by then). */
  moveEnded?(by: string): void;
  /** Where the bot stands now, with its dimension when it knows it (null when it does not say). */
  position?(): MemberPosition | null;
  /** The members its land holds, the bot itself included: a vote's voters are read from its owner's (`openVote`). */
  members?(): string[];
  /** Its own facts about a move with `partner`, told as `bestFriend` is. */
  factsFor?(partner: string): VillageFacts;
  /** A vote this bot asks was opened: it journals it and whispers the voters. Resolves once they are whispered; never rejects. */
  voteOpened?(vote: Vote): Promise<void>;
  /** Whether it still holds its agreement to move beside `host`. */
  movesTo?(host: string): boolean;
  /** Whether it stopped waiting for `partner`, gone for good, and has agreed no move with it since. */
  gaveUpOn?(partner: string): boolean;
  /** One answer to a vote this bot asked. */
  voteAnswered?(vote: Vote, by: string, yes: boolean): void;
  /** The vote is closed: the asker's journal line. */
  voteLogged?(vote: Vote): void;
  /** The vote is closed: the one bot that acts on its result is told, once (`actingBot`). */
  voteClosed?(vote: Vote): void;
  /** A bot joined the board: a peer whose own start is over tells it its card. */
  greet?(newcomer: string): void;
  /** `storer` told this bot what it put in the warehouse (collaboration S3 D9). */
  storedBy?(storer: string, items: readonly ItemCount[]): void;
  /** A care of `carer`'s reached this bot's bag: told once a care (S3 D9). */
  caredFor?(carer: string, item: string): void;
}

export type { AwaitedReceipts };

/** A member's position on the board: its block, and the dimension it is in when it says. */
export type MemberPosition = Position & { dimension?: string };

export interface VillageBoardOptions {
  /** A move unanswered for longer than this lapses (relation settings `startMinutes`). */
  readonly startMinutes: number;
  /** How long a refused candidate stays refused, and a passed claim holds its door (relation settings `offersForgetMinutes`). */
  readonly offersForgetMinutes: number;
  /** How long a care hold on a member's family stands (relation settings `payBackMinutes`; the engine's 10 when absent). */
  readonly payBackMinutes?: number;
  /** Monotonic clock (`monotonicNow()` by default): durations only, never wall time. */
  readonly now?: () => number;
  /** Wall clock (`Date.now`): read once, so the vote ids of a brain started later are others. */
  readonly wallNow?: () => number;
  readonly log: (line: string) => void;
  /** Writes a need's journal line (kind `village`); none by default. */
  readonly journal?: (event: NeedJournalEvent) => void;
}

const MINUTE_MS = 60_000;

export class VillageBoard {
  private readonly peers = new Map<string, VillagePeer>();
  private readonly offers = new Map<string, VillageOffer>();
  private readonly cards = new Map<string, LandCard>();
  private readonly needs: NeedBoard;
  /** The wall columns a bot is building on, keyed by dimension and column (`claimColumns`). */
  private readonly claims: WallClaims = new Map();
  private readonly warehouseJobs = new WarehouseJobs((name) => this.membersOf(name));
  /** The bot that answers each player who asks to live in a village (lower case), and since when (`takePlayerAnswer`). */
  private readonly playerAnswers = new Map<string, { readonly by: string; readonly at: number }>();
  /** The village's votes (`vote-board.ts`): open them, answer them, and read what a closed one keeps. */
  readonly votes: VoteBook;
  /** The open invitations of players (`player-invites.ts`). */
  readonly playerInvites: PlayerInvites;
  /** The care offers of the village: holds on a member's family, and the offers a carer was given lately (`care.ts`). */
  readonly care: CareBook;
  private readonly startMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(options: VillageBoardOptions) {
    this.startMs = options.startMinutes * MINUTE_MS;
    this.now = options.now ?? monotonicNow;
    this.log = options.log;
    this.needs = new NeedBoard({
      peerOf: (name) => this.peers.get(key(name)),
      telling: (name, what, action) => this.telling(name, what, action),
      lapse: (now) => this.lapse(now),
      now: this.now,
      journal: options.journal ?? (() => {}),
    });
    this.playerInvites = new PlayerInvites(this.startMs, this.now);
    this.care = new CareBook({
      payBackMs: (options.payBackMinutes ?? 10) * MINUTE_MS, forgetMs: options.offersForgetMinutes * MINUTE_MS, now: this.now,
      counted: (member, carer, item) => this.telling(member, `counting ${carer}'s care`, (peer) => peer.caredFor?.(carer, item)),
    });
    this.votes = new VoteBook({
      startMs: this.startMs,
      forgetMs: options.offersForgetMinutes * MINUTE_MS,
      startedAt: (options.wallNow ?? Date.now)(),
      board: {
        peerOf: (name) => this.peers.get(key(name)),
        telling: (name, what, action) => this.telling(name, what, action),
        lapse: (now) => this.lapse(now),
        now: this.now,
      },
    });
  }

  /** A bot of this process joins the board with its peer handle, and each other bot of the board greets it. */
  join(name: string, peer: VillagePeer): void {
    this.peers.set(key(name), peer);
    for (const other of [...this.peers.keys()]) {
      if (other !== key(name)) this.telling(other, `telling of the newcomer ${name}`, (present) => present.greet?.(name));
    }
  }

  /** Whether the bot is on this board (in this process, joined). */
  isLocal(name: string): boolean {
    return this.peers.has(key(name));
  }

  /** The board's monotonic clock, which its bounds run on. */
  time(): number {
    return this.now();
  }

  /** The facts a bot tells about a move with `partner`, or null when it is not on the board or tells none. */
  factsOf(name: string, partner: string): VillageFacts | null {
    return this.peers.get(key(name))?.factsFor?.(partner) ?? null;
  }

  /** The members a bot's land holds, itself included, as it tells them; none when it is not on the board. */
  membersOf(name: string): string[] {
    return this.peers.get(key(name))?.members?.() ?? [];
  }

  /** Has the vote's asker journal it and whisper its voters; resolves once that is done. */
  askVoters(vote: Vote): Promise<void> {
    return this.peers.get(key(vote.asker))?.voteOpened?.(vote) ?? Promise.resolve();
  }

  /** Whether `viewer`'s latest status lists `name`; false when the viewer is not on the board. */
  sees(viewer: string, name: string): boolean {
    return this.peers.get(key(viewer))?.sees?.(name) ?? false;
  }

  /** Whether `mover` still holds its agreement to move beside `host`; false when it is not on the board. */
  movesTo(mover: string, host: string): boolean {
    return this.peers.get(key(mover))?.movesTo?.(host) ?? false;
  }

  /** Whether `by` stopped waiting for `partner` (gone for good); false when `by` is not on the board. */
  gaveUp(by: string, partner: string): boolean { return this.peers.get(key(by))?.gaveUpOn?.(partner) ?? false; }

  /** Marks an open move as passed by the vote `voteId`: the move as it now stands, or null when it is gone. */
  passOffer(id: string, voteId: string): VillageOffer | null {
    const offer = this.offers.get(id);
    if (offer === undefined) return null;
    const passed: VillageOffer = { ...offer, voteId };
    this.offers.set(id, passed);
    return passed;
  }

  /** The open move between two bots, in either order, or null. */
  offerBetween(a: string, b: string): VillageOffer | null {
    this.lapse();
    for (const offer of this.offers.values()) {
      if ((same(offer.proposer, a) && same(offer.partner, b)) || (same(offer.proposer, b) && same(offer.partner, a))) return offer;
    }
    return null;
  }

  /**
   * Posts a move. A second move between the same two bots, either way, is answered, not posted. When the partner is the
   * mover, the partner's own best friend must be the proposer: its fact is asked of its peer before anything is posted.
   */
  propose(offer: VillageOffer): Proposed {
    if (this.offerBetween(offer.proposer, offer.partner) !== null) return "answer_theirs";
    if (offer.mover === "partner") {
      const best = this.peers.get(key(offer.partner))?.bestFriend?.() ?? null;
      if (best === null || !same(best, offer.proposer)) return "not_best_friend";
    }
    this.offers.set(offer.id, offer);
    return "posted";
  }

  /** The partner accepts: the move is removed and both bots are told. Null when there is no such open move. */
  accept(id: string, by: string): VillageOffer | null {
    this.lapse();
    const offer = this.offers.get(id);
    if (offer === undefined || !same(offer.partner, by)) return null;
    this.offers.delete(id);
    this.notify([offer.proposer, offer.partner], offer, "accepted");
    return offer;
  }

  /** One side ends the move (refused, cancelled, or lapsed): the move is removed and the other bot is told. */
  end(id: string, by: string, why: Exclude<VillageOutcome, "accepted">): void {
    this.lapse();
    const offer = this.offers.get(id);
    if (offer === undefined) return;
    if (!same(offer.proposer, by) && !same(offer.partner, by)) return;
    this.offers.delete(id);
    this.notify([same(offer.proposer, by) ? offer.partner : offer.proposer], offer, why);
  }

  /** `by` ends an agreed move with `partner`, which is told when it is on this board. */
  endMove(by: string, partner: string): void {
    try {
      this.peers.get(key(partner))?.moveEnded?.(by);
    } catch (error) {
      this.log(`village: telling ${partner} that ${by} ended the move failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * A bot leaves: each open move it is in ends (the other bot is told, as `end` does), the vote it asks is cancelled, each
   * need it posted or takes ends at once, lapsed (spec D4: "taker or poster leaves the game: over at once"; the leaver is
   * not told, its journal still gets the line), the board forgets its peer, and the wall columns it claimed are freed
   * (`releaseColumns`).
   */
  leave(name: string): void {
    this.votes.cancelLeaver(name); // first: ending an offer lapses the board, and a vote with no offer has no other side
    for (const offer of [...this.offers.values()]) {
      if (same(offer.proposer, name) || same(offer.partner, name)) this.end(offer.id, name, "cancelled");
    }
    this.needs.leave(name);
    this.releaseColumns(name);
    this.endWarehouseJob(name);
    for (const [player, { by }] of this.playerAnswers) if (same(by, name)) this.playerAnswers.delete(player);
    this.playerInvites.leave(name);
    this.peers.delete(key(name));
    this.lapse();
  }

  /**
   * Holds the columns of a wall for `by` in `dimension`. Refused, with the holder's name, when a column is held by another
   * bot; a refused claim holds none of its columns. A bot's repeat claim of its own columns is ok.
   */
  claimColumns(dimension: string, columns: readonly Column[], by: string): { ok: true } | { holder: string } {
    return claimWallColumns(this.claims, dimension, columns, by);
  }

  /** Frees every column `by` holds; the columns of other bots stay held. */
  releaseColumns(by: string): void {
    releaseWallColumns(this.claims, by);
  }

  /**
   * Takes `player`'s asking to live in a village for `by`: one bot of the brain answers it. False when another bot took it
   * within `startMinutes`, so its own answer and words are dropped (players-in-villages D4).
   */
  takePlayerAnswer(player: string, by: string): boolean {
    const now = this.now();
    const taken = this.playerAnswers.get(key(player));
    if (taken !== undefined && !same(taken.by, by) && now - taken.at <= this.startMs) return false;
    this.playerAnswers.set(key(player), { by, at: now });
    return true;
  }

  /** Takes the warehouse job of `by`'s village (`warehouse-jobs.ts`). False while another of it holds it. */
  takeWarehouseJob(by: string): boolean { return this.warehouseJobs.take(by); }

  /** Ends the warehouse job `by` holds; another holder keeps its own. */
  endWarehouseJob(by: string): void { this.warehouseJobs.end(by); }

  /** The bot that holds the warehouse job of `asker`'s village, or null. */
  warehouseJobOf(asker: string): string | null { return this.warehouseJobs.of(asker); }

  /** The columns held in `dimension`, each with its holder. */
  heldColumns(dimension: string): ColumnClaim[] {
    return heldWallColumns(this.claims, dimension);
  }

  /** The owner's card, told to the reader: it is kept for that reader only. A store it tells is handed on at once, as the next card drops it. */
  tell(from: string, to: string, card: LandCard): void {
    this.cards.set(cardKey(to, from), card);
    const { stored } = card;
    if (stored !== undefined && stored.length > 0) this.telling(to, `telling of ${from}'s store`, (peer) => peer.storedBy?.(from, stored));
  }

  /** The card the owner told the reader, or null when none was told. */
  cardOf(reader: string, owner: string): LandCard | null {
    return this.cards.get(cardKey(reader, owner)) ?? null;
  }

  /**
   * Ends what its clock ends at `now`: each move unanswered for longer than `startMinutes` (both bots are told), and each
   * need past its bound, or whose poster or taker is no longer on the board (its peers are told). The relations poll of
   * each character calls it, so a need ends with no step and no chat (spec D4 "Who reads the board").
   */
  lapse(now: number = this.now()): void {
    this.votes.lapse(now);
    for (const offer of [...this.offers.values()]) {
      if (!this.offers.has(offer.id) || now - offer.postedAt <= this.startMs || this.votes.holdsOffer(offer)) continue;
      this.offers.delete(offer.id);
      this.notify([offer.proposer, offer.partner], offer, "lapsed");
    }
    this.needs.lapse(now);
  }

  // The needs (`need-board.ts`, which says what each of these does).
  needOf(id: string): Need | null { return this.needs.needOf(id); }

  awaitedBy(poster: string): AwaitedReceipts { return this.needs.awaitedBy(poster); }

  receive(poster: string, gains: readonly ItemCount[], watched: ReadonlySet<string>, near: ReadonlySet<string>, owed?: (taker: string, item: string) => boolean): ItemCount[] {
    return this.needs.receive(poster, gains, watched, near, owed);
  }

  postNeed(draft: NeedDraft): boolean { return this.needs.postNeed(draft); }

  openNeed(poster: string, activity: Activity): Need | null { return this.needs.openNeed(poster, activity); }

  needFor(reader: string, poster: string): Need | null { return this.needs.needFor(reader, poster); }

  whispered(id: string, to: readonly string[]): void { this.needs.whispered(id, to); }

  takeNeed(id: string, by: string): boolean { return this.needs.takeNeed(id, by); }

  declineNeed(id: string, by: string): void { this.needs.declineNeed(id, by); }

  leftNeed(asked: Need, item: string, due: number, toss?: Parameters<NeedBoard["leftNeed"]>[3]): void { this.needs.leftNeed(asked, item, due, toss); }

  storedNeed(asked: Need, at: Spot, item: string, count: number): void { this.needs.storedNeed(asked, at, item, count); }

  unsureNeed(asked: Need, at: Spot, item: string, count: number): void { this.needs.unsureNeed(asked, at, item, count); }

  errandEnded(id: string): void { this.needs.errandEnded(id); }

  chestOf(owner: string, from: Place): Promise<Position | null> { return this.needs.chestOf(owner, from); }

  progressNeed(id: string, carried: number, holding: boolean, handing?: string): void { this.needs.progressNeed(id, carried, holding, handing); }

  givenNeed(id: string, side: "taker" | "poster", item: string, count: number): "open" | "done" { return this.needs.givenNeed(id, side, item, count); }

  endNeed(id: string, why: NeedEnd): void { this.needs.endNeed(id, why); }

  postedBy(name: string): boolean { return this.needs.postedBy(name); }

  heldBy(name: string): number { return this.needs.heldBy(name); }

  endedLately(poster: string, activity: Activity, withinMs: number): boolean { return this.needs.endedLately(poster, activity, withinMs); }

  /** The position a member gave the board, with its dimension, or null when it is not on the board or does not say. */
  positionOf(name: string): MemberPosition | null {
    return this.peers.get(key(name))?.position?.() ?? null;
  }

  /** Runs one peer's call; a call that throws is logged, never left to end the board's work. */
  private telling(name: string, what: string, action: (peer: VillagePeer) => void): void {
    const peer = this.peers.get(key(name));
    if (peer === undefined) return;
    try {
      action(peer);
    } catch (error) {
      this.log(`village: ${what} for ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private notify(names: readonly string[], offer: VillageOffer, outcome: VillageOutcome): void {
    for (const name of names) {
      this.telling(name, `telling that ${offer.id} ${outcome}`, (peer) => peer.offerClosed?.(offer, outcome));
    }
  }
}

/** Minecraft names are case-insensitive, and the board matches them the way the trade board does: one key per name. */
function key(name: string): string {
  return name.toLowerCase();
}

function same(a: string, b: string): boolean {
  return key(a) === key(b);
}

function cardKey(reader: string, owner: string): string {
  return `${key(reader)}\u0000${key(owner)}`;
}
