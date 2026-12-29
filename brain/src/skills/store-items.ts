// store_items: walk home and put items into the chests there, placing a carried container when none has room (spec 2026-12-11-l6-storage-stock D1).
import { HOME_CHEST_REACH } from "../agent/agent-memory.ts";
import { insideHome } from "../agent/home-view.ts";
import type { Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { besideHouseSpots, chestSpots, takesLastBedPair, type Blueprint } from "../building/blueprint.ts";
import { templateOfHouse } from "../building/templates.ts";
import { carriedRows, INVENTORY_SLOTS, kindOf, STORAGE_FAMILY } from "../inventory-room.ts";
import { ownPlots, sameCentre, type Plot } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import { setDownWordsFor } from "../set-down-words.ts";
import { owedSentence, type OwedItem } from "../relations/items.ts";
import type { BlockArea, BotSnapshot, CarriedStack, KnownContainer, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { keepLastOfKind } from "./drop-items.ts";
import { BED_STILL_IN_BAG, bedStillCarried, standBedAtHome } from "./sleep.ts";
import { placeText } from "#src/world/place-text.js";
import { HOSTILE_CONTACT_RANGE } from "#src/survival/perception/combat/threats.js";
import type { ActOutcome } from "../body.ts";
import { distanceBetween, GO_TO_RANGE, navigateInput } from "./positions.ts";

/** Spots tried for a placed container: a refusal the world read cannot see (a body in the cell, the bot's own) ends one try. */
export const CHEST_PLACE_TRIES = 3;

const NO_HOME = "you have no home: build your own house or set_home first (drop_item buries instead)";
const NO_FREE_CELL = "no free cell in your home to put the chest on: clear a floor cell (it and the cell above must be empty) or build a bigger house";
/** The refusal when the cells beside the house were looked at too (the bot's own plot, `besideHouseSpots`). */
const NO_FREE_CELL_BESIDE = "no free cell in your home or beside it on your plot to put the chest on: clear a floor cell inside the house, or a cell beside it (the cell and the one above it empty; beside it, solid ground under the cell) or build a bigger house";

/** What the deposits moved so far, counted from the inventory read after each action, never from a request. */
interface Ledger {
  /** Each item and how many of it to store. */
  readonly target: ReadonlyMap<string, number>;
  readonly moved: Map<string, number>;
  /** The cells that took something, in order. */
  readonly into: Position[];
  inventory: readonly CarriedStack[];
  /** The error of the last deposit or placing that did not succeed. */
  lastError: string | null;
  /** An action ended `cancelled` with no abort of ours (a reflex or an event took the body): nothing more is sent. */
  interrupted: boolean;
}

/** Where a container was placed, or why none was. */
interface Placement {
  at: Position | null;
  error: string | null;
  /** The name of the container placed (`at` is set): a step whose only item it is, left empty, is done. */
  item?: string;
  /** The home has no free cell for the container (the world read shows none): kept by the agent for this home (`SkillResult.noFreeCell`). */
  noFreeCell?: true;
}

const carriedOf = (inventory: readonly CarriedStack[], item: string): number => inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
const sameCell = (a: Position, b: Position): boolean => a.x === b.x && a.y === b.y && a.z === b.z;
const listItems = (counts: ReadonlyMap<string, number>): string => [...counts].filter(([, count]) => count > 0).map(([item, count]) => `${count} ${item}`).join(", ");

/** The bed a store keeps and stands at home (`standBedAtHome`), with the note it would have said. */
interface BedToStand { readonly item: string; readonly note: string }

/**
 * What the step stores, from what is carried: the last tool of a class, bed and boat stay (as for `drop_item`), an item not
 * carried is named. The only bed asked and kept is `bed` (spec 2026-12-28-fix-missing-words, design 1): it is stood at home,
 * and its note leaves `notes` (the caller puts it back when that is not tried). An owed bed stays and says what is owed.
 */
function itemsToStore(items: readonly { item: string; count?: number | undefined }[], inventory: readonly CarriedStack[], owed: readonly OwedItem[]): { target: Map<string, number>; notes: string[]; bed: BedToStand | null } {
  const own = keepLastOfKind(items, inventory);
  const target = new Map<string, number>();
  for (const entry of own.entries) {
    const carried = carriedOf(inventory, entry.item);
    if (carried > 0) target.set(entry.item, Math.min(carried, (target.get(entry.item) ?? 0) + (entry.count ?? carried)));
  }
  const absent = [...new Set(items.map((entry) => entry.item))].filter((item) => carriedOf(inventory, item) === 0);
  const notes = [...own.kept, ...(absent.length === 0 ? [] : [`you carry no ${absent.join(", ")}`])];
  // An asked bed that is carried and not to be stored is the one `keepLastOfKind` kept.
  const bedItem = [...new Set(items.map((entry) => entry.item))].find((item) => !target.has(item) && inventory.some((stack) => stack.name === item && kindOf(stack) === "bed"));
  // Only one bed in the bag at all: with two (of one colour or two) the other stays, so the kept one is not the only bed.
  const bedsCarried = inventory.reduce((sum, stack) => sum + (kindOf(stack) === "bed" ? stack.count : 0), 0);
  if (bedItem === undefined || bedsCarried !== 1) return { target, notes, bed: null };
  const note = `kept 1 ${bedItem}: your only bed`;
  if (owed.some((entry) => entry.item === bedItem)) {
    const holding = owedSentence(owed, bedItem);
    return { target, notes: holding === "" ? notes : [...notes, holding], bed: null };
  }
  return { target, notes: notes.filter((line) => line !== note), bed: { item: bedItem, note } };
}

type ChestResult = Extract<SkillResult, { status: "done" | "failed" }>;

/** The result of the chests part of a store: what it said, whether anything went in, and whether the bed may be tried after it. */
interface ChestPart {
  /** `stopped`: the step was aborted mid-store (a reflex that takes the body leaves a `failed` result). */
  readonly result: ChestResult | "stopped";
  /** Something went into a chest, so a stop after it still reads done, partly. */
  readonly moved: boolean;
  /** No walk failed and no reflex took the body: the bed may be stood at home after this part. */
  readonly tryBed: boolean;
  /** When `result` is `stopped` and something went in: the words of what went in. */
  readonly storedDetail: string | null;
}

/** What is still to store: each item's target less what went in, never more than is carried now (a placed container may be one of them). */
function remainingOf(ledger: Ledger): Map<string, number> {
  return new Map([...ledger.target].map(([item, count]) => [item, Math.min(count - (ledger.moved.get(item) ?? 0), carriedOf(ledger.inventory, item))]));
}

/** The home's chests the bot knows, those inside the home's box, nearest the door first; the ones with room (or never opened) are usable. */
async function homeChests(context: SkillContext, home: HomeRecord): Promise<{ all: KnownContainer[]; usable: KnownContainer[] }> {
  if (context.self === undefined) return { all: [], usable: [] };
  const known = await context.runtime.knownContainers(context.self, home.door, HOME_CHEST_REACH, home.dimension).catch(() => []);
  const distance = (chest: Position) => (chest.x - home.door.x) ** 2 + (chest.z - home.door.z) ** 2;
  const all = known.filter((chest) => insideHome(home, chest)).sort((a, b) => distance(a) - distance(b) || a.x - b.x || a.z - b.z);
  return { all, usable: all.filter((chest) => chest.slotCount === null || chest.usedSlots < chest.slotCount) };
}

/** Deposits what is still to store into the chest at `at`; "stopped" when the step was aborted, so nothing more is sent. */
async function depositAt(context: SkillContext, ledger: Ledger, at: Position, why: string): Promise<"stopped" | "went on"> {
  const items = [...remainingOf(ledger)].filter(([, count]) => count > 0).map(([item, count]) => ({ item_name: item, count }));
  if (items.length === 0) return "went on";
  const outcome = await context.body.act("use_container", { operation: "deposit", x: at.x, y: at.y, z: at.z, items }, why, { signal: context.signal });
  if (context.signal.aborted) return "stopped";
  const after = (await context.runtime.status()).inventory;
  let tookSome = false;
  for (const item of ledger.target.keys()) {
    const gone = Math.max(0, carriedOf(ledger.inventory, item) - carriedOf(after, item));
    ledger.moved.set(item, (ledger.moved.get(item) ?? 0) + gone);
    tookSome ||= gone > 0;
  }
  ledger.inventory = after;
  if (tookSome) ledger.into.push(at);
  if (outcome.status !== "succeeded") noteFailure(ledger, outcome, "use_container");
  return "went on";
}

/** Keeps why an action did not succeed; a `cancelled` one also ends the step, since something else holds the body. */
function noteFailure(ledger: Ledger, outcome: ActOutcome, tool: string): void {
  ledger.interrupted ||= outcome.status === "cancelled";
  const cause = outcome.error ?? `${tool} ${outcome.status}`;
  ledger.lastError = ledger.interrupted ? `${cause} (the body was taken: a reflex or an event cut it short; send store_items again when it is over)` : cause;
}

/** The bot's own home plot of this home: its door is the plot's centre. Undefined when the land keeps no such row. */
async function ownHomePlot(context: SkillContext, home: HomeRecord): Promise<Plot | undefined> {
  const areas = await context.runtime.protectedRegions();
  return ownPlots(areas, context.self ?? "", home.dimension).find((plot) => plot.kind === "home" && sameCentre(plot.centre, home.door));
}

/**
 * The spot a container goes on (plan 2026-12-25-vg1-homes T12b): the first `chestSpots` cell that does not take the room's
 * last bed pair; else, with the bot's own plot, the first `besideHouseSpots` cell; else the first `chestSpots` cell.
 * While the bot keeps to its room (`keepsToRoom`) any `chestSpots` cell comes before the yard.
 */
function chooseChestSpot(blueprint: Blueprint, home: HomeRecord, plot: Plot | undefined, taken: Position[], area: BlockArea, inRoomOnly: boolean): Position | undefined {
  const inside = chestSpots(blueprint, home.door, home.facing, taken, area);
  const sparing = inside.find((spot) => !takesLastBedPair(blueprint, home.door, home.facing, spot, area));
  if (sparing !== undefined) return sparing;
  if (inRoomOnly && inside[0] !== undefined) return inside[0];
  const beside = plot === undefined ? undefined : besideHouseSpots(blueprint, home.door, home.facing, plot, taken, area)[0];
  return beside ?? inside[0];
}

/**
 * Whether the bot keeps to its room, as the runtime's `mayLeaveRoomForBed` (`src/world/bed-room.ts`) says no: it is night,
 * or a hostile creature is within `HOSTILE_CONTACT_RANGE` blocks.
 */
function keepsToRoom({ clock, hostiles, position }: BotSnapshot): boolean {
  return clock?.phase === "night" || (hostiles ?? []).some((hostile) => distanceBetween(hostile.position, position) <= HOSTILE_CONTACT_RANGE);
}

/**
 * Places the container on the spot `chooseChestSpot` gives (a world read of the home's box with a 2-cell ring round it,
 * from its floor to its top: no spot beside a known chest or a tried one). The next spot on a refusal, at most
 * {@link CHEST_PLACE_TRIES} times.
 */
async function placeContainer(context: SkillContext, home: HomeRecord, container: CarriedStack, taken: Position[], ledger: Ledger, why: string): Promise<Placement | "stopped"> {
  // The box's height, not one block: a bed's upper half in the room is read too (`takesLastBedPair`).
  const area = await context.runtime.blocksIn({ x: home.min.x - 2, y: home.min.y, z: home.min.z - 2 }, { x: home.max.x + 2, y: home.max.y, z: home.max.z + 2 });
  // A home whose template is no longer known has no spot to give: the refusal below is the same as for a full room.
  const blueprint = templateOfHouse(home.house, context.templates)?.blueprint;
  const plot = await ownHomePlot(context, home);
  const inRoomOnly = keepsToRoom(await context.runtime.status());
  let refusal: string | null = null;
  for (let attempt = 0; attempt < CHEST_PLACE_TRIES; attempt++) {
    const spot = blueprint === undefined ? undefined : chooseChestSpot(blueprint, home, plot, taken, area, inRoomOnly);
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
  // The beside-house cells were looked at only when the bot has its own plot (no plot row: the inside text stays).
  return refusal === null ? { at: null, error: plot === undefined ? NO_FREE_CELL : NO_FREE_CELL_BESIDE, noFreeCell: true } : { at: null, error: `could not place a chest in your home: ${refusal}` };
}

/** The done text of a step whose only item is the container it placed and whose placing succeeded: nothing went in, so the chest is empty; null otherwise. */
function putDownText(ledger: Ledger, placement: Placement): string | null {
  const item = placement.item;
  if (item === undefined || placement.at === null || placement.error !== null || ledger.lastError !== null) return null;
  const onlyItem = ledger.target.size === 1 && ledger.target.has(item);
  return onlyItem && carriedOf(ledger.inventory, item) === 0 ? `put your ${item} down at your home at ${placeText(placement.at)}; it is empty (store_items puts things into it)` : null;
}

/** Where what went in went: the chest or chests of the home that took something. */
const chestWords = (ledger: Ledger): string => (ledger.into.length === 1 ? `in your home chest at ${placeText(ledger.into[0]!)}` : `in your home chests at ${ledger.into.map(placeText).join(", ")}`);

/** The words of what went in, for a store that stopped after moving something: `stored <items> <where>`. */
const storedWords = (ledger: Ledger): string => `stored ${listItems(ledger.moved)} ${chestWords(ledger)}`;

/** The result, counted from the inventory: what went in and where, the room it made, what is still carried; a failure leads with its cause. */
function describeOutcome(ledger: Ledger, placement: Placement, notes: readonly string[]): ChestResult {
  const stored = listItems(ledger.moved);
  const down = stored === "" ? putDownText(ledger, placement) : null;
  if (down !== null) return { status: "done", detail: [down, ...notes].join("; ") };
  const left = listItems(remainingOf(ledger));
  const chests = chestWords(ledger);
  const placed = placement.at !== null && ledger.into.some((cell) => sameCell(cell, placement.at!));
  const empty = placement.at !== null && !placed ? [`the chest you placed stands empty at ${placeText(placement.at)}`] : [];
  const stillCarrying = left === "" ? [] : [`still carrying ${left}`];
  if (stored === "" || placement.error !== null || ledger.interrupted) {
    const cause = placement.error ?? ledger.lastError ?? "nothing could be stored";
    return { status: "failed", detail: [cause, ...(stored === "" ? [] : [`stored ${stored} ${chests} first`]), ...empty, ...stillCarrying, ...notes].join("; "), ...(placement.noFreeCell === true && { noFreeCell: true as const }) };
  }
  const free = Math.max(0, INVENTORY_SLOTS - carriedRows(ledger.inventory).length);
  const room = free === 0 ? "the inventory is still full" : `the inventory has room again: ${free} of ${INVENTORY_SLOTS} slots free`;
  return { status: "done", detail: [`stored ${stored} ${chests}${placed ? "; placed it there" : ""}`, room, ...empty, ...stillCarrying, ...notes].join("; ") };
}

/**
 * Walks home and puts the items into its chests, nearest the door first; a carried container is placed inside the home,
 * or beside it on the plot, when no chest has room. What can be known before the walk is checked before it: no home in this dimension, nothing to
 * store, no chest with room and no container carried. The only bed asked is stood at home after that (`standBedAtHome`),
 * which walks there even when no chest can take the rest.
 */
export async function storeItems(context: SkillContext, step: Extract<Step, { skill: "store_items" }>, why: string): Promise<SkillResult> {
  const home = context.home?.() ?? null;
  const before = await context.runtime.status();
  if (home === null || !sameDimension(home.dimension, before.dimension)) return { status: "failed", detail: NO_HOME };
  const { target, notes, bed } = itemsToStore(step.items, before.inventory, context.owed?.() ?? []);
  if (target.size === 0) {
    if (bed === null) return { status: "failed", detail: `nothing stored; ${notes.join("; ")}` };
    // Only a bed to stand: no chest is checked, and what else was asked (an absent item) rides on its words.
    const stood = await standBedAtHome(context, why);
    return stood.status === "stopped" || notes.length === 0 ? stood : { ...stood, detail: [stood.detail, ...notes].join("; ") };
  }
  const part = await storeInChests(context, home, before, target, notes, bed !== null, why);
  if (part.result === "stopped") return bed !== null && part.storedDetail !== null ? { status: "done", partly: true, detail: `${part.storedDetail}; ${BED_STILL_IN_BAG}` } : { status: "stopped" };
  if (bed === null) return part.result;
  if (!part.tryBed) return part.result.status === "failed" ? { ...part.result, detail: `${part.result.detail}; ${bed.note}` } : part.result;
  const stood: SkillResult = context.signal.aborted ? { status: "stopped" } : await standBedAtHome(context, why);
  // What the chest part's refusal tells the next steps to keep (the step's record reads the field, never the text).
  const kept = part.result.status === "failed" && part.result.noFreeCell === true ? { noFreeCell: true as const } : {};
  if (stood.status === "stopped") {
    // Done: something went in, or the chest part was done with nothing in it (a chest put down).
    if (!part.moved && part.result.status !== "done") return { status: "stopped" };
    // A stopped `sleep` may have put the bed down: the words say it is carried only when the bag shows it.
    const held = await bedStillCarried(context.runtime) === true;
    return { status: "done", partly: true, detail: held ? `${part.result.detail}; ${BED_STILL_IN_BAG}` : part.result.detail, ...kept };
  }
  const detail = `${part.result.detail}; ${stood.detail}`;
  if (part.result.status === "done" && stood.status === "done") return { status: "done", detail };
  if (part.result.status === "done" || stood.status === "done") return { status: "done", partly: true, detail, ...kept };
  return { status: "failed", detail, ...kept };
}

/**
 * A failed chests part adds the words of each carried item it was asked for that no step sets down (a furnace, a crafting table).
 * A bed is left out (`standBedAtHome` says its own), and so is a chest: its words name this very step. The home is in this
 * dimension here (`storeItems` checked it).
 */
function withSetDownWords(result: ChestResult, inventory: readonly CarriedStack[], target: ReadonlyMap<string, number>): ChestResult {
  if (result.status !== "failed") return result;
  const kept = inventory.filter((stack) => target.has(stack.name) && !(stack.families ?? []).some((family) => family === "bed" || family === STORAGE_FAMILY));
  const words = setDownWordsFor(kept, true);
  return words === null ? result : { ...result, detail: `${result.detail}; ${words}` };
}

/**
 * The chests part of a store: walks home, deposits into the home's chests nearest the door first, and places a carried container
 * when none has room. `bedWaits`: a bed is to be stood after this part, so a stop after something went in reads done, partly.
 */
async function storeInChests(context: SkillContext, home: HomeRecord, before: BotSnapshot, target: ReadonlyMap<string, number>, notes: readonly string[], bedWaits: boolean, why: string): Promise<ChestPart> {
  const chests = await homeChests(context, home);
  const container = before.inventory.find((stack) => stack.families?.includes(STORAGE_FAMILY));
  if (chests.usable.length === 0 && container === undefined) {
    const refusal: ChestResult = { status: "failed", detail: `no chest in your home has room and you carry none${before.chestItem ? `: get_items ${before.chestItem} makes one` : ""}` };
    return { result: withSetDownWords(refusal, before.inventory, target), moved: false, tryBed: true, storedDetail: null };
  }
  const walk = await context.body.act("navigate", navigateInput(home.door, GO_TO_RANGE), why, { signal: context.signal });
  if (context.signal.aborted) return { result: "stopped", moved: false, tryBed: false, storedDetail: null };
  if (walk.status !== "succeeded") return { result: { status: "failed", detail: `could not walk to your home (door ${placeText(home.door)}): ${walk.error ?? walk.status}; go_to it, then store again` }, moved: false, tryBed: false, storedDetail: null };
  const ledger: Ledger = { target, moved: new Map(), into: [], inventory: (await context.runtime.status()).inventory, lastError: null, interrupted: false };
  const halted = (): ChestPart => ({ result: "stopped", moved: listItems(ledger.moved) !== "", tryBed: false, storedDetail: bedWaits && listItems(ledger.moved) !== "" ? storedWords(ledger) : null });
  for (const chest of chests.usable) {
    if (await depositAt(context, ledger, chest, why) === "stopped") return halted();
    if (ledger.interrupted || listItems(remainingOf(ledger)) === "") break;
  }
  let placement: Placement = { at: null, error: null };
  const carried = ledger.inventory.find((stack) => stack.families?.includes(STORAGE_FAMILY));
  if (!ledger.interrupted && listItems(remainingOf(ledger)) !== "" && carried !== undefined) {
    const placed = await placeContainer(context, home, carried, chests.all.map(({ x, y, z }) => ({ x, y, z })), ledger, why);
    if (placed === "stopped") return halted();
    placement = placed;
    if (placed.at !== null && await depositAt(context, ledger, placed.at, why) === "stopped") return halted();
  }
  return { result: withSetDownWords(describeOutcome(ledger, placement, notes), ledger.inventory, target), moved: listItems(ledger.moved) !== "", tryBed: !ledger.interrupted, storedDetail: null };
}
