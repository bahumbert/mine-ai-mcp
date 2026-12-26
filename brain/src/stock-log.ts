// The bot's stock: what it took from its chests and its old death piles, what arrived from others and what a death set aside (plan 2026-12-23-relation-score-range-a2 Task 4).
// Stock is what the bot holds that another player may trade for. What it fetches in the world is not stock; what it takes
// from a chest, gets back from its own death pile or gets from elsewhere between an order's steps is. One log per bot: a
// step of a situation counts against the order beneath.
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
  /** A death, read after the respawn: `held` is what the bag still holds then (absent: nothing); the rest of each level is set aside. */
  | { readonly kind: "died"; readonly deathAt: DeathAt; readonly held?: ReadonlyMap<string, number> }
  /** What a craft made of `item`: `count` of it, and the recipe materials it took (`uses`, `madeBy`); it changes no level. */
  | { readonly kind: "made"; readonly item: string; readonly count: number; readonly uses: readonly CraftUse[] }
  /** What came into the bag between two steps of the order `order` (`arrivalsSince`): stock for that order only. */
  | { readonly kind: "arrived"; readonly item: string; readonly count: number; readonly order: object }
  /**
   * What of the bag was fetched for the requester of `order` by an earlier read or order: not stock for that order
   * (`OrderStock`). `held`: the bag's count of the item when this was written.
   */
  | { readonly kind: "claimed"; readonly item: string; readonly count: number; readonly held: number; readonly order: object }
  /** What a step let go of the bag beyond what its crafts took (`goneBy`): built with, dropped, stored or given; it changes no level. */
  | { readonly kind: "gone"; readonly item: string; readonly count: number };

/** The events `order` counts: the shared ones, and its own. */
export function eventsOfOrder(events: readonly StockEvent[], order: object): StockEvent[] {
  return events.filter((event) => !("order" in event) || event.order === order);
}

/**
 * The stock of each item after `since` (one order's events), from `start` (the levels at its start), folded in order: a take
 * or an arrival adds; what was fetched for the requester (`claimed`) comes off; a death sets aside what the bag lost of each
 * level; a pile of that same death gives back each item's set-aside level once (what the pile held as stock is stock again,
 * the rest of it is not); a pile of any other death adds its count.
 */
export function stockLevels(start: ReadonlyMap<string, number>, since: readonly StockEvent[]): ReadonlyMap<string, number> {
  return foldLevels(start, since).levels;
}

/** What one death set aside of the stock: all of it (`lost`), and what no pile of it gave back yet (`left`). */
interface SetAside {
  readonly lost: ReadonlyMap<string, number>;
  readonly left: Map<string, number>;
}

interface FoldedLevels {
  readonly levels: Map<string, number>;
  /** What each death set aside, in the order of the deaths. */
  readonly deaths: ReadonlyMap<DeathAt, SetAside>;
  /** What each `claimed` event took off its level and each `recovered` one put back: its count, or less. */
  readonly moved: ReadonlyMap<StockEvent, number>;
}

/** The fold of `stockLevels`, with what its deaths and claims took off the levels and its piles put back. */
function foldLevels(start: ReadonlyMap<string, number>, since: readonly StockEvent[]): FoldedLevels {
  const levels = new Map(start);
  const deaths = new Map<DeathAt, SetAside>();
  const moved = new Map<StockEvent, number>();
  const add = (item: string, count: number) => levels.set(item, (levels.get(item) ?? 0) + count);
  for (const event of since) {
    if (event.kind === "taken" || event.kind === "arrived") {
      add(event.item, event.count);
    } else if (event.kind === "claimed") {
      const took = Math.min(event.count, levels.get(event.item) ?? 0);
      moved.set(event, took);
      add(event.item, -took);
    } else if (event.kind === "died") {
      deaths.set(event.deathAt, setAsideLost(levels, event.held));
    } else if (event.kind === "recovered") {
      const left = deaths.get(event.deathAt)?.left;
      const back = left === undefined ? event.count : Math.min(event.count, left.get(event.item) ?? 0);
      left?.set(event.item, (left.get(event.item) ?? 0) - back);
      moved.set(event, back);
      add(event.item, back);
    }
  }
  return { levels, deaths, moved };
}

/**
 * The levels and the bag as each event of a log saw them, replayed in order: what a chest, a pile or others brought later
 * is taken off them, what later claims and deaths took is given back to the levels.
 */
class LevelsAtTheTime {
  private readonly folded: FoldedLevels;
  /** The deaths not replayed yet. */
  private readonly deathsAhead: SetAside[];
  /** What came after the event being replayed: from chests, from others, and from the piles of deaths already replayed. */
  private readonly cameLater = new Map<string, number>();
  private readonly claimedLater = new Map<string, number>();
  /** Where the events after the one being replayed begin. */
  private next = 0;

