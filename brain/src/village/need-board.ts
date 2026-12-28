// The needs of the village board (collaboration S2b, spec D4): posted, whispered, taken, given and ended by their bounds,
// the goods their takers leave or store, what the poster's bag shows of them, and their journal lines. A need's record
// and its pure rules are `need.ts`; `board.ts` holds the one `NeedBoard` of a brain process and passes its calls on. In
// memory only: a restart loses the open needs.
import { sameOwner } from "../../../src/world/plots.ts";
import type { Activity } from "../activities.ts";
import type { Spot } from "../give-result.ts";
import type { Place } from "../relations/partner-chest.ts";
import type { ItemCount, Position } from "../runtime-client.ts";
import { afterCount, askedNobody, despawned, endedUndone, givenTotal, heldCount, latestAge, maybeStored, needEnd, putInChest, raiseCount, reachStep, reportGiven, withUnsure, type AgeReader, type Need, type NeedDraft, type NeedEnd } from "./need.ts";
import type { NeedJournalEvent } from "./notes.ts";
import { ReceiptBook, type AwaitedReceipts } from "./receipts.ts";

/** What the needs read of a bot on the board, and tell it (`board.ts` `VillagePeer` has these beside the others). */
export interface NeedPeer extends AgeReader {
  /** A member whose whisper was not refused is asked to take the need: told by each whisper, never after a take; no rule reads it (a listener reads `needFor`). */
  expect?(need: Need): void;
  /** A need this bot posted or takes has ended, told once (not to a bot that is leaving the board). */
  needEnded?(need: Need, why: NeedEnd): void;
  /** A journal line of a need this bot posted: its own journal writes it. */
  needJournal?(event: NeedJournalEvent): void;
  /** Whether its latest status lists `name` as in the game. */
  sees?(name: string): boolean;
  /** Whether this peer still asks `name` for work (spec collab-s2b-needs D3): a taken need of its ends once it does not. */
  stillPartner?(name: string): boolean;
  /** One of this bot's own chests with room near a giver at `from`, wherever this bot itself is; null when it has none. */
  chestFor?(from: Place): Promise<Position | null>;
}

/** What the needs need of their board: its bots, its clock, its journal and its lapse. */
export interface NeedBoardHost {
  /** The peer of a bot on the board, undefined for one that is not on it. */
  readonly peerOf: (name: string) => NeedPeer | undefined;
  /** Runs one peer's call; a call that throws is logged, never left to end the board's work. */
  readonly telling: (name: string, what: string, action: (peer: NeedPeer) => void) => void;
  /** The board's lapse (votes, offers, needs): a need call first ends what its clock ended. */
  readonly lapse: (now?: number) => void;
  readonly now: () => number;
  readonly journal: (event: NeedJournalEvent) => void;
}

/** The extra fields of a need's journal line: the items and whom it is asked of (`need`), the member and the end. */
type NeedJournalDetail = Pick<NeedJournalEvent, "by" | "why" | "items" | "to" | "spot">;

export class NeedBoard {
  private readonly needs = new Map<string, Need>();
  /** The latest end of each poster's need per activity: when, and whether it counts as lately ended (`endedLately`). */
  private readonly ends = new Map<string, { at: number; lately: boolean }>();
  private readonly receipts = new ReceiptBook(this.needs, (id, item, count) => { this.givenNeed(id, "poster", item, count); });

  constructor(private readonly board: NeedBoardHost) {}

  /**
   * Ends each need past its bound at `now`, or whose poster or taker is no longer on the board (its peers are told), and
   * forgets the old unseen receipts. Part of the board's lapse (`VillageBoard.lapse`).
   */
  lapse(now: number): void {
    for (let need of [...this.needs.values()]) {
      const left = despawned(need, now, latestAge(need.atFeetAt?.dimension, this.board.peerOf(need.poster), this.board.peerOf(need.taker ?? "")));
      if (left !== need) {
        this.needs.set(need.id, left);
        if (left.givenUp) { this.endNeed(need.id, "lapsed", now); continue; }
        need = left;
      }
      const poster = this.board.peerOf(need.poster);
      const parted = poster === undefined || (need.taker !== null && (this.board.peerOf(need.taker) === undefined || poster.stillPartner?.(need.taker) === false));
      const listed = need.taker === null ? {} : { helper: poster?.sees?.(need.taker), poster: this.board.peerOf(need.taker)?.sees?.(need.poster) };
      const { watched, end } = needEnd(need, parted, listed, now);
      if (watched !== need) this.needs.set(need.id, watched);
      if (end !== null) this.endNeed(need.id, end, now);
    }
    this.receipts.expire(now);
  }

