// What I take out of a chest lent to me, or put into one, pays my open requests for those goods (live run 19).
import type { ChestBoard } from "./chest-board.ts";

/** Pays at each look what my uses of others' chests moved since the last one, also on a loan ended meanwhile. */
export class LoanPayments {
  constructor(private readonly self: string, private readonly board: Pick<ChestBoard, "takeGains">, private readonly paid: (owner: string, items: readonly string[]) => void) {}

  look(): void {
    // One payment an owner a look, whatever number of uses moved it; only what moved since pays, so a later ask stays open.
    const moved = new Map<string, Set<string>>();
    for (const { owner, items } of this.board.takeGains(this.self)) moved.set(owner, new Set([...(moved.get(owner) ?? []), ...items]));
    for (const [owner, items] of moved) this.paid(owner, [...items]);
  }
}
