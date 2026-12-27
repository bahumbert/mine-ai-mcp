// What is out on loan from my chests, and what of them is free to lend: the two sides of one count with the trades (`holdsOf`).
import { chestKey, type HeldStock } from "../gathering/chest-stock.ts";
import type { Position } from "../runtime-client.ts";
import { leftToTake, type ChestLoan, type ChestPlace } from "./chest-board.ts";
import type { OwedItem } from "./items.ts";
import { storedOf } from "./own-chests.ts";
import type { ItemCount } from "./types.ts";

/** An item still out on loan, and who may take it. */
export type LentItem = Pick<OwedItem, "partner" | "item" | "count">;

/** What `loans` still let their borrowers take out of `rows`, per borrower and item: no more than the chests a yes named hold there. */
export function outOnLoan(loans: readonly ChestLoan[], rows: readonly HeldStock[]): readonly LentItem[] {
  return loans.flatMap((loan) => {
    const { answer, asker } = loan.ask;
    const named = new Set(answer?.lend === "yes" ? answer.places.map(chestKey) : []);
    const there = rows.filter((row) => named.has(chestKey(row)));
    return leftToTake(loan).map(({ item, count }) => ({ partner: asker, item, count: Math.min(count, storedOf(there, item)) })).filter(({ count }) => count > 0);
  });
}

/**
 * What of `item` a yes to `asker` can lend from `rows`: what no deal keeps (`free`), with its own open loan back (the yes
 * replaces it), and never what the chests hold for another's loan, which the bag cannot cover.
 */
export function freeToLend(item: string, asker: string, rows: readonly HeldStock[], loans: readonly LentItem[], free: number): number {
  const lentTo = (own: boolean) => loans.filter((loan) => loan.item === item && (loan.partner === asker) === own).reduce((sum, loan) => sum + loan.count, 0);
  return Math.min(free + lentTo(true), storedOf(rows, item) - lentTo(false));
}

/** The stacks of `places` as rows of own stock, seen from `from`. */
export const rowsOf = (places: readonly ChestPlace[], from: Position): readonly HeldStock[] =>
  places.flatMap(({ x, y, z, blockName, items }) => items.map(({ item, count }) => ({ x, y, z, blockName, item, count, distance: Math.hypot(x - from.x, z - from.z) })));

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
 * What of `asked` can be lent from `places`, `free` being what no deal keeps of an item. Where none of what the chests
 * hold is kept, they are shown whole and all that was asked is lent; else only what is left over, never more than asked.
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
  const cut = places.map((place) => ({
    ...place,
    items: place.items.flatMap(({ item, count }) => {
      const shown = Math.min(count, left.get(item) ?? 0);
      left.set(item, (left.get(item) ?? 0) - shown);
      return shown > 0 ? [{ item, count: shown }] : [];
    }),
  }));
  return {
    held: counts.map(({ item, held }) => ({ item, count: held })),
    ...(counts.some(({ kept }) => kept) && { kept: cuts && lent.length === 0 ? "all" as const : "part" as const }),
    ...(cuts && { lend: lent }),
    places: cut.filter((place) => place.items.length > 0),
  };
}
