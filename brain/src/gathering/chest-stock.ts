// The chests the brain knows hold what a fetch asks for: the read of them, the stops a fetch makes and the chest it only notes.
import { z } from "zod";
import type { ActOutcome } from "../body.ts";
import { type ChestScope, chestStockSql, contentsTotals, seenContentsSql } from "../bot-data-sql.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { placeText } from "#src/world/place-text.js";
import type { BotRuntime, ItemCount, Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { bodyTaken } from "../skills/step-outcome.ts";
import { stalledRequest } from "./gather-action.ts";
import { CHEST_STOCK_ROWS } from "./limits.ts";
import { carried, readBag, type Stacks } from "./stacks.ts";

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
  /** Why the last stop gave nothing, when the survival reflex had the body there. */
  readonly cut?: string;
  /** The text of a spent hold (`stalledRequest`) that ended the stops: the next leg would send the same order again. */
  readonly held?: string;
}

/**
 * Walks to each stop in order (`use_container` walks to its chest itself) and withdraws what it takes there (in a hand-off
 * as {@link withdrawBesideTrades} does, else as {@link withdrawByBag}). The no-gain watch is told where the leg heads (a long
 * walk gains no item). A failed leg is skipped: gathering covers the count. A `partial` that moved items counts. An abort
 * stops before the next stop. A spent hold (`stalledRequest`) ends the stops too: the next leg would be refused the same
 * way, so it is handed back as `held`. `isOwn`: which stops are the character's own chests, whose items are its stock (`tookStock`);
 * another's chest is a gain like a gathered one. Absent: every stop is its own.
 */
export async function takeFromChests(context: SkillContext, stops: readonly ChestStop[], isOwn: (stop: ChestStop) => boolean = () => true): Promise<ChestTaking> {
  const clauses: string[] = [];
  let cut: string | undefined;
  for (const stop of stops) {
    const { gave, outcome } = await withdrawAt(context, stop, isOwn(stop));
    if (gave.length > 0) clauses.push(`took ${describeMaterials(gave)} from the ${stop.blockName} at ${placeText(stop)}`);
    cut = gave.length === 0 && (outcome.preempted || bodyTaken(outcome)) ? outcome.error ?? `use_container ${outcome.status}` : undefined;
    // The clause of what this stop gave is made before the stop returns (the caller keeps it when the targets are met).
    if (context.signal.aborted) return { clauses, stopped: true };
    // The cut of a stop the reflex took is kept on this way out too (`partner-chest.ts` `fetchLeft` reads it).
    const error = outcome.error ?? undefined;
    if (stalledRequest(error)) return { clauses, stopped: false, held: error, ...(cut !== undefined && { cut }) };
  }
  return { clauses, stopped: false, ...(cut !== undefined && { cut }) };
}

/** How a withdrawal ended and what the chest gave. */
interface Withdrawal {
  readonly gave: readonly ItemCount[];
  readonly outcome: ActOutcome;
}

/** Hears what came out of a chest, when it is the character's own: its stock (`tookStock`). */
type TookStock = (items: readonly ItemCount[]) => void;

async function withdrawAt(context: SkillContext, stop: ChestStop, own: boolean): Promise<Withdrawal> {
  const tookStock: TookStock = (items) => { if (own && items.length > 0) context.tookStock?.(items); };
  context.heading?.({ x: stop.x, z: stop.z });
  try {
    return await (context.takingOut === undefined ? withdrawByBag(context, stop, tookStock) : withdrawBesideTrades(context, stop, context.takingOut, tookStock));
  } finally {
    context.heading?.(null);
  }
}

/**
 * A withdrawal whose items are read from the inventory after against before. What moved is told as stock in the `finally`,
 * so a withdraw that throws still reports it, and its error goes on unchanged. A status that cannot be read after it
 * reports the counts the stop asked for.
 */
async function withdrawByBag(context: SkillContext, stop: ChestStop, tookStock: TookStock): Promise<Withdrawal> {
  const before = (await context.runtime.status()).inventory;
  let moved: Moved = { counts: [], read: false };
  let outcome: ActOutcome;
  try {
    outcome = await useChest(context, stop, "withdraw");
  } finally {
    moved = await movedFrom(context, stop, before);
    tookStock(moved.counts);
  }
  // An unread status says nothing about what moved: the stock gets the asked counts, the clause says nothing.
  return { outcome, gave: moved.read ? moved.counts : [] };
}

type Moved = { readonly counts: readonly ItemCount[]; readonly read: boolean };

async function movedFrom(context: SkillContext, stop: ChestStop, before: Stacks): Promise<Moved> {
  try {
    const after = (await context.runtime.status()).inventory;
    return { counts: atMost(stop.takes, (item) => carried(after, item) - carried(before, item)), read: true };
  } catch {
    return { counts: stop.takes, read: false };
  }
}

