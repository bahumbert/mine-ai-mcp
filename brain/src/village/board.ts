// The village board (collaboration S1 and S2b, spec D4): the open moves between bots of this process, the land cards each
// bot told the others, the needs posted for items of an activity, and the lapse of a move or a need nobody answers. One
// board per brain process, beside the trade board; a restart loses its open moves, its needs and its cards (the village
// rows and notes stay, spec D4 "restart"). The wall columns a bot claims (`claimColumns`) and the warehouse job are in
// memory too: a restart frees them.
// The village's votes are its `votes` member (`vote-board.ts`): this board gives them its bots' peers and lapses them.
import type { Activity } from "../activities.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { bareDimension } from "../land/plots.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { ItemCount, Position } from "../runtime-client.ts";
import type { LandCard } from "./card.ts";
import { CareBook } from "./care.ts";
import { askedNobody, clockLapsed, countOf, covered, endedUndone, givenTotal, raiseCount, reachStep, type Need, type NeedDraft, type NeedEnd } from "./need.ts";
import type { VillageFacts, VillageOffer } from "./offer.ts";
import type { NeedJournalEvent } from "./notes.ts";
import { columnKey, type Column } from "./wall-line.ts";
import type { Vote } from "./vote.ts";
import { VoteBook } from "./vote-board.ts";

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
  /** Whether it still holds its agreement to move beside `host`. */
  movesTo?(host: string): boolean;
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
}

/** What a poster's bag may still show for its needs: the needs, and their items. */
export interface AwaitedReceipts {
  readonly ids: ReadonlySet<string>;
  readonly items: ReadonlySet<string>;
}

/** What of an ended need the taker saw the poster take and the poster's bag has not shown yet. */
interface Unseen {
  readonly id: string;
  readonly poster: string;
  readonly taker: string;
  readonly item: string;
  count: number;
  readonly at: number;
}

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
  readonly log: (line: string) => void;
  /** Writes a need's journal line (kind `village`); none by default. */
  readonly journal?: (event: NeedJournalEvent) => void;
}

const MINUTE_MS = 60_000;
/** How long an ended need's items the taker saw taken may take to show in the poster's bag (a slow tick, a lagging server). */
const UNSEEN_MS = MINUTE_MS;

