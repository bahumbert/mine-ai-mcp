import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { z } from "zod";
import { createMovements, exactBlockGoal, type NavigationRuntime } from "../navigation/index.js";
import { enclosedInPlace } from "../survival/responses/shelter-cells.js";
import { openingAdvice } from "./opening-advice.js";
import { carriedCount } from "../world/inventory-count.js";
import { awaitOwnPlacement, forgetPlacement, recordPlacementSent, startOwnPlacement, type OwnPlacement } from "../world/own-placement.js";
import {
  findStandingSpot,
  placeCarriedBlockNearby,
  STANDING_SPOT_RADIUS,
  type NearbyPlacement,
} from "../world/nearby-placement.js";
import { homePlotAt } from "../world/protected-regions.js";
import type { WorldBlock } from "../world/placement.js";
import { SMELTING_STATION } from "../world/workstations.js";
import { collectBlock } from "./collect-block/collect-block.js";
import { parseCollectBlockRequest } from "./collect-block/contract.js";
import type { ActionContext, ActionResult } from "./action.js";
import { approachInSight, sightWalkWith, type SightApproach } from "./block-in-sight.js";
import { openWindow } from "./open-window.js";
import { placingWalk } from "./placing-walk.js";
import { recoverWorkstationDrop, type DropClock } from "./workstation-drop.js";

export const temporaryWorkstationInputSchema = z
  .boolean()
  .optional()
  .describe(
    "Use a workstation for this call. At home, a crafting table or furnace already standing on the home plot is used where it stands, and nothing is placed. Otherwise a workstation already in inventory is placed for this call and collected before returning; one set down inside your home plot stays there for later use. Fails if none is standing on the home plot or carried. Cancellation can leave the workstation behind.",
  );

export const workstationEvidenceSchema = z.strictObject({
  block: z.enum(["crafting_table", "furnace"]),
  position: z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() }),
  recovered: z.boolean(),
  /** True when the station was set down inside the bot's home plot and left there for later use (not picked up). */
  keptAtHome: z.boolean().optional(),
  /** True when the call used a station that already stood on the home plot: nothing was placed for it. */
  standing: z.boolean().optional(),
});

type WorkstationEvidence = z.output<typeof workstationEvidenceSchema>;
type WorkstationName = WorkstationEvidence["block"];

export interface WorkstationOperations {
  /** `onPlacementSent` fires right before the placement packet: an abort in the wait for the server still leaves the cell known. */
  place(name: WorkstationName, signal?: AbortSignal, onPlacementSent?: (cells: readonly Vec3[]) => void): Promise<NearbyPlacement>;
  /** Walk to the nearest spot where a player can stand and set the block down; false when there is none. */
  moveToOpenGround(name: WorkstationName, context: ActionContext): Promise<boolean>;
  collect(
    name: WorkstationName,
    position: WorkstationEvidence["position"],
    context: ActionContext,
  ): Promise<ActionResult>;
  /**
   * Walks the bot to see a standing block of this name that it may use (a station left at home); true when the walk ends in
   * sight of it. `fresh` is a choice made for this call (not a block this request already used): then a furnace that holds
   * any item is not taken, since a stranger's items refuse the load. Without it no standing station is used. `note`, when
   * given, is called with why a block was not used (the refusal names it).
   */
  seeStanding?(block: WorldBlock, context: ActionContext, fresh: boolean, note?: (reason: string) => void): Promise<boolean>;
}

/**
 * The standing station each request already used, by its own hold: a resumed attempt goes back to it first (a reflex that
 * aborted a smelt left the request's input and fuel in it). Never a placement: a standing block is never picked up.
 */
const standingKept = new WeakMap<OwnPlacement, Vec3>();

/** Whether the bot stands in its own home plot: a station it sets down there stays for later (Task 14a). */
function atHomePlot(bot: Bot): boolean {
  return homePlotAt(bot, bot.entity.position.floored()) !== null;
}

/** How many standing stations at home a call tries before it gives up (the walks cost game time). */
const HOME_STANDING_TRIES = 4;

/**
 * The standing blocks of `name` inside the bot's own home plot, when the bot stands in that plot, nearest the bot first and
 * at most `HOME_STANDING_TRIES`: a station set down there stays for later use (plan 2026-12-21-land-plots-w3 Task 14b). Empty
 * when the bot is not at home or none stands there.
 */
