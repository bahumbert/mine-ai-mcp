// How much of my chests an asker may borrow, and my loans in the same tally as its orders (plan
// 2026-12-26-collab-share-and-lend Task 5a): an open loan counts all it lends, one that ended only what its takes gave.
import { isTrusted, shareLeft } from "../order-consent.ts";
import type { Persona } from "../persona.ts";
import type { ChestBoard, ChestLoan } from "./chest-board.ts";
import type { KeptStock } from "./handoff-run.ts";
import type { LendLimit } from "./lent-stock.ts";
import { orderShare } from "./score.ts";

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
  readonly tally: () => Pick<KeptStock, "lendLimit" | "recordLent" | "releaseLent"> | null;
}

export class LendShares {
  /** Per loan of mine, per item: what the tally counts for it. */
  private readonly counted = new Map<ChestLoan, Map<string, number>>();

  constructor(private readonly deps: LendSharesDeps) {}

  /** The part of what my chests hold that `asker` may borrow: all for a trusted name, else the share an order of its has. */
  of(asker: string): number {
    const { persona, rating, memberOf } = this.deps;
    return isTrusted(persona, asker) ? 1 : orderShare(rating(asker), persona.settings.relations.score, memberOf(asker));
  }

  /**
   * The most a yes to `asker` may lend of each item. With the whole share, what the chests hold of it, or all that was asked
   * where they hold none of anything asked (my record of them may be old). Else the share, less what went to it lately: the
   * loan a yes replaces gives back what was not taken.
   */
  limit(asker: string): LendLimit {
    this.count();
    const share = this.of(asker);
    const tally = this.deps.tally();
    const replaced = this.openLoans().find((loan) => loan.ask.asker.toLowerCase() === asker.toLowerCase());
    return (item, held, anyHeld) => {
      if (share >= 1) return anyHeld ? held : Infinity;
      if (tally === null) return shareLeft(share, held, 0);
      const reopened = replaced === undefined ? 0 : (this.counted.get(replaced)?.get(item) ?? 0) - (replaced.taken.get(item) ?? 0);
      return tally.lendLimit(this.deps.persona, asker, item, { share, held, reopened });
    };
  }

  /** Brings the tally in step with my loans: a new one is counted, an ended one gives back what no take gave, a late take counts. */
  count(): void {
    const tally = this.deps.tally();
    if (tally === null) return;
    const open = new Set(this.openLoans());
    for (const loan of open) if (!this.counted.has(loan)) this.counted.set(loan, new Map());
    for (const [loan, counted] of this.counted) {
      for (const { item, count } of loan.items) {
        const due = open.has(loan) ? count : loan.taken.get(item) ?? 0;
        const more = due - (counted.get(item) ?? 0);
        if (more > 0) tally.recordLent(loan.ask.asker, item, more);
        else if (more < 0) tally.releaseLent(loan.ask.asker, item, -more);
        counted.set(item, due);
      }
      // A take in flight at the loan's end has a grant's length more to land.
      if (this.deps.now() >= loan.lentAt + 2 * this.grantMs()) this.counted.delete(loan);
    }
  }

  private openLoans(): readonly ChestLoan[] {
    const { board, persona, now } = this.deps;
    return board.loansBy(persona.username, now(), this.grantMs());
  }

  private grantMs(): number {
    return this.deps.persona.settings.relations.chestGrantMinutes * MINUTE_MS;
  }
}