export class VillageBoard {
  private readonly peers = new Map<string, VillagePeer>();
  private readonly offers = new Map<string, VillageOffer>();
  private readonly cards = new Map<string, LandCard>();
  private readonly needs = new Map<string, Need>();
  /** The wall columns a bot is building on, keyed by dimension and column (`claimColumns`). */
  private readonly claims = new Map<string, { readonly dimension: string; readonly column: Column; readonly by: string }>();
  /** The latest end of each poster's need per activity: when, and whether it counts as lately ended (`endedLately`). */
  private readonly ends = new Map<string, { at: number; lately: boolean }>();
  private unseen: Unseen[] = [];
  /** The bot that builds the village warehouse now (collaboration S3 D1: one a village), null with none. */
  private warehouseBuilder: string | null = null;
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
    this.care = new CareBook({ payBackMs: (options.payBackMinutes ?? 10) * MINUTE_MS, forgetMs: options.offersForgetMinutes * MINUTE_MS, now: this.now });
    this.votes = new VoteBook({
      startMs: this.startMs, forgetMs: options.offersForgetMinutes * MINUTE_MS,
      board: { peerOf: (name) => this.peers.get(key(name)), telling: (name, what, action) => this.telling(name, what, action), lapse: (now) => this.lapse(now), now: this.now },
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
    this.unseen = this.unseen.filter((row) => !same(row.poster, name));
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
    for (const column of columns) {
      const held = this.claims.get(claimKey(dimension, column));
      if (held !== undefined && !same(held.by, by)) return { holder: held.by };
    }
    // The holder keeps the name it first claimed under: a repeat claim in another case stores nothing new.
    const holder = columns.map((column) => this.claims.get(claimKey(dimension, column))?.by).find((name) => name !== undefined) ?? by;
    for (const column of columns) this.claims.set(claimKey(dimension, column), { dimension, column, by: holder });
    return { ok: true };
  }

  /** Frees every column `by` holds; the columns of other bots stay held. */
  releaseColumns(by: string): void {
    for (const [mapKey, claim] of this.claims) {
      if (same(claim.by, by)) this.claims.delete(mapKey);
    }
  }

  /** Takes the warehouse job for `by`, at once (no await between the look and the take). False while another holds it. */
  takeWarehouseJob(by: string): boolean {
    if (this.warehouseBuilder !== null && !same(this.warehouseBuilder, by)) return false;
    this.warehouseBuilder ??= by;
    return true;
  }

  /** Ends the warehouse job `by` holds; another holder keeps its own. */
  endWarehouseJob(by: string): void {
    if (this.warehouseBuilder !== null && same(this.warehouseBuilder, by)) this.warehouseBuilder = null;
  }

  /** The bot that holds the warehouse job, or null. */
  warehouseJobOf(): string | null {
    return this.warehouseBuilder;
  }

  /** The columns held in `dimension`, each with its holder. */
  heldColumns(dimension: string): ColumnClaim[] {
    const held: ColumnClaim[] = [];
    for (const claim of this.claims.values()) {
      if (sameDimension(claim.dimension, dimension)) held.push({ x: claim.column.x, z: claim.column.z, by: claim.by });
    }
    return held;
  }

  /** The owner's card, told to the reader: it is kept for that reader only. */
  tell(from: string, to: string, card: LandCard): void {
    this.cards.set(cardKey(to, from), card);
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
    for (const need of [...this.needs.values()]) {
      const gone = !this.isLocal(need.poster) || (need.taker !== null && !this.isLocal(need.taker));
      const dropped = need.taker !== null && this.peers.get(key(need.poster))?.stillPartner?.(need.taker) === false;
      if (gone || dropped || clockLapsed(need, now)) this.endNeed(need.id, "lapsed", now);
    }
    this.unseen = this.unseen.filter((row) => now - row.at <= UNSEEN_MS);
  }

  /** The open need of that id, or null when there is none. */
  needOf(id: string): Need | null {
    this.lapse();
    return this.needs.get(id) ?? null;
  }

  /** The poster's taken needs with items still to reach its bag, and the ended ones whose items it has not seen yet. */
  awaitedBy(poster: string): AwaitedReceipts {
    // No lapse here: the relations poll's `lapse` is the board's reader (spec D4), and `receive` lapses before it counts.
    const ids = new Set<string>();
    const items = new Set<string>();
    for (const need of this.needs.values()) {
      if (need.taker === null || !same(need.poster, poster)) continue;
      for (const wanted of need.items) {
        if (countOf(need.received, wanted.item) >= wanted.count) continue;
        ids.add(need.id);
        items.add(wanted.item);
      }
    }
    for (const row of this.unseen) {
      if (!same(row.poster, poster)) continue;
      ids.add(row.id);
      items.add(row.item);
    }
    return { ids, items };
  }

  /**
   * What of `gains`, new in the poster's bag, belongs to its needs, reported to each and returned (spec D5: no trade pays
   * with it). Only the needs of `watched` count, those awaited at the poster's previous look (what came before is no
   * delivery), and only those whose taker is in `near` (lower case): with the taker away, the poster got it some other way.
   * While a trade has the taker owe the item too (`owed`), a need takes only what its errand hands over right then or reported.
   */
  receive(poster: string, gains: readonly ItemCount[], watched: ReadonlySet<string>, near: ReadonlySet<string>, owed?: (taker: string, item: string) => boolean): ItemCount[] {
    this.lapse();
    const left = new Map<string, number>();
    for (const { item, count } of gains) left.set(item, (left.get(item) ?? 0) + count);
    const taken = new Map<string, number>();
    const take = (item: string, upTo: number): number => {
      const got = Math.max(0, Math.min(upTo, left.get(item) ?? 0));
      if (got === 0) return 0;
      left.set(item, left.get(item)! - got);
      taken.set(item, (taken.get(item) ?? 0) + got);
      return got;
    };
    for (const { id, items } of [...this.needs.values()].filter((need) => need.taker !== null && near.has(need.taker.toLowerCase()) && same(need.poster, poster) && watched.has(need.id))) {
      for (const { item, count } of items) {
        // Read again: the report before this one may have ended the need.
        const need = this.needs.get(id);
        if (need === undefined) break;
        const had = countOf(need.received, item);
        const most = need.handing !== item && owed?.(need.taker!, item) === true ? countOf(need.taken, item) : count;
        const got = take(item, most - had);
        if (got > 0) this.givenNeed(id, "poster", item, had + got);
      }
    }
    for (const row of this.unseen) {
      if (same(row.poster, poster) && near.has(row.taker.toLowerCase()) && watched.has(row.id)) row.count -= take(row.item, row.count);
    }
    this.unseen = this.unseen.filter((row) => row.count > 0);
    return [...taken].map(([item, count]) => ({ item, count }));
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

  /** The taker's step: `carried` is how many of the needed items it carries or has given, `holding` whether it holds them now, `handing` the item it hands over now. */
  progressNeed(id: string, carried: number, holding: boolean, handing?: string): void {
    const now = this.now();
    this.lapse(now);
    const need = this.needs.get(id);
    if (need === undefined || need.taker === null) return;
    this.needs.set(id, { ...reachStep(need, carried, holding, now), handing });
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
    const reported = side === "taker"
      ? { ...need, taken: raiseCount(need, need.taken, item, count) }
      : { ...need, received: raiseCount(need, need.received, item, count) };
    if (covered(reported)) {
      this.needs.set(id, reported); // the peers are told the final counts
      this.endNeed(id, "delivered", now);
      return "done";
    }
    const raised = countOf(side === "taker" ? reported.taken : reported.received, item) > countOf(side === "taker" ? need.taken : need.received, item);
    const isStep = raised && (side === "taker" || need.startedAt !== null);
    this.needs.set(id, isStep ? reachStep(reported, givenTotal(reported), reported.holding, now) : reported);
    return "open";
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
    for (const { item } of need.items) {
      const count = countOf(need.taken, item) - countOf(need.received, item);
      if (need.taker !== null && count > 0) this.unseen.push({ id, poster: need.poster, taker: need.taker, item, count, at });
    }
    this.journalNeed("need_over", need, { why });
    const names = need.taker === null || same(need.taker, need.poster) ? [need.poster] : [need.poster, need.taker];
    for (const name of names) {
      if (leaving === undefined || !same(name, leaving)) this.telling(name, "telling of an ended need", (peer) => peer.needEnded?.(need, why));
    }
  }

  /** Whether a member posts an open need: its care is not offered meanwhile (`memberNeedsFor`, care.ts). */
  postedBy(name: string): boolean { this.lapse(); return [...this.needs.values()].some((need) => same(need.poster, name)); }

  /** How many open needs a member holds as taker. */
  heldBy(name: string): number {
    this.lapse();
    let held = 0;
    for (const need of this.needs.values()) {
      if (need.taker !== null && same(need.taker, name)) held += 1;
    }
    return held;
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
type NeedJournalDetail = Pick<NeedJournalEvent, "by" | "why" | "items" | "to">;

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

function claimKey(dimension: string, column: Column): string {
  return `${bareDimension(dimension)}\u0000${columnKey(column)}`;
}

function cardKey(reader: string, owner: string): string {
  return `${key(reader)}\u0000${key(owner)}`;
}
