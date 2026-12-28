// The village board (collaboration S1 and S2b, spec D4): the open moves between bots of this process, the land cards each
// bot told the others, the needs posted for items of an activity, and the lapse of a move or a need nobody answers. One
// board per brain process, beside the trade board; a restart loses its open moves, its needs and its cards (the village
// rows and notes stay, spec D4 "restart"). The wall columns a bot claims (`claimColumns`) and the warehouse job are in
// memory too: a restart frees them.
// The village's votes are its `votes` member (`vote-board.ts`): this board gives them its bots' peers and lapses them.
import type { Activity } from "../activities.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { Place } from "../relations/partner-chest.ts";
import type { Spot } from "../give-result.ts";
import type { ItemCount, Position } from "../runtime-client.ts";
import type { LandCard } from "./card.ts";
import { CareBook } from "./care.ts";
import { afterCount, askedNobody, despawned, endedUndone, givenTotal, heldCount, latestAge, maybeStored, needEnd, putInChest, raiseCount, reachStep, reportGiven, withUnsure, type Need, type NeedDraft, type NeedEnd } from "./need.ts";
import type { VillageFacts, VillageOffer } from "./offer.ts";
import { ReceiptBook, type AwaitedReceipts } from "./receipts.ts";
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

/** A bot's handle on the board. Each call is its own fact, never read from another bot's record. */
export interface VillagePeer {
  /** Its best-liked friend at the friend band (its own score), null when there is none. */
  bestFriend?(): string | null;
  /** The move ended: accepted, refused, cancelled or lapsed. */
  offerClosed?(offer: VillageOffer, outcome: VillageOutcome): void;
  /** The other side of an agreed move ended it (the offer is gone from the board by then). */
  moveEnded?(by: string): void;
  /** The need ended: its poster and its taker are told, once (not a bot that is leaving the board). */
  needEnded?(need: Need, why: NeedEnd): void;
  /** A member whose whisper was not refused is asked to take the need: told by each whisper, never after a take; no rule reads it (a listener reads `needFor`). */
  expect?(need: Need): void;
  /** One line of a need the bot posted, for its own journal (the board calls the poster's peer; a taker gets none). */
  needJournal?(event: NeedJournalEvent): void;
  /** Where the bot stands now, with its dimension when it knows it (null when it does not say). */
  position?(): MemberPosition | null;
  /** The members its land holds, the bot itself included: a vote's voters are read from its owner's (`openVote`). */
  members?(): string[];
  /** Its own facts about a move with `partner`, told as `bestFriend` is. */
  factsFor?(partner: string): VillageFacts;
  /** A vote this bot asks was opened: it journals it and whispers the voters. Resolves once they are whispered; never rejects. */
  voteOpened?(vote: Vote): Promise<void>;
  /** Whether its latest status lists `name` as in the game. */
  sees?(name: string): boolean;
  /** The world age its latest status gave, when it gave one. */
  worldAge?(): number | undefined;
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
  /** Whether this peer still asks `name` for work (spec collab-s2b-needs D3): a taken need of its ends once it does not. */
  stillPartner?(name: string): boolean;
  /** One of this bot's own chests with room near a giver at `from`, wherever this bot itself is; null when it has none. */
  chestFor?(from: Place): Promise<Position | null>;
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
  private readonly needs = new Map<string, Need>();
  /** The wall columns a bot is building on, keyed by dimension and column (`claimColumns`). */
  private readonly claims: WallClaims = new Map();
  /** The latest end of each poster's need per activity: when, and whether it counts as lately ended (`endedLately`). */
  private readonly ends = new Map<string, { at: number; lately: boolean }>();
  private readonly receipts = new ReceiptBook(this.needs, (id, item, count) => { this.givenNeed(id, "poster", item, count); });
  private readonly warehouseJobs = new WarehouseJobs((name) => this.membersOf(name));
  /** The village's votes (`vote-board.ts`): open them, answer them, and read what a closed one keeps. */
  readonly votes: VoteBook;
  /** The care offers of the village: holds on a member's family, and the offers a carer was given lately (`care.ts`). */
  readonly care: CareBook;
  private readonly startMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly journal: (event: NeedJournalEvent) => void;

