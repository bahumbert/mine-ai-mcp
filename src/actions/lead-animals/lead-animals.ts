/**
 * `lead_animals`: farm animals of one kind led to a cell by the food held in the main hand, in legs with a wait for the followers after each
 * (plan 2026-12-14-animal-farm-capture task b4; facts `animal-farm.md` "Tempt and follow"). The bot's client walks at its own pace whatever the server
 * rate, so at 10 tps a follower falls farther behind per server tick: a walk in one go past about 8 blocks leaves it near the 10-block edge and it stops.
 * The legs and their waits keep it under half of that. A follower counts as following when it is near, or came nearer over the last wait; a leg's route
 * longer than twice its straight way is refused through the navigation's route admission.
 */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { createMovements, nearGoal, type NavigationRuntime, type PlannedStep, type RouteAdmission } from "../../navigation/index.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { carriedFood, tagsOfItemFor } from "../../world/animal-food.js";
import { isProtectedAnimal } from "../../world/protected-animals.js";
import { waitForServerPaced, type ServerPacedEnd } from "../../world/server-paced.js";
import { defineAction, type ActionContext } from "../action.js";
import {
  LEAD_ANIMALS,
  LEAD_ANIMALS_DESCRIPTION,
  cellOf,
  leadAnimalsAnnotations,
  leadAnimalsCheckpointSchema,
  leadAnimalsInputSchema,
  leadAnimalsOutcomes,
  leadAnimalsResultSchema,
  parseLeadAnimalsRequest,
  type LeadAnimalsReceipt,
  type LeadAnimalsRequest,
  type LeadAnimalsResult,
  type LeadCell,
} from "./contract.js";
import { FOLLOW_NEAR, FOLLOW_PROGRESS, FOLLOW_STALLS, FOLLOW_WAIT, LEAD_DETOUR_FACTOR, LEAD_GOAL_RANGE, LEAD_LEG, TEMPT_RANGE } from "./lead-constants.js";
// A cycle with `lead-pen.ts` (it uses `runLead` and the waits of this file); each side uses the other only when a call runs, never while the modules load.
import { leadIntoPen } from "./lead-pen.js";

/** How the navigation words a route its caller's admission refused: `route_refused: <the admission's text>` (`navigate.ts` `describeFailure`, `navigate.test.ts:359`). */
const ROUTE_REFUSED_PREFIX = "route_refused: ";

/** Legs past the count the walk's length needs (a leg that ends short of its point still counts, up to this much slack). */
const EXTRA_LEGS = 2;

const reasonOf = (signal: AbortSignal | undefined): string =>
  signal?.reason instanceof Error ? signal.reason.message : String(signal?.reason ?? "cancelled");

/** The straight distance from the bot's feet to an animal's. */
const gapTo = (bot: Bot, animal: Entity): number =>
  Math.hypot(animal.position.x - bot.entity.position.x, animal.position.y - bot.entity.position.y, animal.position.z - bot.entity.position.z);

/** The animal as the bot's entity list holds it now: loaded and valid, else null. */
export const liveAnimal = (bot: Bot, id: number): Entity | null => {
  const animal = bot.entities[id];
  return animal?.isValid ? animal : null;
};

/** What the wait for the followers saw: whether every one was near, the world ticks it took (0 when the age is unknown), and how it ended. */
export interface FollowerWait {
  readonly near: boolean;
  readonly ticks: number;
  readonly end: "near" | ServerPacedEnd;
}

/**
 * Wait until every follower is within `FOLLOW_NEAR` of the bot or `FOLLOW_WAIT` world ticks pass (the server-paced budget: when the followers are not near it ends
 * at the first age packet at or past the packet age it started from + `FOLLOW_WAIT` + 20, never before `FOLLOW_WAIT` ticks). A follower that is gone does not hold the wait (the caller drops it). The wait ends on
 * the stall backstop when the server's clock stops (`end` "stalled" or "wall"); an abort rejects with its reason.
 */
