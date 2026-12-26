// What a withdrawal brings from a chest into the bag: no trade counts it as paid, by count, whatever a partner hands over beside it.
import type { BotSnapshot } from "../runtime-client.ts";
import { carriedOf } from "./items.ts";
import { mergeCounts } from "./trade.ts";
import type { ItemCount } from "./types.ts";

/** An answered withdrawal is looked for in this many ticks: the first may have read the bag before it. */
const TICKS_TO_ARRIVE = 2;

/** One item a withdrawal is out to take. */
interface Taking {
  readonly item: string;
  /** How many of it the ticks have not seen come in yet. */
  left: number;
  /** What the bag holds without those. */
  held: number;
  /** How many of the ticks' gains were read as these. */
  seen: number;
  /** The ticks left to see them; null while the chest has not answered. */
  ticks: number | null;
}

export class ChestTakings {
  private takings: Taking[] = [];
  /** Gains read as a chest's that it did not give: they came from somewhere else. */
  private notFromChest: ItemCount[] = [];

  /**
   * A withdrawal begins, at its chest: up to `asked` of what the bag gains until it ends is mine (`carried`: the bag before
   * it). What it returns is told what the chest is known to have given.
   */
  begin(asked: readonly ItemCount[], carried: BotSnapshot["inventory"]): (gave: readonly ItemCount[]) => void {
    const begun = mergeCounts([], asked).map(({ item, count }): Taking => ({ item, left: count, held: carriedOf(carried, item), seen: 0, ticks: null }));
    this.takings.push(...begun);
    return (gave) => {
      for (const taking of begun) {
        const count = gave.filter(({ item }) => item === taking.item).reduce((sum, given) => sum + given.count, 0);
        if (taking.seen > count) this.notFromChest.push({ item: taking.item, count: taking.seen - count });
        taking.left = Math.max(0, count - taking.seen);
        taking.ticks = TICKS_TO_ARRIVE;
      }
    };
  }

  /** How many of a tick's gain of `item` came out of a chest. */
  ofGain(item: string, count: number): number {
    let mine = 0;
    for (const taking of this.takings.filter((t) => t.item === item)) mine += seeIn(taking, count - mine);
    return mine;
  }

  /** What earlier ticks read as a chest's and was not, once. */
  takeBack(): readonly ItemCount[] {
    const back = this.notFromChest;
    this.notFromChest = [];
    return back;
  }

  /** Gains are counted from this bag on: what it already holds of the chests' is no later gain, nor is what was wrongly read as theirs. */
  foundBack(carried: BotSnapshot["inventory"]): void {
    for (const taking of this.takings) seeIn(taking, Math.max(0, carriedOf(carried, taking.item) - taking.held));
    this.notFromChest = [];
  }

  /** A tick has read the bag: an answered withdrawal is waited for one tick less. */
  tickOver(): void {
    for (const taking of this.takings) if (taking.ticks !== null) taking.ticks -= 1;
    this.takings = this.takings.filter(({ ticks }) => ticks === null || ticks > 0);
  }
}

/** Reads up to `count` arrived items as the taking's; answers how many are. */
function seeIn(taking: Taking, count: number): number {
  const seen = Math.min(taking.left, count);
  taking.left -= seen;
  taking.held += seen;
  taking.seen += seen;
  return seen;
}
