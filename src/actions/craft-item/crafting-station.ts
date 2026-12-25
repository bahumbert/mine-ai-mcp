import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { createMovements, type NavigationRuntime } from "../../navigation/index.js";
import { planCraftingFromInventory, type CraftPlanOptions, type CraftPreparation, type CraftTarget } from "../../utils/craft-plan.js";
import type { Position3 } from "../../utils/index.js";
import {
  awaitOwnPlacement,
  carriedCount,
  forgetPlacement,
  placeCarriedBlockNearby,
  recordPlacementSent,
  settleInventoryCount,
  startOwnPlacement,
  type OwnPlacement,
  type WorldBlock,
} from "../../world/index.js";
import { executeCraftPlan } from "../../world/crafting.js";
import { CRAFTING_STATION } from "../../world/workstations.js";
import type { ViewWalk } from "../../world/nearby-placement.js";
import { BLOCK_USE_REACH, approachInSight, seenFromHere, sightWalkWith, type SightApproach } from "../block-in-sight.js";
import { openingAdvice } from "../opening-advice.js";
import { atHomePlot, standingStationsAtHome } from "../temporary-workstation.js";
import { craftItemOutcomes } from "./contract.js";

type CraftingStation =
  | { readonly kind: "ready"; readonly craftingTable: WorldBlock | null }
  | { readonly kind: "failed"; readonly error: string }
  | { readonly kind: "plan_failed"; readonly preparation: Exclude<CraftPreparation, { kind: "ready" }> };

/** The table one craft request set down, kept across attempts so a resume goes back to it instead of making another. */
export interface TableHold {
  /** Where this request's own placement packet for the table went: only a table put down there is the request's. */
  readonly own: OwnPlacement;
  /** Tables the request put down, carried or crafted for the batch (counted as gained when it asks for a table). */
  usedCarried: number;
}

interface StationOptions {
  readonly hold: TableHold;
  readonly signal?: AbortSignal;
  readonly planOptions?: CraftPlanOptions;
  /** Hears each craft call the station makes for itself (its table), so a request that asks for that item credits it. */
  readonly onCrafted?: Parameters<typeof executeCraftPlan>[4];
  /** The native calls an abort leaves running: the bootstrap craft of the table is one of the request's. */
  readonly pending?: Parameters<typeof executeCraftPlan>[5];
  /** Replaced in tests: setting a block down needs a world. */
  readonly place?: typeof placeCarriedBlockNearby;
  /**
   * Walks the bot to a place that sees a table in reach that no clear line reaches; true when it is in sight then. Without
   * it such a table is not used, and a carried one is placed instead.
   */
  readonly approach?: (table: WorldBlock) => Promise<boolean>;
  /** Walks to a spot that sees where a carried table goes at home; without it the table is placed from where the bot stands. */
  readonly walk?: ViewWalk;
}

/** The table a craft request sets down and the temporary workstation holds: the item the request credits and recovers. */
export const CRAFTING_TABLE_ITEM = CRAFTING_STATION;

export function startTableHold(): TableHold {
  return { own: startOwnPlacement(), usedCarried: 0 };
}

/** The cell this request's table was sent to, if it sent one. */
export function placedTableAt(hold: TableHold): Position3 | undefined {
  const cell = hold.own.cells[0];
  return cell && { x: cell.x, y: cell.y, z: cell.z };
}

/**
 * Walk the bot to see a table a reflex moved it away from, when no clear line reaches it now; a table already in sight
 * costs nothing. The answer says how the bot stands: `in_sight` is the only one a craft opens the table on.
 */
export function reachCraftingTable(
  bot: Bot,
  navigation: NavigationRuntime,
  table: WorldBlock,
  signal?: AbortSignal,
): Promise<SightApproach> {
  return approachInSight(bot, table.position, sightWalkWith(bot, { navigate: (options) => navigation.navigate(options), createMovements }, signal));
}

/** The crafting tables within a block use's reach, nearest first. */
function tablesInReach(bot: Bot): WorldBlock[] {
  const origin = bot.entity.position;
  const tables: WorldBlock[] = [];
  for (const position of bot.findBlocks({ matching: bot.registry.blocksByName[CRAFTING_TABLE_ITEM]!.id, maxDistance: BLOCK_USE_REACH, count: 4 })) {
    const block = bot.blockAt(position);
    if (block) tables.push(block);
  }
  return tables.sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin));
}

/**
 * The table this request's own packet set down earlier, as the server answered it: ready while it stands, a failure
 * that says where to go when its chunk is not loaded, null when none was sent or it never landed (then forgotten).
 */
