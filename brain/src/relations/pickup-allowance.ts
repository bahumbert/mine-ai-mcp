// How much of each item a trade may still be credited: no more than the bot picked up from the ground, when the runtime counts it all.
import type { BotSnapshot } from "../runtime-client.ts";
import type { ItemCount } from "./types.ts";

export class PickupAllowance {
  /** The connection the first counted status came from: its totals and what was spent of them belong together. */
  private session: string | null = null;
  /** The totals of the last status read; null while there is no cap. */
  private picked: Readonly<Record<string, number>> | null = null;
  /** Item -> how many have been credited to a trade, or kept for one, since the first counted status. */
  private readonly spent = new Map<string, number>();

  /** A tick's status: the cap holds only while it has a whole count of the first connection seen. */
  read({ pickedUp }: Pick<BotSnapshot, "pickedUp">): void {
    this.session ??= pickedUp?.session ?? null;
    this.picked = pickedUp !== undefined && pickedUp.complete && pickedUp.session === this.session ? pickedUp.items : null;
  }

  /** Of `items`, what pickups not yet spent cover; all of them with no cap. */
  cap(items: readonly ItemCount[]): ItemCount[] {
    const picked = this.picked;
    if (picked === null) return [...items];
    return items.flatMap(({ item, count }) => {
      const left = Math.min(count, (picked[item] ?? 0) - (this.spent.get(item) ?? 0));
      return left > 0 ? [{ item, count: left }] : [];
    });
  }

  /** These were credited or kept: the pickups behind them cover nothing else. */
  spend(items: readonly ItemCount[]): void {
    for (const { item, count } of items) this.spent.set(item, (this.spent.get(item) ?? 0) + count);
  }
}
