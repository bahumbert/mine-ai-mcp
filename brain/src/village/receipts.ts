// What a poster's bag shows of the needs it posted (collaboration S2b, spec D5): which needs and items it still waits
// for, and which of its new gains belong to them. The needs themselves are the village board's (`need-board.ts`).
import type { ItemCount } from "../runtime-client.ts";
import { countOf, lyingAtFeet, mostReceived, storedOf, type Need } from "./need.ts";

/** What a poster's bag may still show for its needs: the needs, and their items. */
export interface AwaitedReceipts {
  readonly ids: ReadonlySet<string>;
  readonly items: ReadonlySet<string>;
}

/** What of an ended need the taker saw the poster take and the poster's bag has not shown yet. */
interface Unseen {
  readonly id: string;
  readonly poster: string;
  readonly taker: string;
  readonly item: string;
  count: number;
  readonly at: number;
}

/** How long an ended need's items the taker saw taken may take to show in the poster's bag (a slow tick, a lagging server). */
const UNSEEN_MS = 60_000;

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export class ReceiptBook {
  private unseen: Unseen[] = [];

  /** `needs`: the board's open needs, read as they stand; `given`: the poster's running total of one item of a need. */
  constructor(private readonly needs: ReadonlyMap<string, Need>, private readonly given: (id: string, item: string, count: number) => void) {}

  /** The poster's taken needs with items still to reach its bag, and the ended ones whose items it has not seen yet. */
  awaitedBy(poster: string): AwaitedReceipts {
    const ids = new Set<string>();
    const items = new Set<string>();
    for (const need of this.needs.values()) {
      if (need.taker === null || !same(need.poster, poster)) continue;
      for (const wanted of need.items) {
        if (countOf(need.received, wanted.item) >= wanted.count - storedOf(need, wanted.item)) continue;
        ids.add(need.id);
        items.add(wanted.item);
      }
    }
    for (const row of this.unseen) {
      if (!same(row.poster, poster)) continue;
      ids.add(row.id);
      items.add(row.item);
    }
    return { ids, items };
  }

  /**
   * What of `gains`, new in the poster's bag, belongs to its needs, reported to each and returned (spec D5: no trade pays
   * with it). Only the needs of `watched` count, those awaited at the poster's previous look (what came before is no
   * delivery), and only those whose taker is in `near` (lower case): with the taker away, the poster got it some other way,
   * except what the taker left at the poster's feet (`dueAtFeet`). While a trade has the taker owe the item too (`owed`), a
   * need takes only what its errand hands over right then, reported or left.
   */
  receive(poster: string, gains: readonly ItemCount[], watched: ReadonlySet<string>, near: ReadonlySet<string>, owed?: (taker: string, item: string) => boolean): ItemCount[] {
    const left = new Map<string, number>();
    for (const { item, count } of gains) left.set(item, (left.get(item) ?? 0) + count);
    const taken = new Map<string, number>();
    const take = (item: string, upTo: number): number => {
      const got = Math.max(0, Math.min(upTo, left.get(item) ?? 0));
      if (got === 0) return 0;
      left.set(item, left.get(item)! - got);
      taken.set(item, (taken.get(item) ?? 0) + got);
      return got;
    };
    const takerNear = (need: Need): boolean => near.has(need.taker!.toLowerCase());
    for (const { id, items } of [...this.needs.values()].filter((need) => need.taker !== null && same(need.poster, poster) && watched.has(need.id) && (takerNear(need) || lyingAtFeet(need).length > 0))) {
      for (const { item, count } of items) {
        // Read again: the report before this one may have ended the need.
        const need = this.needs.get(id);
        if (need === undefined) break;
        const had = countOf(need.received, item);
        const got = take(item, mostReceived(need, item, takerNear(need) ? count : 0, owed) - had);
        if (got > 0) this.given(id, item, had + got);
      }
    }
    for (const row of this.unseen) {
      if (same(row.poster, poster) && near.has(row.taker.toLowerCase()) && watched.has(row.id)) row.count -= take(row.item, row.count);
    }
    this.unseen = this.unseen.filter((row) => row.count > 0);
    return [...taken].map(([item, count]) => ({ item, count }));
  }

  /** A need ended at `at`: what the taker saw the poster take and its bag has not shown is still awaited for a while. */
  ended(need: Need, at: number): void {
    for (const { item } of need.items) {
      const count = countOf(need.taken, item) - countOf(need.received, item);
      if (need.taker !== null && count > 0) this.unseen.push({ id: need.id, poster: need.poster, taker: need.taker, item, count, at });
    }
  }

  /** A poster left the board: nothing of it is awaited any more. */
  forget(poster: string): void {
    this.unseen = this.unseen.filter((row) => !same(row.poster, poster));
  }

  /** Drops what was awaited of ended needs for too long at `now`. */
  expire(now: number): void {
    this.unseen = this.unseen.filter((row) => now - row.at <= UNSEEN_MS);
  }
}
