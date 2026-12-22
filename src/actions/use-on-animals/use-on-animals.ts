/** `use_on_animals`: walk to grown animals of a kind, use the held item on each, and report what the server gave back (drops, swaps, wear). */
import { isDeepStrictEqual } from "node:util";
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { Item } from "prismarine-item";
import { createMovements, nearEntityGoal, type NavigationRuntime } from "../../navigation/index.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { carriedCount } from "../../world/inventory-count.js";
import {
  DROPPED_ITEM_OBSERVATION_EVENTS,
  droppedItemName,
  pickupObservedItem,
  snapshotEntityIds,
} from "../../world/item-pickup.js";
import { isGrownAnimal, nearestGrownAnimal } from "../../world/nearest-grown-animal.js";
import { insideFenceLine } from "../../world/pen-inside.js";
import { isFarmAnimalName } from "../../world/protected-animals.js";
import { sameOwner } from "../../world/plots.js";
import { blockingRegionAt, foreignRegionAt, readProtectedRegions, type ProtectedRegion } from "../../world/protected-regions.js";
import { inventoryCounts } from "../collect-block/collection-facts.js";
import { waitForServerPaced } from "../../world/server-paced.js";
import { defineAction, type ActionContext } from "../action.js";
import { aimAtEntity } from "../barter/barter.js";
import { restAtLeast, restKeyOf, watchHearts } from "../breed-animals/breed-run.js";
import { BREED_LOVE_TICKS } from "../breed-animals/contract.js";
import { foodTestOf, stowAnimalFood } from "../breed-animals/stow-food.js";
import {
  DROP_RADIUS,
  USE_ANSWER_TICKS,
  USE_ON_ANIMALS,
  USE_ON_ANIMALS_DESCRIPTION,
  USE_RANGE,
  USE_REACH,
  describeStacks,
  parseUseOnAnimalsRequest,
  useOnAnimalsAnnotations,
  useOnAnimalsCheckpointSchema,
  useOnAnimalsInputSchema,
  useOnAnimalsOutcomes,
  useOnAnimalsResultSchema,
  type UseOnAnimalsReceipt,
  type UseOnAnimalsRequest,
  type UseOnAnimalsResult,
} from "./contract.js";

/** How many times the item is put back in the hand and the aim redone when something changed them under the call. */
const HOLD_ATTEMPTS = 2;

/** What a call has done so far: the receipt it returns on every exit. */
interface Tally {
  used: number;
  unchanged: number;
  worn: number;
  /** Uses sent whose answer was not seen. */
  unknown: number;
  onGround: number;
  readonly gained: Map<string, number>;
}

/** The call's fixed inputs. */
interface Run {
  readonly bot: Bot;
  readonly navigation: NavigationRuntime;
  readonly request: UseOnAnimalsRequest;
  readonly signal: AbortSignal | undefined;
  readonly tally: Tally;
  /** Where the call started: the range is measured from here. */
  readonly anchor: Entity["position"];
}

/** What came of one animal: used (answered), left alone, or a stop of the whole call. */
type AnimalOutcome =
  | { readonly kind: "used" }
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "stop"; readonly error: string };

/** Why an animal was left alone after it was chosen: the model reads it when no animal could be used on. */
const SKIP_GONE = "it died, moved off or is not grown any more";
const SKIP_AIM = "the aim did not finish";
const SKIP_HAND = "the item kept leaving your hand";

const receiptOf = (run: Run): UseOnAnimalsReceipt => ({
  animal: run.request.animal,
  item: run.request.item,
  used: run.tally.used,
  gained: [...run.tally.gained].map(([item, count]) => ({ item, count })),
  onGround: run.tally.onGround,
  unchanged: run.tally.unchanged,
  worn: run.tally.worn,
  unknown: run.tally.unknown,
});

/** Why this name is no animal kind to use an item on: the registry says `animal` and the category is not hostile (a hoglin is both). */
function animalKindRefusal(bot: Bot, name: string): string | null {
  return isFarmAnimalName(bot, name) ? null : useOnAnimalsOutcomes.notAnAnimal(name);
}

/** Whether `within` lies inside a region of the bot's own: the pen's inside box, which opens the animals of the bot's own regions. */
function withinIsOwnRegion(bot: Bot, within: UseOnAnimalsRequest["within"]): boolean {
  if (within === undefined) return false;
  const holds = (region: ProtectedRegion, corner: { x: number; y: number; z: number }) =>
    corner.x >= region.min.x && corner.x <= region.max.x && corner.y >= region.min.y && corner.y <= region.max.y
    && corner.z >= region.min.z && corner.z <= region.max.z;
  return readProtectedRegions(bot).some((region) =>
    region.dimension === bot.game.dimension && sameOwner(region.owner, bot.username) && holds(region, within.min) && holds(region, within.max));
}

