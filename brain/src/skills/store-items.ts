// store_items: put what another owner let the bot leave into that owner's chests (collaboration S2a D11), then walk home (or to the village's shared warehouse) and put items into the chests there, placing a carried container when none has room (spec 2026-12-11-l6-storage-stock D1, collaboration S3 D3).
import { HOME_CHEST_REACH } from "../agent/agent-memory.ts";
import { isHomeChest, isRoomless } from "../agent/home-view.ts";
import type { Step } from "../actions.ts";
import { quotedName } from "#src/actions/chest-access/contract.ts";
import { hasRoom, sameDimension } from "../bot-data-sql.ts";
import { grantKey, loanGrantsLeft, loansIn, transfersOf } from "../gathering/chest-stock.ts";
import { claimChests, closedLoan } from "../gathering/claim-chests.ts";
import { recordLoanUse } from "../gathering/lent-takes.ts";
import { CHEST_FETCH_RANGE, MAX_CHEST_STOPS } from "../gathering/limits.ts";
import { leftToTake, type ChestLoan } from "../relations/chest-board.ts";
import type { ItemCount } from "../relations/types.ts";
import { besideHouseSpots, chestSpots, roomChestSpots, takesLastBedPair, type Blueprint } from "../building/blueprint.ts";
import { templateOfHouse } from "../building/templates.ts";
import { plotBox } from "../../../src/world/plots.ts";
import { storageBlocks } from "../chest-facts.ts";
import { INVENTORY_SLOTS, STORAGE_FAMILY } from "../inventory-room.ts";
import { ownPlots, sameCentre, type Plot } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import type { BlockArea, BotSnapshot, CarriedStack, KnownContainer, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import type { WarehouseNote } from "../village/places-note.ts";
import { tellStock, usableWarehouse, warehouseChests } from "../village/warehouse.ts";
import { keepLastOfKind } from "./drop-items.ts";
import { placeText } from "#src/world/place-text.js";
import { HOSTILE_CONTACT_RANGE } from "#src/survival/perception/combat/threats.js";
import type { ActOutcome } from "../body.ts";
import { distanceBetween, GO_TO_RANGE, navigateInput } from "./positions.ts";
import { freeStacks, heldCounts, spareEntry, type OwedItem } from "../relations/items.ts";

/** Spots tried for a placed container: a refusal the world read cannot see (a body in the cell, the bot's own) ends one try. */
export const CHEST_PLACE_TRIES = 3;

const NO_HOME = "you have no home: build your own house or set_home first (drop_item buries instead)";
const NO_FREE_CELL = "no free cell in your home to put the chest on: clear a floor cell (it and the cell above must be empty) or build a bigger house";
/** The refusal when the cells beside the house were looked at too (the bot's own plot, `besideHouseSpots`). */
const NO_FREE_CELL_BESIDE = "no free cell in your home or beside it on your plot to put the chest on: clear a floor cell inside the house, or a cell beside it (the cell and the one above it empty; beside it, solid ground under the cell) or build a bigger house";
/** A house with no plan takes a carried chest only on a floor cell of the closed room behind its door (2026-12-28 review S2). */
const NO_ROOM_CELL = "no free floor cell in a closed room behind its door takes one";
/** What gets such a home to take a load again: a player's hand, or another home. */
export const CHEST_WAY_OUT = "a player can set a chest on your home plot, or make another house of yours your home (set_home)";
const NO_WAREHOUSE = "you know no shared warehouse: leave \"to\" out to store at home";
const NO_WAREHOUSE_NO_HOME = "you know no shared warehouse, and you have no home: build your own house or set_home first";
const NO_HOME_SHARED = "you have no home: add \"to\":\"warehouse\" to store in your village's shared warehouse, or build your own house or set_home first";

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
  /** The words a result names to try again, when another step stores through this one (`move_things`). */
  readonly retry?: string | undefined;
}

/** Where a container was placed, or why none was. */
interface Placement {
  at: Position | null;
  error: string | null;
  /** The home has no free cell for the container (the world read shows none): kept by the agent for this home (`SkillResult.noFreeCell`). */
  noFreeCell?: true;
}

const carriedOf = (inventory: readonly CarriedStack[], item: string): number => inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
const sameCell = (a: Position, b: Position): boolean => a.x === b.x && a.y === b.y && a.z === b.z;
const listItems = (counts: ReadonlyMap<string, number>): string => [...counts].filter(([, count]) => count > 0).map(([item, count]) => `${count} ${item}`).join(", ");

