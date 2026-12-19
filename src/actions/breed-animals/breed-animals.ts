/** `breed_animals`: feed two grown animals of a kind the food the game says they eat, and watch for the young (spec `2026-12-14-animal-breeding` D1). */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { createMovements, nearEntityGoal, type NavigationRuntime } from "../../navigation/index.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { carriedFood, isFoodOf, tagsOfItemFor } from "../../world/animal-food.js";
import { carriedCount } from "../../world/inventory-count.js";
import { snapshotEntityIds } from "../../world/item-pickup.js";
import { observeMobAge } from "../../world/mob-age.js";
import { nearestGrownAnimal, type NearestGrownAnimal } from "../../world/nearest-grown-animal.js";
import { waitForServerPaced } from "../../world/server-paced.js";
import { defineAction, type ActionContext } from "../action.js";
import { aimAtEntity } from "../barter/barter.js";
import { BREED_RANGE, BREED_REST_TICKS, PAIR_RANGE, insideBox, pickPair, type BreedCandidate } from "./breed-pair.js";
import {
  BREED_ANIMALS,
  BREED_ANIMALS_DESCRIPTION,
  BREED_ANSWER_TICKS,
  BREED_LOVE_TICKS,
  BREED_REACH,
  BREED_WALK_GOAL,
  FOOD_STILL_HELD,
  breedAnimalsAnnotations,
  breedAnimalsCheckpointSchema,
  breedAnimalsInputSchema,
  breedAnimalsOutcomes,
  breedAnimalsResultSchema,
  parseBreedAnimalsRequest,
  type BreedAnimalsReceipt,
  type BreedAnimalsRequest,
  type BreedAnimalsResult,
  type BreedPosition,
  type BreedWithin,
} from "./contract.js";

/** Entity status of the hearts the server sends a fed animal. */
const HEARTS_STATUS = 18;
/** How many times the food is put back in the hand and the aim redone when something changed them under the call. */
const HOLD_ATTEMPTS = 2;
/** Slots on the hotbar (`bot.inventory.hotbarStart` is the first). */
const HOTBAR_SIZE = 9;

/** Per bot: the world tick each fed parent rests until, by `restKeyOf`. Lost on restart; kept across a death. */
const restMaps = new WeakMap<Bot, Map<string, number>>();

/** The parents this bot has bred and the world tick each rests until (the rest map the pair pick and `view_status` read). */
export function breedRestOf(bot: Bot): ReadonlyMap<string, number> {
  return restMapOf(bot);
}

function restMapOf(bot: Bot): Map<string, number> {
  let rest = restMaps.get(bot);
  if (rest === undefined) restMaps.set(bot, (rest = new Map()));
  return rest;
}

/** The rest map's key of an animal: its uuid (an entity id when the server sent none: ids are unique for a session). */
const restKeyOf = (entity: Entity): string => entity.uuid ?? `entity:${entity.id}`;

const positionOf = (entity: Entity): BreedPosition => ({ x: entity.position.x, y: entity.position.y, z: entity.position.z });

const distanceBetween = (a: BreedPosition, b: BreedPosition): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** What a call has done so far: the receipt it returns on every exit. */
interface Tally {
  fed: number;
  foodUnconfirmed: number;
  parents: BreedPosition[];
  /** The fed parents' entity ids and rest-map keys, in feed order. */
  fedAnimals: { readonly id: number; readonly key: string }[];
  /** World age of the first parent's hearts: the second feed and the young wait count 600 ticks from it. */
  firstHeartsAge: number | null;
  young: { readonly entityId: number; readonly position: BreedPosition } | null;
  adultsNear: number;
  youngNear: number;
}

/** The hearts the server sent since each id was fed, with the world age they came at. */
interface HeartsWatch extends Disposable {
  readonly ages: Map<number, number | null>;
}

