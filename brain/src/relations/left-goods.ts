// What a bot of this brain put in another's chest on a yes and has not taken since, chest by chest (plan
// 2026-12-23-collab-s2a-chests-a2 Task 33a). In memory, as the chest board: after a restart an ask is an ordinary one.
import { sameDimension } from "../bot-data-sql.ts";
import type { KnownContainer, Position } from "../runtime-client.ts";
import type { ChestPlace } from "./chest-board.ts";
import type { ItemCount } from "./types.ts";

/** Whose chests, who put the goods in them and in which dimension: an ask carries all three. */
export interface Pair {
  readonly owner: string;
  readonly asker: string;
  readonly dimension: string;
}

/** One item left in one chest. */
export interface LeftCell extends Pair, Position {
  readonly blockName: string;
  readonly item: string;
  readonly count: number;
  /** When it was put (ISO wall time): only a sight of the chest newer than this says what became of it. */
  readonly at: string;
}

const samePair = (cell: Pair, pair: Pair): boolean =>
  cell.owner.toLowerCase() === pair.owner.toLowerCase() && cell.asker.toLowerCase() === pair.asker.toLowerCase() && sameDimension(cell.dimension, pair.dimension);

export const sameChest = (a: Position, b: Position): boolean => a.x === b.x && a.y === b.y && a.z === b.z;

/** How many of `item` the stacks `held` come to. */
export const heldOf = (held: readonly ItemCount[], item: string): number => held.filter((stack) => stack.item === item).reduce((sum, { count }) => sum + count, 0);

export class LeftGoods {
  private readonly cells: LeftCell[] = [];

  /** What `pair`'s asker has left in the owner's chests. */
  of(pair: Pair): readonly LeftCell[] {
    return this.cells.filter((cell) => samePair(cell, pair));
  }

  /** What `asker` has left in anyone's chests of `dimension`. */
  by(asker: string, dimension: string): readonly LeftCell[] {
    return this.cells.filter((cell) => cell.asker.toLowerCase() === asker.toLowerCase() && sameDimension(cell.dimension, dimension));
  }

  /**
   * A put leave's deposit put `items` in `chest`, by the runtime's count. `held`: what the chest holds after it, as the
   * asker saw it, when it could be read: no more of an item is kept as left than that, so goods the owner took out since
   * an earlier put are not counted again.
   */
  put({ owner, asker, dimension }: Pair, { x, y, z, blockName }: Position & { readonly blockName: string }, items: readonly ItemCount[], at: string, held?: readonly ItemCount[]): void {
    for (const { item, count } of items) {
      if (count <= 0) continue;
      const before = this.of({ owner, asker, dimension }).find((cell) => cell.item === item && sameChest(cell, { x, y, z }));
      const sum = (before?.count ?? 0) + count;
      const left = held === undefined ? sum : Math.min(sum, heldOf(held, item));
      if (before !== undefined) this.lower(before, left, at);
      else if (left > 0) this.cells.push({ owner, asker, dimension, x, y, z, blockName, item, count: left, at });
    }
  }

  /** Whether every count of `items` is at most what is left: an ask of them is one back. */
  covers(pair: Pair, items: readonly ItemCount[]): boolean {
    const left = this.of(pair);
    return items.length > 0 && items.every(({ item, count }) => left.filter((cell) => cell.item === item).reduce((sum, cell) => sum + cell.count, 0) >= count);
  }

  /** The chests a yes to an ask back names: where `items` were left, no more of each than asked. */
  places(pair: Pair, items: readonly ItemCount[]): readonly ChestPlace[] {
    const rest = new Map(items.map(({ item, count }) => [item, count]));
    const places = new Map<string, ChestPlace>();
    for (const { x, y, z, blockName, item, count } of this.of(pair)) {
      const asked = rest.get(item) ?? 0;
      const out = Math.min(count, asked);
      if (out === 0) continue;
      rest.set(item, asked - out);
      const at = `${x} ${y} ${z}`;
      const place = places.get(at) ?? { x, y, z, blockName, items: [] };
      places.set(at, { ...place, items: [...place.items, { item, count: out }] });
    }
    return [...places.values()];
  }

  /** A take out of the owner's chest at `chest` gave `gave`: lowered there first, then in the item's other chests. */
  took(pair: Pair, chest: Position, gave: readonly ItemCount[]): void {
    for (const { item, count } of gave) {
      const cells = this.of(pair).filter((cell) => cell.item === item);
      let rest = count;
      for (const cell of cells.toSorted((a, b) => Number(sameChest(b, chest)) - Number(sameChest(a, chest)))) {
        const out = Math.min(cell.count, rest);
        rest -= out;
        this.lower(cell, cell.count - out);
      }
    }
  }

  /** `chest` is gone: nothing is left there. No later sight of it can say so, the runtime forgets a chest that is gone. */
  gone(pair: Pair, chest: Position): void {
    for (const cell of this.of(pair)) if (sameChest(cell, chest)) this.lower(cell, 0);
  }

  /** `chests` as last seen: one seen after the put lowers what is left there to what it holds. */
  seen(pair: Pair, chests: readonly KnownContainer[]): void {
    for (const cell of this.of(pair)) {
      const chest = chests.find((known) => sameChest(known, cell));
      if (chest?.observedAt === undefined || chest.observedAt <= cell.at) continue;
      this.lower(cell, Math.min(cell.count, heldOf(chest.items ?? [], cell.item)));
    }
  }

  /** `cell` now holds `count`, gone at none; `putAt` dates it anew for a put. */
  private lower(cell: LeftCell, count: number, putAt: string = cell.at): void {
    if (count === cell.count && putAt === cell.at) return;
    const at = this.cells.indexOf(cell);
    if (count > 0) this.cells[at] = { ...cell, count, at: putAt };
    else this.cells.splice(at, 1);
  }
}
