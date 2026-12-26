// The trade board: the proposals open between the characters of one brain process, so that both sides of a trade hold
// the same terms under the same id (spec 2026-10-22 trading F8). In memory only: a restart empties it, the records in
// the books stay.
import type { RequestAnswer } from "./requests.ts";
import type { Position } from "../runtime-client.ts";
import type { Place } from "./partner-chest.ts";
import type { ItemCount } from "./types.ts";

/** A proposal between two local characters, in the proposer's words: its give is what the proposer hands over. */
export interface BoardOffer {
  readonly id: string;
  readonly proposer: string;
  readonly partner: string;
  readonly give: readonly ItemCount[];
  readonly get: readonly ItemCount[];
  readonly first: "me" | "them";
  readonly postedAt: number;
}

/** How an agreed trade ended on the side that tells the other: cancelled or declined by that side, or its give broke. */
export type TradeEndWhy = "cancelled" | "declined" | "broke it";

/** What a character's trade controller answers to the board: the partner's answer to a proposal it posted, and the end of an agreed trade. */
export interface BoardPeer {
  offerAccepted(id: string, by: string): Promise<void>;
  offerDeclined(id: string, by: string, why: string): Promise<void>;
  partnerEnded(id: string, by: string, why: TradeEndWhy): Promise<void>;
  /** What this character's record of the trade holds as received (a read, nothing changes); null when it holds no such trade. */
  receivedFor(id: string): readonly ItemCount[] | null;
  /** `by` could not reach this character where it stands: its wait for that trade walks to `by` once. */
  cannotReach(id: string, by: string): Promise<void>;
  /**
   * `by` answered a request this character made of it, `heard` being the text it heard: this character's record of `by` scores
   * the answer. `what`: `by`'s words for the order it agreed to, for a request this character's reply did not mark.
   */
  askAnswered(by: string, heard: string, answer: RequestAnswer, what?: string): Promise<void>;
  /** One of this character's own chests with room, near it and near a giver at `from` who cannot see it; null when it has none. */
  ownChest(from: Place): Promise<Position | null>;
  /** `by` left `items` of its side of the trade in this character's chest at `at`. */
  leftInChest(id: string, by: string, at: Position, items: readonly ItemCount[]): Promise<void>;
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export class TradeBoard {
  private readonly peers = new Map<string, BoardPeer>();
  private readonly offers = new Map<string, BoardOffer>();

  constructor(private readonly log: (line: string) => void = () => undefined) {}

  /** A character of this brain takes its place on the board. */
  join(name: string, peer: BoardPeer): void {
    this.peers.set(name.toLowerCase(), peer);
  }

  /** Whether `name` is a character of this brain: only trades with them go through the board. */
  isLocal(name: string): boolean {
    return this.peers.has(name.toLowerCase());
  }

  /** A character of this brain leaves the game: each proposal to it is declined ("left the game") and its proposer is told; its own proposals are dropped. A name not on the board does nothing. */
  leave(name: string): void {
    // Not guarded by isLocal: an offer posted under a name that already left still ends with its last leave.
    for (const offer of [...this.offers.values()]) {
      if (same(offer.partner, name)) this.decline(offer.id, offer.partner, "left the game");
      else if (same(offer.proposer, name)) this.offers.delete(offer.id);
    }
    this.peers.delete(name.toLowerCase());
  }

  /** The proposal `proposer` made to `partner` that is still open. */
  offerFrom(proposer: string, partner: string): BoardOffer | undefined {
    return [...this.offers.values()].find((offer) => same(offer.proposer, proposer) && same(offer.partner, partner));
  }

  post(offer: BoardOffer): void {
    this.offers.set(offer.id, offer);
  }

  /** The proposal is over (answered, cancelled or out of time): nothing is left to answer. */
  withdraw(id: string): void {
    this.offers.delete(id);
  }

  /** `by` accepts the proposal: it leaves the board and its proposer moves its record to agreed. The proposer is told in the background. */
  accept(id: string, by: string): void {
    this.answer(id, (peer, offer) => peer.offerAccepted(offer.id, by), `${by} accepted`);
  }

  /** `by` declines or cancels the proposal: it leaves the board and its proposer cancels its record. */
  decline(id: string, by: string, why: string): void {
    this.answer(id, (peer, offer) => peer.offerDeclined(offer.id, by, why), `${by} ${why}`);
  }

  /** An agreed trade ended on `by`'s side: `partner` (a character of this brain) is told in the background, so its record ends the same trade. Nothing for a partner outside the brain. */
  tradeEnded(id: string, by: string, partner: string, why: TradeEndWhy): void {
    const peer = this.peers.get(partner.toLowerCase());
    if (peer === undefined) return;
    peer.partnerEnded(id, by, why).catch((error: unknown) => this.log(`trade board: could not tell ${partner} that ${by} ${why} ${id}: ${String(error)}`));
  }

  /** What `partner`'s own record holds as received for the trade; null when it is no character of this brain or holds no such trade. */
  receivedBy(partner: string, id: string): readonly ItemCount[] | null {
    return this.peers.get(partner.toLowerCase())?.receivedFor(id) ?? null;
  }

  /** `by` cannot reach `partner` (a character of this brain) for a hand-over of trade `id`: it is told in the background, so its wait walks to `by`. */
  cannotReach(id: string, by: string, partner: string): void {
    const peer = this.peers.get(partner.toLowerCase());
    if (peer === undefined) return;
    peer.cannotReach(id, by).catch((error: unknown) => this.log(`trade board: could not tell ${partner} that ${by} cannot reach it for ${id}: ${String(error)}`));
  }

  /** `by` answered `asker`'s ask (the line it heard as `heard`) with `answer`: the asker's record of `by` scores it (`BoardPeer.askAnswered`). Nothing for an asker outside the brain. */
  askAnswered(asker: string, by: string, heard: string, answer: RequestAnswer, what?: string): Promise<void> {
    const peer = this.peers.get(asker.toLowerCase());
    if (peer === undefined) return Promise.resolve();
    return peer.askAnswered(by, heard, answer, what).catch((error: unknown) => this.log(`trade board: could not tell ${asker} that ${by} answered ${answer}: ${String(error)}`));
  }

  /** A chest `partner` names as its own for a giver at `from`; null when it is no character of this brain or has none. */
  async chestOf(partner: string, from: Place): Promise<Position | null> {
    return await this.peers.get(partner.toLowerCase())?.ownChest(from) ?? null;
  }

  /** `by` left `items` for trade `id` in `partner`'s chest: it is told in the background. */
  leftInChest(id: string, by: string, partner: string, at: Position, items: readonly ItemCount[]): void {
    const peer = this.peers.get(partner.toLowerCase());
    if (peer === undefined) return;
    peer.leftInChest(id, by, at, items).catch((error: unknown) => this.log(`trade board: could not tell ${partner} what ${by} left in its chest for ${id}: ${String(error)}`));
  }

  private answer(id: string, tell: (peer: BoardPeer, offer: BoardOffer) => Promise<void>, what: string): void {
    const offer = this.offers.get(id);
    if (offer === undefined) return;
    this.offers.delete(id);
    const peer = this.peers.get(offer.proposer.toLowerCase());
    if (peer === undefined) return;
    // Not awaited: the answering controller holds its own turn, and waiting for the proposer's could deadlock a crossing answer.
    tell(peer, offer).catch((error: unknown) => this.log(`trade board: could not tell ${offer.proposer} that ${what}: ${String(error)}`));
  }
}
