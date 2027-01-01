// The chests the brain knows hold what a fetch asks for: the read of them, the chests a loan lends, the stops a fetch makes and the chest it only notes.
import { z } from "zod";
import { containerContentSchema } from "#src/actions/use-container/contract.ts";
import type { ActOutcome } from "../body.ts";
import { chestStockSql, contentsTotals, grantRow, grantSql, sameDimension, seenContentsSql } from "../bot-data-sql.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { ownChests, plotBoxesIn, readChestFacts } from "../chest-facts.ts";
import { placeText } from "#src/world/place-text.js";
import { leftToTake, opOf, type ChestBoard, type ChestLoan, type ChestOp, type ChestPlace } from "../relations/chest-board.ts";
import type { BotRuntime, BotSnapshot, ItemCount, Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { bodyTaken } from "../skills/step-outcome.ts";
import { stalledRequest } from "./gather-action.ts";
import { CHEST_STOCK_ROWS, MAX_CHEST_STOPS } from "./limits.ts";
import { carried, readBag, type Stacks } from "./stacks.ts";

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
  /** Set on a lender's row of goods the bot put there itself and asked back. */
  readonly back?: true;
  /** When the chest was last seen (ISO wall time), on rows of the bot's own chests. */
  readonly observedAt?: string;
}

/**
 * The known chests of `dimension` holding any of `items` that are not another owner's (`readChestFacts`, spec D6), nearest first, one
 * entry per chest and item, at most {@link CHEST_STOCK_ROWS} usable ones: the stock is read in pages until that many, or the
 * end. `self` null: no owner is judged. A failed query, or an item or dimension that is no safe SQL literal, gives none:
 * fetching then gathers, as it did before chests were read. `lentAt` are the chests loans lend ({@link chestKey}): when the
 * claims cannot be read, those are not taken for this bot's own.
 */
export async function chestsHolding(runtime: BotRuntime, self: string | null, items: readonly string[], near: Position, dimension: string, lentAt: ReadonlySet<string> = new Set()): Promise<readonly HeldStock[]> {
  if (chestStockSql(items, near, dimension, CHEST_STOCK_ROWS, 0) === null) return [];
  const query = (sql: string) => runtime.queryBotData(sql);
  const facts = self === null ? null : await readChestFacts(query, self, dimension);
  // A member takes from a village warehouse's chests (spec D3): the plot boxes of the bot's regions judge them.
  const plots = self === null ? undefined : plotBoxesIn(await runtime.protectedRegions().catch(() => []), dimension);
  const usable: HeldStock[] = [];
  for (let offset = 0; usable.length < CHEST_STOCK_ROWS; offset += CHEST_STOCK_ROWS) {
    const sql = chestStockSql(items, near, dimension, CHEST_STOCK_ROWS, offset);
    const rows: readonly (readonly (string | number | null)[])[] = sql === null ? [] : await query(sql).catch(() => []);
    const mine = ownChests(rows.map((row) => stockRow(row, near)), facts, plots);
    usable.push(...(facts === null ? mine.filter((row) => !lentAt.has(chestKey(row))) : mine));
    if (rows.length < CHEST_STOCK_ROWS) break;
  }
  return usable.slice(0, CHEST_STOCK_ROWS);
}

/**
 * What `self` may take of `items` from chests: its own known chests ({@link chestsHolding}), and what `loans` lend it up to
 * their grants. A chest's item is one row, the bot's own when it is both.
 */
