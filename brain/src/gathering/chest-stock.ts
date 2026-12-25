// The chests the brain knows hold what a fetch asks for: the read of them, the chests a loan lends, the stops a fetch makes and the chest it only notes.
import type { ActOutcome } from "../body.ts";
import { chestStockSql, grantRow, sameDimension, takeGrantSql } from "../bot-data-sql.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { ownChests, plotBoxesIn, readChestFacts } from "../chest-facts.ts";
import { placeText } from "#src/world/place-text.js";
import type { ChestBoard, ChestPlace } from "../relations/chest-board.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { CHEST_STOCK_ROWS, MAX_CHEST_STOPS } from "./limits.ts";
import { carried } from "./stacks.ts";

/** One item of one known chest as its last opening showed it; `distance` is horizontal, from where the read was asked. `owner` is set for a chest a loan lends (its grant is what the bot may take). */
export interface HeldStock {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly blockName: string;
  readonly item: string;
  readonly count: number;
  readonly distance: number;
  readonly owner?: string;
}

/**
 * The known chests of `dimension` holding any of `items` that are not another owner's (`readChestFacts`, spec D6), nearest first, one
 * entry per chest and item, at most {@link CHEST_STOCK_ROWS} usable ones: the stock is read in pages until that many, or the
 * end. `self` null: no owner is judged. A failed query, or an item or dimension that is no safe SQL literal, gives none:
 * fetching then gathers, as it did before chests were read.
 */
export async function chestsHolding(runtime: BotRuntime, self: string | null, items: readonly string[], near: Position, dimension: string): Promise<readonly HeldStock[]> {
  if (chestStockSql(items, near, dimension, CHEST_STOCK_ROWS, 0) === null) return [];
  const query = (sql: string) => runtime.queryBotData(sql);
  const facts = self === null ? null : await readChestFacts(query, self, dimension);
  // A member takes from a village warehouse's chests (spec D3): the plot boxes of the bot's regions judge them.
  const plots = self === null ? undefined : plotBoxesIn(await runtime.protectedRegions().catch(() => []), dimension);
  const usable: HeldStock[] = [];
  for (let offset = 0; usable.length < CHEST_STOCK_ROWS; offset += CHEST_STOCK_ROWS) {
    const sql = chestStockSql(items, near, dimension, CHEST_STOCK_ROWS, offset);
    const rows: readonly (readonly (string | number | null)[])[] = sql === null ? [] : await query(sql).catch(() => []);
    usable.push(...ownChests(rows.map((row) => stockRow(row, near)), facts, plots));
    if (rows.length < CHEST_STOCK_ROWS) break;
  }
  return usable.slice(0, CHEST_STOCK_ROWS);
}

/** One row of the stock read (`x, y, z, block name, item, count`) as a {@link HeldStock}, its distance from `near`. */
function stockRow(row: readonly (string | number | null)[], near: Position): HeldStock {
  const [x, y, z] = [Number(row[0]), Number(row[1]), Number(row[2])];
  return { x, y, z, blockName: String(row[3]), item: String(row[4]), count: Number(row[5]), distance: Math.hypot(x - near.x, z - near.z) };
}

/** The key of one grant: its owner (lower case) and its item. */
export const grantKey = (owner: string, item: string): string => `${owner.toLowerCase()}\u0000${item}`;

/** The key of the chest at a position: one chest is one stop, whatever it holds. */
export const chestKey = (at: Position): string => `${at.x} ${at.y} ${at.z}`;

/**
 * The chests the loans of `board` lend `self` (not stopped, of `dimension`) that hold any of `items`, as stock rows with their
 * lender as `owner`. A place's count of an item is capped at what the grant still allows (`grants`, read by {@link grantsLeft});
 * an item with no grant left is no row.
 */
export function lentStock(board: ChestBoard, self: string, items: readonly string[], near: Position, dimension: string, grants: ReadonlyMap<string, number>): HeldStock[] {
  return board.loansTo(self).filter((loan) => !loan.stopped && sameDimension(loan.ask.dimension, dimension)).flatMap((loan) => {
    const answer = loan.ask.answer;
    const places: readonly ChestPlace[] = answer?.lend === "yes" ? answer.places : [];
    return places.flatMap((place) => place.items.filter(({ item }) => items.includes(item)).flatMap(({ item, count }) => {
      const kept = Math.min(count, grants.get(grantKey(loan.ask.owner, item)) ?? 0);
      const distance = Math.hypot(place.x - near.x, place.z - near.z);
      return kept > 0 ? [{ x: place.x, y: place.y, z: place.z, blockName: place.blockName, item, count: kept, distance, owner: loan.ask.owner }] : [];
    }));
  });
}

