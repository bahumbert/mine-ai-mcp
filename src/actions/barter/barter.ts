import { barterCheckpointSchema } from "../checkpoint-schemas.js";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { createMovements, nearEntityGoal, type NavigationRuntime } from "../../navigation/index.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { raceSignal } from "../../utils/race-signal.js";
import { armSignal, waitForSignal } from "../../utils/signals.js";
import { hasInventorySpaceFor } from "../../world/inventory-capacity.js";
import { carriedCount } from "../../world/inventory-count.js";
import { DROPPED_ITEM_OBSERVATION_EVENTS, droppedItemName, pickupObservedItem, watchItemCollectors, type ItemCollectorWatch } from "../../world/item-pickup.js";
import { watchEntityRemoval } from "../../world/entity-removal.js";
import { observeMobAge } from "../../world/mob-age.js";
import { defineAction, type ActionContext, type RequestExecution } from "../action.js";
import {
  BARTER,
  BARTER_DESCRIPTION,
  barterInputSchema,
  barterResultSchema,
  type BarterRequest,
  type BarterResult,
} from "./contract.js";

// The existing item/slot acknowledgement budget also bounds an offer the server
// did not acknowledge. Admiration itself waits for equipment, not elapsed time.
const ACKNOWLEDGEMENT_MS = 1_500;
/** The one item a piglin barters for: Java code (`PiglinAi`), no data file says it. */
const BARTER_CURRENCY = "gold_ingot";
type Exchange = {
  phase: "offered" | "accepted";
  goldBefore: number;
  spent: boolean;
  knownDrops: Set<number>;
  outputObserved: boolean;
};

function piglin(bot: Bot, id: number) {
  const entity = bot.entities[id];
  if (!entity?.isValid || entity.name !== "piglin") throw new Error(`Piglin #${id} is not loaded and valid.`);
  if (observeMobAge(bot, entity) !== "adult") throw new Error(`Piglin #${id} is not observed to be an adult.`);
  return entity;
}

/** Waits for the piglin to hold the offered ingot: "accepted", "gone" (it left the world), or null (bound reached). */
async function waitForOfferAnswer(
  bot: Bot,
  piglinId: number,
  exchange: Exchange,
  observeGold: () => void,
  context: ActionContext,
): Promise<"accepted" | "gone" | null> {
  using removal = watchEntityRemoval(bot, piglinId);
  // `return await`: `using` disposes the watch at return, so the wait must settle first.
  return await waitForSignal(
    () => {
      const recipient = removal.removed() ? undefined : bot.entities[piglinId];
      observeGold();
      return !recipient?.isValid
        ? "gone"
        : exchange.spent && recipient.equipment[1]?.name === BARTER_CURRENCY
          ? "accepted"
          : null;
    },
    [bot, bot.inventory],
    ["entityEquip", "entityGone", "updateSlot"],
    { timeoutMs: ACKNOWLEDGEMENT_MS, context },
  );
}

/**
 * Waits for the piglin to release its ingot: "completed", "gone" (it left the world), or null (cancelled). A held
 * ingot is the observed exchange lifecycle. There is no timeout that pretends a barter completed; cancellation and
 * target loss end the wait.
 */
async function waitForExchangeEnd(bot: Bot, piglinId: number, context: ActionContext): Promise<"completed" | "gone" | null> {
  using removal = watchEntityRemoval(bot, piglinId);
  const completed = armSignal(
    bot,
    ["entityEquip", "entityGone"],
    () => {
      const recipient = removal.removed() ? undefined : bot.entities[piglinId];
      return !recipient?.isValid ? "gone" : recipient.equipment[1]?.name !== BARTER_CURRENCY ? "completed" : null;
    },
    { context },
  );
  try {
    const outcome = await completed.promise;
    return outcome.kind === "signalled" ? outcome.value : null;
  } finally {
    completed.cancel();
  }
}