export function standingStationsAtHome(bot: Bot, name: string): WorldBlock[] {
  const plot = homePlotAt(bot, bot.entity.position.floored());
  const id = bot.registry.blocksByName[name]?.id;
  if (!plot || id === undefined) return [];
  const { min, max } = plot;
  const centre = new Vec3(Math.floor((min.x + max.x) / 2), Math.floor((min.y + max.y) / 2), Math.floor((min.z + max.z) / 2));
  // Half the plot's diagonal reaches each of its corners from the centre.
  const reach = Math.ceil(Math.hypot(max.x - min.x, max.y - min.y, max.z - min.z) / 2);
  const origin = bot.entity.position;
  return bot
    .findBlocks({ matching: id, point: centre, maxDistance: reach, count: 64 })
    .filter((position) => homePlotAt(bot, position)?.regionId === plot.regionId)
    .sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin))
    .slice(0, HOME_STANDING_TRIES)
    .flatMap((position) => {
      const block = bot.blockAt(position);
      return block ? [block] : [];
    });
}

export function workstationOperations(
  bot: Bot,
  navigation: NavigationRuntime,
  dropClock?: DropClock,
): WorkstationOperations {
  return {
    place: (name, signal, onPlacementSent) =>
      placeCarriedBlockNearby(bot, name, { signal, onPlacementSent, walk: placingWalk(bot, navigation.navigate, signal) }),
    moveToOpenGround: async (name, context) => {
      const spot = findStandingSpot(bot, STANDING_SPOT_RADIUS, name);
      if (!spot) return false;
      // Arriving short of it is not a failure here: the second placement is the judge. At home the walk digs nothing: a
      // spot behind the house's own wall is left alone.
      const movements = createMovements(bot, atHomePlot(bot) ? { allowDigging: false } : undefined);
      await navigation.navigate({ movements, goal: exactBlockGoal(spot), signal: context.signal });
      return true;
    },
    collect: async (name, position, context) => {
      if (name === "furnace") {
        const block = bot.blockAt(new Vec3(position.x, position.y, position.z));
        if (block?.name === "furnace") {
          const window = await openWindow(bot, () => bot.openFurnace(block), context.signal);
          try {
            if (window.inputItem() || window.outputItem() || window.fuelItem()) {
              return { status: "failed", error: "The temporary furnace still contains items; it was left in place." };
            }
          } finally {
            window.close();
          }
        }
      }
      const carriedBefore = carriedCount(bot, name);
      const collected = await collectBlock(
        bot,
        navigation,
        // It set the workstation down itself a moment ago, possibly inside a region of its own: pick it up regardless.
        { ...parseCollectBlockRequest({ block_name: name, ...position, scaffold: false }), ignoreOwnRegions: true },
        context,
      );
      if (collected.status === "succeeded") return collected;
      // Broken but not picked up (run 14b: the drop spawned after the mining wait ended, on a server far behind):
      // wait for the drop and walk onto it. A block still standing is a different failure and keeps its message.
      if (bot.blockAt(new Vec3(position.x, position.y, position.z))?.name === name) return collected;
      context.signal?.throwIfAborted();
      const drop = await recoverWorkstationDrop(bot, navigation, name, position, carriedBefore, context, { clock: dropClock });
      return drop.status === "succeeded" ? drop : { ...drop, error: `${drop.error} (${collected.error})` };
    },
    seeStanding: async (block, context, fresh, note) => {
      const walk = sightWalkWith(bot, { navigate: (options) => navigation.navigate(options), createMovements }, context.signal);
      let failed = WALK_DID_NOT_GET_THERE;
      try {
        const approach = await approachInSight(bot, block.position, walk);
        if (approach.kind !== "in_sight") {
          note?.(notSeenReason(approach));
          return false;
        }
        // A furnace a stranger's items fill refuses the load: a fresh choice takes only an empty one.
        if (!fresh || block.name !== SMELTING_STATION) return true;
        failed = "its window did not open";
        if (await furnaceIsEmpty(bot, block, context.signal)) return true;
        note?.(HOLDS_ITEMS);
        return false;
      } catch {
        // A walk or a window that throws leaves the station unused; an abort still ends the call.
        context.signal?.throwIfAborted();
        note?.(failed);
        return false;
      }
    },
  };
}

interface WorkstationSetDown {
  readonly position: Vec3;
  /** Null when the block stands but the placement was not confirmed: nothing may start, the block is still recovered. */
  readonly block: WorldBlock | null;
  readonly placementError: string;
  /** A station that already stood on the home plot and is used where it stands: never placed here, never picked up. */
  readonly standing?: boolean;
}