  constructor(options: VillageBoardOptions) {
    this.startMs = options.startMinutes * MINUTE_MS;
    this.now = options.now ?? monotonicNow;
    this.log = options.log;
    this.journal = options.journal ?? (() => {});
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
    for (const need of [...this.needs.values()]) {
      if (same(need.poster, name) || (need.taker !== null && same(need.taker, name))) this.endNeed(need.id, "lapsed", this.now(), name);
    }
    this.receipts.forget(name);
    this.releaseColumns(name);
    this.endWarehouseJob(name);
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
    for (let need of [...this.needs.values()]) {
      const left = despawned(need, now, latestAge(need.atFeetAt?.dimension, this.peers.get(key(need.poster)), this.peers.get(key(need.taker ?? ""))));
      if (left !== need) {
        this.needs.set(need.id, left);
        if (left.givenUp) { this.endNeed(need.id, "lapsed", now); continue; }
        need = left;
      }
      const poster = this.peers.get(key(need.poster));
      const parted = !this.isLocal(need.poster) || (need.taker !== null && (!this.isLocal(need.taker) || poster?.stillPartner?.(need.taker) === false));
      const { watched, end } = needEnd(need, parted, need.taker === null ? undefined : poster?.sees?.(need.taker), now);
      if (watched !== need) this.needs.set(need.id, watched);
      if (end !== null) this.endNeed(need.id, end, now);
    }
    this.receipts.expire(now);
  }

  /** The open need of that id, or null when there is none. */
  needOf(id: string): Need | null {
    this.lapse();
    return this.needs.get(id) ?? null;
  }

  /** The poster's needs with items still to reach its bag (`ReceiptBook.awaitedBy`). */
  awaitedBy(poster: string): AwaitedReceipts {
    // No lapse here: the relations poll's `lapse` is the board's reader (spec D4), and `receive` lapses before it counts.
    return this.receipts.awaitedBy(poster);
  }

  /** What of `gains`, new in the poster's bag, belongs to its needs, reported to each and returned (`ReceiptBook.receive`). */
  receive(poster: string, gains: readonly ItemCount[], watched: ReadonlySet<string>, near: ReadonlySet<string>, owed?: (taker: string, item: string) => boolean): ItemCount[] {
    this.lapse();
    return this.receipts.receive(poster, gains, watched, near, owed);
  }

  /** Posts a need of its poster. Refused when the poster already has an open need of the same activity. Not whispered yet: its clock has not started. */
  postNeed(draft: NeedDraft): boolean {
    this.lapse();
    if (this.openNeed(draft.poster, draft.activity) !== null) return false;
    this.needs.set(draft.id, {
      ...draft, postedAt: null, taker: null, takenAt: null, startedAt: null, progressAt: null, high: 0, taken: [], received: [], holding: false, heldSince: null,
    });
    this.journalNeed("need", draft, { items: draft.items, to: draft.to });
    return true;
  }

  /** The open need of a poster for an activity, or null. */
  openNeed(poster: string, activity: Activity): Need | null {
    this.lapse();
    for (const need of this.needs.values()) {
      if (same(need.poster, poster) && need.activity === activity) return need;
    }
    return null;
  }

  /** The newest untaken need a member was asked to take by a poster, or null. The needs are kept in posting order, so the last match is the newest. */
  needFor(reader: string, poster: string): Need | null {
    this.lapse();
    let newest: Need | null = null;
    for (const need of this.needs.values()) {
      if (need.taker === null && same(need.poster, poster) && need.to.some((name) => same(name, reader))) newest = need;
    }
    return newest;
  }

  /**
   * The whispers went out: `to` are the members whose whisper was not refused (the others leave the need). The answer
   * clock starts now. With no member left, the need ends failed. Each member left is told to expect the need.
   */
  whispered(id: string, to: readonly string[]): void {
    const now = this.now();
    this.lapse(now);
    const need = this.needs.get(id);
    if (need === undefined || need.taker !== null) return;
    const kept = need.to.filter((name) => to.some((other) => same(name, other)));
    if (kept.length === 0) {
      this.endNeed(id, "failed", now);
      return;
    }
    const next: Need = { ...need, to: kept, postedAt: now };
    this.needs.set(id, next);
    for (const name of kept) this.telling(name, "expecting need", (peer) => peer.expect?.(next));
  }

  /** A member of the need's `to` says yes: it is the taker, and the first-step clock starts. True once; false for a second taker and for a name not in `to`. */
  takeNeed(id: string, by: string): boolean {
    const now = this.now();
    this.lapse(now);
    const need = this.needs.get(id);
    if (need === undefined || need.taker !== null || !need.to.some((name) => same(name, by))) return false;
    this.needs.set(id, { ...need, taker: by, takenAt: now });
    this.journalNeed("need_taken", need, { by });
    return true;
  }