  /** `name` leaves the board: each need it posted or takes ends at once, lapsed, and what its bag awaited is forgotten. */
  leave(name: string): void {
    for (const need of [...this.needs.values()]) {
      if (sameOwner(need.poster, name) || (need.taker !== null && sameOwner(need.taker, name))) this.endNeed(need.id, "lapsed", this.board.now(), name);
    }
    this.receipts.forget(name);
  }

  /** The open need of that id, or null when there is none. */
  needOf(id: string): Need | null {
    this.board.lapse();
    return this.needs.get(id) ?? null;
  }

  /** The poster's needs with items still to reach its bag (`ReceiptBook.awaitedBy`). */
  awaitedBy(poster: string): AwaitedReceipts {
    // No lapse here: the relations poll's `lapse` is the board's reader (spec D4), and `receive` lapses before it counts.
    return this.receipts.awaitedBy(poster);
  }

  /** What of `gains`, new in the poster's bag, belongs to its needs, reported to each and returned (`ReceiptBook.receive`). */
  receive(poster: string, gains: readonly ItemCount[], watched: ReadonlySet<string>, near: ReadonlySet<string>, owed?: (taker: string, item: string) => boolean): ItemCount[] {
    this.board.lapse();
    return this.receipts.receive(poster, gains, watched, near, owed);
  }

  /** Posts a need of its poster. Refused when the poster already has an open need of the same activity. Not whispered yet: its clock has not started. */
  postNeed(draft: NeedDraft): boolean {
    this.board.lapse();
    if (this.openNeed(draft.poster, draft.activity) !== null) return false;
    this.needs.set(draft.id, {
      ...draft, postedAt: null, taker: null, takenAt: null, startedAt: null, progressAt: null, high: 0, taken: [], received: [], holding: false, heldSince: null,
    });
    this.journalNeed("need", draft, { items: draft.items, to: draft.to });
    return true;
  }

  /** The open need of a poster for an activity, or null. */
  openNeed(poster: string, activity: Activity): Need | null {
    this.board.lapse();
    for (const need of this.needs.values()) {
      if (sameOwner(need.poster, poster) && need.activity === activity) return need;
    }
    return null;
  }

  /** The newest untaken need a member was asked to take by a poster, or null. The needs are kept in posting order, so the last match is the newest. */
  needFor(reader: string, poster: string): Need | null {
    this.board.lapse();
    let newest: Need | null = null;
    for (const need of this.needs.values()) {
      if (need.taker === null && sameOwner(need.poster, poster) && need.to.some((name) => sameOwner(name, reader))) newest = need;
    }
    return newest;
  }

  /**
   * The whispers went out: `to` are the members whose whisper was not refused (the others leave the need). The answer
   * clock starts now. With no member left, the need ends failed. Each member left is told to expect the need.
   */
  whispered(id: string, to: readonly string[]): void {
    const now = this.board.now();
    this.board.lapse(now);
    const need = this.needs.get(id);
    if (need === undefined || need.taker !== null) return;
    const kept = need.to.filter((name) => to.some((other) => sameOwner(name, other)));
    if (kept.length === 0) {
      this.endNeed(id, "failed", now);
      return;
    }
    const next: Need = { ...need, to: kept, postedAt: now };
    this.needs.set(id, next);
    for (const name of kept) this.board.telling(name, "expecting need", (peer) => peer.expect?.(next));
  }

  /** A member of the need's `to` says yes: it is the taker, and the first-step clock starts. True once; false for a second taker and for a name not in `to`. */
  takeNeed(id: string, by: string): boolean {
    const now = this.board.now();
    this.board.lapse(now);
    const need = this.needs.get(id);
    if (need === undefined || need.taker !== null || !need.to.some((name) => sameOwner(name, by))) return false;
    this.needs.set(id, { ...need, taker: by, takenAt: now });
    this.journalNeed("need_taken", need, { by });
    return true;
  }