export async function waitForFollowers(bot: Bot, followers: readonly Entity[], signal: AbortSignal | undefined): Promise<FollowerWait> {
  const startAge = bot.time?.age ?? null;
  const allNear = () => followers.every((follower) => {
    const live = liveAnimal(bot, follower.id);
    return live === null || gapTo(bot, live) <= FOLLOW_NEAR;
  });
  const end = await waitForServerPaced(bot, FOLLOW_WAIT, { signal, until: allNear });
  const age = bot.time?.age ?? null;
  return { near: end === "until", ticks: startAge === null || age === null ? 0 : age - startAge, end: end === "until" ? "near" : end };
}

/** Whether a follower counts as following after a wait: it is near, or came nearer by `FOLLOW_PROGRESS` while the bot stood. */
export function followsAfterWait(gapBefore: number, gapAfter: number): boolean {
  return gapAfter <= FOLLOW_NEAR || gapBefore - gapAfter >= FOLLOW_PROGRESS;
}

/** The cell the next leg walks to: the point `LEAD_LEG` blocks along the straight way to `to`, or `to` itself when it is within that (`last`). */
export function legTarget(from: Vec3, to: LeadCell): { readonly cell: LeadCell; readonly last: boolean } {
  const centre = new Vec3(to.x + 0.5, to.y, to.z + 0.5);
  const remaining = centre.minus(from);
  const distance = remaining.norm();
  if (distance <= LEAD_LEG) return { cell: { x: to.x, y: to.y, z: to.z }, last: true };
  const point = from.plus(remaining.scaled(LEAD_LEG / distance));
  return { cell: { x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) }, last: false };
}

/** The length of a planned route, step by step. */
const routeLength = (steps: readonly PlannedStep[]): number => steps.reduce((sum, { from, to }) => sum + Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z), 0);

/** The route admission of one leg: a route longer than `LEAD_DETOUR_FACTOR` times its straight way is refused with the text the model reads. */
function detourAdmission(goal: LeadCell): RouteAdmission {
  return {
    check({ start, steps }) {
      const straight = Math.hypot(goal.x - start.x, goal.y - start.y, goal.z - start.z);
      const blocks = routeLength(steps);
      return blocks > LEAD_DETOUR_FACTOR * straight ? leadAnimalsOutcomes.detour(goal, blocks) : null;
    },
  };
}

/** One follower the call counts. `stalls` is the waits in a row it closed less than `FOLLOW_PROGRESS` in. */
export interface Follower {
  readonly id: number;
  stalls: number;
  lost: boolean;
}

/** What a call into a pen reads off the world for its receipt: the followers inside the box now, and the gates (true: any open, false: all shut, null: one unknown). */
export interface PenReading {
  inside(): number;
  gateOpen(): boolean | null;
  /** Whether the animals' food is in the main hand now (they follow while it is). */
  foodHeld(): boolean;
}

/** What the call has done so far: the receipt it returns on every exit. `pen` is set by a call into a pen, once it has one to read. */
export interface Tally {
  readonly followers: Follower[];
  leg: number;
  phase: string;
  done: boolean;
  pen: PenReading | null;
  /** True from the moment the bot starts shutting the gates from the lane cell until the gate for the way out is open: with every gate read shut, it stands inside its pen. */
  insideShut: boolean;
}

/** What a stop or a cancel of a call into a pen says of the gates, or null: open (shut each once outside), or shut with the bot still inside (walking out opens a gate). */
export function penStateText(tally: Tally): string | null {
  const gates = tally.pen?.gateOpen() ?? null;
  if (gates === true) return tally.pen?.foodHeld() === true ? leadAnimalsOutcomes.gatesOpenFoodHeld : leadAnimalsOutcomes.gatesOpen;
  if (gates !== false || !tally.insideShut) return null;
  return tally.pen?.foodHeld() === true ? leadAnimalsOutcomes.insideShutFoodHeld : leadAnimalsOutcomes.insideShut;
}

/** The error of a stop or a cancel inside a pen, with what the gates read added when it says something. */
export function withPenState(tally: Tally, error: string): string {
  const state = penStateText(tally);
  return state === null ? error : `${error}; ${state}`;
}

export const followedOf = (tally: Tally): number => tally.followers.filter((follower) => !follower.lost).length;
export const lostOf = (tally: Tally): number => tally.followers.filter((follower) => follower.lost).length;
export const whereOf = (bot: Bot): LeadCell => cellOf(bot.entity.position);

