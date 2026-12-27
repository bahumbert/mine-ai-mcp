// What I take out of a chest lent to me, or put into one, pays my open requests for those goods (live run 19).
import type { ChestBoard } from "./chest-board.ts";

/** Reads the loans made to me at each look and pays what was moved since the last one. */
export class LoanPayments {
  /** Per loan, the count of each item at the last look: only an item that moved since pays, so a later ask stays open. */
  private readonly seen = new Map<number, ReadonlyMap<string, number>>();

  constructor(private readonly self: string, private readonly board: Pick<ChestBoard, "loansTo">, private readonly paid: (owner: string, items: readonly string[]) => void) {}

  look(): void {
    for (const { id, ask, taken } of this.board.loansTo(this.self)) {
      const before = this.seen.get(id);
      const moved = [...taken].filter(([item, count]) => count > (before?.get(item) ?? 0)).map(([item]) => item);
      if (moved.length === 0) continue;
      this.seen.set(id, new Map(taken));
      this.paid(ask.owner, moved);
    }
  }
}