/**
 * Whether this call may use the item on the animal here: inside `within`, outside every other owner's region and the bot's
 * own built boxes (one of its own built boxes only when `within` lies inside one of its own regions).
 */
function allowedHere(run: Run, entity: Entity): boolean {
  const { bot, request } = run;
  const position = entity.position.floored();
  return (request.within === undefined || insideFenceLine(entity.position, request.within))
    && foreignRegionAt(bot, position) === null
    && (withinIsOwnRegion(bot, request.within) || blockingRegionAt(bot, position) === null);
}

/** The grown animals of the kind this call may use the item on, nearest first (in range and allowed here). */
function candidateAnimals(run: Run, tried: ReadonlySet<number>): Entity[] {
  const { bot, request, anchor } = run;
  return Object.values(bot.entities)
    .filter((entity) => entity.name === request.animal && !tried.has(entity.id) && isGrownAnimal(bot, entity))
    .filter((entity) => entity.position.distanceTo(anchor) <= USE_RANGE)
    .filter((entity) => allowedHere(run, entity))
    .sort((a, b) => a.position.distanceTo(anchor) - b.position.distanceTo(anchor));
}

const carriedStack = (bot: Bot, item: string): Item | undefined => bot.inventory.items().find((stack) => stack.name === item);

/** Walk up to the animal when it is not within reach; null when it is there, else the reason it is not. */
async function walkTo(run: Run, id: number): Promise<{ readonly kind: "ready" } | AnimalOutcome> {
  const { bot, navigation, signal } = run;
  const animal = bot.entities[id];
  if (!isGrownAnimal(bot, animal)) return { kind: "skipped", reason: SKIP_GONE };
  if (animal.position.distanceTo(bot.entity.position) <= USE_REACH) return { kind: "ready" };
  const route = await navigation.navigate({ movements: createMovements(bot), goal: nearEntityGoal({ id }, USE_REACH), signal });
  signal?.throwIfAborted();
  const arrived = bot.entities[id];
  if (!isGrownAnimal(bot, arrived)) return { kind: "skipped", reason: SKIP_GONE };
  if (arrived.position.distanceTo(bot.entity.position) <= USE_REACH) return { kind: "ready" };
  const reason = route.status === "stopped" ? route.reason : "still outside interaction reach";
  const where = arrived.position.floored();
  return { kind: "stop", error: useOnAnimalsOutcomes.unreachable(run.request.animal, where, reason, run.tally.used) };
}

/**
 * Hold the item and aim at the animal, then read both again right before the send: the animal may have died, left or
 * grown stale during the aim, and a reflex or the model may have changed the hand. The animal to send to, or why not.
 */
async function holdAndAim(run: Run, id: number): Promise<{ readonly kind: "ready"; readonly animal: Entity } | AnimalOutcome> {
  const { bot, request, signal } = run;
  for (let attempt = 0; attempt < HOLD_ATTEMPTS; attempt += 1) {
    const stack = carriedStack(bot, request.item);
    if (!stack) return { kind: "stop", error: useOnAnimalsOutcomes.itemGone(request.item, run.tally.used, receiptOf(run).gained) };
    if (bot.heldItem?.name !== request.item) await bot.equip(stack, "hand");
    signal?.throwIfAborted();
    const target = bot.entities[id];
    if (!isGrownAnimal(bot, target)) return { kind: "skipped", reason: SKIP_GONE };
    if (!(await aimAtEntity(bot, target.position.offset(0, 1, 0), signal))) return { kind: "skipped", reason: SKIP_AIM };
    const live = bot.entities[id];
    if (!isGrownAnimal(bot, live) || live.position.distanceTo(bot.entity.position) > USE_REACH) return { kind: "skipped", reason: SKIP_GONE };
    if (bot.heldItem?.name === request.item) return { kind: "ready", animal: live };
  }
  return { kind: "skipped", reason: SKIP_HAND };
}

/** What the inventory, the held item and the animal were right before the send. */
interface UseBaseline {
  readonly entityIds: ReadonlySet<number>;
  readonly counts: Readonly<Record<string, number>>;
  readonly heldSlot: number | null;
  readonly heldDamage: number;
  readonly metadata: readonly unknown[];
}