/** Whether the furnace at `block` holds no item in any slot: the window is opened and closed here. */
async function furnaceIsEmpty(bot: Bot, block: WorldBlock, signal?: AbortSignal): Promise<boolean> {
  const window = await openWindow(bot, () => bot.openFurnace(block), signal);
  try {
    return !window.inputItem() && !window.fuelItem() && !window.outputItem();
  } finally {
    window.close();
  }
}

/**
 * The block this request's own packet put down earlier, as the server answered it, while it still stands; a string is
 * the refusal when it cannot be told. A block of that name that our packet did not put there is not the request's.
 */
async function heldWorkstation(
  bot: Bot,
  name: WorkstationName,
  hold: OwnPlacement,
  signal?: AbortSignal,
): Promise<WorkstationSetDown | string | null> {
  const seen = await awaitOwnPlacement(bot, hold, (block) => block.name === name, signal);
  switch (seen.kind) {
    case "landed":
      return { position: seen.cell, block: seen.block, placementError: "" };
    case "unloaded":
      return `[WORKSTATION_NOT_LOADED] The temporary ${name} set down at ${seen.cell} is not in a loaded chunk; go back near it.`;
    case "not_landed":
      forgetPlacement(hold);
      return null;
    case "none":
      return null;
  }
}

/**
 * The standing station this request used before, walked back to while it still stands there. Not seen again: null, and the
 * call takes its usual choice. Its contents are not checked: a resumed attempt's own leftovers are its to clear.
 */
async function keptStanding(
  bot: Bot,
  name: WorkstationName,
  context: ActionContext,
  operations: WorkstationOperations,
  hold: OwnPlacement,
): Promise<WorkstationSetDown | null> {
  const cell = standingKept.get(hold);
  if (!cell || !operations.seeStanding) return null;
  const block = bot.blockAt(cell);
  if (block?.name !== name) {
    standingKept.delete(hold);
    return null;
  }
  if (!(await operations.seeStanding(block, context, false))) return null;
  context.signal?.throwIfAborted();
  return { position: cell, block, placementError: "", standing: true };
}

/** A standing station at home that was tried and not used, and why. */
interface TriedStanding {
  readonly cell: Vec3;
  readonly reason: string;
}

const WALK_DID_NOT_GET_THERE = "the walk to it did not get there";
const HOLDS_ITEMS = "a furnace holding items";
const NO_PLACE_SEES_IT = "no place beside it sees it";

/** Why a standing station at home is not used when no walk brings it into sight. */
function notSeenReason(approach: Exclude<SightApproach, { kind: "in_sight" }>): string {
  switch (approach.kind) {
    case "absent":
      return "not there any more";
    case "unloaded":
      return "its chunk is not loaded";
    case "not_in_sight":
      return NO_PLACE_SEES_IT;
    case "walk_failed":
    case "route_stopped":
      return WALK_DID_NOT_GET_THERE;
  }
}

/** The refusal when none is carried; it names the standing stations at home that were tried and not used, and why. */
function noCarriedRefusal(name: string, tried: readonly TriedStanding[]): string {
  const base = `[WORKSTATION_NOT_CARRIED] No ${name} is carried for temporary use.`;
  if (tried.length === 0) return base;
  const cells = tried.map(({ cell, reason }) => `(${cell.x}, ${cell.y}, ${cell.z}): ${reason}`).join("; ");
  // Only a station out of sight or out of the walk's reach has a way to clear: a full one is in sight, and no tool empties it.
  const blocked = tried.some(({ reason }) => reason === NO_PLACE_SEES_IT || reason === WALK_DID_NOT_GET_THERE);
  const advice = blocked ? `Clear the way to one of them or carry a ${name}.` : `Carry a ${name}.`;
  return `${base} Standing ${name} at home not used: ${cells}. ${advice}`;
}