/** The call's fixed inputs. */
interface Run {
  readonly bot: Bot;
  readonly navigation: NavigationRuntime;
  readonly request: BreedAnimalsRequest;
  readonly signal: AbortSignal | undefined;
  readonly tally: Tally;
  readonly hearts: HeartsWatch;
  readonly food: string;
  /** The entities loaded when the first feed is sent (filled then): a young among them is never this pair's. */
  readonly baseline: Set<number>;
  /** The pair picked, read again before each feed when the call has `within`. */
  readonly pair: readonly [BreedCandidate, BreedCandidate];
  /** The dimension the call started in: a `within` box is read in it only. */
  readonly dimension: string;
  /** The hotbar slot selected when the call started: the hand goes back to it when it holds no food. */
  readonly startSlot: number;
}

/** The end of a call that stops before the young: the error, whatever the receipt holds. */
interface Stop {
  readonly error: string;
}

const reasonOf = (signal: AbortSignal | undefined): string =>
  signal?.reason instanceof Error ? signal.reason.message : String(signal?.reason ?? "cancelled");

function newTally(): Tally {
  return { fed: 0, foodUnconfirmed: 0, parents: [], fedAnimals: [], firstHeartsAge: null, young: null, adultsNear: 0, youngNear: 0 };
}

function receiptOf(bot: Bot, request: BreedAnimalsRequest, food: string | null, tally: Tally, foodHeld?: boolean): BreedAnimalsReceipt {
  return {
    animal: request.animal,
    food,
    fed: tally.fed,
    foodUnconfirmed: tally.foodUnconfirmed,
    young: tally.young,
    parents: tally.parents,
    dimension: bot.game.dimension,
    adultsNear: tally.adultsNear,
    youngNear: tally.youngNear,
    ...(foodHeld !== undefined && { foodHeld }),
  };
}

/** The nearest grown animal of the kind this call may use (inside `within` when it has one), at any distance, for a refusal's clause. */
function nearestUsableGrown(bot: Bot, animal: string, within: BreedWithin | undefined): NearestGrownAnimal {
  return nearestGrownAnimal(bot, animal, bot.entity.position, Infinity, (entity) => within === undefined || insideBox(entity.position, within));
}

/** The loaded animals of the kind as the pair pick reads them. */
function candidatesOf(bot: Bot, animal: string): BreedCandidate[] {
  return Object.values(bot.entities)
    .filter((entity) => entity.name === animal && entity.isValid)
    .map((entity) => ({
      id: entity.id,
      uuid: restKeyOf(entity),
      age: observeMobAge(bot, entity),
      distance: entity.position.distanceTo(bot.entity.position),
      position: positionOf(entity),
    }));
}

/** The food to feed, or why there is none: the kind's tag items (or the named item) carried at least twice over. */
function chooseFood(bot: Bot, request: BreedAnimalsRequest): { readonly food: string } | { readonly food: string | null; readonly error: string } {
  const registryItems = Object.keys(bot.registry.itemsByName);
  const tagsOfItem = tagsOfItemFor(bot);
  const stacks = bot.inventory.items().map(({ name, count }) => ({ name, count }));
  const carried = carriedFood(request.animal, stacks, registryItems, tagsOfItem, request.food);
  if (carried.kind === "no_tag") return { food: null, error: breedAnimalsOutcomes.noFoodTag(request.animal) };
  if (carried.kind === "none_carried") return { food: null, error: breedAnimalsOutcomes.noFood(request.animal, carried.foods) };
  if (carried.count >= 2) return { food: carried.item };
  // One item carried: the refusal names every food of the kind, not the one item.
  const foods = carriedFood(request.animal, [], registryItems, tagsOfItem, request.food);
  return { food: carried.item, error: breedAnimalsOutcomes.noFood(request.animal, foods.kind === "none_carried" ? foods.foods : [carried.item]) };
}

/** Record the world age of each heart status the server sends; disposing removes the listener. */
function watchHearts(bot: Bot): HeartsWatch {
  const ages = new Map<number, number | null>();
  const onStatus = (packet: { entityId: number; entityStatus: number }) => {
    if (packet.entityStatus === HEARTS_STATUS && !ages.has(packet.entityId)) ages.set(packet.entityId, bot.time?.age ?? null);
  };
  bot._client.on("entity_status", onStatus);
  return { ages, [Symbol.dispose]: () => void bot._client.off("entity_status", onStatus) };
}