/**
 * What the grant rows of `self` still allow each owner's item, keyed by {@link grantKey}, for the owners asked. A row that ended or is
 * used up allows nothing; an owner whose read fails has no key, so its chests are no stop.
 */
export async function grantsLeft(runtime: BotRuntime, self: string, owners: readonly string[], wallNow: () => number = Date.now): Promise<Map<string, number>> {
  const left = new Map<string, number>();
  for (const owner of new Set(owners)) {
    const sql = takeGrantSql(self, owner);
    const rows = sql === null ? [] : await runtime.queryBotData(sql).then((read) => read.map((row) => grantRow(row)), () => []);
    for (const row of rows) {
      if (row === null || row.remaining <= 0 || Date.parse(row.expiresAt) <= wallNow()) continue;
      left.set(grantKey(owner, row.item), (left.get(grantKey(owner, row.item)) ?? 0) + row.remaining);
    }
  }
  return left;
}

/** One chest a fetch walks to, and what it takes there (`owner` when the chest is lent to the bot). */
export interface ChestStop {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly blockName: string;
  readonly takes: readonly { readonly item: string; readonly count: number }[];
  readonly owner?: string;
}

export interface ChestPlan {
  readonly stops: readonly ChestStop[];
  /** For each item still short after the stops, the nearest chest beyond the range that holds it (what that chest held). */
  readonly farther: readonly HeldStock[];
}

/** What a row may still give: the grant left for its lender's item when the chest is lent, any count for the bot's own chest. */
const capOf = (row: HeldStock, grants: ReadonlyMap<string, number>): number => row.owner === undefined ? Infinity : (grants.get(grantKey(row.owner, row.item)) ?? 0);

/**
 * Which chests to walk to for `needs`: those within `range` (horizontally), nearest first, each taking `min(still needed,
 * held)` of every item it holds that is still needed; at most `maxStops`, and none once every need is met. A lent chest's row
 * is taken only up to its grant (`grantsLeft`, the rows of one owner and item capped together); a row with no grant is no stop.
 * `farther` names, per item left short, the nearest chest past the range that its grant (what is left after the stops) still
 * allows, with the count that allows.
 */
export function planChestStops(needs: readonly { readonly item: string; readonly count: number }[], stock: readonly HeldStock[], range: number, maxStops: number, allowed: ReadonlyMap<string, number> = new Map()): ChestPlan {
  const left = new Map<string, number>();
  for (const { item, count } of needs) if (count > 0) left.set(item, (left.get(item) ?? 0) + count);
  const grants = new Map(allowed);
  const chests = new Map<string, HeldStock[]>();
  for (const row of [...stock].sort((a, b) => a.distance - b.distance).filter((entry) => entry.distance <= range)) {
    const key = chestKey(row);
    chests.set(key, [...(chests.get(key) ?? []), row]);
  }
  const stops: ChestStop[] = [];
  for (const rows of chests.values()) {
    if (stops.length >= maxStops || [...left.values()].every((count) => count <= 0)) break;
    const takes: { item: string; count: number }[] = [];
    for (const row of rows) {
      const cap = capOf(row, grants);
      const count = Math.min(left.get(row.item) ?? 0, row.count, cap);
      if (count <= 0) continue;
      takes.push({ item: row.item, count });
      left.set(row.item, (left.get(row.item) ?? 0) - count);
      if (row.owner !== undefined) grants.set(grantKey(row.owner, row.item), cap - count);
    }
    if (takes.length === 0) continue;
    const [first] = rows;
    stops.push({ x: first!.x, y: first!.y, z: first!.z, blockName: first!.blockName, takes, ...(first!.owner !== undefined && { owner: first!.owner }) });
  }
  const farther = [...left].filter(([, count]) => count > 0).flatMap(([item]) => {
    const reachable = stock.filter((row) => row.item === item && row.distance > range).sort((a, b) => a.distance - b.distance).flatMap((row) => {
      const count = Math.min(row.count, capOf(row, grants));
      return count > 0 ? [{ ...row, count }] : [];
    });
    return reachable.slice(0, 1);
  });
  return { stops, farther };
}

/** One item a fetch still needs: `count` more of it. */
interface Need {
  readonly item: string;
  readonly count: number;
}

/** The next chest to walk to for what is still `short`, the chests already walked to (`visited`) left out; none when nothing is left to take. */
export type NextStop = (short: readonly Need[], visited: ReadonlySet<string>) => Promise<readonly ChestStop[]>;