/** Reuse the held workstation, or place the carried one (once walking to open ground if there is no cell); a string is the refusal. */
async function setWorkstationDown(
  bot: Bot,
  name: WorkstationName,
  context: ActionContext,
  operations: WorkstationOperations,
  hold: OwnPlacement,
): Promise<WorkstationSetDown | string> {
  const held = await heldWorkstation(bot, name, hold, context.signal);
  if (held !== null) return held;
  // A station left standing in the home plot is used where it stands (plan 2026-12-21-land-plots-w3 Task 14b): walked to,
  // not placed and not picked up, so a carried one is needed only when none of them is seen (nearest first, a full one
  // passed over for the next).
  const kept = await keptStanding(bot, name, context, operations, hold);
  if (kept) return kept;
  const tried: TriedStanding[] = [];
  for (const home of standingStationsAtHome(bot, name)) {
    let reason = "not checked";
    if (operations.seeStanding && (await operations.seeStanding(home, context, true, (why) => { reason = why; }))) {
      standingKept.set(hold, home.position);
      context.signal?.throwIfAborted();
      return { position: home.position, block: home, placementError: "", standing: true };
    }
    // An abort raised while this station was read ends the call: the next one is not read (a reflex took the body).
    context.signal?.throwIfAborted();
    tried.push({ cell: home.position, reason });
  }
  if (carriedCount(bot, name) < 1) return noCarriedRefusal(name, tried);
  // At home the station stays where it is set down, so picking it up is not needed and neither refusal below applies.
  // Away from home, what a block needs to be picked up is read from the registry, not by name: the game's rule.
  if (!atHomePlot(bot)) {
    const tools = bot.registry.blocksByName[name]?.harvestTools;
    if (tools && !bot.inventory.items().some((item) => Object.hasOwn(tools, item.type))) {
      const names = Object.keys(tools).map((id) => bot.registry.items[Number(id)]?.name).filter(Boolean);
      return `[WORKSTATION_NO_HARVEST_TOOL] A ${name} needs a harvest tool (${names.join(", ")}) to pick up again; carry one before placing it.`;
    }
    // Picking it back up needs a free slot: the slot it leaves may fill with what it makes (live 2026-10-02: a full
    // inventory left a furnace inside the house being built, a cell the build may not dig).
    if (bot.inventory.emptySlotCount?.() === 0) {
      return `[WORKSTATION_NO_ROOM] ${name}: no free inventory slot to pick it back up afterwards; make room first.`;
    }
  }
  const sent = (cells: readonly Vec3[]) => recordPlacementSent(hold, cells, bot.time?.age);
  let placement = await operations.place(name, context.signal, sent);
  // Walled in away from home (plan 2026-12-23-r62-fixes D1): no cell beside the bot is in its sight, so a walk to open
  // ground does not help; the refusal says how to open a cell it sees.
  if (placement.kind === "no_cell" && !atHomePlot(bot) && enclosedInPlace(bot)) {
    // Solid blocks that the carried tools cannot open say so; otherwise the dig words stay (plan 2026-12-24-r64-words D5).
    const advice = openingAdvice(bot);
    const way = advice.blocked
      ? `you can collect no block beside you with the tools you carry: walk to open ground first (go_to or explore${advice.byHand ? "; a walk digs by hand" : ""}), then try again`
      : "dig a block beside you to open one, then try again";
    return `[WORKSTATION_PLACEMENT_FAILED] ${name}: closed_in (you are walled in and see no free cell for it: ${way}).`;
  }
  // A player standing in water, or in a tunnel too tight to set anything down, takes a few steps first (live
  // 2026-10-02: a bot logged in standing in water; 2026-10-10 run 9: Yuki, no_cell twice). Once.
  if (placement.kind === "no_cell" && (await operations.moveToOpenGround(name, context))) {
    context.signal?.throwIfAborted();
    placement = await operations.place(name, context.signal, sent);
  }
  if (placement.kind === "no_item") return `[WORKSTATION_PLACEMENT_FAILED] ${name}: no_item.`;
  if (placement.kind === "no_cell") {
    if (placement.foreignArea) {
      return `[WORKSTATION_PLACEMENT_FAILED] ${name}: no_cell (the only free cells are ${placement.foreignArea}: the ${name} could not be picked up again there).`;
    }
    // A station goes only where the bot sees it, at home and away: a free cell behind a wall is none (plan 2026-12-23-r62-fixes D1).
    const inside = atHomePlot(bot) ? " or step inside" : "";
    return `[WORKSTATION_PLACEMENT_FAILED] ${name}: no_cell (no dry, clear cell in sight within ${STANDING_SPOT_RADIUS} blocks: in water, a tunnel or a crowded spot); move to open dry ground${inside} first.`;
  }
  // A placement may report unsettled inventory even though the block appeared.
  // That cell is still ours to recover, but no crafting/cooking may begin.
  if (bot.blockAt(placement.position)?.name !== name) {
    forgetPlacement(hold);
    return `[WORKSTATION_PLACEMENT_FAILED] ${name}: ${placement.kind === "failed" ? placement.error : "placed block was not observed"}.`;
  }
  return placement.kind === "placed"
    ? { position: placement.position, block: placement.block, placementError: "" }
    : { position: placement.position, block: null, placementError: placement.error };
}