/**
 * The non-forced aim before an offer, whose look ends on physics ticks (the ground is read again after it, before the
 * reservation: facts `item-pickup-and-barter.md`, C1). It is raced with the request's cancel and bounded in real time
 * by the acknowledgement budget, so a stopped body neither holds a cancel nor gets an offer reserved. False when the
 * bound ended it first; the look itself keeps running and is not awaited again.
 */
export async function aimAtEntity(bot: Bot, point: Vec3, signal: AbortSignal | undefined): Promise<boolean> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), ACKNOWLEDGEMENT_MS);
  try {
    await raceSignal(bot.lookAt(point, false), signal ? AbortSignal.any([signal, limit.signal]) : limit.signal);
    signal?.throwIfAborted();
    return true;
  } catch (cause) {
    signal?.throwIfAborted();
    if (limit.signal.aborted) return false;
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

interface BarterPickupState {
  readonly desiredDrop: () => Bot["entity"] | undefined;
  readonly satisfied: () => boolean;
  readonly collectors: ItemCollectorWatch;
  readonly pursued: Set<number>;
  readonly recordTaken: () => void;
}

/** Exhaust the desired ground drops before barter can spend another reserved offer. */
async function collectDesiredDrops(
  bot: Bot,
  navigation: NavigationRuntime,
  request: BarterRequest,
  context: ActionContext,
  state: BarterPickupState,
): Promise<void> {
  state.recordTaken();
  while (!state.satisfied()) {
    context.signal?.throwIfAborted();
    const item = state.desiredDrop();
    if (!item) return;
    const before = carriedCount(bot, request.item_name);
    state.pursued.add(item.id);
    const pickup = await pickupObservedItem(bot, {
      entityId: item.id,
      navigate: navigation.navigate,
      movements: createMovements(bot),
      hasArrived: () => carriedCount(bot, request.item_name) > before,
      signal: context.signal,
      collectors: state.collectors,
    });
    state.recordTaken();
    if (pickup.kind === "inventory_full") throw new Error(pickup.reason);
    if (pickup.kind === "not_collected")
      throw new Error(
        `Could not collect observed ${request.item_name} #${item.id}: ${pickup.route.status === "stopped" ? pickup.route.reason : "inventory gain was not observed"}.`,
      );
  }
}

/** One admitted request retains its inventory target and every reserved gold offer. */
export function beginBarter(
  bot: Bot,
  navigation: NavigationRuntime,
  request: BarterRequest,
  lifetime: AbortSignal,
): RequestExecution<BarterResult> {
  lifetime.throwIfAborted();
  const inventoryBefore = carriedCount(bot, request.item_name);
  const collectors = watchItemCollectors(bot, lifetime);
  const pursued = new Set<number>();
  const dropsTakenByOthers: BarterResult["barter"]["dropsTakenByOthers"] = [];
  const recordTaken = () => {
    for (const drop of pursued) {
      const collector = collectors.takenBy(drop);
      if (!collector || dropsTakenByOthers.some((taken) => taken.drop === drop)) continue;
      dropsTakenByOthers.push({ drop, collector: collector.entityId, collectorName: collector.name });
    }
  };
  const desiredItems = new Set([request.item_name]);
  const capacityStop = (offeredGoldCount: number) =>
    hasInventorySpaceFor(bot.inventory, desiredItems) || offeredGoldCount === 1
      ? null
      : `Inventory has no free slot or compatible partial stack for ${request.item_name}; no further gold was offered.`;
  let goldOffers = 0;
  let goldSpent = 0;
  let exchange: Exchange | null = null;
  const observeGold = () => {
    if (exchange && !exchange.spent && carriedCount(bot, "gold_ingot") === exchange.goldBefore - 1) {
      exchange.spent = true;
      goldSpent += 1;
    }
  };
  const observeOutput = () => {
    const recipient = bot.entities[request.piglin_id];
    const pending = exchange;
    if (!pending || !recipient?.isValid) return;
    pending.outputObserved ||= Object.values(bot.entities).some((entity) => {
      const name = droppedItemName(entity);
      return (
        entity.isValid &&
        !pending.knownDrops.has(entity.id) &&
        name !== null &&
        name !== "gold_ingot" &&
        entity.position.distanceTo(recipient.position) <= 4
      );
    });
  };
  const result = (error?: string): BarterResult => {
    observeGold();
    recordTaken();
    const inventoryAfter = carriedCount(bot, request.item_name);
    const gained = Math.max(0, inventoryAfter - inventoryBefore);
    const barter = {
      piglinId: request.piglin_id,
      item: request.item_name,
      requested: request.count,
      inventoryBefore,
      inventoryAfter,
      gained,
      goldBudget: request.gold_budget,
      goldOffers,
      goldSpent,
      dropsTakenByOthers: [...dropsTakenByOthers],
    };
    return gained >= request.count
      ? { status: "succeeded", barter }
      : {
          status: gained > 0 ? "partial" : "failed", // partial is a counted gain: gold offered alone is no part of the goal
          error: error ?? "Requested item quantity was not observed.",
          barter,
        };
  };
  const satisfied = () => carriedCount(bot, request.item_name) - inventoryBefore >= request.count;

  // The piglin keeps exchanging while a reflex owns the body. These passive
  // observations belong to the admitted request, not its physical attempts.
  bot.inventory.on("updateSlot", observeGold);
  for (const event of DROPPED_ITEM_OBSERVATION_EVENTS) bot.on(event, observeOutput);
  lifetime.addEventListener(
    "abort",
    () => {
      observeGold();
      bot.inventory.off("updateSlot", observeGold);
      for (const event of DROPPED_ITEM_OBSERVATION_EVENTS) bot.off(event, observeOutput);
    },
    { once: true },
  );

  return async (context) => {
    context.observeProgress?.(() => ({ baseline: { inventory: inventoryBefore },
      checkpoint: { phase: exchange?.phase ?? "collecting_or_approaching", gained: carriedCount(bot, request.item_name) - inventoryBefore,
        requested: request.count, goldOffers, goldSpent, goldBudget: request.gold_budget },
      completion: { kind: "current", observed: satisfied(), owes: "Requested net inventory gain remains carried after exchange and pickup." },
    }));
    try {
      if (!bot.registry.itemsByName[request.item_name]) return result(`Unknown item ${request.item_name}.`);
      const desiredDrop = () =>
        Object.values(bot.entities)
          .filter((entity) => entity.isValid && droppedItemName(entity) === request.item_name)
          .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0];
      const collect = () => collectDesiredDrops(bot, navigation, request, context, {
        desiredDrop, satisfied, collectors, pursued, recordTaken,
      });
      while (!satisfied()) {
        await collect();
        if (satisfied()) return result();
        context.signal?.throwIfAborted();
        let target = piglin(bot, request.piglin_id);
        if (!exchange) {
          if (goldOffers >= request.gold_budget)
            return result("Gold offer budget exhausted before the requested items were carried.");
          if (target.equipment[1]?.name === "gold_ingot")
            return result("The selected piglin is already holding gold; no offer was made.");
          const gold = bot.inventory.items().find((item) => item.name === "gold_ingot");
          if (!gold) return result("No gold ingot is carried.");
          const full = capacityStop(gold.count);
          if (full) return result(full);
          if (target.position.distanceTo(bot.entity.position) > 2) {
            const route = await navigation.navigate({
              movements: createMovements(bot),
              goal: nearEntityGoal({ id: target.id }, 2),
              signal: context.signal,
            });
            target = piglin(bot, request.piglin_id);
            if (target.position.distanceTo(bot.entity.position) > 2)
              return result(
                `Could not reach the selected piglin: ${route.status === "stopped" ? route.reason : "still outside interaction reach"}.`,
              );
          }
          await bot.equip(gold, "hand");
          context.signal?.throwIfAborted();
          if (!(await aimAtEntity(bot, target.position.offset(0, 1, 0), context.signal))) return result("The aim at the selected piglin did not finish; no offer was made.");
          // A pickup can leave part of its stack behind, and another desired
          // drop can become readable while approaching, equipping or aiming.
          if (satisfied() || desiredDrop()) continue;
          target = piglin(bot, request.piglin_id);
          if (target.equipment[1]?.name === "gold_ingot" || target.position.distanceTo(bot.entity.position) > 2)
            return result("The piglin moved or started another exchange before the offer.");
          // Consuming the last ingot in the actual hand also makes one pickup slot.
          const nowFull = capacityStop(bot.heldItem?.name === "gold_ingot" ? bot.heldItem.count : 0);
          if (nowFull) return result(nowFull);
          exchange = {
            phase: "offered",
            goldBefore: carriedCount(bot, "gold_ingot"),
            spent: false,
            knownDrops: new Set(
              Object.values(bot.entities)
                .filter((entity) => droppedItemName(entity) !== null)
                .map((entity) => entity.id),
            ),
            outputObserved: false,
          };
          goldOffers += 1; // Reserve before the native operation: an interrupted offer is never repeated.
          await bot.activateEntity(target);
        }
        observeGold();
        const current = exchange;
        if (current.phase === "offered") {
          const accepted = await waitForOfferAnswer(bot, request.piglin_id, current, observeGold, context);
          context.signal?.throwIfAborted();
          if (accepted !== "accepted")
            return result("Gold offer acceptance was not observed; the reserved offer will not be repeated.");
          current.phase = "accepted";
        }
        const ended = await waitForExchangeEnd(bot, request.piglin_id, context);
        context.signal?.throwIfAborted();
        if (ended !== "completed") return result("The selected piglin disappeared before exchange completion was observed.");
        observeOutput();
        await collect();
        if (satisfied()) return result();
        const output = await waitForSignal(
          () => {
            observeOutput();
            return current.outputObserved ? true : null;
          },
          bot,
          [...DROPPED_ITEM_OBSERVATION_EVENTS],
          { timeoutMs: ACKNOWLEDGEMENT_MS, context },
        );
        context.signal?.throwIfAborted();
        if (!output)
          return result(
            "The piglin released its gold, but no new nearby item output was observed; no further offer was made.",
          );
        exchange = null;
        await collect();
      }
      return result();
    } catch (cause) {
      return result(cause instanceof Error ? cause.message : String(cause));
    } finally {
      observeGold();
    }
  };
}