export async function takeableStock(runtime: BotRuntime, self: string | null, loans: ReadonlyMap<string, ChestLoan>, items: readonly string[], near: Position, dimension: string): Promise<readonly HeldStock[]> {
  const own = await chestsHolding(runtime, self, items, near, dimension, lentChestKeys(loans));
  const lent = self === null || loans.size === 0 ? [] : lentStock(loans, items, near, await loanGrantsLeft(runtime, self, loans));
  return [...own, ...lent.filter((row) => !own.some((mine) => chestKey(mine) === chestKey(row) && mine.item === row.item))];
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

/** The loans `self` can take from (`op` "put": put items into) in `dimension`, not stopped, by their lender. */
export function loansIn(board: ChestBoard, self: string, dimension: string, op: ChestOp = "take"): ReadonlyMap<string, ChestLoan> {
  const open = board.loansTo(self).filter((loan) => opOf(loan.ask) === op && !loan.stopped && sameDimension(loan.ask.dimension, dimension));
  return new Map(open.map((loan) => [loan.ask.owner, loan]));
}

/** The chests the yes behind `loan` named. */
const placesOf = (loan: ChestLoan): readonly ChestPlace[] => loan.ask.answer?.lend === "yes" ? loan.ask.answer.places : [];

/** The keys ({@link chestKey}) of the chests `loans` lend. */
export const lentChestKeys = (loans: ReadonlyMap<string, ChestLoan>): ReadonlySet<string> => new Set([...loans.values()].flatMap((loan) => placesOf(loan).map(chestKey)));

/**
 * The chests `loans` lend that hold any of `items`, as stock rows with their lender as `owner`. A place's count of an item is
 * capped at what the grant still allows (`grants`, read by {@link grantsLeft}); an item with no grant left is no row.
 */
export function lentStock(loans: ReadonlyMap<string, ChestLoan>, items: readonly string[], near: Position, grants: ReadonlyMap<string, number>): HeldStock[] {
  return [...loans].flatMap(([owner, loan]) => asBack(loan, stockOfPlaces(owner, placesOf(loan), items, near, grants)));
}

/** The rows of `loan`, marked when they are the asker's own goods asked back ({@link ChestAsk.back}). */
export const asBack = (loan: ChestLoan, rows: readonly HeldStock[]): readonly HeldStock[] => loan.ask.back === true ? rows.map((row) => ({ ...row, back: true })) : rows;

/** {@link lentStock} of one lender's chests `places`: those a yes named, or those found in a player's claim. */
export function stockOfPlaces(owner: string, places: readonly Omit<ChestPlace, "observedAt">[], items: readonly string[], near: Position, grants: ReadonlyMap<string, number>): HeldStock[] {
  return places.flatMap((place) => place.items.filter(({ item }) => items.includes(item)).flatMap(({ item, count }) => {
    const kept = Math.min(count, grants.get(grantKey(owner, item)) ?? 0);
    const distance = Math.hypot(place.x - near.x, place.z - near.z);
    return kept > 0 ? [{ x: place.x, y: place.y, z: place.z, blockName: place.blockName, item, count: kept, distance, owner }] : [];
  }));
}

/**
 * What the grant rows of `self` still allow each owner's item (one row per item), keyed by {@link grantKey}, for the owners
 * asked, of `op`. A row that ended or is used up allows nothing; an owner whose read fails has no key, so its chests are no stop.
 */
export async function grantsLeft(runtime: BotRuntime, self: string, owners: readonly string[], wallNow: () => number = Date.now, op: ChestOp = "take"): Promise<Map<string, number>> {
  const left = new Map<string, number>();
  for (const owner of new Set(owners)) {
    const sql = grantSql(self, owner, op);
    const rows = sql === null ? [] : await runtime.queryBotData(sql).then((read) => read.map((row) => grantRow(row)), () => []);
    for (const row of rows) {
      if (row === null || row.remaining <= 0 || Date.parse(row.expiresAt) <= wallNow()) continue;
      left.set(grantKey(owner, row.item), row.remaining);
    }
  }
  return left;
}

/**
 * {@link grantsLeft} of the lenders of `loans`, none over what its loan still holds: a lender may have lowered it, with its
 * grant not written again yet.
 */
export async function loanGrantsLeft(runtime: BotRuntime, self: string, loans: ReadonlyMap<string, ChestLoan>, op: ChestOp = "take"): Promise<Map<string, number>> {
  const grants = await grantsLeft(runtime, self, [...loans.keys()], Date.now, op);
  const held = new Map([...loans].flatMap(([owner, loan]) => leftToTake(loan).map(({ item, count }) => [grantKey(owner, item), count] as const)));
  return new Map([...grants].map(([key, left]) => [key, Math.min(left, held.get(key) ?? 0)]));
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

/** One item a fetch still needs: `count` more of it. */
interface Need {
  readonly item: string;
  readonly count: number;
}

/** What is still needed, per item (an item asked twice is one need of the sum), the met ones left out. */
export function neededOf(needs: readonly Need[]): Map<string, number> {
  const left = new Map<string, number>();
  for (const { item, count } of needs) if (count > 0) left.set(item, (left.get(item) ?? 0) + count);
  return left;
}

/** What a row may still give: the grant left for its lender's item when the chest is lent, any count for the bot's own chest. */
const capOf = (row: HeldStock, grants: ReadonlyMap<string, number>): number => row.owner === undefined ? Infinity : (grants.get(grantKey(row.owner, row.item)) ?? 0);

/** Which chests are stopped at first: goods asked back, then the bot's own, then lent ones. */
const stockRank = ({ back, owner }: HeldStock): number => (back === true ? 0 : owner === undefined ? 1 : 2);

/**
 * The chest to walk to next for `needs`: within `range` (horizontally) with something to give, first by {@link stockRank},
 * then the nearest, taking `min(still needed, held)` of every item it holds that is still needed. A lent chest's row is taken only up to its grant
 * (`grantsLeft`, the grants as they are now); a row with no grant is no stop.
 */
export function nextChestStop(needs: readonly Need[], stock: readonly HeldStock[], range: number, grants: ReadonlyMap<string, number> = new Map()): ChestStop | undefined {
  const left = neededOf(needs);
  const chests = new Map<string, HeldStock[]>();
  for (const row of [...stock].sort((a, b) => stockRank(a) - stockRank(b) || a.distance - b.distance).filter((entry) => entry.distance <= range)) {
    const key = chestKey(row);
    chests.set(key, [...(chests.get(key) ?? []), row]);
  }
  for (const rows of chests.values()) {
    const takes = rows.flatMap((row) => {
      const count = Math.min(left.get(row.item) ?? 0, row.count, capOf(row, grants));
      return count > 0 ? [{ item: row.item, count }] : [];
    });
    const { x, y, z, blockName, owner } = rows[0]!;
    if (takes.length > 0) return { x, y, z, blockName, takes, ...(owner !== undefined && { owner }) };
  }
  return undefined;
}

/**
 * For each item still needed, the nearest chest past `range` that holds it and that its grant still allows, with the count
 * that allows.
 */
export function fartherChests(needs: readonly Need[], stock: readonly HeldStock[], range: number, grants: ReadonlyMap<string, number> = new Map()): readonly HeldStock[] {
  return [...neededOf(needs).keys()].flatMap((item) => {
    const beyond = stock.filter((row) => row.item === item && row.distance > range).sort((a, b) => a.distance - b.distance).flatMap((row) => {
      const count = Math.min(row.count, capOf(row, grants));
      return count > 0 ? [{ ...row, count }] : [];
    });
    return beyond.slice(0, 1);
  });
}

/** The next chest to walk to for what is still `short`, the chests already walked to (`visited`) left out; none when nothing is left to take. */
export type NextStop = (short: readonly Need[], visited: ReadonlySet<string>) => Promise<ChestStop | undefined>;

/** What one stop gave (what the inventory gained there) and the withdraw's error. */
export interface StopTaking {
  readonly stop: ChestStop;
  readonly gave: readonly Need[];
  readonly error: string | null;
}

/** Runs one stop of a fetch: `take` withdraws there and says what it gave. */
export type AtStop = (stop: ChestStop, take: () => Promise<StopTaking>) => Promise<void>;

/** A stop with nothing to do around it: of the bot's own goods, from no lender's chest. */
export const justTake: AtStop = async (_stop, take) => void await take();

/**
 * What the stops gave: one `took ...` clause per chest that gave something (and one per refusal the runtime gave), whether the
 * step was stopped meanwhile, how many stops were made and how many of them gave something (`gaveAt`: a refusal's clause is no
 * taking).
 */
export interface ChestTaking {
  readonly clauses: readonly string[];
  readonly stopped: boolean;
  readonly made: number;
  readonly gaveAt: number;
  /** Why the last stop gave nothing, when the survival reflex had the body there. */
  readonly cut?: string;
  /** The text of a spent hold (`stalledRequest`) that ended the stops: the next leg would send the same order again. */
  readonly held?: string;
}

/** The two codes a withdraw keeps its clause for even when it moved some items (a grant that allowed less, a window that closed). */
const KEPT_CODES = /\[CONTAINER_OVER_GRANT\]|\[CONTAINER_WINDOW_CLOSED\]/u;

/**
 * Walks to each chest `next` plans for what is still short and withdraws what it takes there (`use_container` walks to its chest
 * itself; in a hand-off as {@link withdrawBesideTrades} does, else as {@link withdrawByBag}). The plan is made again before each
 * stop, from what the stops gave so far: a chest that gave less than its stock said leaves the rest to the next, and a failed
 * leg is passed over the same way (the next known chest in range is walked to, own chests too). The no-gain watch is told where
 * the leg heads (a long walk gains no item). A refusal the runtime gave (another's chest, a chest that holds none now) is said
 * in its clause, so the detail shows it; a partial that moved items keeps its took clause and names the runtime's error after
 * it (the chest's own words, not a verdict on the stop). A `partial` that moved items counts. Each stop made is run by
 * `atStop`, which gets what it gave as it ends, so that is kept though a later stop throws. An abort stops before the next stop.
 * A spent hold (`stalledRequest`) ends the stops too: the next leg would be refused the same way, so it is handed back as
 * `held`, in no clause. `givesStock`: which stops give the character's stock (`tookStock`): its own chests, the village
 * warehouse's and the lent ones; what another chest gives is a gain like a gathered one. Absent: every stop gives stock.
 */
export async function takeFromChests(context: SkillContext, asked: readonly Need[], next: NextStop, atStop: AtStop, givesStock: (stop: ChestStop) => boolean = () => true): Promise<ChestTaking> {
  const clauses: string[] = [];
  const visited = new Set<string>();
  const gained = new Map<string, number>();
  // An item asked twice is one need of the sum (the plan counts each row once).
  const totals = new Map<string, number>();
  for (const { item, count } of asked) totals.set(item, (totals.get(item) ?? 0) + count);
  let made = 0;
  let gaveAt = 0;
  let cut: string | undefined;
  while (made < MAX_CHEST_STOPS) {
    const short = [...totals].map(([item, count]) => ({ item, count: count - (gained.get(item) ?? 0) })).filter(({ count }) => count > 0);
    const stop = short.length === 0 ? undefined : await next(short, visited);
    if (stop === undefined) break;
    visited.add(chestKey(stop));
    made += 1;
    // An unread status says nothing about what moved (`gave` is empty, `moved` the asked counts): the loan is charged the asked
    // counts, the clause says nothing, and unless the withdraw failed no other chest is asked for them again (the gather reads
    // the bag for what is still short).
    let withdrawal!: Withdrawal;
    await atStop(stop, async () => {
      withdrawal = await withdrawAt(context, stop, givesStock(stop));
      return { stop, gave: withdrawal.moved.counts, error: withdrawal.outcome.error };
    });
    const { gave, moved, outcome } = withdrawal;
    const failed = outcome.status === "failed" || outcome.status === "refused";
    for (const { item, count } of moved.read || !failed ? moved.counts : []) gained.set(item, (gained.get(item) ?? 0) + count);
    const lent = stop.owner === undefined ? "" : ` lent by "${stop.owner}"`;
    if (gave.length > 0) {
      gaveAt += 1;
      clauses.push(`took ${describeMaterials(gave)} from the ${stop.blockName} at ${placeText(stop)}${lent}`);
    }
    const held = stalledRequest(outcome.error ?? undefined) ? outcome.error : null;
    const refused = held === null && outcome.error !== null && (outcome.status === "failed" || outcome.status === "refused" || (outcome.status === "partial" && KEPT_CODES.test(outcome.error)));
    if (refused) clauses.push(gave.length > 0 ? `the ${stop.blockName} at ${placeText(stop)}: ${outcome.error}` : `could not take from the ${stop.blockName} at ${placeText(stop)}: ${outcome.error}`);
    cut = gave.length === 0 && (outcome.preempted || bodyTaken(outcome)) ? outcome.error ?? `use_container ${outcome.status}` : undefined;
    // The clause of what this stop gave is made before the stop returns (the caller keeps it when the targets are met).
    if (context.signal.aborted) return { clauses, stopped: true, made, gaveAt };
    // The cut of a stop the reflex took is kept on this way out too (`partner-chest.ts` `fetchLeft` reads it).
    if (held !== null) return { clauses, stopped: false, made, gaveAt, held, ...(cut !== undefined && { cut }) };
  }
  return { clauses, stopped: false, made, gaveAt, ...(cut !== undefined && { cut }) };
}

/** How a withdrawal ended, what the chest gave (`gave`: nothing when that could not be read), and what it moved as the stops count it (`moved`: the asked counts when the status could not be read after it). */
interface Withdrawal {
  readonly gave: readonly ItemCount[];
  readonly moved: Moved;
  readonly outcome: ActOutcome;
}

/** Hears what came out of a chest, when the chest gives the character's stock (its own, the village warehouse's, a lent one): `tookStock`. */
type TookStock = (items: readonly ItemCount[]) => void;

async function withdrawAt(context: SkillContext, stop: ChestStop, isStock: boolean): Promise<Withdrawal> {
  const tookStock: TookStock = (items) => { if (isStock && items.length > 0) context.tookStock?.(items); };
  context.heading?.({ x: stop.x, z: stop.z });
  try {
    return await (context.takingOut === undefined ? withdrawByBag(context, stop, tookStock) : withdrawBesideTrades(context, stop, context.takingOut, tookStock));
  } finally {
    context.heading?.(null);
  }
}

/**
 * A withdrawal whose items are read from the inventory after against before, returned with the withdraw's outcome. What moved
 * out of a chest that gives stock is told as stock in the `finally`, so a withdraw that throws still reports it, and its error
 * goes on unchanged. A status that cannot be read after it reports the counts the stop asked for.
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
  return { outcome, moved, gave: moved.read ? moved.counts : [] };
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
 * hands over on the way is an ordinary gain. Only at the chest are the trades told what comes out ({@link tellingTrades}).
 */
async function withdrawBesideTrades(context: SkillContext, stop: ChestStop, takingOut: NonNullable<SkillContext["takingOut"]>, tookStock: TookStock): Promise<Withdrawal> {
  const reached = await useChest(context, stop, "inspect");
  if (reached.status !== "succeeded") return { gave: [], moved: { counts: [], read: true }, outcome: reached };
  const { gave, outcome } = await tellingTrades(context, stop, { takingOut, at: await context.runtime.status(), heard: tookStock }, () => useChest(context, stop, "withdraw"));
  return { gave, moved: { counts: gave, read: true }, outcome };
}

/** How the trades are told of a withdrawal: the bag and dimension `at` the chest before it, and who else hears what came out. */
interface TellingTrades {
  readonly takingOut: NonNullable<SkillContext["takingOut"]>;
  readonly at: Pick<BotSnapshot, "inventory" | "dimension">;
  readonly heard?: TookStock;
}

/**
 * Runs `withdraw` at the chest of `stop` with the trades told which items come out (`takingOut`, with no upper count, as for
 * a craft: a payment made meanwhile must not fill up a count the chest's goods then overflow), and then what did: by the
 * withdrawal's own answer, else by what the chest was seen to hold before and after (a cut one, or one that throws, answers
 * nothing), never by the bag. Where neither is known, nothing is said to have come out.
 */
export async function tellingTrades(context: SkillContext, stop: ChestStop, { takingOut, at, heard }: TellingTrades, withdraw: () => Promise<ActOutcome>): Promise<{ readonly gave: readonly ItemCount[]; readonly outcome: ActOutcome }> {
  const held = await contentsOf(context, stop, at.dimension);
  const answered = takingOut(stop.takes.map(({ item }) => ({ item, count: Infinity })), at.inventory);
  const seenGone = async (): Promise<readonly ItemCount[]> => {
    const left = await contentsOf(context, stop, at.dimension);
    return held === null || left === null ? [] : atMost(stop.takes, (item) => countOf(held, item) - countOf(left, item));
  };
  let gave: readonly ItemCount[] = [];
  try {
    const outcome = await withdraw();
    const moved = transfersOf(outcome);
    gave = moved === null ? await seenGone() : atMost(stop.takes, (item) => countOf(moved, item));
    return { gave, outcome };
  } catch (error) {
    gave = await seenGone();
    throw error;
  } finally {
    answered(gave, await readBag(context.runtime));
    heard?.(gave);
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

const lookSchema = z.object({ container: z.object({ contents: z.array(containerContentSchema), slotCount: z.number().optional() }) });

/** What a look into a chest says: what it holds, slot by slot, and how many slots it has (0 when not said); null for an answer that says nothing. */
export function lookAnswer({ result }: ActOutcome): { readonly contents: readonly ItemCount[]; readonly slotCount: number } | null {
  const answer = lookSchema.safeParse(result);
  return answer.success ? { contents: answer.data.container.contents, slotCount: answer.data.container.slotCount ?? 0 } : null;
}

const movedSchema = z.array(z.object({ item: z.string(), transferred: z.number() }));
/** A finished action's transfers, or what the refusal of a resumed deposit says its earlier attempts put in. */
const transfersSchema = z.union([
  z.object({ container: z.object({ transfers: movedSchema }) }).transform(({ container }) => container.transfers),
  z.object({ alreadyPut: movedSchema }).transform(({ alreadyPut }) => alreadyPut),
]);

/** What a withdrawal or deposit says it moved; null for one that says nothing (it was cut, or found no way). */
export function transfersOf({ result }: ActOutcome): readonly ItemCount[] | null {
  const answer = transfersSchema.safeParse(result);
  return answer.success ? answer.data.map(({ item, transferred }) => ({ item, count: transferred })) : null;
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
