// The home store of store_items: the home's chests, whether a house with no plan can take a load, where a carried chest goes, and the store itself.
import { HOME_CHEST_REACH } from "../agent/agent-memory.ts";
import { isHomeChest, isRoomless } from "../agent/home-view.ts";
import type { Step } from "../actions.ts";
import { hasRoom, sameDimension } from "../bot-data-sql.ts";
import { besideHouseSpots, chestSpots, roomChestSpots, takesLastBedPair, type Blueprint } from "../building/blueprint.ts";
import { templateOfHouse } from "../building/templates.ts";
import { plotBox } from "../../../src/world/plots.ts";
import { storageBlocks } from "../chest-facts.ts";
import { STORAGE_FAMILY } from "../inventory-room.ts";
import { ownPlots, sameCentre, type Plot } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import type { BlockArea, BotSnapshot, CarriedStack, KnownContainer, Position } from "../runtime-client.ts";
import { setDownWordsFor } from "../set-down-words.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { usableWarehouse } from "../village/warehouse.ts";
import { HOSTILE_CONTACT_RANGE } from "#src/survival/perception/combat/threats.js";
import { distanceBetween } from "./positions.ts";
import { bedToStand, standAfter, standOnly, type ChestPart } from "./store-bed.ts";
import { depositAndPlace, describeOutcome, itemsToStore, ledgerOf, listItems, placeOnSpot, remainingOf, storedWords, walkToDoor, type Ledger, type Placement, type StoreResult, type ToStore } from "./store-deposit.ts";

const NO_HOME = "you have no home: build your own house or set_home first (drop_item buries instead)";
const NO_FREE_CELL = "no free cell in your home to put the chest on: clear a floor cell (it and the cell above must be empty) or build a bigger house";
/** The refusal when the cells beside the house were looked at too (the bot's own plot, `besideHouseSpots`). */
const NO_FREE_CELL_BESIDE = "no free cell in your home or beside it on your plot to put the chest on: clear a floor cell inside the house, or a cell beside it, not in front of its door (the cell and the one above it empty; beside it, solid ground under the cell) or build a bigger house";
/** A house with no plan takes a carried chest only on a floor cell of the closed room behind its door (2026-12-28 review S2). */
const NO_ROOM_CELL = "no free floor cell in a closed room behind its door takes one";
/** What gets such a home to take a load again: a player's hand, or another home. */
export const CHEST_WAY_OUT = "a player can set a chest on your home plot, or make another house of yours your home (set_home)";
const NO_HOME_SHARED = "you have no home: add \"to\":\"warehouse\" to store in your village's shared warehouse, or build your own house or set_home first";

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
  const all = [...known, ...stood.chests.filter((chest) => !known.some((other) => sameCentre(other, chest)))].sort((a, b) => distance(a) - distance(b) || a.x - b.x || a.z - b.z);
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