/** Include confirmed takers in the action log while retaining the request's pickup and spending receipt. */
function formatTakenDrops(result: BarterResult): string {
  const { item, dropsTakenByOthers } = result.barter;
  return dropsTakenByOthers.length === 0 ? "" : `\nTaken by others before pickup: ${dropsTakenByOthers
    .map(({ drop, collector, collectorName }) => `${item} #${drop} by ${collectorName ?? "entity"} #${collector}`)
    .join("; ")}.`;
}

export function createBarterAction(bot: Bot, navigation: NavigationRuntime) {
  return defineAction({
    checkpointSchema: barterCheckpointSchema,
    name: BARTER,
    description: BARTER_DESCRIPTION,
    inputSchema: barterInputSchema,
    resultSchema: barterResultSchema,
    parse: (input: unknown) => barterInputSchema.parse(input),
    execution: { kind: "resumable_task", prepare: (signal) => prepareBotForMovement(bot, navigation, signal) },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
    begin: (request, lifetime) => beginBarter(bot, navigation, request, lifetime),
    formatResult: (result) =>
      `Carried ${result.barter.item} +${result.barter.gained}/${result.barter.requested} (inventory ${result.barter.inventoryBefore} → ${result.barter.inventoryAfter}). Gold spent ${result.barter.goldSpent}; offers ${result.barter.goldOffers}/${result.barter.goldBudget}; piglin #${result.barter.piglinId}.${formatTakenDrops(result)}${result.status === "succeeded" ? "" : `\nObserved stop: ${result.error}`}`,
  });
}