async function keptTable(bot: Bot, hold: TableHold, signal?: AbortSignal): Promise<CraftingStation | null> {
  const seen = await awaitOwnPlacement(bot, hold.own, (block) => block.name === CRAFTING_TABLE_ITEM, signal);
  switch (seen.kind) {
    case "landed":
      return { kind: "ready", craftingTable: seen.block };
    case "unloaded":
      return { kind: "failed", error: craftItemOutcomes.tableNotLoaded(seen.cell) };
    case "not_landed":
      forgetPlacement(hold.own);
      return null;
    case "none":
      return null;
  }
}

/** Obtain a usable table without spending the batch's reserved ingredients. */
export async function prepareCraftingStation(
  bot: Bot,
  items: readonly CraftTarget[],
  required: boolean,
  { hold, signal, planOptions = {}, onCrafted, pending, place = placeCarriedBlockNearby, approach, walk }: StationOptions,
): Promise<CraftingStation> {
  if (!required) return { kind: "ready", craftingTable: null };
  const kept = await keptTable(bot, hold, signal);
  if (kept) return kept;
  const tables = tablesInReach(bot);
  const sighted = tables.find((table) => seenFromHere(bot, table.position));
  if (sighted) return { kind: "ready", craftingTable: sighted };
  // A table in reach that a wall hides is walked to, nearest first; one no walk brings into sight is not used.
  if (approach) {
    for (const table of tables) {
      if (await approach(table)) return { kind: "ready", craftingTable: table };
    }
  }
  // No table in reach is seen: a table left standing in the home plot is walked to, not placed again (plan 2026-12-21-land-plots-w3
  // Task 14b), nearest first. A table in reach that a walk did not see does not hide a home table, and is not asked again.
  if (approach) {
    for (const home of standingStationsAtHome(bot, CRAFTING_TABLE_ITEM)) {
      if (tables.some((table) => table.position.equals(home.position))) continue;
      if (await approach(home)) return { kind: "ready", craftingTable: home };
    }
  }
  const carriedBefore = carriedCount(bot, CRAFTING_TABLE_ITEM);
  if (carriedBefore === 0) {
    const definition = bot.registry.itemsByName[CRAFTING_TABLE_ITEM]!;
    const table = { id: definition.id, name: definition.name, count: 1 };
    const joint = planCraftingFromInventory(bot, [table, ...items], planOptions);
    if (joint.kind !== "ready") return { kind: "plan_failed", preparation: joint };
    const bootstrap = planCraftingFromInventory(bot, [table], planOptions);
    if (bootstrap.kind !== "ready") return { kind: "plan_failed", preparation: bootstrap };
    const made = await executeCraftPlan(bot, bootstrap.applications, null, signal, onCrafted, pending);
    if (made.kind === "failed") return { kind: "failed", error: craftItemOutcomes.executionFailed(made.cause, carriedCount(bot, "unknown")) };
    const observed = await settleInventoryCount(bot, table.name, 1, { signal });
    if (observed.count < 1)
      return { kind: "failed", error: "The crafting table made for this batch was not observed." };
  }
  // Recorded at the send, before the placement can throw an abort: a block set in that wait is this request's table,
  // found again by the next attempt. An abort before the send records nothing.
  const sent = (cells: readonly Vec3[]) => recordPlacementSent(hold.own, cells, bot.time?.age);
  const placement = await place(bot, CRAFTING_TABLE_ITEM, { signal, onPlacementSent: sent, walk });
  if (placement.kind !== "placed") {
    forgetPlacement(hold.own);
    const foreign = placement.kind === "no_cell" && placement.foreignArea ? ` The only free cells are ${placement.foreignArea}: a table there would be left where it cannot be picked up again.` : "";
    // A free cell out of the bot's sight is no cell for a table (plan 2026-12-23-r62-fixes D1): say how to open one.
    const unseen = placement.kind === "no_cell" && !placement.foreignArea ? craftItemOutcomes.noSeenCell(openingAdvice(bot), atHomePlot(bot)) : "";
    return { kind: "failed", error: craftItemOutcomes.craftingTableRequired + foreign + unseen };
  }
  // Counted before the wait below can throw an abort (a table crafted just now was carried for a moment too).
  hold.usedCarried += 1;
  await settleInventoryCount(bot, CRAFTING_TABLE_ITEM, Math.max(0, carriedBefore - 1), {
    ...(signal && { signal }),
    ...(hold.own.sentAtAge !== undefined && { sentAtAge: hold.own.sentAtAge }),
  });
  return { kind: "ready", craftingTable: placement.block };
}