/** The loaded, valid, grown animal of that id, wherever it stands; null otherwise. */
function grownAnimal(bot: Bot, id: number): Entity | null {
  const animal = bot.entities[id];
  return animal?.isValid && observeMobAge(bot, animal) === "adult" ? animal : null;
}

/** The animal when it is still the loaded, valid, grown one it was picked as, and inside `within` when the call has one; null otherwise. */
function liveGrown(run: Run, id: number): Entity | null {
  const animal = grownAnimal(run.bot, id);
  return animal !== null && (run.request.within === undefined || insideBox(animal.position, run.request.within)) ? animal : null;
}

/** Why `liveGrown` found no animal: it left the box, or it is gone, moved off or not grown any more. */
function goneReason(run: Run, id: number): string {
  const animal = grownAnimal(run.bot, id);
  return animal !== null && run.request.within !== undefined && !insideBox(animal.position, run.request.within)
    ? breedAnimalsOutcomes.outsideBox
    : "it moved off or is not grown any more";
}

/** With `within`, before each feed: the bot is still in the call's dimension and both of the pair are alive, grown and inside the box. The stop, or null. */
function recheckPair(run: Run, last: BreedPosition): Stop | null {
  const { bot, request, tally, pair } = run;
  if (request.within === undefined) return null;
  if (bot.game.dimension !== run.dimension) return { error: breedAnimalsOutcomes.unreachable(request.animal, last, breedAnimalsOutcomes.otherDimension, tally.fed) };
  for (const candidate of pair) {
    if (liveGrown(run, candidate.id) !== null) continue;
    const where = bot.entities[candidate.id]?.isValid ? positionOf(bot.entities[candidate.id]!) : candidate.position;
    return { error: breedAnimalsOutcomes.unreachable(request.animal, where, goneReason(run, candidate.id), tally.fed) };
  }
  return null;
}

/**
 * Take the food out of the hand when the call had `within`, so the herd does not follow the bot out of the pen: the slot the bot had selected
 * when the call began if it holds no food, else the first empty hotbar slot, else the first hotbar slot with an item that is not food. A hand that
 * holds something that is not food (a reflex's own item) is left alone. Returns true when no hotbar slot could take it: the food is still held.
 */
function stowFood(run: Run): boolean {
  const { bot, request, food, startSlot } = run;
  const itemNames = Object.keys(bot.registry.itemsByName);
  const tagsOfItem = tagsOfItemFor(bot);
  const isFood = (name: string) => name === food || isFoodOf(request.animal, name, itemNames, tagsOfItem);
  if (bot.heldItem === null || !isFood(bot.heldItem.name)) return false;
  const itemIn = (slot: number) => bot.inventory.slots[bot.inventory.hotbarStart + slot] ?? null;
  const takesFood = (slot: number) => itemIn(slot) === null || !isFood(itemIn(slot)!.name);
  const hotbar = Array.from({ length: HOTBAR_SIZE }, (_, slot) => slot);
  const target = [startSlot].find(takesFood) ?? hotbar.find((slot) => itemIn(slot) === null) ?? hotbar.find(takesFood);
  if (target === undefined) return true;
  try {
    bot.setQuickBarSlot(target);
  } catch {
    return true;
  }
  return false;
}

const withinReach = (bot: Bot, animal: Entity): boolean => animal.position.distanceTo(bot.entity.position) <= BREED_REACH;

/** Whether the first parent's love is over at this world age (false when an age is unknown: the server's own answer decides). */
function loveEnded(run: Run): boolean {
  const age = run.bot.time?.age ?? null;
  return run.tally.firstHeartsAge !== null && age !== null && age > run.tally.firstHeartsAge + BREED_LOVE_TICKS;
}

/** Walk up to the animal unless it is within reach; null when it is there, else the stop. */
async function walkToReach(run: Run, id: number, last: BreedPosition): Promise<Stop | null> {
  const { bot, navigation, signal, request, tally } = run;
  const here = liveGrown(run, id);
  if (here !== null && withinReach(bot, here)) return null;
  const route = here === null
    ? null
    : await navigation.navigate({ movements: createMovements(bot), goal: nearEntityGoal({ id }, BREED_WALK_GOAL), signal });
  signal?.throwIfAborted();
  const arrived = liveGrown(run, id);
  if (arrived === null) return { error: breedAnimalsOutcomes.unreachable(request.animal, last, goneReason(run, id), tally.fed) };
  if (withinReach(bot, arrived)) return null;
  const reason = route?.status === "stopped" ? route.reason : "out of reach";
  return { error: breedAnimalsOutcomes.unreachable(request.animal, positionOf(arrived), reason, tally.fed) };
}

