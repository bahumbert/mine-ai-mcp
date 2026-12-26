// The chests the brain knows hold what a fetch asks for: the read of them, the stops a fetch makes and the chest it only notes.
import { chestStockSql, type ChestScope } from "../bot-data-sql.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { placeText } from "#src/world/place-text.js";
import type { BotRuntime, Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { CHEST_STOCK_ROWS } from "./limits.ts";
import { carried, type Stacks } from "./stacks.ts";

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
 * The known chests of `dimension` holding any of `items`, nearest first, one entry per chest and item (`scope`: whose chests,
 * today any). A failed query, or an item or dimension that is no safe SQL literal, gives none: fetching then gathers, as it
 * did before chests were read.
 */
export async function chestsHolding(runtime: BotRuntime, items: readonly string[], near: Position, dimension: string, scope: ChestScope = "any"): Promise<readonly HeldStock[]> {
  const sql = chestStockSql(items, near, dimension, scope, CHEST_STOCK_ROWS);
  if (sql === null) return [];
  const rows: readonly (readonly (string | number | null)[])[] = await runtime.queryBotData(sql).catch(() => []);
  return rows.map((row) => {
    const [x, y, z] = [Number(row[0]), Number(row[1]), Number(row[2])];
    return { x, y, z, blockName: String(row[3]), item: String(row[4]), count: Number(row[5]), distance: Math.hypot(x - near.x, z - near.z) };
  });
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
 * watch is told where the leg heads (a long walk gains no item). A failed leg is skipped: gathering covers the count. What
 * a chest gave is read from the inventory after against before, so a `partial` that moved items counts. An abort stops
 * before the next stop. `isOwn`: which stops are the character's own chests, whose items are its stock (`tookStock`);
 * another's chest is a gain like a gathered one. Absent: every stop is its own.
 */
export async function takeFromChests(context: SkillContext, stops: readonly ChestStop[], isOwn: (stop: ChestStop) => boolean = () => true): Promise<ChestTaking> {
  const clauses: string[] = [];
  for (const stop of stops) {
    const gave = await withdrawAt(context, stop, isOwn(stop));
    if (gave.length > 0) clauses.push(`took ${describeMaterials(gave)} from the ${stop.blockName} at ${placeText(stop)}`);
    // The clause of what this stop gave is made before the stop returns (the caller keeps it when the targets are met).
    if (context.signal.aborted) return { clauses, stopped: true };
  }
  return { clauses, stopped: false };
}

/**
 * Withdraws what one stop holds and returns what moved (inventory after against before). What moved out of an own chest is
 * told as stock in the `finally`, so a withdraw that throws still reports it, and its error goes on unchanged. A status that
 * cannot be read after it reports the counts the stop asked for.
 */
async function withdrawAt(context: SkillContext, stop: ChestStop, own: boolean): Promise<{ readonly item: string; readonly count: number }[]> {
  const before = (await context.runtime.status()).inventory;
  context.heading?.({ x: stop.x, z: stop.z });
  let moved: Moved = { counts: [], read: false };
  try {
    const items = stop.takes.map(({ item, count }) => ({ item_name: item, count }));
    await context.body.act("use_container", { operation: "withdraw", x: stop.x, y: stop.y, z: stop.z, items }, "Take what this chest holds before gathering it.", { signal: context.signal });
  } finally {
    context.heading?.(null);
    moved = await movedFrom(context, stop, before);
    if (own && moved.counts.length > 0) context.tookStock?.(moved.counts);
  }
  // An unread status says nothing about what moved: the stock gets the asked counts, the clause says nothing.
  return moved.read ? moved.counts : [];
}

type Moved = { readonly counts: { readonly item: string; readonly count: number }[]; readonly read: boolean };

async function movedFrom(context: SkillContext, stop: ChestStop, before: Stacks): Promise<Moved> {
  try {
    const after = (await context.runtime.status()).inventory;
    const counts = stop.takes.map(({ item }) => ({ item, count: carried(after, item) - carried(before, item) })).filter(({ count }) => count > 0);
    return { counts, read: true };
  } catch {
    return { counts: stop.takes.map(({ item, count }) => ({ item, count })), read: false };
  }
}

/** The end of a detail for the chests a fetch left behind (`; note: you have 200 cobblestone in a chest 1442 blocks away at x=1200 y=64 z=800`), empty for none. */
export function chestNote(farther: readonly HeldStock[]): string {
  if (farther.length === 0) return "";
  return `; note: you have ${farther.map((chest) => `${chest.count} ${chest.item} in a ${chest.blockName} ${Math.round(chest.distance)} blocks away at ${placeText(chest)}`).join(", ")}`;
}