const baselineOf = (bot: Bot, animal: Entity): UseBaseline => ({
  entityIds: snapshotEntityIds(bot),
  counts: inventoryCounts(bot),
  heldSlot: bot.heldItem?.slot ?? null,
  heldDamage: bot.heldItem?.durabilityUsed ?? 0,
  metadata: [...animal.metadata],
});

/** One item entity a use dropped beside the animal, as it was when first read. */
interface UseDrop {
  readonly id: number;
  readonly name: string;
  readonly count: number;
}

/** Record every item entity that appears within the drop radius of the animal after the send; disposing removes the listeners. */
function watchUseDrops(bot: Bot, animal: Entity, baseline: UseBaseline): { readonly drops: Map<number, UseDrop> } & Disposable {
  const drops = new Map<number, UseDrop>();
  const look = () => {
    for (const entity of Object.values(bot.entities)) {
      if (baseline.entityIds.has(entity.id) || drops.has(entity.id) || entity.position.distanceTo(animal.position) > DROP_RADIUS) continue;
      const name = droppedItemName(entity);
      // The stack's metadata can arrive after the entity: not recorded until it is readable.
      if (name !== null) drops.set(entity.id, { id: entity.id, name, count: entity.getDroppedItem()?.count ?? 1 });
    }
  };
  for (const event of DROPPED_ITEM_OBSERVATION_EVENTS) bot.on(event, look);
  return { drops, [Symbol.dispose]: () => { for (const event of DROPPED_ITEM_OBSERVATION_EVENTS) bot.off(event, look); } };
}

/** Pick up the drops of one use that still lie there; what stays on the ground is read afterwards (`onGroundOf`). */
async function collectUseDrops(run: Run, drops: readonly UseDrop[]): Promise<void> {
  const { bot, navigation, signal } = run;
  for (const drop of drops) {
    if (!bot.entities[drop.id]?.isValid) continue;
    const before = carriedCount(bot, drop.name);
    await pickupObservedItem(bot, {
      entityId: drop.id,
      navigate: navigation.navigate,
      movements: createMovements(bot),
      hasArrived: () => carriedCount(bot, drop.name) > before,
      signal,
    });
  }
}

/** The items of these drops still lying there (whole stacks: a part picked up is not told apart). */
const onGroundOf = (bot: Bot, drops: readonly UseDrop[]): number =>
  drops.reduce((left, drop) => left + (bot.entities[drop.id]?.isValid ? drop.count : 0), 0);

/**
 * What a use gave, from the inventory after the pickups: a drop's item is a gain up to the stack sizes seen dropping (what
 * else came into the inventory is not the use's), and when the used item was consumed an item that appeared in its place is
 * a swap (a bucket for a filled one).
 */
function confirmedGains(bot: Bot, run: Run, baseline: UseBaseline, drops: readonly UseDrop[]): { readonly gains: Map<string, number>; readonly swapped: boolean } {
  const after = inventoryCounts(bot);
  const gains = new Map<string, number>();
  const dropped = new Map<string, number>();
  for (const drop of drops) dropped.set(drop.name, (dropped.get(drop.name) ?? 0) + drop.count);
  const delta = (name: string) => (after[name] ?? 0) - (baseline.counts[name] ?? 0);
  for (const [name, seen] of dropped) if (delta(name) > 0) gains.set(name, Math.min(delta(name), seen));
  let consumed = Math.max(0, -delta(run.request.item));
  let swapped = false;
  for (const name of Object.keys(after)) {
    if (consumed === 0) break;
    if (dropped.has(name) || name === run.request.item || delta(name) <= 0) continue;
    const taken = Math.min(delta(name), consumed);
    gains.set(name, taken);
    consumed -= taken;
    swapped = true;
  }
  return { gains, swapped };
}

/** Damage points the used item took in the slot it was held in. */
function wearOf(bot: Bot, item: string, baseline: UseBaseline): number {
  const stack = baseline.heldSlot === null ? null : bot.inventory.slots[baseline.heldSlot];
  return stack?.name === item ? Math.max(0, stack.durabilityUsed - baseline.heldDamage) : 0;
}

