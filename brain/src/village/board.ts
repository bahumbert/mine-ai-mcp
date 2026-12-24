// The village board (collaboration S1, spec D4): the open moves between bots of this process, the land cards each bot told
// the others, and the lapse of a move nobody answers. One board per brain process, beside the trade board; a restart loses
// its open moves and its cards (the village rows and notes stay, spec D4 "restart").
import { monotonicNow } from "../monotonic-clock.ts";
import type { LandCard } from "./card.ts";
import type { VillageOffer } from "./offer.ts";

export type VillageOutcome = "accepted" | "refused" | "cancelled" | "lapsed";
export type Proposed = "posted" | "answer_theirs" | "not_best_friend";

/** A bot's handle on the board. Both calls are its own facts, never read from another bot's record. */
export interface VillagePeer {
  /** Its best-liked friend at the friend band (its own score), null when there is none. */
  bestFriend?(): string | null;
  /** The move ended: accepted, refused, cancelled or lapsed. */
  offerClosed?(offer: VillageOffer, outcome: VillageOutcome): void;
  /** The other side of an agreed move ended it (the offer is gone from the board by then). */
  moveEnded?(by: string): void;
}

export interface VillageBoardOptions {
  /** A move unanswered for longer than this lapses (relation settings `startMinutes`). */
  readonly startMinutes: number;
  /** Monotonic clock (`monotonicNow()` by default): durations only, never wall time. */
  readonly now?: () => number;
  readonly log: (line: string) => void;
}

const MINUTE_MS = 60_000;

export class VillageBoard {
  private readonly peers = new Map<string, VillagePeer>();
  private readonly offers = new Map<string, VillageOffer>();
  private readonly cards = new Map<string, LandCard>();
  private readonly startMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(options: VillageBoardOptions) {
    this.startMs = options.startMinutes * MINUTE_MS;
    this.now = options.now ?? monotonicNow;
    this.log = options.log;
  }

  /** A bot of this process joins the board with its peer handle. */
  join(name: string, peer: VillagePeer): void {
    this.peers.set(key(name), peer);
  }

  /** Whether the bot is on this board (in this process, joined). */
  isLocal(name: string): boolean {
    return this.peers.has(key(name));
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

  /** A bot leaves: each open move it is in ends (the other bot is told, as `end` does), and the board forgets its peer. */
  leave(name: string): void {
    for (const offer of [...this.offers.values()]) {
      if (same(offer.proposer, name) || same(offer.partner, name)) this.end(offer.id, name, "cancelled");
    }
    this.peers.delete(key(name));
  }

  /** The owner's card, told to the reader: it is kept for that reader only. */
  tell(from: string, to: string, card: LandCard): void {
    this.cards.set(cardKey(to, from), card);
  }

  /** The card the owner told the reader, or null when none was told. */
  cardOf(reader: string, owner: string): LandCard | null {
    return this.cards.get(cardKey(reader, owner)) ?? null;
  }

  /** Removes each move unanswered for longer than `startMinutes` and tells both bots. */
  private lapse(): void {
    const t = this.now();
    for (const offer of [...this.offers.values()]) {
      if (t - offer.postedAt <= this.startMs) continue;
      this.offers.delete(offer.id);
      this.notify([offer.proposer, offer.partner], offer, "lapsed");
    }
  }

  private notify(names: readonly string[], offer: VillageOffer, outcome: VillageOutcome): void {
    for (const name of names) {
      try {
        this.peers.get(key(name))?.offerClosed?.(offer, outcome);
      } catch (error) {
        this.log(`village: telling ${name} that ${offer.id} ${outcome} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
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