/**
 * A withdrawal while a trade may be paid with the same items. It goes to the chest first, by a look into it: what a partner
 * hands over on the way is an ordinary gain. Only at the chest are the trades told which items come out (`takingOut`, with
 * no upper count, as for a craft: a payment made meanwhile must not fill up a count the chest's goods then overflow), and
 * then what did: by the withdrawal's own answer, else by what the chest was seen to hold before and after (a cut one, or one
 * that throws, answers nothing), never by the bag. Where neither is known, nothing is said to have come out.
 */
async function withdrawBesideTrades(context: SkillContext, stop: ChestStop, takingOut: NonNullable<SkillContext["takingOut"]>, tookStock: TookStock): Promise<Withdrawal> {
  const reached = await useChest(context, stop, "inspect");
  if (reached.status !== "succeeded") return { gave: [], outcome: reached };
  const { inventory, dimension } = await context.runtime.status();
  const held = await contentsOf(context, stop, dimension);
  const answered = takingOut(stop.takes.map(({ item }) => ({ item, count: Infinity })), inventory);
  const seenGone = async (): Promise<readonly ItemCount[]> => {
    const left = await contentsOf(context, stop, dimension);
    return held === null || left === null ? [] : atMost(stop.takes, (item) => countOf(held, item) - countOf(left, item));
  };
  let gave: readonly ItemCount[] = [];
  try {
    const outcome = await useChest(context, stop, "withdraw");
    const moved = transfersOf(outcome);
    gave = moved === null ? await seenGone() : atMost(stop.takes, (item) => countOf(moved, item));
    return { gave, outcome };
  } catch (error) {
    gave = await seenGone();
    throw error;
  } finally {
    answered(gave, await readBag(context.runtime));
    tookStock(gave);
  }
}

/** Goes to the stop's chest and looks into it, or withdraws there what the stop takes (`use_container` walks to its chest itself). */
function useChest(context: SkillContext, { x, y, z, takes }: ChestStop, operation: "inspect" | "withdraw"): Promise<ActOutcome> {
  const items = operation === "withdraw" ? { items: takes.map(({ item, count }) => ({ item_name: item, count })) } : {};
  const why = operation === "withdraw" ? "Take what this chest holds before gathering it." : "Go to this chest and look into it before taking from it.";
  return context.body.act("use_container", { operation, x, y, z, ...items }, why, { signal: context.signal });
}

/** What of `asked` moved, by `moved` per item: never more than was asked, only what some of moved. */
export const atMost = (asked: readonly ItemCount[], moved: (item: string) => number): readonly ItemCount[] =>
  asked.map(({ item, count }) => ({ item, count: Math.min(count, moved(item)) })).filter(({ count }) => count > 0);

export const countOf = (items: readonly ItemCount[], item: string): number => items.filter((entry) => entry.item === item).reduce((sum, { count }) => sum + count, 0);

const transfersSchema = z.object({ container: z.object({ transfers: z.array(z.object({ item: z.string(), transferred: z.number() })) }) });

/** What a finished transfer says it moved; null for one that says nothing (it was cut, or found no way). */
export function transfersOf({ result }: ActOutcome): readonly ItemCount[] | null {
  const answer = transfersSchema.safeParse(result);
  return answer.success ? answer.data.container.transfers.map(({ item, transferred }) => ({ item, count: transferred })) : null;
}

/** What one of my own chests holds, as its last opening showed it; null when that is not known. */
async function contentsOf({ runtime, self }: SkillContext, { x, y, z }: Position, dimension: string): Promise<readonly ItemCount[] | null> {
  if (self === undefined) return null;
  const known = await runtime.knownContainers(self, { x, y, z }, 1, dimension).catch(() => []);
  return known.find((chest) => chest.x === x && chest.y === y && chest.z === z)?.items ?? null;
}

/**
 * What this bot last saw in the chest at `at`, whoever owns it: the contents of its last opening, from what the bot itself
 * observed (`observed_containers`), not from a list of the owner's chests (a partner's chest is in no list of mine). Null when
 * it saw none there, or the read fails or cannot be parsed.
 */
export async function seenContents(runtime: Pick<BotRuntime, "queryBotData">, at: Position, dimension: string): Promise<readonly ItemCount[] | null> {
  const sql = seenContentsSql(at, dimension);
  if (sql === null) return null;
  const rows = await runtime.queryBotData(sql).catch(() => null);
  const json = rows?.[0]?.[0];
  return typeof json === "string" ? contentsTotals(json) : null;
}

/** The end of a detail for the chests a fetch left behind (`; note: you have 200 cobblestone in a chest 1442 blocks away at x=1200 y=64 z=800`), empty for none. */
export function chestNote(farther: readonly HeldStock[]): string {
  if (farther.length === 0) return "";
  return `; note: you have ${farther.map((chest) => `${chest.count} ${chest.item} in a ${chest.blockName} ${Math.round(chest.distance)} blocks away at ${placeText(chest)}`).join(", ")}`;
}
