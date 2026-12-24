// The bot's stock: what it took from its chests and its old death piles, and what a death set aside (plan 2026-12-23-relation-score-range-a2 Task 4).
// Stock is what the bot holds that another player may trade for. What it fetches in the world is not stock; what it takes
// from a chest or gets back from its own death pile is. One log per bot: a step of a situation counts against the order beneath.
import type { Stacks } from "./gathering/stacks.ts";
import { carried } from "./gathering/stacks.ts";
import type { BotSnapshot } from "./runtime-client.ts";

/** The observed time of a death (`BotSnapshot.lastDeath`); undefined when no death was read. */
export type DeathAt = NonNullable<BotSnapshot["lastDeath"]>["observedAt"] | undefined;

/** One material a craft took out of the bag: `held` of it before the craft, `used` of it the craft took (`madeBy`). */
export interface CraftUse {
  readonly item: string;
  readonly held: number;
  readonly used: number;
}

export type StockEvent =
  | { readonly kind: "taken"; readonly item: string; readonly count: number }
  | { readonly kind: "recovered"; readonly item: string; readonly count: number; readonly deathAt: DeathAt }
  | { readonly kind: "died"; readonly deathAt: DeathAt }
  /** What a craft made of `item`: `count` of it, and the recipe materials it took (`uses`, `madeBy`); it changes no level. */
  | { readonly kind: "made"; readonly item: string; readonly count: number; readonly uses: readonly CraftUse[] };

/**
 * The stock of each item after `since`, from `start` (the levels at the order's start), folded in order: a take adds; a death
 * sets every level aside and starts from none; a pile of that same death gives back each item's set-aside level once (what
 * the pile held as stock is stock again, the rest of it is not); a pile of any other death adds its count.
 */
export function stockLevels(start: ReadonlyMap<string, number>, since: readonly StockEvent[]): ReadonlyMap<string, number> {
  return foldLevels(start, since).levels;
}

/**
 * The stock levels the order's materials count against (`madeFromStock`): the stock levels plus what a death set aside and no
 * pile of it gave back yet. Those are out of the bag, and a craft that stands in for them counts as the order's own.
 */
export function shortfallLevels(start: ReadonlyMap<string, number>, since: readonly StockEvent[]): ReadonlyMap<string, number> {
  const { levels, setAside } = foldLevels(start, since);
  const owed = new Map(levels);
  for (const pile of setAside.values()) for (const [item, count] of pile) owed.set(item, (owed.get(item) ?? 0) + count);
  return owed;
}