/** Hold the food and aim at the animal, then read both again right before the send; the animal to send to, or the stop. */
async function holdAndAim(run: Run, id: number, last: BreedPosition): Promise<Entity | Stop> {
  const { bot, signal, request, tally, food } = run;
  const gone = (reason: string): Stop => ({ error: breedAnimalsOutcomes.unreachable(request.animal, last, reason, tally.fed) });
  for (let attempt = 0; attempt < HOLD_ATTEMPTS; attempt += 1) {
    const stack = bot.inventory.items().find((item) => item.name === food);
    if (stack === undefined) return { error: breedAnimalsOutcomes.foodGone(request.animal, food, tally.fed) };
    if (bot.heldItem?.name !== food) await bot.equip(stack, "hand");
    signal?.throwIfAborted();
    const target = liveGrown(run, id);
    if (target === null) return gone(goneReason(run, id));
    if (!(await aimAtEntity(bot, target.position.offset(0, 1, 0), signal))) return gone("the aim did not finish");
    const live = liveGrown(run, id);
    if (live === null) return gone(goneReason(run, id));
    if (!withinReach(bot, live)) return gone("out of reach after the aim");
    if (bot.heldItem?.name === food) return live;
  }
  return gone("the food kept leaving your hand");
}

/** The server's answer to one feed: hearts, and one food less. Neither is a refusal; one without the other is a feed whose use is unconfirmed. */
async function sendAndObserve(run: Run, animal: Entity): Promise<Stop | null> {
  const { bot, signal, request, tally, hearts, food } = run;
  const before = carriedCount(bot, food);
  const where = positionOf(animal);
  hearts.ages.delete(animal.id);
  if (tally.fed === 0) for (const id of snapshotEntityIds(bot)) run.baseline.add(id);
  // Counted before the send: an abort from here on cannot tell whether the packet went out.
  tally.fed += 1;
  tally.parents.push(where);
  tally.fedAnimals.push({ id: animal.id, key: restKeyOf(animal) });
  try {
    await bot.activateEntity(animal);
  } catch (cause) {
    // Mineflayer writes the packet last: a throw that is no abort went out before it, so nothing was sent.
    if (!signal?.aborted) unsend(tally);
    throw cause;
  }
  const spent = () => carriedCount(bot, food) < before;
  const end = await waitForServerPaced(bot, BREED_ANSWER_TICKS, { signal, until: () => hearts.ages.has(animal.id) && spent() });
  const heart = hearts.ages.has(animal.id);
  if (!heart && !spent()) {
    unsend(tally);
    // Only a server that ran the 40 ticks has refused; a stopped one has said nothing.
    return { error: end === "ticks" ? breedAnimalsOutcomes.notAccepted(request.animal, food, where, tally.fed) : breedAnimalsOutcomes.noAnswer(request.animal, food, tally.fed) };
  }
  if (!(heart && spent())) tally.foodUnconfirmed += 1;
  if (tally.fed === 1) tally.firstHeartsAge = hearts.ages.get(animal.id) ?? bot.time?.age ?? null;
  return null;
}

/** One animal: check the food and the love, walk up, hold and aim, send, observe. The stop, or null when it was fed. */
async function feedOne(run: Run, id: number, last: BreedPosition): Promise<Stop | null> {
  const { bot, request, tally, signal, food } = run;
  if (carriedCount(bot, food) < 1) return { error: breedAnimalsOutcomes.foodGone(request.animal, food, tally.fed) };
  const changed = recheckPair(run, last);
  if (changed !== null) return changed;
  const walked = await walkToReach(run, id, last);
  if (walked !== null) return walked;
  const held = await holdAndAim(run, id, last);
  if ("error" in held) return held;
  // The walk and the aim took game time: the love may have ended in them, and the food is spent only by a send.
  if (loveEnded(run)) return { error: breedAnimalsOutcomes.loveEnded(request.animal) };
  const changedInAim = recheckPair(run, last);
  if (changedInAim !== null) return changedInAim;
  signal?.throwIfAborted();
  return await sendAndObserve(run, held);
}