/** What the step stores, from what is carried: the last tool of a class, bed and boat stay (as for `drop_item`), an item not carried is named. */
function itemsToStore(items: readonly { item: string; count?: number | undefined }[], inventory: readonly CarriedStack[]): { target: Map<string, number>; notes: string[] } {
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
function sparedEntries(owed: readonly OwedItem[], items: readonly { item: string; count?: number | undefined }[], inventory: readonly CarriedStack[]): { entries: { item: string; count?: number | undefined }[]; kept: string[] } {
  const merged = new Map<string, { item: string; count?: number | undefined }>();
  for (const entry of items) {
    const prior = merged.get(entry.item);
    const count = prior === undefined ? entry.count : prior.count === undefined || entry.count === undefined ? undefined : prior.count + entry.count;
    merged.set(entry.item, { item: entry.item, count });
  }
  // An item not carried is passed on uncut: `itemsToStore` names it ("you carry no ..."), where a "kept 0" line would hide that.
  const cut = [...merged.values()].map((entry) => (carriedOf(inventory, entry.item) === 0 ? { entry, kept: null } : spareEntry(owed, inventory, entry, "store")));
  return { entries: cut.flatMap((spare) => (spare.entry === null ? [] : [spare.entry])), kept: cut.flatMap((spare) => (spare.kept === null ? [] : [spare.kept])) };
}

/** What is still to store: each item's target less what went in, never more than is carried now (a placed container may be one of them). */
function remainingOf(ledger: Ledger): Map<string, number> {
  return new Map([...ledger.target].map(([item, count]) => [item, Math.min(count - (ledger.moved.get(item) ?? 0), carriedOf(ledger.inventory, item))]));
}

/** A house with no plan of it: a player's claimed one, its box the claim's (`claim-house.ts`), or the door cell alone. */
const hasNoPlan = (context: SkillContext, home: HomeRecord): boolean => templateOfHouse(home.house, context.templates) === undefined;

/** `unseen`: the world read of a house with no plan did not reach all of it, so there may be more. */
type HomeChests = { readonly all: KnownContainer[]; readonly usable: KnownContainer[]; readonly unseen: boolean };

/** The chests standing at a house with no plan, never opened: a player may have set one, which no row of the bot's knows. */
async function standingAtHome(context: SkillContext, home: HomeRecord): Promise<{ readonly chests: KnownContainer[]; readonly unseen: boolean }> {
  const box = isRoomless(home) ? plotBox("home", home.door, true) : home;
  const { containers, unloaded } = await storageBlocks(context.runtime, box.min, box.max);
  return { chests: containers.filter((chest) => isHomeChest(home, chest)).map((chest) => ({ ...chest, slotCount: null, usedSlots: 0 })), unseen: unloaded };
}

/**
 * The home's chests the bot knows (`isHomeChest`), and with no plan of the house those standing there too, nearest the
 * door first; the ones with room (or never opened) are usable.
 */
async function homeChests(context: SkillContext, home: HomeRecord): Promise<HomeChests> {
  if (context.self === undefined) return { all: [], usable: [], unseen: false };
  const rows = await context.runtime.knownContainers(context.self, home.door, HOME_CHEST_REACH, home.dimension).catch(() => []);
  const known = rows.filter((chest) => isHomeChest(home, chest));
  const stood = hasNoPlan(context, home) ? await standingAtHome(context, home) : { chests: [], unseen: false };
  const distance = (chest: Position) => (chest.x - home.door.x) ** 2 + (chest.z - home.door.z) ** 2;
  const all = [...known, ...stood.chests.filter((chest) => !known.some((other) => sameCell(other, chest)))].sort((a, b) => distance(a) - distance(b) || a.x - b.x || a.z - b.z);
  return { all, usable: all.filter(hasRoom), unseen: stood.unseen };
}

/** The home's box with a 2-cell ring round it, as a chest spot is judged: with no plan, from the floor under the door too. */
function readHomeArea(context: SkillContext, home: HomeRecord): Promise<BlockArea> {
  const floor = hasNoPlan(context, home) ? Math.min(home.min.y, home.door.y - 1) : home.min.y;
  return context.runtime.blocksIn({ x: home.min.x - 2, y: floor, z: home.min.z - 2 }, { x: home.max.x + 2, y: home.max.y, z: home.max.z + 2 });
}

/** What keeps a house with no plan from taking a load: `words` end "your home has no chest with room and"; `noCell`: no chest can be set there. */
type Lack = { readonly words: string; readonly noCell?: true };

async function claimLack(context: SkillContext, home: HomeRecord, chests: HomeChests): Promise<Lack | null> {
  if (chests.usable.length > 0) return null;
  const area = await readHomeArea(context, home);
  if (roomChestSpots(home, home.door, home.facing, chests.all, area).length === 0) return { words: NO_ROOM_CELL, noCell: true };
  const { inventory, chestItem } = await context.runtime.status();
  if (inventory.some((stack) => stack.families?.includes(STORAGE_FAMILY))) return null;
  return { words: `you carry none${chestItem ? `: get_items ${chestItem} makes one` : ""}` };
}

/**
 * Looks at a house with no plan before anything is sent for it: what keeps it from taking a load, or null. From where it
 * is not loaded it is looked at from its door; `ended` is that walk stopped or refused.
 */
async function lookAtClaim(context: SkillContext, home: HomeRecord, why: string, retry?: string): Promise<{ readonly lack: Lack | null } | { readonly ended: SkillResult }> {
  let chests = await homeChests(context, home);
  if (chests.unseen && chests.usable.length === 0) {
    const ended = await walkToDoor(context, home.door, "your home", why, retry);
    if (ended !== null) return { ended };
    chests = await homeChests(context, home);
  }
  return { lack: await claimLack(context, home, chests) };
}

/**
 * For a step that must know before it takes goods out elsewhere: why nothing can go into the home as it is, null when a
 * load can. Only a house with no plan is looked at (a house with one is taken to hold its chest).
 */
export async function homeLack(context: SkillContext, why: string, retry: string): Promise<{ readonly lack: string | null } | { readonly ended: SkillResult }> {
  const home = context.home?.() ?? null;
  if (home === null || !hasNoPlan(context, home)) return { lack: null };
  const looked = await lookAtClaim(context, home, why, retry);
  if ("ended" in looked) return looked;
  return { lack: looked.lack === null ? null : `your home has no chest with room and ${looked.lack.words}` };
}

/** `store_items`' look at a house with no plan: the step's result when it can take no load, else null. */
async function refuseClaim(context: SkillContext, home: HomeRecord, why: string, retry?: string): Promise<SkillResult | null> {
  const looked = await lookAtClaim(context, home, why, retry);
  if ("ended" in looked) return looked.ended;
  if (looked.lack === null) return null;
  context.foundRoom?.(false);
  const detail = `your home has no chest with room and ${looked.lack.words}; ${CHEST_WAY_OUT}, or drop_item what you need least`;
  return { status: "failed", detail, ...(looked.lack.noCell === true && { noFreeCell: true as const }) };
}

/** Sends one deposit of `items` into the chest at `at`. */
function deposit(context: SkillContext, at: Position, items: readonly ItemCount[], why: string): Promise<ActOutcome> {
  return context.body.act("use_container", { operation: "deposit", x: at.x, y: at.y, z: at.z, items: items.map(({ item, count }) => ({ item_name: item, count })) }, why, { signal: context.signal });
}

/** Reads the inventory after a deposit and counts on the ledger what left it: those counts. */
async function countGone(context: SkillContext, ledger: Ledger): Promise<ItemCount[]> {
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
  return "went on";
}

/** Keeps why an action did not succeed; a `cancelled` one also ends the step, since something else holds the body. */
function noteFailure(ledger: Ledger, outcome: ActOutcome, tool: string): void {
  ledger.interrupted ||= outcome.status === "cancelled";
  const cause = outcome.error ?? `${tool} ${outcome.status}`;
  ledger.lastError = ledger.interrupted ? `${cause} (the body was taken: a reflex or an event cut it short; ${ledger.retry ?? "send store_items again"} when it is over)` : cause;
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
  const blueprint = templateOfHouse(home.house, context.templates)?.blueprint;
  // The box's height, not one block: a bed's upper half in the room is read too (`takesLastBedPair`).
  const area = await readHomeArea(context, home);
  const plot = await ownHomePlot(context, home);
  const inRoomOnly = keepsToRoom(await context.runtime.status());
  const spotOf = (): Position | undefined => blueprint === undefined ? roomChestSpots(home, home.door, home.facing, taken, area)[0] : chooseChestSpot(blueprint, home, plot, taken, area, inRoomOnly);
  // The beside-house cells were looked at only when the plan is known and the bot has its own plot (else the inside text stays).
  const inside = hasNoPlan(context, home) ? `your home has no chest with room and ${NO_ROOM_CELL}` : NO_FREE_CELL;
  return placeOnSpot(context, spotOf, container, taken, ledger, why, { full: blueprint === undefined || plot === undefined ? inside : NO_FREE_CELL_BESIDE, where: "your home" });
}

/** Places the container on the first spot `spotOf` still gives, at most {@link CHEST_PLACE_TRIES} times; `full` is said, and `noFreeCell` set, when it gives none. */
async function placeOnSpot(context: SkillContext, spotOf: () => Position | undefined, container: CarriedStack, taken: Position[], ledger: Ledger, why: string, words: { readonly full: string; readonly where: string }): Promise<Placement | "stopped"> {
  let refusal: string | null = null;
  for (let attempt = 0; attempt < CHEST_PLACE_TRIES; attempt++) {
    const spot = spotOf();
    if (spot === undefined) break;
    const outcome = await context.body.act("place_block", { block_name: container.name, x: spot.x, y: spot.y, z: spot.z }, why, { signal: context.signal });
    if (context.signal.aborted) return "stopped";
    if (outcome.status === "succeeded") {
      ledger.inventory = (await context.runtime.status()).inventory;
      return { at: spot, error: null };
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

/** The carried container in the warehouse: the template's spots, then the cells beside the house inside the plot; its own full text. */
async function placeShared(context: SkillContext, note: WarehouseNote, container: CarriedStack, taken: Position[], ledger: Ledger, why: string): Promise<Placement | "stopped"> {
  const area = await context.runtime.blocksIn(note.min, note.max);
  const blueprint = templateOfHouse({ ...(note.template !== undefined && { template: note.template }) }, context.templates)?.blueprint;
  const plot: Plot = { regionId: 0, kind: "warehouse", centre: note.door, landId: 0, min: note.min, max: note.max };
  const { door, facing } = note;
  const spotOf = (): Position | undefined => blueprint === undefined || facing === undefined ? undefined
    : chestSpots(blueprint, door, facing, taken, area)[0] ?? besideHouseSpots(blueprint, door, facing, plot, taken, area)[0];
  // What it can do next: its chests are offered only when one stands there, the home only when it has one here.
  const next = [taken.length > 0 ? "take something out of its chests" : "clear a floor cell there", ...(await hasHomeHere(context) ? ["store at home (leave \"to\" out)"] : [])];
  const full = `no free cell in the shared warehouse to put the chest on: ${next.join(", or ")}`;
  return placeOnSpot(context, spotOf, container, taken, ledger, why, { full, where: "the shared warehouse" });
}

/** Walks to `door`, `named` in the refusal; null when there, else the step's result. */
async function walkToDoor(context: SkillContext, door: Position, named: string, why: string, retry = "store again"): Promise<SkillResult | null> {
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

/** Whether it has a home in the dimension it stands in: only then can it be told to store there. */
async function hasHomeHere(context: SkillContext): Promise<boolean> {
  const home = context.home?.() ?? null;
  return home !== null && sameDimension(home.dimension, (await context.runtime.status()).dimension);
}

const ledgerOf = async (context: SkillContext, target: ReadonlyMap<string, number>, retry?: string): Promise<Ledger> =>
  ({ target, moved: new Map(), into: [], inventory: (await context.runtime.status()).inventory, lastError: null, interrupted: false, retry });

/**
 * Stores into the village's shared warehouse (collaboration S3 D3): walks to its door, reads its containers from the world,
 * deposits, and places a carried container there when none took all. Its chests are read after the walk: they may not be
 * loaded before it.
 */
async function storeShared(context: SkillContext, step: Extract<Step, { skill: "store_items" }>, why: string): Promise<SkillResult> {
  const before = await context.runtime.status();
  const note = usableWarehouse(context.villageMove?.warehouse, context.areas ?? [], before.dimension);
  if (note === null) return { status: "failed", detail: await hasHomeHere(context) ? NO_WAREHOUSE : NO_WAREHOUSE_NO_HOME };
  const owed = context.owed?.() ?? [];
  const spared = sparedEntries(owed, step.items, before.inventory);
  const { target, notes } = itemsToStore(spared.entries, before.inventory);
  const kept = [...spared.kept, ...notes];
  if (target.size === 0) return { status: "failed", detail: `nothing stored; ${kept.join("; ")}` };
  const unreached = await walkToDoor(context, note.door, "the shared warehouse", why);
  if (unreached !== null) return unreached;
  const chests = await warehouseChests(context.runtime, note);
  const ledger = await ledgerOf(context, target);
  const placement = await depositAndPlace(context, ledger, chests, why, (container) => placeShared(context, note, container, [...chests], ledger, why), owed);
  // What went in before a stop is told too: it is in the chests.
  const stored = [...ledger.moved].flatMap(([item, count]) => (count > 0 ? [{ item, count }] : []));
  if (stored.length > 0) await tellStock(context, note, before.dimension, stored);
  if (placement === "stopped") return { status: "stopped" };
  const none = placement.at === null && placement.error === null && !ledger.interrupted && listItems(remainingOf(ledger)) !== "";
  if (listItems(remainingOf(ledger)) === "") context.foundRoom?.(true);
  else if (none || placement.noFreeCell === true) context.foundRoom?.(false);
  const full = `no chest in the shared warehouse took them and you carry none to spare (${ledger.lastError ?? "no chest stands there"})${before.chestItem ? `: get_items ${before.chestItem} makes one` : ""}`;
  // Never the placement's `noFreeCell` in the result: the agent keeps that one for the home.
  return describeOutcome(ledger, none ? { at: null, error: full } : { at: placement.at, error: placement.error }, kept, "the shared warehouse");
}

/**
 * Deposits into `chests`, then places a carried container with `place` when something is left, and deposits there. The container is
 * one the open trades in `owed` do not hold (`freeStacks`): a chest owed to a trade stays in the bag.
 */
async function depositAndPlace(context: SkillContext, ledger: Ledger, chests: readonly Position[], why: string, place: (container: CarriedStack) => Promise<Placement | "stopped">, owed: readonly OwedItem[] = []): Promise<Placement | "stopped"> {
  if (await depositInto(context, ledger, chests, why) === "stopped") return "stopped";
  const carried = freeStacks(ledger.inventory, heldCounts(owed, ledger.inventory)).find((stack) => stack.families?.includes(STORAGE_FAMILY));
  if (ledger.interrupted || listItems(remainingOf(ledger)) === "" || carried === undefined) return { at: null, error: null };
  const placed = await place(carried);
  if (placed === "stopped") return "stopped";
  if (placed.at !== null && await depositAt(context, ledger, placed.at, why) === "stopped") return "stopped";
  return placed;
}

/** The result, counted from the inventory: what went in and where (`whose` chests), the room it made, what is still carried; a failure leads with its cause. */
function describeOutcome(ledger: Ledger, placement: Placement, notes: readonly string[], whose = "your home"): SkillResult {
  const stored = listItems(ledger.moved);
  const left = listItems(remainingOf(ledger));
  const chests = ledger.into.length === 1 ? `in ${whose} chest at ${placeText(ledger.into[0]!)}` : `in ${whose} chests at ${ledger.into.map(placeText).join(", ")}`;
  const placed = placement.at !== null && ledger.into.some((cell) => sameCell(cell, placement.at!));
  const empty = placement.at !== null && !placed ? [`the chest you placed stands empty at ${placeText(placement.at)}`] : [];
  const stillCarrying = left === "" ? [] : [`still carrying ${left}`];
  if (stored === "" || placement.error !== null || ledger.interrupted) {
    const cause = placement.error ?? ledger.lastError ?? "nothing could be stored";
    return { status: "failed", detail: [cause, ...(stored === "" ? [] : [`stored ${stored} ${chests} first`]), ...empty, ...stillCarrying, ...notes].join("; "), ...(placement.noFreeCell === true && { noFreeCell: true as const }) };
  }
  return { status: "done", detail: [`stored ${stored} ${chests}${placed ? "; placed it there" : ""}`, roomWords(ledger.inventory), ...empty, ...stillCarrying, ...notes].join("; ") };
}

/** The room the inventory has, as a done store says it. */
function roomWords(inventory: readonly CarriedStack[]): string {
  const free = Math.max(0, INVENTORY_SLOTS - inventory.length);
  return free === 0 ? "the inventory is still full" : `the inventory has room again: ${free} of ${INVENTORY_SLOTS} slots free`;
}

/** What went into other owners' chests under their put leaves: a clause for each chest, one for each not put into. */
interface LentPuts {
  readonly ledger: Ledger;
  readonly into: string[];
  readonly refused: string[];
  /** The chests it has gone to: {@link MAX_CHEST_STOPS} at most. */
  stops: number;
}

/**
 * Puts into the chests of the owners that said yes to a put what their grants still allow of what the step stores (spec
 * 2026-12-23-collab-s2a-chests D11), before anything goes home; goods an open trade owes stay. A refusal is said and the
 * next chest tried. "stopped" when the step was aborted; null with no leave open here: no query, no action.
 */
async function putInLent(context: SkillContext, step: Extract<Step, { skill: "store_items" }>, before: BotSnapshot, why: string, retry?: string): Promise<LentPuts | "stopped" | null> {
  const { chestBoard: board, self } = context;
  const loans = board === undefined || self === undefined ? undefined : loansIn(board, self, before.dimension, "put");
  if (self === undefined || loans === undefined || loans.size === 0) return null;
  const grants = await loanGrantsLeft(context.runtime, self, loans, "put");
  const { target } = itemsToStore(step.items, before.inventory);
  const free = itemsToStore(sparedEntries(context.owed?.() ?? [], step.items, before.inventory).entries, before.inventory).target;
  const lent: LentPuts = { ledger: await ledgerOf(context, target, retry), into: [], refused: [], stops: 0 };
  for (const [owner, loan] of loans) {
    if (await putIntoChests(context, lent, loan, owner, { grants, free, from: before.position }, why) === "stopped") return "stopped";
    if (lent.ledger.interrupted) break;
  }
  return lent;
}

/**
 * Goes to the chest at `at` and deposits there what `wanted` still gives on arrival: the bag is read between the two, so
 * what the walk spent (blocks to bridge or pillar with) is not counted as put. `gone`: what the deposit moved.
 */
async function reachAndPut(context: SkillContext, ledger: Ledger, at: Position, wanted: () => readonly ItemCount[], why: string): Promise<{ outcome: ActOutcome; gone: readonly ItemCount[] }> {
  context.heading?.({ x: at.x, z: at.z });
  try {
    const reached = await context.body.act("use_container", { operation: "inspect", x: at.x, y: at.y, z: at.z }, why, { signal: context.signal });
    ledger.inventory = (await context.runtime.status()).inventory;
    const items = wanted();
    if (context.signal.aborted || reached.status !== "succeeded" || items.length === 0) return { outcome: reached, gone: [] };
    return { outcome: await deposit(context, at, items, why), gone: await countGone(context, ledger) };
  } finally {
    context.heading?.(null);
  }
}

/** One owner's leave as a store goes through it. */
interface Leave {
  readonly loan: ChestLoan;
  /** How many of each item the leave and the grant rows still allow; lowered by each deposit. */
  readonly allows: Map<string, number>;
  /** What the step would still put under this leave: none once the owner took it back. */
  readonly wanted: () => ItemCount[];
  /** Where the store began. */
  readonly from: Position;
}

/**
 * {@link putInLent} for one owner's leave: no more than it and its grant allow, nor than is `free` to give, into the chests
 * the yes named, or, for a player, whose yes names none, those found in their claim.
 */
async function putIntoChests(context: SkillContext, lent: LentPuts, loan: ChestLoan, owner: string, { grants, free, from }: { grants: ReadonlyMap<string, number>; free: ReadonlyMap<string, number>; from: Position }, why: string): Promise<"stopped" | "went on" | "closed"> {
  const { ledger } = lent;
  const allows = new Map(leftToTake(loan).map(({ item, count }) => [item, Math.min(count, grants.get(grantKey(owner, item)) ?? 0)]));
  const spare = (): ItemCount[] => [...remainingOf(ledger)]
    .map(([item, left]) => ({ item, count: Math.min(left, (free.get(item) ?? 0) - (ledger.moved.get(item) ?? 0)) }))
    .filter(({ count }) => count > 0);
  // What the leave holds is read at each chest: its lender may lower it during the step.
  const held = (item: string): number => leftToTake(loan).find((entry) => entry.item === item)?.count ?? 0;
  const wanted = (): ItemCount[] => loan.stopped ? [] : spare().map(({ item, count }) => ({ item, count: Math.min(count, allows.get(item) ?? 0, held(item)) })).filter(({ count }) => count > 0);
  const leave: Leave = { loan, allows, wanted, from };
  if (loan.ask.player !== true) return putAtPlaces(context, lent, leave, loan.ask.answer?.lend === "yes" ? loan.ask.answer.places : [], why);
  // Nothing carried that the leave names: no walk to their claim.
  if (!spare().some(({ item }) => leftToTake(loan).some((entry) => entry.item === item))) return "went on";
  return putInClaim(context, lent, leave, why);
}

/** Puts into the chests of a player's claim, one claim at a time (`claimChests`): no walk for a leave that holds no more. */
async function putInClaim(context: SkillContext, lent: LentPuts, leave: Leave, why: string): Promise<"stopped" | "went on"> {
  const { loan, wanted } = leave;
  if (wanted().length === 0) {
    const closed = await closedLoan(context, loan, wanted());
    if (closed !== null) lent.refused.push(closed);
    return "went on";
  }
  for await (const look of claimChests(context, loan.ask.owner, why)) {
    if ("cut" in look) {
      if (context.signal.aborted) return "stopped";
      noteFailure(lent.ledger, look.cut, "navigate");
      break;
    }
    if ("note" in look) {
      lent.refused.push(look.note);
      continue;
    }
    const end = await putAtPlaces(context, lent, leave, look.chests, why);
    if (end === "stopped") return "stopped";
    if (end === "closed" || lent.ledger.interrupted || wanted().length === 0) break;
  }
  return "went on";
}

/**
 * Puts what the leave wants into `places`, nearest first, none past {@link CHEST_FETCH_RANGE}. A yes that named its chests
 * has {@link MAX_CHEST_STOPS} a step at most; the chests of a player's claim stand together, and each is tried, the leave
 * read again before each ("closed" when it holds no more).
 */
async function putAtPlaces(context: SkillContext, lent: LentPuts, { loan, allows, wanted, from }: Leave, places: readonly (Position & { readonly blockName: string })[], why: string): Promise<"stopped" | "went on" | "closed"> {
  const { ledger, into, refused } = lent;
  const player = loan.ask.player === true;
  for (const place of places.toSorted((a, b) => distanceBetween(a, from) - distanceBetween(b, from))) {
    if (!loan.stopped && wanted().length === 0) break;
    const closed = player ? await closedLoan(context, loan, leftToTake(loan)) : null;
    if (closed !== null) {
      refused.push(closed);
      return "closed";
    }
    if (wanted().length === 0 || (!player && lent.stops >= MAX_CHEST_STOPS)) break;
    const chest = `${quotedName(loan.ask.owner)}'s chest at ${placeText(place)}`;
    if (distanceBetween(place, from) > CHEST_FETCH_RANGE) {
      refused.push(`${chest} is more than ${CHEST_FETCH_RANGE} blocks off: not put there`);
      continue;
    }
    if (!player) lent.stops += 1;
    const { outcome, gone } = await reachAndPut(context, ledger, place, wanted, why);
    for (const { item, count } of gone) allows.set(item, (allows.get(item) ?? 0) - count);
    await recordLoanUse(context, loan, place, gone, outcome.error, transfersOf(outcome));
    if (gone.length > 0) into.push(`put ${listItems(new Map(gone.map(({ item, count }) => [item, count])))} in ${chest}`);
    if (context.signal.aborted) return "stopped";
    if (outcome.status === "succeeded") continue;
    noteFailure(ledger, outcome, "use_container");
    if (ledger.interrupted) break;
    refused.push(`could not put into ${chest}: ${ledger.lastError}`);
  }
  return "went on";
}

/**
 * Stores the items: first what a put leave allows into its owner's chest, then the rest in the warehouse when asked, else
 * at home ({@link storeHome}).
 */
export async function storeItems(context: SkillContext, step: Extract<Step, { skill: "store_items" }>, why: string, retry?: string): Promise<SkillResult> {
  const storeRest = (left: Extract<Step, { skill: "store_items" }>): Promise<SkillResult> => left.to === "warehouse" ? storeShared(context, left, why) : storeHome(context, left, why, retry);
  const before = await context.runtime.status();
  const lent = await putInLent(context, step, before, why, retry);
  if (lent === "stopped") return { status: "stopped" };
  if (lent === null || (lent.into.length === 0 && lent.refused.length === 0 && !lent.ledger.interrupted)) return storeRest(step);
  const { notes } = itemsToStore(step.items, before.inventory);
  const rest = [...remainingOf(lent.ledger)].filter(([, count]) => count > 0).map(([item, count]) => ({ item, count }));
  if (lent.ledger.interrupted) {
    const carried = listItems(remainingOf(lent.ledger));
    return { status: "failed", detail: [lent.ledger.lastError, ...lent.into, ...(carried === "" ? [] : [`still carrying ${carried}`]), ...lent.refused, ...notes].join("; ") };
  }
  if (rest.length === 0) {
    context.foundRoom?.(true);
    return { status: "done", detail: [...lent.into, roomWords(lent.ledger.inventory), ...lent.refused, ...notes].join("; ") };
  }
  const stored = await storeRest({ ...step, items: rest });
  if (stored.status === "stopped") return stored;
  const detail = stored.status === "done" ? [...lent.into, stored.detail, ...lent.refused, ...notes] : [stored.detail, ...lent.into.map((clause) => `${clause} first`), ...lent.refused, ...notes];
  return { ...stored, detail: detail.join("; ") };
}

/** Tells whether the home store left things for lack of room: all went in, or nothing is left that has room (chests read again). */
async function tellHomeRoom(context: SkillContext, ledger: Ledger, placement: Placement, home: HomeRecord): Promise<void> {
  if (listItems(remainingOf(ledger)) === "") context.foundRoom?.(true);
  else if (!ledger.interrupted && placement.at === null && (await homeChests(context, home)).usable.length === 0) context.foundRoom?.(false);
}

/**
 * Walks home and puts the items into its chests, nearest the door first; a carried container is placed inside the home,
 * or beside it on the plot, when no chest has room. What can be known before the walk is checked before it: no home in this dimension, nothing to
 * store, no chest with room and no container carried. `retry`: what a failed walk or a taken body says to send again,
 * when another step stores through this one.
 */
export async function storeHome(context: SkillContext, step: Extract<Step, { skill: "store_items" }>, why: string, retry?: string): Promise<SkillResult> {
  const home = context.home?.() ?? null;
  const before = await context.runtime.status();
  if (home === null || !sameDimension(home.dimension, before.dimension)) {
    const shared = usableWarehouse(context.villageMove?.warehouse, context.areas ?? [], before.dimension);
    return { status: "failed", detail: shared === null ? NO_HOME : NO_HOME_SHARED };
  }
  const { target, notes } = itemsToStore(step.items, before.inventory);
  if (target.size === 0) return { status: "failed", detail: `nothing stored; ${notes.join("; ")}` };
  const container = before.inventory.find((stack) => stack.families?.includes(STORAGE_FAMILY));
  // A house with a plan has its chests read once; one with none is read again at its door, from the world.
  const planned = hasNoPlan(context, home) ? null : await homeChests(context, home);
  if (planned === null) {
    const refused = await refuseClaim(context, home, why, retry);
    if (refused !== null) return refused;
  } else if (planned.usable.length === 0 && container === undefined) {
    context.foundRoom?.(false);
    return { status: "failed", detail: `no chest in your home has room and you carry none${before.chestItem ? `: get_items ${before.chestItem} makes one` : ""}` };
  }
  const unreached = await walkToDoor(context, home.door, "your home", why, retry);
  if (unreached !== null) return unreached;
  const chests = planned ?? await homeChests(context, home);
  const ledger = await ledgerOf(context, target, retry);
  const taken = chests.all.map(({ x, y, z }) => ({ x, y, z }));
  const placement = await depositAndPlace(context, ledger, chests.usable, why, (container) => placeContainer(context, home, container, taken, ledger, why));
  if (placement === "stopped") return { status: "stopped" };
  await tellHomeRoom(context, ledger, placement, home);
  return describeOutcome(ledger, placement, notes);
}
