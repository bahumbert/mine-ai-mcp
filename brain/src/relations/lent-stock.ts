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

  has(at: Position, item: string): boolean {
    return (this.left.get(stackKey(at, item)) ?? 0) > 0;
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

/** What is counted out of `rows`, the takings first and then each loan in turn, and what that leaves in each chest. */
function countedOut(loans: readonly ChestLoan[], rows: readonly HeldStock[], takings: readonly LentTaking[], replaced?: string): { readonly lent: readonly LentItem[]; readonly stock: ChestStock } {
  const stock = new ChestStock(rows);
  const gone = goneFrom(stock, rows, takings);
  const wants = loans.flatMap((loan) => leftToTake(loan).map(({ item, count }) => ({ borrower: loan.ask.asker, item, count, places: namedBy(loan).filter((place) => stock.has(place, item)) })));
  // A loan with few chests that still hold the item has few places to take from, so it is counted before one with many.
  wants.sort((a, b) => Number(a.borrower === replaced) - Number(b.borrower === replaced) || a.places.length - b.places.length);
  const lent = wants.map(({ borrower, item, count, places }) => ({ partner: borrower, item, count: places.reduce((sum, place) => sum + stock.take(place, item, count - sum), 0) }));
  return { stock, lent: [...gone, ...lent.filter(({ count }) => count > 0)] };
}

/**
 * What of `rows` is out on my loans, per borrower and item: what `takings` took that the rows still show, then what each
 * loan of `loans` still lets its borrower take, out of the chests its yes named. No item of a chest is counted twice.
 * `replaced` is the asker a new yes would replace the loan of: it takes from what the others leave.
 */
export const outOnLoan = (loans: readonly ChestLoan[], rows: readonly HeldStock[], takings: readonly LentTaking[] = [], replaced?: string): readonly LentItem[] =>
  countedOut(loans, rows, takings, replaced).lent;

/** `places` with only what a new yes to `asker` may name: what no taking and no loan to another holds of each chest. */
export function namableFor(asker: string, places: readonly ChestPlace[], rows: readonly HeldStock[], loans: readonly ChestLoan[], takings: readonly LentTaking[]): readonly ChestPlace[] {
  const { stock } = countedOut(loans.filter((loan) => loan.ask.asker !== asker), rows, takings);
  return places.map((place) => ({ ...place, items: place.items.map(({ item, count }) => ({ item, count: stock.take(place, item, count) })).filter(({ count }) => count > 0) }));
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
  /** Set only when less than asked is lent: the rest is kept for a deal, or past the asker's share. */
  readonly lend?: readonly ItemCount[];
  /** Set when the asker's share lends less than the deals would allow. */
  readonly limited?: true;
  readonly places: readonly ChestPlace[];
}

/** The most the asker's share lends of `item` (`lend-share.ts`): `held` is what is free of it, `anyHeld` whether any asked item is. */
export type LendLimit = (item: string, held: number, anyHeld: boolean) => number;

/**
 * What of `asked` can be lent from `places` (nearest first), `free` being what no deal keeps of an item. Where none of what
 * the chests hold is kept, all that was asked is lent; else only what is left over, never more than asked; and never more
 * than `limit` allows. The chests named are cut from `namable` (`places` without what is out of them), farthest first: the
 * nearer ones are what a deal fetches.
 */
export function lendable(asked: readonly ItemCount[], places: readonly ChestPlace[], free: (item: string) => number, namable: readonly ChestPlace[] = places, limit: LendLimit = () => Infinity): Lendable {
  const found = asked.map(({ item, count }) => {
    const stored = places.flatMap((place) => place.items).filter((stack) => stack.item === item).reduce((sum, stack) => sum + stack.count, 0);
    return { item, count, stored, open: Math.max(0, Math.min(stored, free(item))) };
  });
  const anyHeld = found.some(({ open }) => open > 0);
  const counts = found.map(({ item, count, stored, open }) => {
    const unowed = open < stored ? Math.min(count, open) : count;
    const lend = Math.min(unowed, limit(item, open, anyHeld));
    return { item, held: open, lend, cut: lend < count, kept: open < stored, limited: lend < unowed };
  });
  const lent = counts.map(({ item, lend }) => ({ item, count: lend })).filter(({ count }) => count > 0);
  const cuts = counts.some(({ cut }) => cut);
  const left = new Map(counts.map(({ item, held }) => [item, held]));
  const cut = [...namable].reverse().map((place) => ({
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
    ...(counts.some(({ limited }) => limited) && { limited: true as const }),
    places: cut.filter((place) => place.items.length > 0),
  };
}