  /** A member of the need's `to` says no, before it is taken: when none is left, the need ends declined. */
  declineNeed(id: string, by: string): void {
    const now = this.now();
    this.lapse(now);
    const need = this.needs.get(id);
    if (need === undefined || need.taker !== null || !need.to.some((name) => same(name, by))) return;
    this.journalNeed("need_declined", need, { by });
    const to = need.to.filter((name) => !same(name, by));
    if (to.length === 0) this.endNeed(id, "declined", now);
    else this.needs.set(id, { ...need, to });
  }

  /**
   * Items of the taker lie at the poster's feet: `due` of `item` are given once they are picked up, which the poster's
   * receipt reports. `toss`: what was just left, where and at what world age; absent when only the count of what is due
   * changed. `asked`: the need as the toss began; its journal line is written even when it ended meanwhile, the items lie
   * there all the same.
   */
  leftNeed(asked: Need, item: string, due: number, toss?: { readonly count: number; readonly at: Spot; readonly age?: number | undefined }): void {
    const now = this.now();
    this.lapse(now);
    if (toss !== undefined) this.journalGoods("need_left", asked, item, toss.count, toss.at);
    const need = this.needs.get(asked.id);
    if (need === undefined || need.taker === null) return;
    const dueAtFeet = raiseCount(need, need.dueAtFeet ?? [], item, due);
    this.needs.set(need.id, { ...need, dueAtFeet, ...(toss !== undefined && { atFeetAt: toss.at, atFeetSince: now, atFeetAge: toss.age }), startedAt: need.startedAt ?? now, progressAt: now, heldSince: null, holding: false });
  }

  /**
   * The taker put `count` of `item` in the poster's chest at `at`: given, and kept apart from what either bag shows; the
   * poster is told of the chest when the need ends. `asked` as for {@link leftNeed}.
   */
  storedNeed(asked: Need, at: Spot, item: string, count: number): void {
    this.journalGoods("need_stored", asked, item, count, at);
    const need = this.needs.get(asked.id);
    if (need === undefined) return;
    const stored = putInChest(need, at, item, count);
    // No lapse first: the goods are in the chest, so they count even past a bound.
    this.counted(stored, givenTotal(stored) > givenTotal(need), this.now());
  }

  /** A deposit of the taker nobody counted: not given, and not asked of it again (`stillToGive`). `asked` as for {@link leftNeed}. */
  unsureNeed(asked: Need, at: Spot, item: string, count: number): void {
    const need = this.needs.get(asked.id);
    if (need !== undefined) return void this.needs.set(need.id, withUnsure(need, at, item, count));
    this.journalGoods("need_uncounted", asked, item, count, at); // the need ended meanwhile: the poster reads it from this line
    if (maybeStored(withUnsure(asked, at, item, count))) this.ends.delete(endKey(asked.poster, asked.activity));
  }

  /** The taker's errand is over with items still lying at the poster's feet: nothing more comes from it. */
  errandEnded(id: string): void {
    const need = this.needs.get(id);
    if (need !== undefined) this.needs.set(id, { ...need, givenUp: true });
  }

  /** The chest of its own `owner` names for a giver at `from`, or null (not on the board, or no chest with room there). */
  async chestOf(owner: string, from: Place): Promise<Position | null> {
    return await this.peers.get(key(owner))?.chestFor?.(from) ?? null;
  }

  /** The taker's step: `carried` is how many of the needed items it carries or has given, `holding` whether it holds them now, `handing` the item it hands over now. */
  progressNeed(id: string, carried: number, holding: boolean, handing?: string): void {
    const now = this.now();
    this.lapse(now);
    const need = this.needs.get(id);
    if (need === undefined || need.taker === null) return;
    this.needs.set(id, { ...reachStep(need, carried, holding, now), steppedAt: now, handing });
  }