/** A young of the kind that was not loaded before the first send, flagged baby, within the pair range of a parent. */
function findYoung(run: Run): Entity | null {
  const { bot, request, tally, baseline } = run;
  // A parent that walked on is read where it stands now; one that left is read where it was fed.
  const parents = tally.fedAnimals.map(({ id }, index) => (bot.entities[id]?.isValid ? positionOf(bot.entities[id]) : tally.parents[index]!));
  return Object.values(bot.entities).find((entity) =>
    entity.name === request.animal && entity.isValid && !baseline.has(entity.id) && observeMobAge(bot, entity) === "baby"
    && parents.some((parent) => distanceBetween(parent, entity.position) <= PAIR_RANGE)) ?? null;
}

/** Take back the feed counted before a send that did not happen or was refused. */
function unsend(tally: Tally): void {
  tally.fed -= 1;
  tally.parents.pop();
  tally.fedAnimals.pop();
}

/** Grown and young animals of the kind within 16 blocks of a point (inside `within` when the call has one), as they stand now. */
function countNear(bot: Bot, animal: string, at: BreedPosition, within?: BreedWithin): { readonly adults: number; readonly young: number } {
  const near = Object.values(bot.entities).filter((entity) =>
    entity.name === animal && entity.isValid && distanceBetween(at, entity.position) <= BREED_RANGE
    && (within === undefined || insideBox(entity.position, within)));
  return {
    adults: near.filter((entity) => observeMobAge(bot, entity) === "adult").length,
    young: near.filter((entity) => observeMobAge(bot, entity) === "baby").length,
  };
}

/** A young was seen: keep it in the receipt, count the herd around the first parent, and keep both parents resting. */
function recordYoung(run: Run, young: Entity): void {
  const { bot, request, tally } = run;
  tally.young = { entityId: young.id, position: positionOf(young) };
  const near = countNear(bot, request.animal, tally.parents[0]!, request.within);
  tally.adultsNear = near.adults;
  tally.youngNear = near.young;
  const age = bot.time?.age ?? null;
  if (age === null) return;
  const rest = restMapOf(bot);
  for (const { key } of tally.fedAnimals) rest.set(key, age + BREED_REST_TICKS);
}

/** Wait for the young until the first parent's love span is over (world age, first hearts + 600), the server's age packets bounding it. */
async function waitForYoung(run: Run): Promise<Entity | null> {
  const { bot, signal, tally } = run;
  const age = bot.time?.age ?? null;
  const left = tally.firstHeartsAge === null || age === null ? BREED_LOVE_TICKS : Math.max(0, tally.firstHeartsAge + BREED_LOVE_TICKS - age);
  await waitForServerPaced(bot, left, { signal, until: () => findYoung(run) !== null });
  return findYoung(run);
}

/** The two feeds and the wait for the young: the stop, or null when a young was seen. */
async function feedPairAndWatch(run: Run, pair: readonly [BreedCandidate, BreedCandidate]): Promise<Stop | null> {
  for (const candidate of pair) {
    const stopped = await feedOne(run, candidate.id, candidate.position);
    if (stopped !== null) return stopped;
  }
  const young = await waitForYoung(run);
  if (young === null) return { error: breedAnimalsOutcomes.noYoungSeen(run.request.animal) };
  recordYoung(run, young);
  return null;
}

/** How a call ended, before its hand is put right: done, or stopped with the text the model reads. */
type Ending = { readonly status: "succeeded" } | { readonly status: "failed" | "cancelled"; readonly error: string };

/** The feeds and the wait for the young as one ending; never throws (a cancel is an ending, not an error). */
async function runPair(run: Run): Promise<Ending> {
  const { signal, tally } = run;
  try {
    const stopped = await feedPairAndWatch(run, run.pair);
    return stopped === null ? { status: "succeeded" } : { status: "failed", error: stopped.error };
  } catch (cause) {
    if (signal?.aborted) return { status: "cancelled", error: `${reasonOf(signal)}${tally.fed > 0 ? `; fed ${tally.fed}` : ""}` };
    return { status: "failed", error: cause instanceof Error ? cause.message : String(cause) };
  }
}

