// The chests the brain knows hold what a fetch asks for: the read of them, the stops a fetch makes and the chest it only notes.
import type { ActOutcome } from "../body.ts";
import { chestStockSql } from "../bot-data-sql.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { ownChests, plotBoxesIn, readChestFacts } from "../chest-facts.ts";
import { placeText } from "#src/world/place-text.js";
import type { BotRuntime, Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { CHEST_STOCK_ROWS } from "./limits.ts";
import { carried } from "./stacks.ts";

/** One item of one known chest as its last opening showed it; `distance` is horizontal, from where the read was asked. */
export interface HeldStock {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly blockName: string;
  readonly item: string;
  readonly count: number;
  readonly distance: number;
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

/** One chest a fetch walks to, and what it takes there. */
export interface ChestStop {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly blockName: string;
  readonly takes: readonly { readonly item: string; readonly count: number }[];
}

export interface ChestPlan {
  readonly stops: readonly ChestStop[];
  /** For each item still short after the stops, the nearest chest beyond the range that holds it (what that chest held). */
  readonly farther: readonly HeldStock[];
}

/**
 * Which chests to walk to for `needs`: those within `range` (horizontally), nearest first, each taking `min(still needed,
 * held)` of every item it holds that is still needed; at most `maxStops`, and none once every need is met. `farther`
 * names, per item left short, the nearest chest past the range.
 */
export function planChestStops(needs: readonly { readonly item: string; readonly count: number }[], stock: readonly HeldStock[], range: number, maxStops: number): ChestPlan {
  const left = new Map<string, number>();
  for (const { item, count } of needs) if (count > 0) left.set(item, (left.get(item) ?? 0) + count);
  const chests = new Map<string, HeldStock[]>();
  for (const row of [...stock].sort((a, b) => a.distance - b.distance).filter((entry) => entry.distance <= range)) {
    const key = `${row.x} ${row.y} ${row.z}`;
    chests.set(key, [...(chests.get(key) ?? []), row]);
  }
  const stops: ChestStop[] = [];
  for (const rows of chests.values()) {
    if (stops.length >= maxStops || [...left.values()].every((count) => count <= 0)) break;
    const takes = rows.flatMap((row) => {
      const count = Math.min(left.get(row.item) ?? 0, row.count);
      return count > 0 ? [{ item: row.item, count }] : [];
    });
    if (takes.length === 0) continue;
    for (const { item, count } of takes) left.set(item, (left.get(item) ?? 0) - count);
    const [first] = rows;
    stops.push({ x: first!.x, y: first!.y, z: first!.z, blockName: first!.blockName, takes });
  }
  const farther = [...left].filter(([, count]) => count > 0).flatMap(([item]) => {
    const beyond = stock.filter((row) => row.item === item && row.distance > range).sort((a, b) => a.distance - b.distance)[0];
    return beyond === undefined ? [] : [beyond];
  });
  return { stops, farther };
}

/** What the stops gave: one `took ...` clause per chest that gave something, and whether the step was stopped meanwhile. */
export interface ChestTaking {
  readonly clauses: readonly string[];
  readonly stopped: boolean;
}

/**
 * Walks to each stop in order (`use_container` walks to its chest itself) and withdraws what it takes there. The no-gain
 * watch is told where the leg heads (a long walk gains no item). A failed leg is skipped: gathering covers the count, and
 * a refusal the runtime gave (another's chest, a chest that holds none now) is said in its clause, so the detail shows it. What
 * a chest gave is read from the inventory after against before, so a `partial` that moved items counts. An abort stops
 * before the next stop.
 */
export async function takeFromChests(context: SkillContext, stops: readonly ChestStop[]): Promise<ChestTaking> {
  const clauses: string[] = [];
  for (const stop of stops) {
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
    if (gave.length > 0) clauses.push(`took ${describeMaterials(gave)} from the ${stop.blockName} at ${placeText(stop)}`);
    if ((outcome.status === "failed" || outcome.status === "refused") && outcome.error !== null) clauses.push(`could not take from the ${stop.blockName} at ${placeText(stop)}: ${outcome.error}`);
    // The clause of what this stop gave is made before the stop returns (the caller keeps it when the targets are met).
    if (context.signal.aborted) return { clauses, stopped: true };
  }
  return { clauses, stopped: false };
}

/** The end of a detail for the chests a fetch left behind (`; note: you have 200 cobblestone in a chest 1442 blocks away at x=1200 y=64 z=800`), empty for none. */
export function chestNote(farther: readonly HeldStock[]): string {
  if (farther.length === 0) return "";
  return `; note: you have ${farther.map((chest) => `${chest.count} ${chest.item} in a ${chest.blockName} ${Math.round(chest.distance)} blocks away at ${placeText(chest)}`).join(", ")}`;
}