/** The fold of `stockLevels`: the levels, and each death's set-aside levels with what its piles have not given back. */
function foldLevels(start: ReadonlyMap<string, number>, since: readonly StockEvent[]): { readonly levels: Map<string, number>; readonly setAside: Map<DeathAt, Map<string, number>> } {
  const levels = new Map(start);
  const setAside = new Map<DeathAt, Map<string, number>>();
  for (const event of since) {
    if (event.kind === "taken") {
      levels.set(event.item, (levels.get(event.item) ?? 0) + event.count);
    } else if (event.kind === "died") {
      setAside.set(event.deathAt, new Map(levels));
      levels.clear();
    } else if (event.kind === "recovered") {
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
  return { levels, setAside };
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

/**
 * The made events of one craft: one per item the bag gained, its count the gain, its `uses` the recipe materials (`consumed`,
 * the kinds the craft takes: a carried table or junk dropped to make room is not one) the bag lost in it.
 */
export function madeBy(before: Stacks, after: Stacks, consumed: ReadonlySet<string>): StockEvent[] {
  const uses = [...consumed].flatMap((item) => {
    const held = carried(before, item);
    const used = held - carried(after, item);
    return used > 0 ? [{ item, held, used }] : [];
  });
  return arrivals(before, after).map(({ item, count }) => ({ kind: "made" as const, item, count, uses }));
}

/** The made stock of one bag: per item, its own made units still in the bag and the materials they came from. */
type MadeStock = Map<string, { count: number; of: Set<string> }>;

/**
 * The made stock after `events`, read against the bag now (`now`) and the levels (`level`: the start and the takes). A
 * material the bag is short of (its level above what it holds) lends that shortfall once, in order, to the crafts that
 * took it: a craft's made count is own stock by the share of its uses that the shortfall covered. A material already made
 * from the bot's own stock is used after the fetched units when a later craft takes it, so what was fetched is used first
 * and is not stock; a death sets the made units aside with the rest of the stock, and a pile of that death gives them back.
 */
function madeStockAfter(events: readonly StockEvent[], level: (kind: string) => number, now: (kind: string) => number): MadeStock {
  const bag: MadeStock = new Map();
  const shortage = new Map<string, number>();
  const piles = new Map<DeathAt, MadeStock>();
  const shortOf = (kind: string) => shortage.get(kind) ?? Math.max(0, level(kind) - now(kind));
  for (const event of events) {
    if (event.kind === "died") {
      piles.set(event.deathAt, copyOf(bag));
      bag.clear();
    } else if (event.kind === "recovered") {
      const pile = piles.get(event.deathAt);
      if (pile !== undefined) giveBack(bag, pile, event);
    } else if (event.kind === "made") {
      applyMade(bag, shortage, event, level, shortOf);
    }
  }
  return bag;
}

type MadeEvent = Extract<StockEvent, { kind: "made" }>;
type RecoveredEvent = Extract<StockEvent, { kind: "recovered" }>;

function copyOf(bag: MadeStock): MadeStock {
  return new Map([...bag].map(([item, made]) => [item, { count: made.count, of: new Set(made.of) }]));
}

function addMade(bag: MadeStock, item: string, count: number, of: Iterable<string>): void {
  const made = bag.get(item) ?? { count: 0, of: new Set<string>() };
  bag.set(item, { count: made.count + count, of: new Set([...made.of, ...of]) });
}

/** A recovery of a death gives back its made units of the item, at most what that death set aside. */
function giveBack(bag: MadeStock, pile: MadeStock, event: RecoveredEvent): void {
  const made = pile.get(event.item);
  if (made === undefined) return;
  const back = Math.min(event.count, made.count);
  made.count -= back;
  if (back > 0) addMade(bag, event.item, back, made.of);
}

/**
 * What one use of a recipe material covered. The fetched units (held above the level and the bag's own made units) are
 * used first and are not stock; the bag's own made units of it go next; the rest draws once on the material's shortfall.
 * Returns the count the stock covered.
 */
function coverUse(bag: MadeStock, shortage: Map<string, number>, use: MadeEvent["uses"][number], level: (kind: string) => number, shortOf: (kind: string) => number): number {
  const own = bag.get(use.item);
  const fetched = Math.max(0, use.held - (own?.count ?? 0) - level(use.item));
  const rest = Math.max(0, use.used - fetched);
  const ownTaken = Math.min(own?.count ?? 0, rest);
  if (own !== undefined) own.count -= ownTaken;
  const draw = Math.min(rest - ownTaken, shortOf(use.item));
  shortage.set(use.item, shortOf(use.item) - draw);
  return ownTaken + draw;
}

/** A craft's made items: the share of its uses the stock covered is own stock. */
function applyMade(bag: MadeStock, shortage: Map<string, number>, event: MadeEvent, level: (kind: string) => number, shortOf: (kind: string) => number): void {
  let covered = 0;
  let total = 0;
  const of = new Set<string>();
  for (const use of event.uses) {
    total += use.used;
    const taken = coverUse(bag, shortage, use, level, shortOf);
    covered += taken;
    if (taken > 0) of.add(use.item);
  }
  const count = total > 0 ? Math.round((event.count * covered) / total) : 0;
  if (count > 0) addMade(bag, event.item, count, of);
}

/**
 * What the bag made of `item` out of its own stock: its own made units still held (at most what the bag holds of it now),
 * and `of` the materials they came from, each once (`madeStockAfter`).
 */
export function madeFromStock(item: string, events: readonly StockEvent[], level: (kind: string) => number, now: (kind: string) => number): { readonly count: number; readonly of: readonly string[] } {
  const made = madeStockAfter(events, level, now).get(item);
  if (made === undefined) return { count: 0, of: [] };
  const count = Math.min(made.count, now(item));
  return count > 0 ? { count, of: [...made.of] } : { count: 0, of: [] };
}