  /**
   * One side reports an item given: `count` is that side's running total of `item` for this need (`taker`: the taker gave
   * it; `poster`: the poster received it). Per item the higher of the two sides' counts stands, never past the need's
   * count. Once a taker is in, only a report that raises that side's count is a step: the taker's can be the errand's first
   * step, the poster's receipt counts from the first step on, and a new high of the total restarts the quiet clock. Returns
   * "done" when this report covers every item and the need ends delivered; "open" otherwise, and when the need is already over.
   * A report before any yes records nothing: the need is not yet being given.
   */
  givenNeed(id: string, side: "taker" | "poster", item: string, count: number): "open" | "done" {
    const now = this.now();
    this.lapse(now);
    const need = this.needs.get(id);
    if (need === undefined || need.taker === null || !need.items.some((wanted) => wanted.item === item)) return "open";
    const reported = reportGiven(need, side, item, count);
    return this.counted(reported.need, reported.isStep, now);
  }

  /** Keeps a need with a count just reported and ends it when that count ends it (`afterCount`). "done": it ended delivered. */
  private counted(reported: Need, isStep: boolean, now: number): "open" | "done" {
    const { need, end } = afterCount(reported, isStep, now);
    this.needs.set(need.id, need); // the peers are told the final counts
    if (end !== null) this.endNeed(need.id, end, now);
    return end === "delivered" ? "done" : "open";
  }

  /**
   * Ends a need: the poster and the taker are told once, the poster's activity records it (`endedLately`), and the journal
   * writes it. `leaving` is a bot leaving the board: it is not told (its journal line still is).
   */
  endNeed(id: string, why: NeedEnd, at: number = this.now(), leaving?: string): void {
    const need = this.needs.get(id);
    if (need === undefined) return;
    this.needs.delete(id);
    // A need that asked nobody holds back no later offer.
    if (!askedNobody(need, why)) this.ends.set(endKey(need.poster, need.activity), { at, lately: endedUndone(need, why) });
    this.receipts.ended(need, at);
    this.journalNeed("need_over", need, { why });
    const names = need.taker === null || same(need.taker, need.poster) ? [need.poster] : [need.poster, need.taker];
    for (const name of names) {
      if (leaving === undefined || !same(name, leaving)) this.telling(name, "telling of an ended need", (peer) => peer.needEnded?.(need, why));
    }
  }

  /** Whether a member posts an open need: its care is not offered meanwhile (`memberNeedsFor`, care.ts). */
  postedBy(name: string): boolean { this.lapse(); return [...this.needs.values()].some((need) => same(need.poster, name)); }

  /** How many open needs a member holds as taker (`heldCount`). */
  heldBy(name: string): number {
    this.lapse();
    return heldCount(this.needs.values(), name);
  }

  /** Whether a poster's latest need for the activity ended, not delivered, within `withinMs` (no part given for a lapse). */
  endedLately(poster: string, activity: Activity, withinMs: number): boolean {
    this.lapse();
    const end = this.ends.get(endKey(poster, activity));
    return end !== undefined && end.lately && this.now() - end.at <= withinMs;
  }

  /** The position a member gave the board, with its dimension, or null when it is not on the board or does not say. */
  positionOf(name: string): MemberPosition | null {
    return this.peers.get(key(name))?.position?.() ?? null;
  }

  /** Writes a need line to the board's journal and to its poster's own journal (the taker's gets none). */
  private journalNeed(event: NeedJournalEvent["event"], need: NeedDraft, detail: NeedJournalDetail = {}): void {
    const line: NeedJournalEvent = { kind: "village", event, id: need.id, poster: need.poster, activity: need.activity, ...detail };
    this.journal(line);
    this.telling(need.poster, "journalling a need", (peer) => peer.needJournal?.(line));
  }

  /** Writes the need line of what happened to the goods of the need's taker. */
  private journalGoods(event: "need_left" | "need_stored" | "need_uncounted", need: Need, item: string, count: number, at: Spot): void {
    this.journalNeed(event, need, { items: [{ item, count }], spot: at, ...(need.taker !== null && { by: need.taker }) });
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

/** The extra fields of a need's journal line: the items and whom it is asked of (`need`), the member and the end. */
type NeedJournalDetail = Pick<NeedJournalEvent, "by" | "why" | "items" | "to" | "spot">;

/** Minecraft names are case-insensitive, and the board matches them the way the trade board does: one key per name. */
function key(name: string): string {
  return name.toLowerCase();
}

function same(a: string, b: string): boolean {
  return key(a) === key(b);
}

function endKey(poster: string, activity: Activity): string {
  return `${key(poster)}\u0000${activity}`;
}

function cardKey(reader: string, owner: string): string {
  return `${key(reader)}\u0000${key(owner)}`;
}
