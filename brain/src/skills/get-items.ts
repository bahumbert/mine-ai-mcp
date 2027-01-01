// Getting items like a player (get_items): the known chests first, then the gathering engine, then the walk back to where it started.
import { holds } from "#src/world/chest-owner.js";
import { describeMaterials } from "../building/blueprint.ts";
import type { ActOutcome } from "../body.ts";
import { plotBoxesIn } from "../chest-facts.ts";
import { claimStock, stillLent } from "../gathering/claim-chests.ts";
import { chestKey, chestNote, fartherChests, loanGrantsLeft, loansIn, nextChestStop, takeableStock, takeFromChests, type ChestStop, type HeldStock, type NextStop } from "../gathering/chest-stock.ts";
import { stalledRequest } from "../gathering/gather-action.ts";
import { takeAtStop } from "../gathering/lent-takes.ts";
import { gatherMaterials, units } from "../gathering/gather-materials.ts";
import { withMaterialsKept } from "../gathering/materials-kept.ts";
import { HostileInterruptions } from "../gathering/hostile-interruptions.ts";
import { FOOD, foodSources, type FoodSource } from "../gathering/food-source.ts";
import { CHEST_FETCH_RANGE, FOOD_SOURCE_TRIES } from "../gathering/limits.ts";
import { carried, type Stacks } from "../gathering/stacks.ts";
import { isWetSite } from "../gathering/stations.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { ChestLoan } from "../relations/chest-board.ts";
import type { BotSnapshot, ItemCount, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import type { WarehouseNote } from "../village/places-note.ts";
import { inWarehouse, tellStock, usableWarehouse, warehouseChests } from "../village/warehouse.ts";
import { mergedKeep, NO_KEEP, walkKeepInput, walkRelaxing, type WalkKeep } from "../walk-keep.ts";
import { awayFrom, backStep, failedStartNote, houseScaffoldKeep } from "../walks.ts";
import { makeRoom } from "./drop-items.ts";
import { GO_TO_RANGE, navigateInput } from "./positions.ts";
import { goTo, once, wearGained } from "./single-action.ts";

/** What a fetch is asked beyond its items: why, what its walks keep, what its crafts and burns never spend, and whether it makes the means of the work in hand. */
interface GetItemsOptions {
  readonly purpose?: string;
  readonly walkKeep?: WalkKeep;
  readonly reserve?: readonly ItemCount[];
  readonly means?: true;
  /** The step's `ignore_claims`: gather on others' claimed places too (spec 2026-11-25-sign-claims D6); `context.claims` are kept off otherwise. */
  readonly ignoreClaims?: boolean;
  /** The model's own step only: a known chest within {@link CHEST_FETCH_RANGE} holding an item is emptied into the inventory first. */
  readonly fromChests?: boolean;
}

/** What `get_items` asks for: that many more of each item. */
type Asked = readonly { readonly item: string; readonly count: number }[];

/** {@link GetItemsOptions}, and how a fetch of named items goes about it: the food loop (below) runs its sources through these. */
interface FetchOptions extends GetItemsOptions {
  /** Only the chest stops run: nothing is gathered after them (a food source that is a chest gives what it holds). */
  readonly chestsOnly?: boolean;
  /** False: the fetch does not walk back to where it began (the food loop walks back once, after its last source). */
  readonly walksBack?: boolean;
  /** True for a gather that is one source of the food loop: a refused hunt names no other food near (the loop reads the sources again for its next one). */
  readonly foodLoop?: true;
}

/**
 * Gets `count` more of each item like a player, then comes back to where it started: fetching is a basic function; when
 * and what to fetch is the model's choice (ADR-011). With `fromChests` (the model's step only) a known chest within
 * {@link CHEST_FETCH_RANGE} holding an item is emptied into the inventory first, and one beyond it is noted in the result;
 * what is still missing is gathered (`gathering/`). The entry named {@link FOOD} stands for the nearest food the bot knows,
 * fetched after the other entries, one source at a time (`fetchFood`).
 */
export async function getItems(context: SkillContext, items: Asked, options: GetItemsOptions = {}): Promise<SkillResult> {
  const food = items.filter(({ item }) => item === FOOD);
  if (food.length === 0) return fetchItems(context, items, options);
  const others = items.filter(({ item }) => item !== FOOD);
  const first = others.length === 0 ? null : await fetchItems(context, others, options);
  if (first !== null && first.status !== "done") return first;
  const result = await fetchFood(context, food.reduce((sum, { count }) => sum + count, 0), options);
  return first === null || result.status === "stopped" ? result : { ...result, detail: `${first.detail}; ${result.detail}` };
}

/** The fetch of named items: the known chests first (when asked), then the gathering engine, then the walk back (as `options` say). */
async function fetchItems(context: SkillContext, items: Asked, options: FetchOptions): Promise<SkillResult> {
  const before = await context.runtime.status();
  const self = context.self ?? null;
  const names = items.map(({ item }) => item);
  const board = context.chestBoard;
  const loans = options.fromChests === true && self !== null && board !== undefined ? loansIn(board, self, before.dimension) : new Map<string, ChestLoan>();
  // The bot's own chests, and the lent ones capped at what the grant rows still allow (spec D1, D6).
  const shared = options.fromChests === true ? usableWarehouse(context.villageMove?.warehouse, context.areas ?? [], before.dimension) : null;
  const read = async () => options.fromChests === true ? takeableStock(context.runtime, self, loans, names, before.position, before.dimension) : [];
  let stock = await read();
  if (shared !== null && toldOnly(shared, stock, names, before.position)) {
    const ended = await lookInWarehouse(context, shared, before.dimension);
    if (ended !== null) return ended;
    stock = await read();
  }
  // A player's yes names no chest: what it lends is looked for in their claim, when the chests known here are short.
  const claim = await claimStock(context, loans, items, stock, before.position);
  if (claim.cut !== undefined) return context.signal.aborted ? { status: "stopped" } : endedLook(claim.cut);
  stock = [...stock, ...claim.rows];
  // The grants read now: each stop and the note are planned from what the grant rows and the loans allow at that moment.
  const grantsNow = async (): Promise<Map<string, number>> => self === null || loans.size === 0 ? new Map<string, number>() : loanGrantsLeft(context.runtime, self, loans);
  // One stop per call, planned from what is still short and the grants left now: a chest that gave less than its stock said leaves the rest to the next (takeFromChests asks again).
  // A lender who stopped, left or whose grant ended gives no more from the next stop on, before the grant is revoked.
  const openRows = (short: Asked, visited: ReadonlySet<string>) => stillLent(context, loans, stock.filter((row) => !visited.has(chestKey(row))), short, claim.notes);
  const nextStop: NextStop = async (short, visited) => nextChestStop(short, await openRows(short, visited), CHEST_FETCH_RANGE, await grantsNow());
  const chests: Chests = { stock, loans, nextStop, grantsNow };
  const fetch = () => fetchAndReturn(context, before, items, options, shared === null ? chests : { ...chests, shared });
  // What the chests give is not scaffolding either, on the way there and back (the gather keeps its own items likewise).
  const result = await ((await nextStop(items, new Set())) === undefined ? fetch() : withMaterialsKept(context.runtime, names, fetch));
  return ledBy(claim.notes, result);
}

/** A result with what was found about the lenders' chests said first. */
function ledBy(notes: readonly string[], result: SkillResult): SkillResult {
  return notes.length === 0 || result.status === "stopped" ? result : { ...result, detail: `${notes.join("; ")}; ${result.detail}` };
}

/** Whether a look into chests before the fetch ends the step: it was cut by a reflex or an event, or it spent a hold (the next order would meet it again). */
const endsFetch = ({ status, error }: ActOutcome): boolean => status === "cancelled" || stalledRequest(error ?? undefined);

/** The end of a fetch whose look into chests {@link endsFetch}. */
function endedLook({ error }: ActOutcome): SkillResult {
  // A spent hold says its own words, as one met at a chest stop.
  if (error !== null && stalledRequest(error)) return { status: "failed", detail: error };
  return { status: "failed", detail: `${error ?? "cancelled"} (the body was taken: a reflex or an event cut it short; send get_items again when it is over)` };
}

/** The chests a fetch may stop at: the stock read, the loans behind its lent chests, the stop each step plans, and the grants read now (for the note of what is left). */
interface Chests {
  readonly stock: readonly HeldStock[];
  readonly loans: ReadonlyMap<string, ChestLoan>;
  readonly nextStop: NextStop;
  readonly grantsNow: () => Promise<Map<string, number>>;
  /** The village warehouse the bot may use: a take from it tells the members the stock left. */
  readonly shared?: WarehouseNote;
}

/** Whether some wanted item is in the warehouse only by what was told of it: no chest seen inside its box holds that item, and it is in range. */
function toldOnly(shared: WarehouseNote, stock: readonly HeldStock[], names: readonly string[], from: Position): boolean {
  return Math.hypot(shared.door.x - from.x, shared.door.z - from.z) <= CHEST_FETCH_RANGE
    && (shared.stock ?? []).some(({ item, count }) => count > 0 && names.includes(item) && !stock.some((row) => row.item === item && inWarehouse(shared, row)));
}

/**
 * Walks to the warehouse and opens its chests, so that what they hold is known: the chest round then takes from them, and
 * what they show is told as the stock. Null to go on, else the step's end (stopped, the body was taken, or a spent hold).
 */
async function lookInWarehouse(context: SkillContext, shared: WarehouseNote, dimension: string): Promise<SkillResult | null> {
  const why = "Look in the village warehouse for what I need.";
  const walk = await context.body.act("navigate", navigateInput(shared.door, GO_TO_RANGE), why, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  if (endsFetch(walk)) return endedLook(walk);
  if (walk.status !== "succeeded") return null;
  const chests = await warehouseChests(context.runtime, shared);
  let seen = chests.length === 0;
  for (const { x, y, z } of chests) {
    const opened = await context.body.act("use_container", { operation: "inspect", x, y, z }, why, { signal: context.signal });
    if (context.signal.aborted) return { status: "stopped" };
    if (endsFetch(opened)) return endedLook(opened);
    seen ||= opened.status === "succeeded";
  }
  // With no chest opened it saw nothing: the stock it was told stays.
  if (seen) await tellStock(context, shared, dimension, []);
  return null;
}

/**
 * Which stops give the character's stock, not fetched work (plan 2026-12-25-collab-after-trust Task 1b): a lent chest
 * (`owner` set), a chest of a village warehouse (the fetch's `shared` one, or a warehouse plot's, whoever placed it) and its
 * own chests. A chest found beside a known own one is the other half of it, and with the list unread each may be its own.
 */
async function stockStops({ tookStock, runtime, self }: SkillContext, { position, dimension }: BotSnapshot, chestsKnown: boolean, shared: WarehouseNote | undefined): Promise<(stop: ChestStop) => boolean> {
  const every = () => true;
  if (tookStock === undefined || self === undefined || !chestsKnown) return every;
  // A little farther than the stops go: the question counts from the block it stands in, and the known half may be the farther one.
  const own = await runtime.knownContainers(self, position, CHEST_FETCH_RANGE + 3, dimension).catch(() => null);
  if (own === null) return every;
  const plots = plotBoxesIn(await runtime.protectedRegions().catch(() => []), dimension);
  const warehouses = [...plots.stores, ...(shared === undefined ? [] : [shared])];
  return (stop) => stop.owner !== undefined || warehouses.some((box) => holds(box, stop)) || own.some(({ x, y, z }) => y === stop.y && Math.abs(x - stop.x) + Math.abs(z - stop.z) <= 1);
}

async function fetchAndReturn(context: SkillContext, before: BotSnapshot, items: Asked, options: FetchOptions, chests: Chests): Promise<SkillResult> {
  const { purpose, reserve, means, ignoreClaims, walkKeep = means === true ? await houseScaffoldKeep(context) : NO_KEEP } = options; // a means fetch keeps no bill; its walks keep the house's scaffold
  const { position: start, inventory, dimension: startDimension } = before;
  const targets = items.map(({ item, count }) => ({ item, count: carried(inventory, item) + count }));
  // What it carried stays carried: crafting the new items must not quietly use up the others (the planks for the walls).
  const keep = [...new Set(inventory.map((stack) => stack.name))].map((item) => ({ item, count: carried(inventory, item) }));
  // What a stop took of a loan counts as it ends, and its lender hears of its chest: a stopped or thrown step too.
  const { shared } = chests;
  let fromShared = false;
  const taking = await takeFromChests(context, items, chests.nextStop, (at, take) => takeAtStop(context, chests.loans, at, async () => {
    const stop = await take();
    if (shared !== undefined && stop.gave.length > 0 && inWarehouse(shared, stop.stop)) {
      fromShared = true;
      context.villageMove?.gifts?.took(stop.gave);
    }
    return stop;
  }), await stockStops(context, before, chests.stock.length > 0, shared));
  if (shared !== undefined && fromShared) await tellStock(context, shared, startDimension, []);
  const took = taking.clauses.map((clause) => `${clause}; `).join("");
  if (taking.stopped) return stoppedAfterChests(context, targets, items, taking.clauses);
  // A spent hold at a chest: the next leg or source would be refused the same way, so the fetch fails here, not as a refused source (plan 2026-12-28-fix-repeated-holds Task 2).
  if (taking.held !== undefined && !await stillCarrying(context, targets)) {
    const failed: SkillResult = { status: "failed", detail: `${took}${taking.held}` };
    // A fetch for its own items wears what it gained, failed or not (as the gather's result below).
    return purpose === undefined ? wearGained(context, before, failed) : failed;
  }
  if (options.chestsOnly === true) return chestsOnlyResult(context, targets, items, taking.clauses);
  const note = chestNote(await chestsLeftBehind(context, chests, targets));
  // What was taken leads the detail and the chest left behind ends it, whatever else the step says between.
  const told = (result: SkillResult, away = ""): SkillResult => result.status === "stopped" ? result : { ...result, detail: `${took}${result.detail}${away}${note}` };
  // A fetch for a purpose leaves wearing to its caller; a fetch for its own items wears what it gained, done or failed (plan 2026-12-13-l6fix-armour T4).
  const wear = (result: SkillResult) => purpose === undefined ? wearGained(context, before, result) : Promise.resolve(result);
  const finish = async (result: SkillResult) => told(await wear(result));
  // What it is all for, so a line in chat says why (live 2026-10-02: "Gather 21 dirt for getting 1 stone_shovel, 21 dirt").
  const hostileInterruptions = context.hostileInterruptions ?? new HostileInterruptions(monotonicNow);
  // A round's progress lines say what that round still lacks (T5: "getting 1 crafting_table", not all asked items).
  const gathered = await gatherMaterials({ ...context, hostileInterruptions, makeRoom: (inputs) => makeRoom(context, inputs), walkKeep, ...(reserve !== undefined && { reserve }), ...(means !== undefined && { means }), ...(ignoreClaims === true && { ignoreClaims }), ...(options.foodLoop === true && { foodNearText: false as const }) }, targets, purpose ?? ((missing) => `getting ${describeMaterials(missing)}`), start, keep);
  // A source of the food loop leaves the walk note to the loop, which says it from where the whole step began.
  if (gathered.status === "failed") return told(await wear(gathered), options.walksBack === false ? "" : await failedStartNote(context.runtime, { position: start, dimension: startDimension }, await context.runtime.status(), "fetch"));
  if (gathered.status !== "done") return gathered;
  const detail = `got ${describeMaterials(items)}, now carrying ${describeMaterials(targets)} (${gathered.detail})`;
  const usedOwn = gathered.usedOwn !== undefined ? { usedOwn: gathered.usedOwn } : {};
  const kept = mergedKeep(walkKeep, { items: items.map(({ item }) => item), reserve: [], scaffold: [] });
  const back = options.walksBack === false ? { kind: "near" as const } : await comeBack(context, start, taking.made > 0, kept, keep);
  if (back.kind === "stopped") return await stillCarrying(context, targets) ? finish({ status: "done", detail: `${detail}; the walk back was stopped: go_to back to where the fetch began`, ...usedOwn }) : { status: "stopped" };
  if (back.kind === "dry") return finish({ status: "done", detail: `${detail}; stayed on dry land: where the fetch started is in water`, ...usedOwn });
  // The items are carried: that is the fetch done; the next step walks where it needs to (live 2026-10-10 run 10: a failed fetch looped the explore).
  if (back.kind === "failed") return finish({ status: "done", detail: `got ${describeMaterials(items)}; could not walk back: ${back.detail}; ${backStep(start)} tries again`, ...usedOwn });
  return finish({ status: "done", detail, ...usedOwn });
}

/** What the walk back to where a fetch began came to: not needed, stopped, left undone (the start is in water and the bot stands on dry land) or failed. */
type Back = { readonly kind: "near" | "stopped" | "dry" } | { readonly kind: "failed"; readonly detail: string };

/** Walks back to `start` when the fetch ended away from it ({@link awayFrom}); `kept` and `countsBefore` are the walk's keep. */
async function comeBack(context: SkillContext, start: Position, afterChestStop: boolean, kept: WalkKeep, countsBefore: readonly ItemCount[]): Promise<Back> {
  const here = (await context.runtime.status()).position;
  if (!awayFrom(start, here)) return { kind: "near" };
  const stayDry = await isWetSite(context.runtime, start) && !await isWetSite(context.runtime, here);
  if (context.signal.aborted) return { kind: "stopped" };
  if (stayDry) return { kind: "dry" };
  const back = await walkBack(context, start, afterChestStop, kept, countsBefore);
  if (back.status === "stopped") return { kind: "stopped" };
  return back.status === "failed" ? { kind: "failed", detail: back.detail } : { kind: "near" };
}

/**
 * The walk back to where the step began. After a chest stop the no-gain watch is told where it heads, as for the walk to
 * a chest (the leg can be up to twice the chest range and gains no item); after a gather alone it is not, as before.
 * The fetched items are kept by name; one retry rule (`relaxedKeep`) when that leaves no way: what was carried before the fetch stays kept by count.
 */
async function walkBack(context: SkillContext, start: Position, afterChestStop: boolean, kept: WalkKeep, countsBefore: readonly ItemCount[]): Promise<SkillResult> {
  if (afterChestStop) context.heading?.({ x: start.x, z: start.z });
  try {
    const walk = (walkKept: WalkKeep) => once(context, "navigate", { ...navigateInput(start, GO_TO_RANGE), ...walkKeepInput(walkKept) }, "Come back to where I started fetching.", "back");
    return await walkRelaxing(context, kept, countsBefore, walk, (result) => result.status === "failed" && result.detail.startsWith("[NAVIGATION_STOPPED]"));
  } finally {
    if (afterChestStop) context.heading?.(null);
  }
}

/**
 * The nearest chest beyond the range for each item still short after the chest stops (a read of the inventory, and of the grants
 * after the stops, only when a chest was known): a lent chest is noted for what its grant still allows.
 */
async function chestsLeftBehind(context: SkillContext, { stock, grantsNow }: Chests, targets: Asked): Promise<readonly HeldStock[]> {
  if (stock.length === 0) return [];
  const { inventory } = await context.runtime.status();
  const short = targets.map(({ item, count }) => ({ item, count: count - carried(inventory, item) }));
  return fartherChests(short, stock, CHEST_FETCH_RANGE, await grantsNow());
}

/**
 * A stop after the chest stops (plan 2026-12-20-goal-met-reads-done Task 6b): done with what the chests gave when every target
 * is carried; else stopped, the clauses dropped as before.
 */
async function stoppedAfterChests(context: SkillContext, targets: Asked, items: Asked, clauses: readonly string[]): Promise<SkillResult> {
  if (!await stillCarrying(context, targets)) return { status: "stopped" };
  const took = clauses.map((clause) => `${clause}; `).join("");
  return { status: "done", detail: `${took}got ${describeMaterials(items)}, now carrying ${describeMaterials(targets)}; stopped after the chests, not walked back: go_to back to where the fetch began` };
}

/** Whether every target is carried now (a read): a stop after the goal is done only while the items are still carried, a death drops them. */
async function stillCarrying(context: SkillContext, targets: Asked): Promise<boolean> {
  const { inventory } = await context.runtime.status();
  return targets.every(({ item, count }) => carried(inventory, item) >= count);
}

/**
 * What a fetch from the chests alone came to: done when each target is carried, else a refusal of the source (`sourceFailure`:
 * another source may do) that says what was taken. Nothing is gathered to complete a chest's count.
 */
async function chestsOnlyResult(context: SkillContext, targets: Asked, items: Asked, clauses: readonly string[]): Promise<SkillResult> {
  const { inventory } = await context.runtime.status();
  const short = targets.map(({ item, count }) => ({ item, count: count - carried(inventory, item) })).filter(({ count }) => count > 0);
  const took = clauses.join("; ");
  if (short.length === 0) return { status: "done", detail: took };
  return { status: "failed", sourceFailure: true, detail: `${took === "" ? "" : `${took}; `}the known chests gave less than the ${describeMaterials(items)} asked` };
}

/** The foods gained between two inventories (each food's rise, biggest first); a food is an item of the game's list of foods. */
function foodsGained(start: Stacks, now: Stacks, foods: ReadonlySet<string>): { readonly item: string; readonly count: number }[] {
  return [...foods].map((item) => ({ item, count: carried(now, item) - carried(start, item) })).filter(({ count }) => count > 0)
    .sort((a, b) => b.count - a.count || a.item.localeCompare(b.item));
}

/** `got 2 of 5 food (2 bread); ` for a fetch that gave something, nothing for one that gave nothing. */
function foodLead(gained: Asked, asked: number): string {
  return gained.length === 0 ? "" : `got ${units(gained)} of ${asked} food (${describeMaterials(gained)}); `;
}

/** What makes two food sources the same one: its kind, the item it gives and the animal. */
const sourceKey = (source: FoodSource): string => `${source.kind} ${source.item} ${source.mob ?? ""}`;

/**
 * Fetches `asked` food: the nearest source the bot knows first (`foodSources`), then the next while the count is short, each
 * source once and {@link FOOD_SOURCE_TRIES} at most. A source goes on to the next only when it refused (`sourceFailure`) or
 * gave less than asked; a stop, an abort or any other failure ends the step. One walk back to where it began, after the last source.
 */
async function fetchFood(context: SkillContext, asked: number, options: GetItemsOptions): Promise<SkillResult> {
  const start = await context.runtime.status();
  const foods = await context.runtime.foods().then((list) => new Set(list.map(({ name }) => name)), () => null);
  if (context.signal.aborted) return { status: "stopped" };
  if (foods === null) return { status: "failed", detail: "could not read which items are food: ask for it again" };
  const tried = new Set<string>();
  let last: SkillResult | null = null;
  let farWalk = false;
  while (tried.size < FOOD_SOURCE_TRIES) {
    const now = await context.runtime.status();
    if (units(foodsGained(start.inventory, now.inventory, foods)) >= asked) break;
    const sources = await foodSources(context.runtime, context.self ?? null, now, context.signal).catch(() => []);
    if (context.signal.aborted) return { status: "stopped" };
    const source = sources.find((candidate) => !tried.has(sourceKey(candidate)));
    if (source === undefined) break;
    tried.add(sourceKey(source));
    farWalk ||= source.kind === "stored" || source.kind === "sighting";
    last = await fetchFrom(context, source, asked - units(foodsGained(start.inventory, now.inventory, foods)), options);
    if (last.status === "stopped") return last;
    if (last.status === "failed" && last.sourceFailure !== true) return withFoodLead(context, start, foods, asked, last);
  }
  if (last === null) return { status: "failed", detail: "no chest you know holds food and no animal that gives some is near or was seen lately: explore for one" };
  // Whether the count was reached before the walk back: a stop that drops the food (a death) after that goal stays stopped (plan 2026-12-20-goal-met-reads-done Task 6b).
  const reached = units(foodsGained(start.inventory, (await context.runtime.status()).inventory, foods)) >= asked;
  const walkKeep = options.walkKeep ?? (options.means === true ? await houseScaffoldKeep(context) : NO_KEEP);
  const kept = mergedKeep(walkKeep, { items: foodsGained(start.inventory, (await context.runtime.status()).inventory, foods).map(({ item }) => item), reserve: [], scaffold: [] });
  const carriedBefore = [...new Set(start.inventory.map((stack) => stack.name))].map((item) => ({ item, count: carried(start.inventory, item) }));
  const back = await comeBack(context, start.position, farWalk, kept, carriedBefore);
  const gained = foodsGained(start.inventory, (await context.runtime.status()).inventory, foods);
  if (reached && context.signal.aborted && units(gained) < asked) return { status: "stopped" };
  const walked = back.kind === "failed" ? `; could not walk back: ${back.detail}` : back.kind === "stopped" ? "; the walk back was stopped: go_to back to where the fetch began" : "";
  if (units(gained) >= asked) return { status: "done", detail: `got ${units(gained)} food (${describeMaterials(gained)})${walked}` };
  const spent = tried.size >= FOOD_SOURCE_TRIES ? `stopped after ${FOOD_SOURCE_TRIES} food sources: ask again for the rest` : "no other food source is known";
  const reason = last.status === "failed" ? last.detail : spent;
  // A failed walk back leaves the bot far from where the fetch began: that is named with its way back (Task 6 of plan 2026-12-25-vg1-work).
  const note = await failedStartNote(context.runtime, start, await context.runtime.status(), "fetch");
  return { status: "failed", detail: `${foodLead(gained, asked)}${reason}${walked}${note}` };
}

/** A failed source's text led by what the fetch got before it, and where the bot stands when it is far from where the step began. */
async function withFoodLead(context: SkillContext, start: BotSnapshot, foods: ReadonlySet<string>, asked: number, failed: Extract<SkillResult, { status: "failed" }>): Promise<SkillResult> {
  const now = await context.runtime.status();
  const gained = foodsGained(start.inventory, now.inventory, foods);
  return { ...failed, detail: `${foodLead(gained, asked)}${failed.detail}${await failedStartNote(context.runtime, start, now, "fetch")}` };
}

/** One source: a chest gives what it holds; a kept place is walked to first; what is carried is cooked; an animal is hunted (the usual gather of the item). */
async function fetchFrom(context: SkillContext, source: FoodSource, missing: number, asked: GetItemsOptions): Promise<SkillResult> {
  const items = [{ item: source.item, count: source.held === null ? missing : Math.min(missing, source.held) }];
  // What the step asked stays for each source; the chests are read only for the source that is a chest.
  const { fromChests: _fromChests, ...options } = asked;
  if (source.kind === "stored") return fetchItems(context, items, { ...options, fromChests: true, chestsOnly: true, walksBack: false });
  if (source.kind === "sighting") {
    const walked = await walkToKeptPlace(context, source);
    if (walked !== null) return walked;
  }
  return fetchItems(context, items, { ...options, walksBack: false, foodLoop: true });
}

/** The walk to where the species was last seen (the open floor there, as a `go_to` of its place); null when it arrived. A walk that fails refuses that source, except a spent hold (`stalledRequest`), which ends the fetch. */
async function walkToKeptPlace(context: SkillContext, source: FoodSource): Promise<SkillResult | null> {
  const at = source.at!;
  context.heading?.({ x: at.x, z: at.z });
  try {
    const walked = await goTo(context, { skill: "go_to", x: Math.floor(at.x), z: Math.floor(at.z) }, `Walk to where the ${source.mob} was last seen.`, { startNote: false });
    if (walked.status === "stopped") return walked;
    if (walked.status !== "failed") return null;
    const detail = `could not walk to where the ${source.mob} was last seen: ${walked.detail}`;
    // A spent hold is no refusal of this place: the next source would be sent the same order (plan 2026-12-28-fix-repeated-holds Task 2).
    return stalledRequest(walked.detail) ? { status: "failed", detail } : { status: "failed", sourceFailure: true, detail };
  } finally {
    context.heading?.(null);
  }
}
