// What I take out of a chest lent to me, or put into one, pays my open requests for those goods (live run 19).
import type { ChestBoard } from "./chest-board.ts";

export class LoanPayments {
  /** Per loan, how many items its takes had given at the last look: only a later take pays, so a later ask stays open. */
  private readonly seen = new Map<number, number>();

  constructor(private readonly self: string, private readonly board: Pick<ChestBoard, "loansTo">, private readonly paid: (owner: string, items: readonly string[]) => void) {}

  look(): void {
    for (const { id, ask, taken } of this.board.loansTo(this.self)) {
      const total = [...taken.values()].reduce((sum, count) => sum + count, 0);
      if (total <= (this.seen.get(id) ?? 0)) continue;
      this.seen.set(id, total);
      this.paid(ask.owner, [...taken.keys()]);
    }
  }
}