  constructor(start: ReadonlyMap<string, number>, private readonly events: readonly StockEvent[]) {
    this.folded = foldLevels(start, events);
    this.deathsAhead = [...this.folded.deaths.values()];
    for (const event of events) {
      if (event.kind === "arrived" || event.kind === "taken") count(this.cameLater, event.item, event.count);
      else if (event.kind === "recovered" && !this.folded.deaths.has(event.deathAt)) count(this.cameLater, event.item, event.count);
      else if (event.kind === "claimed") count(this.claimedLater, event.item, this.folded.moved.get(event) ?? 0);
    }
  }

  /** How many of `item` came after the event being replayed: the bag did not hold them then. */
  private came(item: string): number {
    return this.cameLater.get(item) ?? 0;
  }

  /**
   * How many of `item` the bag held after the event being replayed: its count at the first claim of it that follows, less
   * what came between (a later fetch is in no count of that time) and what was let go since that claim (`gone`); with no
   * claim after, `now` less what came later.
   */
  bag(item: string, now: number): number {
    let between = 0;
    let claimed: number | undefined;
    // A pile of a death that follows gives back what the bag held then: it is nothing that came.
    const died = new Set<DeathAt>();
    for (const event of this.events.slice(this.next)) {
      if (event.kind === "died") died.add(event.deathAt);
      else if (event.item !== item) continue;
      else if (event.kind === "claimed") claimed ??= Math.max(0, event.held - between);
      else if (event.kind === "gone") claimed = claimed === undefined ? undefined : Math.max(0, claimed - event.count);
      else if (event.kind === "arrived" || event.kind === "taken") between += event.count;
      else if (event.kind === "recovered" && !died.has(event.deathAt)) between += this.folded.moved.get(event) ?? 0;
    }
    return claimed ?? Math.max(0, now - this.came(item));
  }

  /** The level of `item` at the event being replayed. */
  level(item: string): number {
    const kept = this.deathsAhead.reduce((sum, death) => sum + (death.left.get(item) ?? 0), this.folded.levels.get(item) ?? 0);
    return Math.max(0, kept - this.came(item) + (this.claimedLater.get(item) ?? 0));
  }

  /** Moves the replay past `event`, and returns what it took off the levels: a death's losses, a claim's take. */
  pass(event: StockEvent): Iterable<readonly [string, number]> {
    this.next += 1;
    if (event.kind === "arrived" || event.kind === "taken") count(this.cameLater, event.item, -event.count);
    else if (event.kind === "recovered") count(this.cameLater, event.item, -(this.folded.moved.get(event) ?? 0));
    else if (event.kind === "claimed") {
      const took = this.folded.moved.get(event) ?? 0;
      count(this.claimedLater, event.item, -took);
      return [[event.item, took]];
    } else if (event.kind === "died") {
      const death = this.deathsAhead.shift();
      if (death === undefined) return [];
      // What its piles give back comes later than this point.
      for (const [item, lost] of death.lost) count(this.cameLater, item, lost - (death.left.get(item) ?? 0));
      return death.lost;
    }
    return [];
  }
}

function count(counts: Map<string, number>, item: string, more: number): void {
  counts.set(item, (counts.get(item) ?? 0) + more);
}