function receiptOf(bot: Bot, request: LeadAnimalsRequest, food: string | null, tally: Tally): LeadAnimalsReceipt {
  const { x, y, z } = bot.entity.position;
  return { animal: request.animal, food, followed: followedOf(tally), inside: tally.pen?.inside() ?? 0, lost: lostOf(tally), gateOpen: tally.pen?.gateOpen() ?? null, at: { x, y, z } };
}

/** The loaded followers of the kind near the bot, the nearest of any not protected (its distance and cell; null when none is loaded), and how many protected ones are in range. */
function censusOf(bot: Bot, animal: string): { readonly near: readonly Entity[]; readonly nearest: { readonly distance: number; readonly at: LeadCell } | null; readonly protectedCount: number } {
  const near: Entity[] = [];
  let nearest: { distance: number; at: LeadCell } | null = null;
  let protectedCount = 0;
  for (const entity of Object.values(bot.entities)) {
    if (entity === bot.entity || entity.name !== animal || !entity.isValid) continue;
    const gap = gapTo(bot, entity);
    if (isProtectedAnimal(bot, entity)) {
      if (gap <= TEMPT_RANGE) protectedCount += 1;
      continue;
    }
    if (nearest === null || gap < nearest.distance) nearest = { distance: gap, at: cellOf(entity.position) };
    if (gap <= TEMPT_RANGE) near.push(entity);
  }
  return { near, nearest, protectedCount };
}

/** The food to hold, or the refusal: the first carried item of the kind's food tag, or the named one. */
function chooseFood(bot: Bot, request: LeadAnimalsRequest): { readonly food: string } | { readonly error: string } {
  const registryItems = Object.keys(bot.registry.itemsByName);
  const tagsOfItem = tagsOfItemFor(bot);
  const stacks = bot.inventory.items().map(({ name, count }) => ({ name, count }));
  const carried = carriedFood(request.animal, stacks, registryItems, tagsOfItem, request.food);
  if (carried.kind === "no_tag") return { error: leadAnimalsOutcomes.noFood(request.animal, []) };
  if (carried.kind === "none_carried") return { error: leadAnimalsOutcomes.noFood(request.animal, carried.foods) };
  return { food: carried.item };
}

/** The call's fixed inputs. */
export interface Run {
  readonly bot: Bot;
  readonly navigation: NavigationRuntime;
  readonly request: LeadAnimalsRequest;
  readonly signal: AbortSignal | undefined;
  readonly tally: Tally;
  readonly food: string;
}

/** The end of a call that stops before the point: the error, whatever the receipt holds. */
export interface Stop {
  readonly error: string;
}

/** Hold the food: put it in the main hand when it is carried and not held. The stop when none is carried any more. */
export async function holdFood(run: Run): Promise<Stop | null> {
  const { bot, signal, food, tally } = run;
  const stack = bot.inventory.items().find((item) => item.name === food);
  if (stack === undefined) return { error: leadAnimalsOutcomes.foodGone(food, followedOf(tally), lostOf(tally)) };
  if (bot.heldItem?.name !== food) await bot.equip(stack, "hand");
  signal?.throwIfAborted();
  return null;
}

/** After a wait: drop each follower that is gone, beyond the range, or has closed less than `FOLLOW_PROGRESS` over `FOLLOW_STALLS` waits in a row. */
function assessFollowers(run: Run, gapsBefore: ReadonlyMap<number, number>): void {
  const { bot, tally } = run;
  for (const follower of tally.followers) {
    if (follower.lost) continue;
    const animal = liveAnimal(bot, follower.id);
    if (animal === null) {
      follower.lost = true;
      continue;
    }
    const gap = gapTo(bot, animal);
    if (gap > TEMPT_RANGE) {
      follower.lost = true;
      continue;
    }
    follower.stalls = followsAfterWait(gapsBefore.get(follower.id) ?? gap, gap) ? 0 : follower.stalls + 1;
    if (follower.stalls >= FOLLOW_STALLS) follower.lost = true;
  }
}

/** At the point a follower that has not closed in over its last wait is no follower: the receipt says who came, so it is counted lost. */
function dropStalledFollowers(tally: Tally): void {
  for (const follower of tally.followers) {
    if (follower.stalls > 0) follower.lost = true;
  }
}