/** Picks the station back up and says whether it is gone, or why it is not. */
async function pickUpWorkstation(
  bot: Bot,
  name: WorkstationName,
  position: Vec3,
  context: ActionContext,
  operations: WorkstationOperations,
): Promise<{ recovered: boolean; recoveryError: string }> {
  try {
    const collected = await operations.collect(name, position, context);
    const remaining = bot.blockAt(position);
    if (collected.status !== "succeeded") return { recovered: false, recoveryError: collected.error };
    const recovered = remaining !== null && remaining.name !== name;
    return { recovered, recoveryError: recovered ? "" : "Removal of the placed workstation was not observed." };
  } catch (cause) {
    return { recovered: false, recoveryError: cause instanceof Error ? cause.message : String(cause) };
  }
}

/**
 * Own only this request's placed block; a failed operation still returns its workstation. An attempt a reflex aborts
 * leaves the block standing in `hold`, and the next attempt of the same request reuses it.
 */
export async function useTemporaryWorkstation<Evidence extends object>(
  bot: Bot,
  name: WorkstationName,
  context: ActionContext,
  operations: WorkstationOperations,
  execute: (block: WorldBlock) => Promise<ActionResult & Evidence>,
  failure: (error: string) => ActionResult & Evidence,
  hold: OwnPlacement = startOwnPlacement(),
): Promise<ActionResult & Evidence & { workstation?: WorkstationEvidence }> {
  context.signal?.throwIfAborted();
  const setDown = await setWorkstationDown(bot, name, context, operations, hold);
  if (typeof setDown === "string") return failure(setDown);
  const { position } = setDown;
  // A station in the bot's own home plot stays there for later use (plan 2026-12-21-land-plots-w3 Task 14a); a standing one
  // is never picked up by this call, wherever it stands.
  const keptAtHome = setDown.standing === true || homePlotAt(bot, position) !== null;
  let result: ActionResult & Evidence;
  let recovered = false;
  let recoveryError = "";
  try {
    result = setDown.block
      ? await execute(setDown.block)
      : failure(`[WORKSTATION_PLACEMENT_FAILED] ${setDown.placementError}`);
  } catch (cause) {
    context.signal?.throwIfAborted();
    result = failure(`[WORKSTATION_OPERATION_FAILED] ${cause instanceof Error ? cause.message : String(cause)}`);
  } finally {
    // Cancellation hands the body to the session/reflex. Do not move after that handoff.
    if (!context.signal?.aborted) {
      if (!keptAtHome) ({ recovered, recoveryError } = await pickUpWorkstation(bot, name, position, context, operations));
      // The request ends here whatever the recovery found: nothing is left for a later attempt to reuse.
      if (!context.signal?.aborted) {
        forgetPlacement(hold);
        standingKept.delete(hold);
      }
    }
  }
  // An abort after the work was done is not the work failing: a succeeded answer carries it (and the station left standing) as `afterGoal`.
  if (result.status !== "succeeded") context.signal?.throwIfAborted();
  const workstation = {
    block: name,
    position: { x: position.x, y: position.y, z: position.z },
    recovered,
    ...(keptAtHome ? { keptAtHome } : {}),
    ...(setDown.standing ? { standing: true } : {}),
  };
  const cut = context.signal?.aborted ? abortReasonText(context.signal.reason) : undefined;
  // A station kept at home is what was meant: after a success it is no `afterGoal`, which reads as a fault.
  if (cut === undefined && (recovered || (keptAtHome && result.status === "succeeded"))) return { ...result, workstation };
  const note = keptAtHome
    ? `${name} left at home at ${position.x}, ${position.y}, ${position.z} for later use.`
    : `[WORKSTATION_NOT_RECOVERED] ${name} at ${position}: ${recoveryError || "the request was cut before it was picked up."}`;
  if (result.status !== "succeeded") return { ...result, workstation, error: `${result.error} ${note}` };
  const said = result.afterGoal ?? "";
  return { ...result, workstation, afterGoal: [said, cut && !said.includes(cut) ? cut : "", note].filter(Boolean).join(" ") };
}

/** The words of an abort's reason, for a result that says what came after the goal (never empty: an empty text would say nothing). */
export function abortReasonText(reason: unknown): string {
  return (reason instanceof Error ? reason.message : String(reason)) || "The request was stopped.";
}

export function formatWorkstation(workstation?: WorkstationEvidence): string[] {
  if (!workstation) return [];
  const { block, position, recovered, keptAtHome, standing } = workstation;
  const state = standing
    ? "used where it stands at home (nothing placed)"
    : keptAtHome ? "left at home for later use" : recovered ? "collected back into inventory" : "not recovered";
  return [`- Temporary ${block} at ${position.x}, ${position.y}, ${position.z}: ${state}`];
}