  /** A member of the need's `to` says no, before it is taken: when none is left, the need ends declined. */
  declineNeed(id: string, by: string): void {
    const now = this.board.now();
    this.board.lapse(now);
    const need = this.needs.get(id);
    if (need === undefined || need.taker !== null || !need.to.some((name) => sameOwner(name, by))) return;
    this.journalNeed("need_declined", need, { by });
    const to = need.to.filter((name) => !sameOwner(name, by));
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
    const now = this.board.now();
    this.board.lapse(now);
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
    this.counted(stored, givenTotal(stored) > givenTotal(need), this.board.now());
  }

  /** A deposit of the taker nobody counted: journalled, not given, and not asked of it again (`stillToGive`). `asked` as for {@link leftNeed}. */
  unsureNeed(asked: Need, at: Spot, item: string, count: number): void {
    this.journalGoods("need_uncounted", asked, item, count, at);
    const need = this.needs.get(asked.id);
    if (need !== undefined) return void this.needs.set(need.id, withUnsure(need, at, item, count));
    if (maybeStored(withUnsure(asked, at, item, count))) this.ends.delete(endKey(asked.poster, asked.activity));
  }

  /** The taker's errand is over with items still lying at the poster's feet: nothing more comes from it. */
  errandEnded(id: string): void {
    const need = this.needs.get(id);
    if (need !== undefined) this.needs.set(id, { ...need, givenUp: true });
  }

  /** The chest of its own `owner` names for a giver at `from`, or null (not on the board, or no chest with room there). */
  async chestOf(owner: string, from: Place): Promise<Position | null> {
    return await this.board.peerOf(owner)?.chestFor?.(from) ?? null;
  }

  /** The taker's step: `carried` is how many of the needed items it carries or has given, `holding` whether it holds them now, `handing` the item it hands over now. */
  progressNeed(id: string, carried: number, holding: boolean, handing?: string): void {
    const now = this.board.now();
    this.board.lapse(now);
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
    const now = this.board.now();
    this.board.lapse(now);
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
  endNeed(id: string, why: NeedEnd, at: number = this.board.now(), leaving?: string): void {
    const need = this.needs.get(id);
    if (need === undefined) return;
    this.needs.delete(id);
    // A need that asked nobody holds back no later offer.
    if (!askedNobody(need, why)) this.ends.set(endKey(need.poster, need.activity), { at, lately: endedUndone(need, why) });
    this.receipts.ended(need, at);
    this.journalNeed("need_over", need, { why });
    const names = need.taker === null || sameOwner(need.taker, need.poster) ? [need.poster] : [need.poster, need.taker];
    for (const name of names) {
      if (leaving === undefined || !sameOwner(name, leaving)) this.board.telling(name, "telling of an ended need", (peer) => peer.needEnded?.(need, why));
    }
  }

  /** Whether a member posts an open need: its care is not offered meanwhile (`memberNeedsFor`, care.ts). */
  postedBy(name: string): boolean {
    this.board.lapse();
    return [...this.needs.values()].some((need) => sameOwner(need.poster, name));
  }

  /** How many open needs a member holds as taker (`heldCount`). */
  heldBy(name: string): number {
    this.board.lapse();
    return heldCount(this.needs.values(), name);
  }

  /** Whether a poster's latest need for the activity ended, not delivered, within `withinMs` (no part given for a lapse). */
  endedLately(poster: string, activity: Activity, withinMs: number): boolean {
    this.board.lapse();
    const end = this.ends.get(endKey(poster, activity));
    return end !== undefined && end.lately && this.board.now() - end.at <= withinMs;
  }

  /** Writes a need line to the board's journal and to its poster's own journal (the taker's gets none). */
  private journalNeed(event: NeedJournalEvent["event"], need: NeedDraft, detail: NeedJournalDetail = {}): void {
    const line: NeedJournalEvent = { kind: "village", event, id: need.id, poster: need.poster, activity: need.activity, ...detail };
    this.board.journal(line);
    this.board.telling(need.poster, "journalling a need", (peer) => peer.needJournal?.(line));
  }

  /** Writes the need line of what happened to the goods of the need's taker. */
  private journalGoods(event: "need_left" | "need_stored" | "need_uncounted", need: Need, item: string, count: number, at: Spot): void {
    this.journalNeed(event, need, { items: [{ item, count }], spot: at, ...(need.taker !== null && { by: need.taker }) });
  }
}

/** One key per poster and activity; Minecraft names are case-insensitive. */
function endKey(poster: string, activity: Activity): string {
  return `${poster.toLowerCase()}\u0000${activity}`;
}
