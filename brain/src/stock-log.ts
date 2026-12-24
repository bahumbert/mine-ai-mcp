// The bot's stock: what it took from its chests and its old death piles, and what a death set aside (plan 2026-12-23-relation-score-range-a2 Task 4).
// Stock is what the bot holds that another player may trade for. What it fetches in the world is not stock; what it takes
// from a chest or gets back from its own death pile is. One log per bot: a step of a situation counts against the order beneath.
import type { Stacks } from "./gathering/stacks.ts";
import { carried } from "./gathering/stacks.ts";
import type { BotSnapshot } from "./runtime-client.ts";

/** The observed time of a death (`BotSnapshot.lastDeath`); undefined when no death was read. */
export type DeathAt = NonNullable<BotSnapshot["lastDeath"]>["observedAt"] | undefined;

export type StockEvent =
  | { readonly kind: "taken"; readonly item: string; readonly count: number }
  | { readonly kind: "recovered"; readonly item: string; readonly count: number; readonly deathAt: DeathAt }
  | { readonly kind: "died"; readonly deathAt: DeathAt };

/**
 * The stock of each item after `since`, from `start` (the levels at the order's start), folded in order: a take adds; a death
 * sets every level aside and starts from none; a pile of that same death gives back each item's set-aside level once (what
 * the pile held as stock is stock again, the rest of it is not); a pile of any other death adds its count.
 */
export function stockLevels(start: ReadonlyMap<string, number>, since: readonly StockEvent[]): ReadonlyMap<string, number> {
  const levels = new Map(start);
  const setAside = new Map<DeathAt, Map<string, number>>();
  for (const event of since) {
    if (event.kind === "taken") {
      levels.set(event.item, (levels.get(event.item) ?? 0) + event.count);
    } else if (event.kind === "died") {
      setAside.set(event.deathAt, new Map(levels));
      levels.clear();
    } else {
      const held = setAside.get(event.deathAt);
      if (held === undefined) {
        levels.set(event.item, (levels.get(event.item) ?? 0) + event.count);
        continue;
      }
      const back = Math.min(event.count, held.get(event.item) ?? 0);
      held.set(event.item, (held.get(event.item) ?? 0) - back);
      levels.set(event.item, (levels.get(event.item) ?? 0) + back);
    }
  }
  return levels;
}

/**
 * What of `item` came out of a chest or an old pile since the mark: the takes, and the piles of a death the list does not
 * see end (a death's own pile is stock, so it is not counted here).
 */
export function fromChestsSince(since: readonly StockEvent[], item: string): number {
  const deaths = new Set(since.flatMap((event) => (event.kind === "died" ? [event.deathAt] : [])));
  let total = 0;
  for (const event of since) {
    if (event.kind === "taken" && event.item === item) total += event.count;
    else if (event.kind === "recovered" && event.item === item && !deaths.has(event.deathAt)) total += event.count;
  }
  return total;
}

/**
 * What arrived in the bag of each item between a read (`seen`) and now, outside the stock log's events since that read: the
 * rise of the count less the takes and piles already logged in `since` (they are stock, counted already); above 0 only.
 * Named apart from `arrivals` (two whole bags, the single action's gain).
 */
export function arrivalsSince(seen: ReadonlyMap<string, number>, now: ReadonlyMap<string, number>, since: readonly StockEvent[]): ReadonlyMap<string, number> {
  const arrived = new Map<string, number>();
  for (const [item, count] of now) {
    const logged = since.reduce((sum, event) => (event.kind !== "died" && event.item === item ? sum + event.count : sum), 0);
    const rise = count - (seen.get(item) ?? 0) - logged;
    if (rise > 0) arrived.set(item, rise);
  }
  return arrived;
}

/** What the bag gained of each item between two reads (`after` against `before`), only the items with a count above 0. */
export function arrivals(before: Stacks, after: Stacks): { readonly item: string; readonly count: number }[] {
  const names = new Set([...before, ...after].map((stack) => stack.name));
  return [...names].map((item) => ({ item, count: carried(after, item) - carried(before, item) })).filter(({ count }) => count > 0);
}