/** After the way out of a pen: a follower that is no longer loaded is counted lost (the ones that stayed are read where they stand, by the receipt). */
export function dropGoneFollowers(bot: Bot, tally: Tally): void {
  for (const follower of tally.followers) {
    if (!follower.lost && liveAnimal(bot, follower.id) === null) follower.lost = true;
  }
}

/** One leg: walk to its point, then wait for the followers and assess them. The stop, or null when the leg went on. */
async function walkLeg(run: Run, cell: LeadCell): Promise<Stop | null> {
  const { bot, navigation, signal, tally } = run;
  const held = await holdFood(run);
  if (held !== null) return held;
  tally.phase = "walking";
  const route = await navigation.navigate({
    movements: createMovements(bot, { allowSprinting: false, allowDigging: false, scaffolding: false }),
    goal: nearGoal(cell, LEAD_GOAL_RANGE),
    routeAdmission: () => detourAdmission(cell),
    signal,
  });
  signal?.throwIfAborted();
  if (route.status === "stopped") {
    // A refusal of the leg's own route admission carries its words as the whole answer, without the navigation's `route_refused: ` prefix.
    if (route.routeRefused === true) return { error: route.reason.startsWith(ROUTE_REFUSED_PREFIX) ? route.reason.slice(ROUTE_REFUSED_PREFIX.length) : route.reason };
    return { error: leadAnimalsOutcomes.unreachable(cell, route.reason, followedOf(tally), lostOf(tally)) };
  }
  const waited = await waitAndAssess(run, "waiting");
  return waited.end === "stalled" || waited.end === "wall" ? { error: leadAnimalsOutcomes.stalled(whereOf(bot), followedOf(tally)) } : null;
}

/**
 * The wait after a leg, on the followers the call still counts, then their assessment (`assessFollowers`: the ones gone, past the range or that closed too little are
 * dropped). A wait the server's clock stopped in is not assessed: its end is the answer. The call's phase is `phase` for the wait's time.
 */
export async function waitAndAssess(run: Run, phase: string): Promise<FollowerWait> {
  const { bot, signal, tally } = run;
  const gapsBefore = new Map<number, number>();
  const live: Entity[] = [];
  for (const follower of tally.followers.filter(({ lost }) => !lost)) {
    const animal = liveAnimal(bot, follower.id);
    if (animal === null) continue;
    gapsBefore.set(follower.id, gapTo(bot, animal));
    live.push(animal);
  }
  tally.phase = phase;
  const waited = await waitForFollowers(bot, live, signal);
  if (waited.end !== "stalled" && waited.end !== "wall") assessFollowers(run, gapsBefore);
  return waited;
}

/** The legs from here to `to`: the stop, or null when the bot stands at it with a follower left. */
export async function walkLegs(run: Run): Promise<Stop | null> {
  const { bot, request, signal, tally } = run;
  const first = bot.entity.position.distanceTo(new Vec3(request.to.x + 0.5, request.to.y, request.to.z + 0.5));
  const legs = Math.ceil(first / (LEAD_LEG - LEAD_GOAL_RANGE)) + EXTRA_LEGS;
  for (tally.leg = 0; tally.leg < legs; tally.leg += 1) {
    signal?.throwIfAborted();
    const { cell, last } = legTarget(bot.entity.position, request.to);
    const stopped = await walkLeg(run, cell);
    if (stopped !== null) return stopped;
    // At the point a follower that has not closed in over its last wait is no follower: the receipt says who came, so it is counted lost.
    if (last) dropStalledFollowers(tally);
    if (followedOf(tally) === 0) return { error: leadAnimalsOutcomes.allLost(request.animal, whereOf(bot), lostOf(tally)) };
    if (last) return null;
  }
  return { error: leadAnimalsOutcomes.unreachable(request.to, `${legs} legs did not bring you there`, followedOf(tally), lostOf(tally)) };
}

/** What a lead does once the food is chosen and the followers counted: the stop, or null when it came to its end. */
export type LeadBody = (run: Run) => Promise<Stop | null>;