/** Add what one answered use did to the tally; whether the used item is still there (in hand or swapped for another item). */
function recordUse(run: Run, animal: Entity, baseline: UseBaseline, drops: readonly UseDrop[]): boolean {
  const { bot, tally } = run;
  const onGround = onGroundOf(bot, drops);
  const { gains, swapped } = confirmedGains(bot, run, baseline, drops);
  for (const [name, count] of gains) tally.gained.set(name, (tally.gained.get(name) ?? 0) + count);
  const worn = wearOf(bot, run.request.item, baseline);
  tally.worn += worn;
  tally.onGround += onGround;
  const metadataChanged = !isDeepStrictEqual(baseline.metadata, [...animal.metadata]);
  const changed = gains.size > 0 || worn > 0 || onGround > 0 || drops.length > 0 || metadataChanged;
  if (!changed) tally.unchanged += 1;
  return swapped || carriedStack(bot, run.request.item) !== undefined;
}

/** Send the use and read the server's answer: world age +40 after the send, bounded by the stall backstop. */
async function sendAndObserve(run: Run, animal: Entity): Promise<AnimalOutcome> {
  const { bot, request, tally, signal } = run;
  const baseline = baselineOf(bot, animal);
  using watch = watchUseDrops(bot, animal, baseline);
  using hearts = watchHearts(bot);
  // Counted before the send: an abort from here on cannot tell whether the packet went out.
  tally.used += 1;
  tally.unknown += 1;
  try {
    await bot.activateEntity(animal);
  } catch (cause) {
    // Mineflayer writes the packet last: a throw that is no abort went out before it, so nothing was sent.
    if (!signal?.aborted) { tally.used -= 1; tally.unknown -= 1; }
    throw cause;
  }
  const end = await waitForServerPaced(bot, USE_ANSWER_TICKS, { signal });
  if (end === "stalled" || end === "wall") return { kind: "stop", error: useOnAnimalsOutcomes.noAnswer(request.item, request.animal, USE_ANSWER_TICKS) };
  tally.unknown -= 1;
  // Hearts mean the animal is in love: it rests as a breed's fed parent does, until its hearts + the love span.
  const heartsAge = hearts.ages.get(animal.id);
  if (heartsAge !== null && heartsAge !== undefined) restAtLeast(bot, restKeyOf(animal), heartsAge + BREED_LOVE_TICKS);
  const drops = [...watch.drops.values()];
  let itemLeft = true;
  try {
    await collectUseDrops(run, drops);
  } finally {
    // The server answered: a cancel or a reflex during the pickup still keeps what the answer and the pickups so far did.
    itemLeft = recordUse(run, animal, baseline, drops);
  }
  return itemLeft ? { kind: "used" } : { kind: "stop", error: useOnAnimalsOutcomes.itemGone(request.item, tally.used, receiptOf(run).gained) };
}

/** One animal: walk up, hold and aim, send, observe. */
async function useOnOneAnimal(run: Run, id: number): Promise<AnimalOutcome> {
  const walked = await walkTo(run, id);
  if (walked.kind !== "ready") return walked;
  const held = await holdAndAim(run, id);
  return held.kind === "ready" ? await sendAndObserve(run, held.animal) : held;
}

/**
 * Whether every asked use was answered: the goal is met, and a stop after it is what came after the goal. The asked count, not
 * the loop's own end (the candidates running out before the count is a succeeded call already).
 */
const goalMet = (run: Run): boolean => run.tally.used - run.tally.unknown >= run.request.count;

/**
 * The result of a call that ended on a stop: succeeded when the goal was met before it (the stop is `afterGoal`), partial when
 * an answered use came before it, failed when none did.
 */
function stoppedResult(run: Run, error: string): UseOnAnimalsResult {
  if (goalMet(run)) return { ...receiptOf(run), status: "succeeded", afterGoal: error };
  const answered = run.tally.used - run.tally.unknown;
  return { ...receiptOf(run), status: answered > 0 ? "partial" : "failed", error };
}

const reasonOf = (signal: AbortSignal | undefined): string =>
  signal?.reason instanceof Error ? signal.reason.message : String(signal?.reason ?? "cancelled");