/**
 * Feed the two nearest grown animals of the kind that stand together and have not just bred, and report the young seen near
 * them. A cancel or a reflex ends the call with the receipt so far (`cancelled`); the call is not resumable. With `within` the
 * pair and the counts are the box's, and on every exit the food leaves the hand (`stowFood`).
 */
export async function breedAnimals(
  bot: Bot,
  navigation: NavigationRuntime,
  request: BreedAnimalsRequest,
  context: ActionContext,
): Promise<BreedAnimalsResult> {
  const tally = newTally();
  const chosen = chooseFood(bot, request);
  if ("error" in chosen) return { ...receiptOf(bot, request, chosen.food, tally), status: "failed", error: chosen.error };
  const carriedAtStart = carriedCount(bot, chosen.food);
  context.observeProgress?.(() => ({
    baseline: { carried: carriedAtStart },
    checkpoint: { phase: tally.fed === 0 ? "approaching" : "feeding", fed: tally.fed, carried: carriedCount(bot, chosen.food) },
    completion: { kind: "event", observed: tally.young !== null, owes: "Two grown animals fed and the young seen near them." },
  }));
  const now = bot.time?.age ?? 0;
  const picked = pickPair(candidatesOf(bot, request.animal), restMapOf(bot), now, request.within);
  tally.adultsNear = picked.adults;
  tally.youngNear = picked.young;
  if (picked.pair === null) {
    const nearest = picked.adults === 0 ? nearestUsableGrown(bot, request.animal, request.within) : undefined;
    return { ...receiptOf(bot, request, chosen.food, tally), status: "failed", error: breedAnimalsOutcomes.noPair(request.animal, picked.adults, picked.young, request.within, nearest) };
  }
  using hearts = watchHearts(bot);
  const run: Run = {
    bot, navigation, request, signal: context.signal, tally, hearts, food: chosen.food, baseline: new Set(),
    pair: picked.pair, dimension: bot.game.dimension, startSlot: bot.quickBarSlot,
  };
  const ending = await runPair(run);
  // The one place the hand is put right, whatever the ending was: a cancel or a reflex takeover ends the call here as an abort (a death is not tested: **(unverified)** that it reaches here as one).
  const foodHeld = request.within === undefined ? undefined : stowFood(run);
  const receipt = receiptOf(bot, request, chosen.food, tally, foodHeld);
  if (ending.status === "succeeded") return { ...receipt, status: "succeeded" };
  const error = `${ending.error}${foodHeld === true ? FOOD_STILL_HELD : ""}`;
  return ending.status === "cancelled" ? { ...receipt, status: "cancelled", error } : { ...receipt, status: "failed", error };
}

/** The result as the model reads it: the done line, or the failure's text. */
export function formatBreedAnimalsResult(result: BreedAnimalsResult): string {
  if (result.status !== "succeeded") return result.error;
  // Only a young seen ends a call as succeeded, and it fed with a food.
  if (result.young === null || result.food === null) throw new Error("A succeeded breed_animals result carries its food and its young.");
  return breedAnimalsOutcomes.done(result.animal, result.food, result.young.position, result.foodUnconfirmed, result.foodHeld === true);
}

export function createBreedAnimalsAction(bot: Bot, navigation: NavigationRuntime) {
  return defineAction({
    checkpointSchema: breedAnimalsCheckpointSchema,
    name: BREED_ANIMALS,
    description: BREED_ANIMALS_DESCRIPTION,
    inputSchema: breedAnimalsInputSchema,
    resultSchema: breedAnimalsResultSchema,
    parse: (input: unknown) => parseBreedAnimalsRequest(bot, input),
    execution: { kind: "task", prepare: (signal) => prepareBotForMovement(bot, navigation, signal) },
    annotations: breedAnimalsAnnotations,
    formatResult: formatBreedAnimalsResult,
    execute: (request, context) => breedAnimals(bot, navigation, request, context),
  });
}
