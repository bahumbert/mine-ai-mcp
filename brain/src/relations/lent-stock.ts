// What is out on loan from my chests, and what of them is free to lend: the two sides of one count with the trades (`holdsOf`).
import { chestKey, type HeldStock } from "../gathering/chest-stock.ts";
import type { Position } from "../runtime-client.ts";
import { leftToTake, type ChestLoan, type ChestPlace, type LentTaking } from "./chest-board.ts";
import type { OwedItem } from "./items.ts";
import { storedOf } from "./own-chests.ts";
import type { ItemCount } from "./types.ts";

/** An item of my chests that is out on loan, and who has it: still to take, or (`gone`) taken and still shown by my record. */
export type LentItem = Pick<OwedItem, "partner" | "item" | "count"> & { readonly gone?: true };

/** One item of one chest. */
const stackKey = (at: Position, item: string): string => `${chestKey(at)} ${item}`;

/** What is left of each chest's items as the loans are counted out of it. */
class ChestStock {
  private readonly left = new Map<string, number>();

  constructor(rows: readonly HeldStock[]) {
    for (const row of rows) this.left.set(stackKey(row, row.item), (this.left.get(stackKey(row, row.item)) ?? 0) + row.count);
  }

  /** Takes up to `count` of the item out of the chest: what came out. */
  take(at: Position, item: string, count: number): number {
    const there = this.left.get(stackKey(at, item)) ?? 0;
    const out = Math.min(there, count);
    if (out > 0) this.left.set(stackKey(at, item), there - out);
    return out;
  }
}

/** What borrowers took that the record of the chest (`rows`) is too old to show. */
function goneFrom(stock: ChestStock, rows: readonly HeldStock[], takings: readonly LentTaking[]): LentItem[] {
  return takings.flatMap((taking) => {
    const row = rows.find((known) => stackKey(known, known.item) === stackKey(taking, taking.item));
    if (row === undefined || taking.at <= (row.observedAt ?? "")) return [];
    const count = stock.take(taking, taking.item, taking.count);
    return count > 0 ? [{ partner: taking.borrower, item: taking.item, count, gone: true as const }] : [];
  });
}

/** The chests a loan's yes named. */
const namedBy = ({ ask: { answer } }: ChestLoan): readonly ChestPlace[] => (answer?.lend === "yes" ? answer.places : []);

/**
 * What of `rows` is out on my loans, per borrower and item: what `takings` took that the rows still show, then what each
 * loan of `loans` still lets its borrower take, out of the chests its yes named. No item of a chest is counted twice.
 * `replaced` is the asker a new yes would replace the loan of: it takes from what the others leave.
 */
export function outOnLoan(loans: readonly ChestLoan[], rows: readonly HeldStock[], takings: readonly LentTaking[] = [], replaced?: string): readonly LentItem[] {
  const stock = new ChestStock(rows);
  const gone = goneFrom(stock, rows, takings);
  // A loan of few chests has few places to take from, so it is counted before one of many.
  const inTurn = [...loans].sort((a, b) => Number(a.ask.asker === replaced) - Number(b.ask.asker === replaced) || namedBy(a).length - namedBy(b).length);
  const lent = inTurn.flatMap((loan) => leftToTake(loan).map(({ item, count }) => {
    const found = namedBy(loan).reduce((sum, place) => sum + stock.take(place, item, count - sum), 0);
    return { partner: loan.ask.asker, item, count: found };
  }));
  return [...gone, ...lent.filter(({ count }) => count > 0)];
}

/**
 * What of `item` a yes to `asker` can lend from `rows`: what no deal keeps (`free`), with its own open loan back (the yes
 * replaces it; what it took of it is gone), and never what the chests hold for another's loan, which the bag cannot cover.
 */
export function freeToLend(item: string, asker: string, rows: readonly HeldStock[], loans: readonly LentItem[], free: number): number {
  const lentTo = (own: boolean) => loans.filter((loan) => loan.item === item && (loan.partner === asker && loan.gone !== true) === own).reduce((sum, loan) => sum + loan.count, 0);
  return Math.min(free + lentTo(true), storedOf(rows, item) - lentTo(false));
}

/** The stacks of `places` as rows of own stock, seen from `from`. */
export const rowsOf = (places: readonly ChestPlace[], from: Position): readonly HeldStock[] =>
  places.flatMap(({ x, y, z, blockName, items, observedAt }) => items.map(({ item, count }) => ({ x, y, z, blockName, item, count, distance: Math.hypot(x - from.x, z - from.z), ...(observedAt !== undefined && { observedAt }) })));

/** What a yes to an ask would lend, the counts the owner is shown of it, and the chests cut to those counts. */
export interface Lendable {
  readonly held: readonly ItemCount[];
  /** Set when a deal keeps some of what was asked for: all of it (no yes), or a part, so `held` is less than lies there. */
  readonly kept?: "all" | "part";
  /** Set only when less than asked is lent: the rest is kept for a deal. */
  readonly lend?: readonly ItemCount[];
  readonly places: readonly ChestPlace[];
}

/**
 * What of `asked` can be lent from `places` (nearest first), `free` being what no deal keeps of an item. Where none of what
 * the chests hold is kept, they are shown whole and all that was asked is lent; else only what is left over, never more
 * than asked, named from the farthest chest first: the nearer ones are what a deal fetches.
 */
export function lendable(asked: readonly ItemCount[], places: readonly ChestPlace[], free: (item: string) => number): Lendable {
  const counts = asked.map(({ item, count }) => {
    const stored = places.flatMap((place) => place.items).filter((stack) => stack.item === item).reduce((sum, stack) => sum + stack.count, 0);
    const open = Math.max(0, Math.min(stored, free(item)));
    const lend = open < stored ? Math.min(count, open) : count;
    return { item, held: open, lend, cut: lend < count, kept: open < stored };
  });
  const lent = counts.map(({ item, lend }) => ({ item, count: lend })).filter(({ count }) => count > 0);
  const cuts = counts.some(({ cut }) => cut);
  const left = new Map(counts.map(({ item, held }) => [item, held]));
  const cut = [...places].reverse().map((place) => ({
    ...place,
    items: place.items.flatMap(({ item, count }) => {
      const shown = Math.min(count, left.get(item) ?? 0);
      left.set(item, (left.get(item) ?? 0) - shown);
      return shown > 0 ? [{ item, count: shown }] : [];
    }),
  })).reverse();
  return {
    held: counts.map(({ item, held }) => ({ item, count: held })),
    // Kept "all": a deal keeps something and nothing of anything asked is free, so no yes is offered.
    ...(counts.some(({ kept }) => kept) && { kept: counts.every(({ held }) => held === 0) ? "all" as const : "part" as const }),
    ...(cuts && { lend: lent }),
    places: cut.filter((place) => place.items.length > 0),
  };
}