/** `store_items`' look at a house with no plan: how its chests part ends when it can take no load, else null. */
async function refuseClaim(context: SkillContext, home: HomeRecord, { target, inventory, retry }: HomeLoad, why: string): Promise<ChestPart | null> {
  const looked = await lookAtClaim(context, home, why, retry);
  if ("ended" in looked) return walkEnded(looked.ended);
  if (looked.lack === null) return null;
  context.foundRoom?.(false);
  const detail = `your home has no chest with room and ${looked.lack.words}; ${CHEST_WAY_OUT}, or drop_item what you need least`;
  return nothingWent(withSetDownWords({ status: "failed", detail, ...(looked.lack.noCell === true && { noFreeCell: true as const }) }, inventory, target), true);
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
 * `CHEST_PLACE_TRIES` times.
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

/** Tells whether the home store left things for lack of room: all went in, or nothing is left that has room (chests read again). */
async function tellHomeRoom(context: SkillContext, ledger: Ledger, placement: Placement, home: HomeRecord): Promise<void> {
  if (listItems(remainingOf(ledger)) === "") context.foundRoom?.(true);
  else if (!ledger.interrupted && placement.at === null && (await homeChests(context, home)).usable.length === 0) context.foundRoom?.(false);
}

/** What a home store puts in, from what is carried: with `retry`, what a failed walk or a taken body says to send again. */
interface HomeLoad extends ToStore {
  readonly inventory: readonly CarriedStack[];
  readonly retry?: string | undefined;
}

/** A chests part that put nothing in: `tryBed` false after a walk that failed. */
const nothingWent = (result: ChestPart["result"], tryBed: boolean): ChestPart => ({ result, moved: false, tryBed, storedDetail: null });

/** The chests part of a store whose walk home was stopped or refused. */
const walkEnded = (walk: SkillResult): ChestPart => nothingWent(walk.status === "stopped" ? "stopped" : walk, false);

/**
 * A failed chests part adds the words of each carried item it was asked for that no step sets down (a furnace, a crafting table).
 * A bed is left out (`standBedAtHome` says its own), and so is a chest: its words name this very step. The home is in this
 * dimension here (`storeHome` checked it).
 */
function withSetDownWords(result: StoreResult, inventory: readonly CarriedStack[], target: ReadonlyMap<string, number>): StoreResult {
  if (result.status !== "failed") return result;
  const kept = inventory.filter((stack) => target.has(stack.name) && !(stack.families ?? []).some((family) => family === "bed" || family === STORAGE_FAMILY));
  const words = setDownWordsFor(kept, true);
  return words === null ? result : { ...result, detail: `${result.detail}; ${words}` };
}

/**
 * The chests part of a home store: walks home, deposits into the home's chests nearest the door first, and places a carried
 * container when none has room. What can be known before the walk is checked before it: no chest with room and no container carried.
 */
async function storeInChests(context: SkillContext, home: HomeRecord, load: HomeLoad, chestItem: BotSnapshot["chestItem"], why: string): Promise<ChestPart> {
  const { target, notes, inventory, retry } = load;
  const container = inventory.find((stack) => stack.families?.includes(STORAGE_FAMILY));
  // A house with a plan has its chests read once; one with none is read again at its door, from the world.
  const planned = hasNoPlan(context, home) ? null : await homeChests(context, home);
  if (planned === null) {
    const refused = await refuseClaim(context, home, load, why);
    if (refused !== null) return refused;
  } else if (planned.usable.length === 0 && container === undefined) {
    context.foundRoom?.(false);
    const refusal: StoreResult = { status: "failed", detail: `no chest in your home has room and you carry none${chestItem ? `: get_items ${chestItem} makes one` : ""}` };
    return nothingWent(withSetDownWords(refusal, inventory, target), true);
  }
  const unreached = await walkToDoor(context, home.door, "your home", why, retry);
  if (unreached !== null) return walkEnded(unreached);
  const chests = planned ?? await homeChests(context, home);
  const ledger = await ledgerOf(context, target, retry);
  const taken = chests.all.map(({ x, y, z }) => ({ x, y, z }));
  const placement = await depositAndPlace(context, ledger, chests.usable, why, (container) => placeContainer(context, home, container, taken, ledger, why));
  const moved = listItems(ledger.moved) !== "";
  if (placement === "stopped") return { result: "stopped", moved, tryBed: false, storedDetail: moved ? storedWords(ledger) : null };
  await tellHomeRoom(context, ledger, placement, home);
  return { result: withSetDownWords(describeOutcome(ledger, placement, notes), ledger.inventory, target), moved, tryBed: !ledger.interrupted, storedDetail: null };
}

/**
 * Walks home and puts the items into its chests, nearest the door first; a carried container is placed inside the home,
 * or beside it on the plot, when no chest has room ({@link storeInChests}). The only bed asked is stood at home after that
 * (`store-bed.ts`), which walks there even when no chest can take the rest. No home in this dimension and nothing to store
 * are told before anything is sent. `retry`: what a failed walk or a taken body says to send again, when another step stores
 * through this one.
 */
export async function storeHome(context: SkillContext, step: Extract<Step, { skill: "store_items" }>, why: string, retry?: string): Promise<SkillResult> {
  const home = context.home?.() ?? null;
  const before = await context.runtime.status();
  if (home === null || !sameDimension(home.dimension, before.dimension)) {
    const shared = usableWarehouse(context.villageMove?.warehouse, context.areas ?? [], before.dimension);
    return { status: "failed", detail: shared === null ? NO_HOME : NO_HOME_SHARED };
  }
  const { inventory } = before;
  const asked = itemsToStore(step.items, inventory);
  const { notes, bed } = bedToStand(step.items, inventory, asked, context.owed?.() ?? []);
  if (asked.target.size === 0) return bed === null ? { status: "failed", detail: `nothing stored; ${notes.join("; ")}` } : standOnly(context, notes, why);
  return standAfter(context, await storeInChests(context, home, { target: asked.target, notes, inventory, retry }, before.chestItem, why), bed, why);
}
