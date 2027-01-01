// The warehouse store of store_items (collaboration S3 D3): into the village's shared warehouse, a carried container placed there when none took all.
import type { Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { besideHouseSpots } from "../building/blueprint.ts";
import { aisleSpots } from "../building/chest-aisle.ts";
import { templateOfHouse } from "../building/templates.ts";
import type { Plot } from "../land/plots.ts";
import type { CarriedStack, Position } from "../runtime-client.ts";
import { homeHereIn, setDownWordsFor } from "../set-down-words.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { bedToStand } from "./store-bed.ts";
import type { WarehouseNote } from "../village/places-note.ts";
import { tellStock, usableWarehouse, warehouseChests } from "../village/warehouse.ts";
import { depositAndPlace, describeOutcome, itemsToStore, ledgerOf, listItems, placeOnSpot, remainingOf, sparedEntries, walkToDoor, type Ledger, type Placement } from "./store-deposit.ts";

const NO_WAREHOUSE = "you know no shared warehouse: leave \"to\" out to store at home";
const NO_WAREHOUSE_NO_HOME = "you know no shared warehouse, and you have no home: build your own house or set_home first";

/** The carried container in the warehouse: a cell of its room that keeps the way open, else one beside the house inside the plot; its own full text. */
async function placeShared(context: SkillContext, note: WarehouseNote, container: CarriedStack, taken: Position[], ledger: Ledger, why: string): Promise<Placement | "stopped"> {
  const area = await context.runtime.blocksIn(note.min, note.max);
  const blueprint = templateOfHouse({ ...(note.template !== undefined && { template: note.template }) }, context.templates)?.blueprint;
  const plot: Plot = { regionId: 0, kind: "warehouse", centre: note.door, landId: 0, min: note.min, max: note.max };
  const { door, facing } = note;
  const spotOf = (): Position | undefined => blueprint === undefined || facing === undefined ? undefined
    : aisleSpots(blueprint, door, facing, taken, area)[0] ?? besideHouseSpots(blueprint, door, facing, plot, taken, area)[0];
  // What it can do next: its chests are offered only when one stands there, the home only when it has one here.
  const next = [taken.length > 0 ? "take something out of its chests" : "clear a floor cell there", ...(await hasHomeHere(context) ? ["store at home (send \"to\":\"home\")"] : [])];
  const full = `no free cell in the shared warehouse to put the chest on: ${next.join(", or ")}`;
  return placeOnSpot(context, spotOf, container, taken, ledger, why, { full, where: "the shared warehouse" });
}

/** Whether it has a home in the dimension it stands in: only then can it be told to store there. */
async function hasHomeHere(context: SkillContext): Promise<boolean> {
  const home = context.home?.() ?? null;
  return home !== null && sameDimension(home.dimension, (await context.runtime.status()).dimension);
}

/**
 * Stores into the village's shared warehouse (collaboration S3 D3): walks to its door, reads its containers from the world,
 * deposits, and places a carried container there when none took all. Its chests are read after the walk: they may not be
 * loaded before it. `retry`: what a failed walk or a taken body says to send again.
 */
export async function storeShared(context: SkillContext, step: Extract<Step, { skill: "store_items" }>, why: string, retry?: string): Promise<SkillResult> {
  const before = await context.runtime.status();
  const note = usableWarehouse(context.villageMove?.warehouse, context.areas ?? [], before.dimension);
  if (note === null) return { status: "failed", detail: await hasHomeHere(context) ? NO_WAREHOUSE : NO_WAREHOUSE_NO_HOME };
  const owed = context.owed?.() ?? [];
  const spared = sparedEntries(owed, step.items, before.inventory);
  const { target, notes } = itemsToStore(spared.entries, before.inventory);
  const kept = [...spared.kept, ...notes];
  // A warehouse never stands a bed: the only bed kept from it says where it can be stood.
  const bed = bedToStand(step.items, before.inventory, { target, notes }, owed).bed;
  const wayOut = bed === null ? null : setDownWordsFor(before.inventory.filter((stack) => stack.name === bed.item), homeHereIn(context.home?.() ?? null, before.dimension), true);
  if (wayOut !== null) kept.push(wayOut);
  if (target.size === 0) return { status: "failed", detail: `nothing stored; ${kept.join("; ")}` };
  const unreached = await walkToDoor(context, note.door, "the shared warehouse", why, retry);
  if (unreached !== null) return unreached;
  const chests = await warehouseChests(context.runtime, note);
  const ledger = await ledgerOf(context, target, retry);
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
