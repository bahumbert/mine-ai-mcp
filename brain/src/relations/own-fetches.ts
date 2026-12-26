// What a hand-off goes to get for itself (out of my own chests, or crafted and gathered for a give): counted, so it pays no trade.
import type { ItemCount } from "./types.ts";

/** How many ticks a gain still counts as a hand-off's after it ended: the tick that reads its last pick-up may run late. */
export const TICKS_AFTER_HANDOFF = 2;

/**
 * How many of each item a fetch of mine may still bring. Counted, not named: while I fetch 8 bread, a partner who owes me
 * bread may pay theirs, and what reaches the bag beyond the 8 is that payment. A fetch that brings less than it went for
 * leaves the rest open for `TICKS_AFTER_HANDOFF` ticks more. Memory only.
 */
export class OwnFetches {
  private readonly left = new Map<string, number>();
  /** The ticks for which `left` still counts; no end while a fetch runs. */
  private ticks = 0;

  /** A fetch of `items` starts. What the last one brought and no tick has read yet stays counted. */
  start(items: readonly ItemCount[]): void {
    for (const { item, count } of items) this.left.set(item, (this.left.get(item) ?? 0) + count);
    this.ticks = Infinity;
  }

  /** That fetch ended, whatever it brought. */
  over(): void {
    if (this.ticks === Infinity) this.ticks = TICKS_AFTER_HANDOFF;
  }

  /** No tick counts gains for now: nothing is left to read of a fetch that is over. */
  forget(): void {
    if (this.ticks !== Infinity) this.clear();
  }

  /** A counted tick, called with a gain or none: which of its `gains` are the fetch's. */
  take(gains: readonly ItemCount[]): ItemCount[] {
    const mine = gains.map(({ item, count }) => ({ item, count: Math.min(count, this.left.get(item) ?? 0) })).filter(({ count }) => count > 0);
    for (const { item, count } of mine) this.left.set(item, (this.left.get(item) ?? 0) - count);
    this.ticks -= 1;
    if (this.ticks <= 0) this.clear();
    return mine;
  }

  private clear(): void {
    this.left.clear();
    this.ticks = 0;
  }
}