/** What the stops gave: one `took ...` clause per chest that gave something, whether the step was stopped meanwhile, and how many stops were made. */
export interface ChestTaking {
  readonly clauses: readonly string[];
  readonly stopped: boolean;
  readonly made: number;
}

/** The two codes a withdraw keeps its clause for even when it moved some items (a grant that allowed less, a window that closed). */
const KEPT_CODES = /\[CONTAINER_OVER_GRANT\]|\[CONTAINER_WINDOW_CLOSED\]/u;

/**
 * Walks to each chest `next` plans for what is still short and withdraws what it takes there (`use_container` walks to its chest
 * itself). The plan is made again before each stop, from the inventory's gain so far: a chest that gave less than its stock said
 * leaves the rest to the next, and a failed leg is passed over the same way (the next known chest in range is walked to, own chests
 * too). The no-gain watch is told where the leg heads (a long walk gains no item). A refusal the runtime gave (another's chest, a
 * chest that holds none now) is said in its clause, so the detail shows it; a partial that moved items keeps its took clause and
 * names the runtime's error after it (the chest's own words, not a verdict on the stop). What a chest gave is read from the inventory
 * after against before, so a `partial` that moved items counts. An abort stops before the next stop.
 */
export async function takeFromChests(context: SkillContext, asked: readonly Need[], next: NextStop): Promise<ChestTaking> {
  const clauses: string[] = [];
  const visited = new Set<string>();
  const gained = new Map<string, number>();
  // An item asked twice is one need of the sum (the plan counts each row once).
  const totals = new Map<string, number>();
  for (const { item, count } of asked) totals.set(item, (totals.get(item) ?? 0) + count);
  let made = 0;
  while (made < MAX_CHEST_STOPS) {
    const short = [...totals].map(([item, count]) => ({ item, count: count - (gained.get(item) ?? 0) })).filter(({ count }) => count > 0);
    const [stop] = short.length === 0 ? [] : await next(short, visited);
    if (stop === undefined) break;
    visited.add(chestKey(stop));
    made += 1;
    const before = (await context.runtime.status()).inventory;
    context.heading?.({ x: stop.x, z: stop.z });
    let outcome: ActOutcome;
    try {
      const items = stop.takes.map(({ item, count }) => ({ item_name: item, count }));
      outcome = await context.body.act("use_container", { operation: "withdraw", x: stop.x, y: stop.y, z: stop.z, items }, "Take what this chest holds before gathering it.", { signal: context.signal });
    } finally {
      context.heading?.(null);
    }
    const after = (await context.runtime.status()).inventory;
    const gave = stop.takes.map(({ item }) => ({ item, count: carried(after, item) - carried(before, item) })).filter(({ count }) => count > 0);
    for (const { item, count } of gave) gained.set(item, (gained.get(item) ?? 0) + count);
    const lent = stop.owner === undefined ? "" : ` lent by "${stop.owner}"`;
    if (gave.length > 0) clauses.push(`took ${describeMaterials(gave)} from the ${stop.blockName} at ${placeText(stop)}${lent}`);
    const refused = outcome.error !== null && (outcome.status === "failed" || outcome.status === "refused" || (outcome.status === "partial" && KEPT_CODES.test(outcome.error)));
    if (refused) clauses.push(gave.length > 0 ? `the ${stop.blockName} at ${placeText(stop)}: ${outcome.error}` : `could not take from the ${stop.blockName} at ${placeText(stop)}: ${outcome.error}`);
    // The clause of what this stop gave is made before the stop returns (the caller keeps it when the targets are met).
    if (context.signal.aborted) return { clauses, stopped: true, made };
  }
  return { clauses, stopped: false, made };
}

/**
 * The end of a detail for the chests a fetch left behind (`; note: you have 200 cobblestone in a chest 1442 blocks away at x=1200 y=64 z=800`;
 * a lent one says `"Ayla" lends you 3 bread`), empty for none.
 */
export function chestNote(farther: readonly HeldStock[]): string {
  if (farther.length === 0) return "";
  const describe = (chest: HeldStock) => `${chest.count} ${chest.item} in a ${chest.blockName} ${Math.round(chest.distance)} blocks away at ${placeText(chest)}`;
  const own = farther.filter((chest) => chest.owner === undefined).map(describe);
  const lent = farther.filter((chest) => chest.owner !== undefined).map((chest) => `"${chest.owner}" lends you ${describe(chest)}`);
  return `; note: ${[...(own.length > 0 ? [`you have ${own.join(", ")}`] : []), ...lent].join(", ")}`;
}
