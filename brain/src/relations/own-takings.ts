// What one action of mine brings into the bag (a withdrawal, a gather, a craft): no trade counts it as paid, by count, whatever a partner hands over beside it.
import type { BotSnapshot } from "../runtime-client.ts";
import { carriedOf } from "./items.ts";
import { mergeCounts } from "./trade.ts";
import type { ItemCount } from "./types.ts";

/** What an answered action brought is looked for in this many ticks: the first may have read the bag before it. */
const TICKS_TO_ARRIVE = 2;

/** One item an action is out to bring. */
interface Taking {
  readonly item: string;
  /** How many of what comes in are read as these, by the ticks still to come. */
  left: number;
  /** What the bag holds of the item as far as the ticks have read it since the action began, whoever it came from. */
  held: number;
  /** How many of the ticks' gains were read as these. */
  seen: number;
  /** Each tick's gain read as these: how many, and the players (lower case) who stood near me then. */
  readonly gains: { readonly count: number; readonly near: ReadonlySet<string> }[];
  /** The ticks left to see them; null while the action has not answered. */
  ticks: number | null;
}

/**
 * Who may have handed over `others` of what came in: the one group of players near whose gains together hold them (a
 * payment comes in one part or several); with no such group, or two, everybody who stood near at any gain.
 */
function nearAt(gains: Taking["gains"], others: number): ReadonlySet<string> {
  const groups = new Map<string, { readonly near: ReadonlySet<string>; readonly sum: number }>();
  for (const { count, near } of gains.filter((gain) => gain.near.size > 0)) {
    const group = [...near].sort().join("\n");
    groups.set(group, { near, sum: (groups.get(group)?.sum ?? 0) + count });
  }
  const [only, second] = [...groups.values()].filter(({ sum }) => sum >= others);
  return only !== undefined && second === undefined ? only.near : new Set(gains.flatMap(({ near }) => [...near]));
}

/**
 * Goods that came in while an action of mine ran, and that it did not bring: somebody else's, one of those near me when they
 * did (`near`: lower case, see `nearAt`), or of those near me now when no tick has read some of them yet (`unread`).
 */
export interface NotMine extends ItemCount {
  readonly near: ReadonlySet<string>;
  readonly unread: boolean;
}

/** Told what an action is known to have brought, and the bag as it answered (null when that could not be read). */
export type Answered = (gave: readonly ItemCount[], after?: BotSnapshot["inventory"] | null) => void;

export class OwnTakings {
  private takings: Taking[] = [];
  private notMine: NotMine[] = [];

  /**
   * An action that brings items begins, where it can bring them: up to `asked` of what the bag gains until it ends is mine
   * (`carried`: the bag before it; a count nobody knows yet is `Infinity`). It ends with what it is known to have brought:
   * what else the bag gained meanwhile, read by a tick or not, is not mine.
   */
  begin(asked: readonly ItemCount[], carried: BotSnapshot["inventory"]): Answered {
    const begun = mergeCounts([], asked).map(({ item, count }): Taking => ({ item, left: count, held: carriedOf(carried, item), seen: 0, gains: [], ticks: null }));
    this.takings.push(...begun);
    return (gave, after = null) => {
      for (const taking of begun) this.answer(taking, gave.filter(({ item }) => item === taking.item).reduce((sum, given) => sum + given.count, 0), after);
    };
  }

  private answer(taking: Taking, count: number, after: BotSnapshot["inventory"] | null): void {
    // An earlier action's goods no tick has read yet are not this one's.
    const awaited = this.takings.filter((t) => t !== taking && t.item === taking.item && t.ticks !== null).reduce((sum, t) => sum + t.left, 0);
    const unread = after === null ? 0 : Math.max(0, carriedOf(after, taking.item) - taking.held - awaited);
    const others = Math.max(0, taking.seen + unread - count);
    if (others > 0) this.notMine.push({ item: taking.item, count: others, near: nearAt(taking.gains, others), unread: unread > 0 });
    // What no tick has read is answered for now, so the tick that does counts none of it again.
    taking.left = Math.max(unread, count - taking.seen);
    taking.ticks = TICKS_TO_ARRIVE;
  }

  /** How many of a tick's gain of `item` my actions brought, less the `known` it already counted as mine. `near`: who stood near me then. */
  ofGain(item: string, count: number, known: number, near: ReadonlySet<string>): number {
    let mine = 0;
    for (const taking of this.takings.filter((t) => t.item === item)) {
      const seen = Math.min(taking.left, count - known - mine);
      taking.left -= seen;
      taking.seen += seen;
      taking.held += count;
      if (seen > 0) taking.gains.push({ count: seen, near });
      mine += seen;
    }
    return mine;
  }

  /** Whether some of what came in while an action still runs may be `player`'s (lower case), who stood near me then. */
  mayBe(item: string, player: string): boolean {
    return this.takings.some((t) => t.item === item && t.ticks === null && t.gains.some(({ near }) => near.has(player)));
  }

  /** What was read as mine and was not, once. */
  takeBack(): readonly NotMine[] {
    const back = this.notMine;
    this.notMine = [];
    return back;
  }

  /** Gains are counted from this bag on: what it already holds of my actions' is no later gain, nor is what was wrongly read as theirs. */
  foundBack(carried: BotSnapshot["inventory"]): void {
    for (const taking of this.takings) {
      const found = Math.min(taking.left, Math.max(0, carriedOf(carried, taking.item) - taking.held));
      taking.left -= found;
      taking.seen += found;
      taking.held += found;
    }
    this.notMine = [];
  }

  /** A tick has read the bag: an answered action's goods are waited for one tick less. */
  tickOver(): void {
    for (const taking of this.takings) if (taking.ticks !== null) taking.ticks -= 1;
    this.takings = this.takings.filter(({ ticks }) => ticks === null || ticks > 0);
  }
}