/**
 * Lead the loaded animals of the kind within the tempt range to the cell, or, with a pen's gates and box, into the pen and out again (`lead-pen.ts`). A cancel or a reflex ends
 * the call with the receipt so far (`cancelled`); the call is not resumable. Without a pen it ends holding the food: the animals follow until another item is held.
 */
export async function leadAnimals(bot: Bot, navigation: NavigationRuntime, request: LeadAnimalsRequest, context: ActionContext): Promise<LeadAnimalsResult> {
  if (request.gates !== undefined) return await leadIntoPen(bot, navigation, request, context);
  return await runLead(bot, navigation, request, context, walkLegs);
}

/**
 * The call every lead shares (`leadAnimals`, the pen's lead of `lead-pen.ts`): the food, the followers, the progress it reports, and the receipt on every exit, whatever
 * `body` does between. `body` returns the stop or null, and may set `tally.pen` so the receipt reads the followers inside and the gates.
 */
export async function runLead(bot: Bot, navigation: NavigationRuntime, request: LeadAnimalsRequest, context: ActionContext, body: LeadBody): Promise<LeadAnimalsResult> {
  const tally: Tally = { followers: [], leg: 0, phase: "starting", done: false, pen: null, insideShut: false };
  const chosen = chooseFood(bot, request);
  if ("error" in chosen) return { ...receiptOf(bot, request, null, tally), status: "failed", error: chosen.error };
  const census = censusOf(bot, request.animal);
  if (census.near.length === 0) {
    return { ...receiptOf(bot, request, chosen.food, tally), nearest: census.nearest?.at ?? null, status: "failed", error: leadAnimalsOutcomes.noneNear(request.animal, census.nearest, census.protectedCount) };
  }
  tally.followers.push(...census.near.map((animal): Follower => ({ id: animal.id, stalls: 0, lost: false })));
  context.observeProgress?.(() => ({
    baseline: { position: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z } },
    checkpoint: { phase: tally.phase, leg: tally.leg, followed: followedOf(tally), lost: lostOf(tally) },
    completion: { kind: "event", observed: tally.done, owes: "The bot at the cell with at least one animal following." },
  }));
  const run: Run = { bot, navigation, request, signal: context.signal, tally, food: chosen.food };
  try {
    const stopped = await body(run);
    tally.done = stopped === null;
    return stopped === null
      ? { ...receiptOf(bot, request, chosen.food, tally), status: "succeeded" }
      : { ...receiptOf(bot, request, chosen.food, tally), status: "failed", error: stopped.error };
  } catch (cause) {
    if (context.signal?.aborted) {
      return { ...receiptOf(bot, request, chosen.food, tally), status: "cancelled", error: withPenState(tally, leadAnimalsOutcomes.cancelled(reasonOf(context.signal), followedOf(tally))) };
    }
    return { ...receiptOf(bot, request, chosen.food, tally), status: "failed", error: cause instanceof Error ? cause.message : String(cause) };
  }
}

/** The result as the model reads it: the done line, or the failure's text. */
export function formatLeadAnimalsResult(result: LeadAnimalsResult): string {
  if (result.status !== "succeeded") return result.error;
  if (result.gateOpen !== null) return leadAnimalsOutcomes.donePen(result.animal, result.inside, Math.max(0, result.followed - result.inside), result.lost, result.gateOpen);
  return leadAnimalsOutcomes.done(result.animal, result.followed, { x: Math.floor(result.at.x), y: Math.floor(result.at.y), z: Math.floor(result.at.z) }, result.lost);
}

export function createLeadAnimalsAction(bot: Bot, navigation: NavigationRuntime) {
  return defineAction({
    checkpointSchema: leadAnimalsCheckpointSchema,
    name: LEAD_ANIMALS,
    description: LEAD_ANIMALS_DESCRIPTION,
    inputSchema: leadAnimalsInputSchema,
    resultSchema: leadAnimalsResultSchema,
    parse: (input: unknown) => parseLeadAnimalsRequest(bot, input),
    execution: { kind: "task", prepare: (signal) => prepareBotForMovement(bot, navigation, signal) },
    annotations: leadAnimalsAnnotations,
    formatResult: formatLeadAnimalsResult,
    execute: (request, context) => leadAnimals(bot, navigation, request, context),
  });
}
