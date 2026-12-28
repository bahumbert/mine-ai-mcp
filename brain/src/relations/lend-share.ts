// How much of my chests an asker may borrow, and my loans in the same tally as its orders (plan
// 2026-12-26-collab-share-and-lend Task 5a): an open loan counts all it lends, one that ended only what its takes gave.
import { isTrusted, shareLeft } from "../order-consent.ts";
import type { Persona } from "../persona.ts";
import type { ChestBoard, ChestLoan } from "./chest-board.ts";
import type { KeptStock } from "./handoff-run.ts";
import { heldOf } from "./left-goods.ts";
import type { LendLimit } from "./lent-stock.ts";
import { isFriend, orderShare } from "./score.ts";

const MINUTE_MS = 60_000;

export interface LendSharesDeps {
  readonly persona: Persona;
  readonly board: ChestBoard;
  /** The monotonic clock the board's times run on. */
  readonly now: () => number;
  /** How I rate the asker now. */
  readonly rating: (name: string) => number;
  /** Whether the asker is a member of my village (`isMemberBot`). */
  readonly memberOf: (name: string) => boolean;
  /** The step record's tally; null until there is one: nothing is counted then. */
  readonly tally: () => Pick<KeptStock, "lendLimit" | "countLent"> | null;
}

export class LendShares {
  /** My loans the tally counts. */
  private readonly loans = new Set<ChestLoan>();

  constructor(private readonly deps: LendSharesDeps) {}

  /** The part of what my chests hold that `asker` may borrow: all for a trusted name, else the share an order of its has. */
  shareOf(asker: string): number {
    const { persona, rating, memberOf } = this.deps;
    return isTrusted(persona, asker) ? 1 : orderShare(rating(asker), persona.settings.relations.score, memberOf(asker));
  }

  /** Whether `asker` is no trusted name, no member of my village and no friend of mine: it is lent nothing. */
  outsider(asker: string): boolean {
    const { persona, rating, memberOf } = this.deps;
    return !isTrusted(persona, asker) && !memberOf(asker) && !isFriend(rating(asker), persona.settings.relations.score.bands);
  }

  /**
   * The most a yes to `asker` may lend of each item. With the whole share, what the chests hold of it, or all that was asked
   * where they hold none of anything asked (my record of them may be old). Else the share, less what went to it lately: the
   * loan a yes replaces gives back what was not taken. The tally is synced first ({@link syncTally}).
   */
  syncedLimit(asker: string): LendLimit {
    this.syncTally();
    const share = this.shareOf(asker);
    const tally = this.deps.tally();
    const replaced = this.openLoans().find((loan) => loan.ask.asker.toLowerCase() === asker.toLowerCase());
    return (item, held, anyHeld) => {
      if (share >= 1) return anyHeld ? held : Infinity;
      if (tally === null) return shareLeft(share, held, 0);
      const lentBefore = replaced?.items.find((lent) => lent.item === item)?.count ?? 0;
      const reopened = Math.max(0, lentBefore - (replaced?.taken.get(item) ?? 0));
      return tally.lendLimit(this.deps.persona, asker, item, { share, held, reopened });
    };
  }

  /** Writes my loans into the tally: a new one, what an ended one's takes gave (the rest goes back), a take that landed late. */
  syncTally(): void {
    const tally = this.deps.tally();
    if (tally === null) return;
    const open = new Set(this.openLoans());
    for (const loan of open) this.loans.add(loan);
    for (const loan of this.loans) {
      const isOpen = open.has(loan);
      // Each kind asked, not only those the loan still holds: one it was lowered out of gives its count back.
      for (const { item } of loan.ask.items) tally.countLent(loan.ask.asker, item, loan, { count: isOpen ? heldOf(loan.items, item) : loan.taken.get(item) ?? 0, open: isOpen });
      // A take in flight at the loan's end has a grant's length more to land.
      if (this.deps.now() >= loan.lentAt + 2 * this.grantMs()) this.loans.delete(loan);
    }
  }

  /** My open loans of my own goods: an asker's goods given back are none of what I lend. */
  private openLoans(): readonly ChestLoan[] {
    const { board, persona, now } = this.deps;
    return board.loansBy(persona.username, now(), this.grantMs()).filter((loan) => loan.ask.back !== true);
  }

  private grantMs(): number {
    return this.deps.persona.settings.relations.chestGrantMinutes * MINUTE_MS;
  }
}