/** Lowers each level to what the bag still holds, and returns what that sets aside. */
function setAsideLost(levels: Map<string, number>, held: ReadonlyMap<string, number> | undefined): SetAside {
  const lost = new Map<string, number>();
  for (const [item, level] of levels) {
    const kept = Math.min(level, held?.get(item) ?? 0);
    lost.set(item, level - kept);
    if (kept > 0) levels.set(item, kept);
    else levels.delete(item);
  }
  return { lost, left: new Map(lost) };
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
 * What arrived in the bag of each item between a read (`seen`) and now, outside the takes and piles logged in `since` (they
 * are stock, counted already): the rises of the count, above 0 only. A death in between splits the measure: up to it the
 * rise is into what the bag kept (`held`), after it the rise is on top of that. Crafts are not taken off here: the caller
 * takes off what its own stock made (`madeFromStock`). Named apart from `arrivals` (two whole bags, one action's gain).
 */
export function arrivalsSince(seen: ReadonlyMap<string, number>, now: ReadonlyMap<string, number>, since: readonly StockEvent[]): ReadonlyMap<string, number> {
  const arrived = new Map<string, number>();
  const logged = new Map<string, number>();
  let base = seen;
  const rise = (to: ReadonlyMap<string, number>) => {
    for (const [item, count] of to) {
      const more = count - (base.get(item) ?? 0) - (logged.get(item) ?? 0);
      if (more > 0) arrived.set(item, (arrived.get(item) ?? 0) + more);
    }
  };
  for (const event of since) {
    if (event.kind === "died") {
      const held = event.held ?? new Map<string, number>();
      rise(held);
      base = held;
      logged.clear();
    } else if (event.kind === "taken" || event.kind === "recovered") {
      logged.set(event.item, (logged.get(event.item) ?? 0) + event.count);
    }
  }
  rise(now);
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

/**
 * The gone events of one step: per item, what the bag lost between its reads (`before`, `after`) beyond what the step's
 * own crafts took (`during`, the events it reported: the made events of one craft share its `uses`).
 */
export function goneBy(before: Stacks, after: Stacks, during: readonly StockEvent[]): StockEvent[] {
  const crafted = [...new Set(during.flatMap((event) => (event.kind === "made" ? [event.uses] : [])))].flat();
  return arrivals(after, before).flatMap(({ item, count }) => {
    const gone = count - crafted.reduce((sum, use) => sum + (use.item === item ? use.used : 0), 0);
    return gone > 0 ? [{ kind: "gone" as const, item, count: gone }] : [];
  });
}

/** The made stock of one bag: per item, its own made units still in the bag and the materials they came from. */
type MadeStock = Map<string, { count: number; of: Set<string> }>;

/**
 * The made stock after `events`, read against the levels (`start` folded with them) and the bag now (`now`). A material the
 * bag is short of (its level above what it holds) lends that shortfall once, in order, to the crafts that took it: a
 * craft's made count is own stock by the share of its uses that the shortfall covered. Each craft is judged on the level
 * and the bag of its own time (`LevelsAtTheTime`): what came after it is in neither, and a claim that follows it tells that
 * bag. What was lent out of what a death or a claim took off a level is spent with it, so each life has its own
 * shortfall. A material already made from the bot's own stock is used after the fetched units when a later craft takes
 * it, so what was fetched is used first and is not stock; a death sets aside the made units the bag lost, and a pile of
 * that death gives them back.
 */
function madeStockAfter(events: readonly StockEvent[], start: ReadonlyMap<string, number>, now: (kind: string) => number): MadeStock {
  const replay = new LevelsAtTheTime(start, events);
  const bag: MadeStock = new Map();
  const lent = new Map<string, number>();
  const piles = new Map<DeathAt, MadeStock>();
  const level = (kind: string) => replay.level(kind);
  const shortOf = (kind: string) => Math.max(0, level(kind) - replay.bag(kind, now(kind)) - (lent.get(kind) ?? 0));
  for (const event of events) {
    for (const [kind, taken] of replay.pass(event)) lent.set(kind, Math.max(0, (lent.get(kind) ?? 0) - taken));
    if (event.kind === "died") {
      piles.set(event.deathAt, setAsideMade(bag, event.held));
    } else if (event.kind === "recovered") {
      const pile = piles.get(event.deathAt);
      if (pile !== undefined) giveBack(bag, pile, event);
    } else if (event.kind === "made") {
      applyMade(bag, lent, event, level, shortOf);
    }
  }
  return bag;
}

type MadeEvent = Extract<StockEvent, { kind: "made" }>;
type RecoveredEvent = Extract<StockEvent, { kind: "recovered" }>;

/** Lowers the made units of each item to what the bag still holds, and returns what that sets aside. */
function setAsideMade(bag: MadeStock, held: ReadonlyMap<string, number> | undefined): MadeStock {
  return new Map([...bag].map(([item, made]) => {
    const lost = made.count - Math.min(made.count, held?.get(item) ?? 0);
    made.count -= lost;
    return [item, { count: lost, of: new Set(made.of) }];
  }));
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
function coverUse(bag: MadeStock, lent: Map<string, number>, use: MadeEvent["uses"][number], level: (kind: string) => number, shortOf: (kind: string) => number): number {
  const own = bag.get(use.item);
  const fetched = Math.max(0, use.held - (own?.count ?? 0) - level(use.item));
  const rest = Math.max(0, use.used - fetched);
  const ownTaken = Math.min(own?.count ?? 0, rest);
  if (own !== undefined) own.count -= ownTaken;
  const draw = Math.min(rest - ownTaken, shortOf(use.item));
  lent.set(use.item, (lent.get(use.item) ?? 0) + draw);
  return ownTaken + draw;
}

/** A craft's made items: the share of its uses the stock covered is own stock. */
function applyMade(bag: MadeStock, lent: Map<string, number>, event: MadeEvent, level: (kind: string) => number, shortOf: (kind: string) => number): void {
  let covered = 0;
  let total = 0;
  const of = new Set<string>();
  for (const use of event.uses) {
    total += use.used;
    const taken = coverUse(bag, lent, use, level, shortOf);
    covered += taken;
    if (taken > 0) of.add(use.item);
  }
  const count = total > 0 ? Math.round((event.count * covered) / total) : 0;
  if (count > 0) addMade(bag, event.item, count, of);
}

/**
 * What the bag made of `item` out of its own stock: its own made units still held (at most what the bag holds of it now),
 * and `of` the materials they came from, each once (`madeStockAfter`). `events`: one order's, from `start` (its levels then).
 */
export function madeFromStock(item: string, events: readonly StockEvent[], start: ReadonlyMap<string, number>, now: (kind: string) => number): { readonly count: number; readonly of: readonly string[] } {
  const made = madeStockAfter(events, start, now).get(item);
  if (made === undefined) return { count: 0, of: [] };
  const count = Math.min(made.count, now(item));
  return count > 0 ? { count, of: [...made.of] } : { count: 0, of: [] };
}
