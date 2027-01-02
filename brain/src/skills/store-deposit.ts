// What every store of store_items shares: the ledger of what left the bag, the deposits, placing a carried container, the walk to a door and the result.
import type { ItemCount } from "../relations/types.ts";
import { carriedRows, INVENTORY_SLOTS, STORAGE_FAMILY } from "../inventory-room.ts";
import { sameCentre } from "../land/plots.ts";
import type { CarriedStack, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { keepLastOfKind, oneEntryPerItem } from "./drop-items.ts";
import { placeText } from "#src/world/place-text.js";
import type { ActOutcome } from "../body.ts";
import { GO_TO_RANGE, navigateInput } from "./positions.ts";
import { freeStacks, heldCounts, spareEntry, type OwedItem } from "../relations/items.ts";

/** Spots tried for a placed container: a refusal the world read cannot see (a body in the cell, the bot's own) ends one try. */
export const CHEST_PLACE_TRIES = 3;

/** What the deposits moved so far, counted from the inventory read after each action, never from a request. */
export interface Ledger {
  /** Each item and how many of it to store. */
  readonly target: ReadonlyMap<string, number>;
  readonly moved: Map<string, number>;
  /** The cells that took something, in order. */
  readonly into: Position[];
  inventory: readonly CarriedStack[];
  /** The error of the last deposit or placing that did not succeed. */
  lastError: string | null;
  /** Each chest whose window the server closed, with what the runtime said: it may be gone, so the result says it too. */
  readonly closed: { readonly at: Position; readonly error: string }[];
  /** An action ended `cancelled` with no abort of ours (a reflex or an event took the body): nothing more is sent. */
  interrupted: boolean;
  /** The words a result names to try again, when another step stores through this one (`move_things`). */
  readonly retry?: string | undefined;
}

/** Where a container was placed, or why none was. */
export interface Placement {
  at: Position | null;
  error: string | null;
  /** The name of the container placed (`at` is set): a step whose only item it is, left empty, is done. */
  item?: string;
  /** The home has no free cell for the container (the world read shows none): kept by the agent for this home (`SkillResult.noFreeCell`). */
  noFreeCell?: true;
}

/** How a store that was not stopped ends. */
export type StoreResult = Extract<SkillResult, { status: "done" | "failed" }>;

/** What a step stores (each item and how many of it) and what its result says beside that. */
export interface ToStore { readonly target: ReadonlyMap<string, number>; readonly notes: readonly string[] }

/** What a refusal for want of a chest says makes one (`chestItem`, from game data), after its "you carry none"; empty when no item is named. */
export const chestStepWords = (chestItem: string | null | undefined): string => chestItem ? `: craft_item makes one ${chestItem} from what you carry, get_items fetches what is short` : "";

const carriedOf = (inventory: readonly CarriedStack[], item: string): number => inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
/** The items with a count in words; empty when none has one. */
export const listItems =(counts: ReadonlyMap<string, number>): string => [...counts].filter(([, count]) => count > 0).map(([item, count]) => `${count} ${item}`).join(", ");

/** What the step stores, from what is carried: the last tool of a class, bed and boat stay (as for `drop_item`), an item not carried is named. */
export function itemsToStore(items: readonly { item: string; count?: number | undefined }[], inventory: readonly CarriedStack[]): ToStore {
  const own = keepLastOfKind(items, inventory);
  const target = new Map<string, number>();
  for (const entry of own.entries) {
    const carried = carriedOf(inventory, entry.item);
    if (carried > 0) target.set(entry.item, Math.min(carried, (target.get(entry.item) ?? 0) + (entry.count ?? carried)));
  }
  const absent = [...new Set(items.map((entry) => entry.item))].filter((item) => carriedOf(inventory, item) === 0);
  return { target, notes: [...own.kept, ...(absent.length === 0 ? [] : [`you carry no ${absent.join(", ")}`])] };
}

/**
 * The step's entries cut to what no open trade owes (`spareEntry`, the warehouse store only: the bot's own chest is its own
 * goods). Entries of one item are judged together: owed 5 of 8 carried, entries 2 and 3 store 3 in all.
 */
export function sparedEntries(owed: readonly OwedItem[], items: readonly { item: string; count?: number | undefined }[], inventory: readonly CarriedStack[]): { entries: { item: string; count?: number | undefined }[]; kept: string[] } {
  // An item not carried is passed on uncut: `itemsToStore` names it ("you carry no ..."), where a "kept 0" line would hide that.
  const cut = oneEntryPerItem(items).map((entry) => (carriedOf(inventory, entry.item) === 0 ? { entry, kept: null } : spareEntry(owed, inventory, entry, "store")));
  return { entries: cut.flatMap((spare) => (spare.entry === null ? [] : [spare.entry])), kept: cut.flatMap((spare) => (spare.kept === null ? [] : [spare.kept])) };
}

/** What is still to store: each item's target less what went in, never more than is carried now (a placed container may be one of them). */
export function remainingOf(ledger: Ledger): Map<string, number> {
  return new Map([...ledger.target].map(([item, count]) => [item, Math.min(count - (ledger.moved.get(item) ?? 0), carriedOf(ledger.inventory, item))]));
}

/** Sends one deposit of `items` into the chest at `at`. */
export function deposit(context: SkillContext, at: Position, items: readonly ItemCount[], why: string): Promise<ActOutcome> {
  return context.body.act("use_container", { operation: "deposit", x: at.x, y: at.y, z: at.z, items: items.map(({ item, count }) => ({ item_name: item, count })) }, why, { signal: context.signal });
}

/** Reads the inventory after a deposit and counts on the ledger what left it: those counts. */
export async function countGone(context: SkillContext, ledger: Ledger): Promise<ItemCount[]> {
  const after = (await context.runtime.status()).inventory;
  const gone = [...ledger.target.keys()].map((item) => ({ item, count: Math.max(0, carriedOf(ledger.inventory, item) - carriedOf(after, item)) })).filter(({ count }) => count > 0);
  for (const { item, count } of gone) ledger.moved.set(item, (ledger.moved.get(item) ?? 0) + count);
  ledger.inventory = after;
  return gone;
}

/** Deposits what is still to store into the chest at `at`; "stopped" when the step was aborted, so nothing more is sent (what it had moved is counted). */
async function depositAt(context: SkillContext, ledger: Ledger, at: Position, why: string): Promise<"stopped" | "went on"> {
  const items = [...remainingOf(ledger)].filter(([, count]) => count > 0).map(([item, count]) => ({ item, count }));
  if (items.length === 0) return "went on";
  const outcome = await deposit(context, at, items, why);
  if ((await countGone(context, ledger)).length > 0) ledger.into.push(at);
  if (context.signal.aborted) return "stopped";
  if (outcome.status !== "succeeded") noteFailure(ledger, outcome, "use_container");
  if (outcome.error?.includes("[CONTAINER_WINDOW_CLOSED]")) ledger.closed.push({ at, error: outcome.error });
  return "went on";
}

/** Keeps why an action did not succeed; a `cancelled` one also ends the step, since something else holds the body. */
export function noteFailure(ledger: Ledger, outcome: ActOutcome, tool: string): void {
  ledger.interrupted ||= outcome.status === "cancelled";
  const cause = outcome.error ?? `${tool} ${outcome.status}`;
  ledger.lastError = ledger.interrupted ? `${cause} (the body was taken: a reflex or an event cut it short; ${ledger.retry ?? "send store_items again"} when it is over)` : cause;
}

/** Places the container on the first spot `spotOf` still gives, at most {@link CHEST_PLACE_TRIES} times; `full` is said, and `noFreeCell` set, when it gives none. */
export async function placeOnSpot(context: SkillContext, spotOf: () => Position | undefined, container: CarriedStack, taken: Position[], ledger: Ledger, why: string, words: { readonly full: string; readonly where: string }): Promise<Placement | "stopped"> {
  let refusal: string | null = null;
  for (let attempt = 0; attempt < CHEST_PLACE_TRIES; attempt++) {
    const spot = spotOf();
    if (spot === undefined) break;
    const outcome = await context.body.act("place_block", { block_name: container.name, x: spot.x, y: spot.y, z: spot.z }, why, { signal: context.signal });
    if (context.signal.aborted) return "stopped";
    if (outcome.status === "succeeded") {
      ledger.inventory = (await context.runtime.status()).inventory;
      return { at: spot, error: null, item: container.name };
    }
    if (outcome.status === "cancelled") {
      noteFailure(ledger, outcome, "place_block");
      return { at: null, error: null };
    }
    refusal = outcome.error ?? `place_block ${outcome.status}`;
    taken.push(spot);
  }
  return refusal === null ? { at: null, error: words.full, noFreeCell: true } : { at: null, error: `could not place a chest in ${words.where}: ${refusal}` };
}

/** Walks to `door`, `named` in the refusal; null when there, else the step's result. */
export async function walkToDoor(context: SkillContext, door: Position, named: string, why: string, retry = "store again"): Promise<SkillResult | null> {
  const walk = await context.body.act("navigate", navigateInput(door, GO_TO_RANGE), why, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  return walk.status === "succeeded" ? null : { status: "failed", detail: `could not walk to ${named} (door ${placeText(door)}): ${walk.error ?? walk.status}; go_to it, then ${retry}` };
}

/** Deposits into each of `chests` in turn until all is in or the body is taken; "stopped" when the step was aborted. */
async function depositInto(context: SkillContext, ledger: Ledger, chests: readonly Position[], why: string): Promise<"stopped" | "went on"> {
  for (const chest of chests) {
    if (await depositAt(context, ledger, chest, why) === "stopped") return "stopped";
    if (ledger.interrupted || listItems(remainingOf(ledger)) === "") break;
  }
  return "went on";
}

/** An empty ledger for `target`, from the inventory as it is now. */
export const ledgerOf =async (context: SkillContext, target: ReadonlyMap<string, number>, retry?: string): Promise<Ledger> =>
  ({ target, moved: new Map(), into: [], inventory: (await context.runtime.status()).inventory, lastError: null, closed: [], interrupted: false, retry });

/**
 * Deposits into `chests`, then places a carried container with `place` when something is left, and deposits there. The container is
 * one the open trades in `owed` do not hold (`freeStacks`): a chest owed to a trade stays in the bag.
 */
export async function depositAndPlace(context: SkillContext, ledger: Ledger, chests: readonly Position[], why: string, place: (container: CarriedStack) => Promise<Placement | "stopped">, owed: readonly OwedItem[] = []): Promise<Placement | "stopped"> {
  if (await depositInto(context, ledger, chests, why) === "stopped") return "stopped";
  const carried = freeStacks(ledger.inventory, heldCounts(owed, ledger.inventory)).find((stack) => stack.families?.includes(STORAGE_FAMILY));
  if (ledger.interrupted || listItems(remainingOf(ledger)) === "" || carried === undefined) return { at: null, error: null };
  const placed = await place(carried);
  if (placed === "stopped") return "stopped";
  if (placed.at !== null && await depositAt(context, ledger, placed.at, why) === "stopped") return "stopped";
  return placed;
}

/** A chest whose window the server closed, as the result says it. */
const closedLine = ({ at, error }: Ledger["closed"][number]): string => `the chest at ${placeText(at)}: ${error}`;

/** The done text of a step whose only item is the container it placed and whose placing succeeded: nothing went in, so the chest is empty; null otherwise. */
function putDownText(ledger: Ledger, placement: Placement, whose: string): string | null {
  const item = placement.item;
  if (item === undefined || placement.at === null || placement.error !== null || ledger.lastError !== null) return null;
  const onlyItem = ledger.target.size === 1 && ledger.target.has(item);
  return onlyItem && carriedOf(ledger.inventory, item) === 0 ? `put your ${item} down at ${whose} at ${placeText(placement.at)}; it is empty (store_items puts things into it)` : null;
}

/** The words of what went in and where (`whose` chests): `stored <items> <where>`. */
export function storedWords(ledger: Ledger, whose = "your home"): string {
  const chests = ledger.into.length === 1 ? `in ${whose} chest at ${placeText(ledger.into[0]!)}` : `in ${whose} chests at ${ledger.into.map(placeText).join(", ")}`;
  return `stored ${listItems(ledger.moved)} ${chests}`;
}

/** The result, counted from the inventory: what went in and where (`whose` chests), the room it made, what is still carried; a failure leads with its cause. */
export function describeOutcome(ledger: Ledger, placement: Placement, notes: readonly string[], whose = "your home"): StoreResult {
  const nothing = listItems(ledger.moved) === "";
  const down = nothing ? putDownText(ledger, placement, whose) : null;
  if (down !== null) return { status: "done", detail: [down, ...notes].join("; ") };
  const stored = storedWords(ledger, whose);
  const left = listItems(remainingOf(ledger));
  const placed = placement.at !== null && ledger.into.some((cell) => sameCentre(cell, placement.at!));
  const empty = placement.at !== null && !placed ? [`the chest you placed stands empty at ${placeText(placement.at)}`] : [];
  const stillCarrying = left === "" ? [] : [`still carrying ${left}`];
  if (nothing || placement.error !== null || ledger.interrupted) {
    const cause = placement.error ?? ledger.lastError ?? "nothing could be stored";
    // A cause that quotes a closed window names its chest there, so it is said once.
    const quoted = ledger.closed.findLast(({ error }) => cause.includes(error));
    const why = quoted === undefined ? cause : cause.replace(quoted.error, closedLine(quoted));
    const closed = ledger.closed.filter((window) => window !== quoted).map(closedLine);
    return { status: "failed", detail: [why, ...(nothing ? [] : [`${stored} first`]), ...closed, ...empty, ...stillCarrying, ...notes].join("; "), ...(placement.noFreeCell === true && { noFreeCell: true as const }) };
  }
  return { status: "done", detail: [`${stored}${placed ? "; placed it there" : ""}`, roomWords(ledger.inventory), ...ledger.closed.map(closedLine), ...empty, ...stillCarrying, ...notes].join("; ") };
}

/** The room the inventory has, as a done store says it. */
export function roomWords(inventory: readonly CarriedStack[]): string {
  const free = Math.max(0, INVENTORY_SLOTS - carriedRows(inventory).length);
  return free === 0 ? "the inventory is still full" : `the inventory has room again: ${free} of ${INVENTORY_SLOTS} slots free`;
}