/** The call: the walks, the uses and their observations, and the receipt on every exit. */
async function useOnAnimalsCall(
  bot: Bot,
  navigation: NavigationRuntime,
  request: UseOnAnimalsRequest,
  context: ActionContext,
): Promise<UseOnAnimalsResult> {
  const tally: Tally = { used: 0, unchanged: 0, worn: 0, unknown: 0, onGround: 0, gained: new Map() };
  const run: Run = { bot, navigation, request, signal: context.signal, tally, anchor: bot.entity.position.clone() };
  context.observeProgress?.(() => ({
    baseline: { carried: carriedCount(bot, request.item) },
    checkpoint: {
      phase: tally.used === 0 ? "approaching" : "using", used: tally.used, requested: request.count, unchanged: tally.unchanged,
      worn: tally.worn, gained: [...tally.gained.values()].reduce((sum, count) => sum + count, 0),
    },
    completion: { kind: "event", observed: false, owes: "Each animal in reach used on and the server's answer to it observed." },
  }));
  const refusal = animalKindRefusal(bot, request.animal)
    ?? (carriedStack(bot, request.item) ? null : useOnAnimalsOutcomes.notCarried(request.item));
  if (refusal !== null) return stoppedResult(run, refusal);
  const tried = new Set<number>();
  let lastSkip: string | null = null;
  try {
    while (tally.used < request.count) {
      context.signal?.throwIfAborted();
      const next = candidateAnimals(run, tried)[0];
      if (next === undefined) break;
      tried.add(next.id);
      const outcome = await useOnOneAnimal(run, next.id);
      if (outcome.kind === "stop") return stoppedResult(run, outcome.error);
      if (outcome.kind === "skipped") lastSkip = outcome.reason;
    }
    if (tally.used === 0) {
      // Animals were near and every one was left alone: say why, never "none near" (nothing was chosen at all in that case only).
      if (lastSkip !== null) return stoppedResult(run, useOnAnimalsOutcomes.allSkipped(request.animal, lastSkip));
      const found = nearestGrownAnimal(bot, request.animal, run.anchor, (entity) => allowedHere(run, entity));
      return stoppedResult(run, useOnAnimalsOutcomes.noneNear(request.animal, request.within !== undefined, found));
    }
    return { ...receiptOf(run), status: "succeeded" };
  } catch (cause) {
    if (context.signal?.aborted) {
      const cancelled = useOnAnimalsOutcomes.cancelled(reasonOf(context.signal), tally.unknown);
      // The goal is read before the cancel: every asked use was answered (only a pickup was cut), so the cancel is `afterGoal`.
      if (goalMet(run)) return { ...receiptOf(run), status: "succeeded", afterGoal: cancelled };
      return { ...receiptOf(run), status: "cancelled", error: cancelled };
    }
    return stoppedResult(run, cause instanceof Error ? cause.message : String(cause));
  }
}

/**
 * Use the carried item on up to `count` grown animals of the kind, nearest first, and report what the game gave back. An
 * abort returns the receipt so far (`cancelled`); the call is not resumable. A food of the kind is put away on every ending,
 * as breed_animals does, and `foodHeld` says whether it could not be.
 */
export async function useOnAnimals(
  bot: Bot,
  navigation: NavigationRuntime,
  request: UseOnAnimalsRequest,
  context: ActionContext,
): Promise<UseOnAnimalsResult> {
  const startSlot = bot.quickBarSlot;
  const result = await useOnAnimalsCall(bot, navigation, request, context);
  if (!foodTestOf(bot, request.animal)(request.item)) return result;
  return { ...result, foodHeld: stowAnimalFood(bot, request.animal, request.item, startSlot) };
}

/** The receipt as the model reads it: the done line, then what is still to do about it. */
export function formatUseOnAnimalsResult(result: UseOnAnimalsResult): string {
  const lines = [result.status === "succeeded" ? "" : result.error];
  if (result.used > 0) lines.push(useOnAnimalsOutcomes.done(result.item, result.animal, result.used, result.gained));
  if (result.unchanged > 0) lines.push(`${result.unchanged} of them gave nothing and were not tried again`);
  if (result.onGround > 0) lines.push(`${result.onGround} dropped items are still on the ground: pick_up_items takes them`);
  if (result.unknown > 0) lines.push("the answer to the last use was not seen: look at your inventory and the ground");
  if (result.gained.length > 0 && result.status !== "succeeded") lines.push(`gained ${describeStacks(result.gained)}`);
  return lines.filter((line) => line !== "").join("\n");
}

export function createUseOnAnimalsAction(bot: Bot, navigation: NavigationRuntime) {
  return defineAction({
    checkpointSchema: useOnAnimalsCheckpointSchema,
    name: USE_ON_ANIMALS,
    description: USE_ON_ANIMALS_DESCRIPTION,
    inputSchema: useOnAnimalsInputSchema,
    resultSchema: useOnAnimalsResultSchema,
    parse: parseUseOnAnimalsRequest,
    execution: { kind: "task", prepare: (signal) => prepareBotForMovement(bot, navigation, signal) },
    annotations: useOnAnimalsAnnotations,
    formatResult: formatUseOnAnimalsResult,
    execute: (request, context) => useOnAnimals(bot, navigation, request, context),
  });
}
