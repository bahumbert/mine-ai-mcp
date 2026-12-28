// A refused hunt walks to where that animal was last seen, and the hunt is sent again there (plan 2026-12-27-fix-meat-hunts Task 2, spec "Way 1").
import { carriesFamily } from "../inventory-room.ts";
import { MOSTLY_WATER, sameDimension } from "../bot-data-sql.ts";
import type { BotRuntime } from "../runtime-client.ts";
import { errorCode } from "../runtime-errors.ts";
import type { FailedGather, GatherResult } from "./gather-materials.ts";
import { describeWay } from "./fetch-farther.ts";
import { stalledRequest } from "./gather-action.ts";
import { canFight, type Knowledge } from "./how-to-get.ts";
import type { MobWhereabouts } from "./mob-source.ts";

/** The places one step walks to, all animals together (spec "Way 1 rules"). */
export const HUNT_PLACES = 3;

const NOT_LOADED = "HUNT_TARGET_NOT_LOADED";

/**
 * The places a step has walked to for hunts, as `mob:x,z` keys (a place is never walked to twice in one step), and the life the step
 * started its walks in: a death or a change of dimension since then ends the step's walks (`ended`), for all its animals.
 */
export interface HuntScope {
  readonly tried: Set<string>;
  start: Snapshot | null;
  ended: boolean;
}

export function newHuntScope(): HuntScope {
  return { tried: new Set(), start: null, ended: false };
}

const scopes = new WeakMap<Knowledge, HuntScope>();

/** The scope of a get_items step: one `Knowledge` is one step's, so its rounds share the places they walked to. */
export function knowledgeScope(knowledge: Knowledge): HuntScope {
  let scope = scopes.get(knowledge);
  if (scope === undefined) {
    scope = newHuntScope();
    scopes.set(knowledge, scope);
  }
  return scope;
}

/** One `collect_mob_drop` sent: its failure or stop (null: the drop was got), and whether the answer was partial (something gained). */
export interface HuntAttempt {
  readonly result: GatherResult | null;
  readonly part: boolean;
}

type Snapshot = Awaited<ReturnType<BotRuntime["status"]>>;
type Place = { readonly x: number; readonly y: number; readonly z: number; readonly distance: number };
type Sighting = NonNullable<MobWhereabouts["sightings"]>[number];

export interface HuntWalkContext {
  readonly runtime: BotRuntime;
  readonly signal: AbortSignal;
  readonly progress?: (fact: string) => void;
  readonly heading?: (target: { readonly x: number; readonly z: number } | null) => void;
  /** Walks to `place` with `rationale`: null when it arrived, else the failure or the stop. */
  readonly walk: (place: { readonly x: number; readonly y: number; readonly z: number }, rationale: string) => Promise<GatherResult | null>;
}

export interface HuntWalkInput {
  readonly mob: string;
  readonly drop: string;
  readonly purpose: string;
  readonly scope: HuntScope;
  /** The refusal in hand. */
  readonly refusal: FailedGather;
  /**
   * An earlier walk of the step moved the bot: the hunt is first sent from where it now stands, and its answer stands in for the
   * refusal. Not sent once a death or another dimension has ended the step's walks.
   */
  readonly resend?: boolean;
}

/** What {@link huntFarther} got: `walked` is the clause of a refusal at a place walked to, `moved` whether a walk was sent. */
export interface HuntFarther extends HuntAttempt {
  readonly walked: string;
  readonly moved: boolean;
}

interface WalkState {
  result: GatherResult | null;
  part: boolean;
  arrived: Place | null;
  attempted: boolean;
  moved: boolean;
}

/**
 * Walks to the places a refused hunt's animal was last seen at (nearest first from where the bot stands) and sends the hunt there,
 * until it gets the drop, a place is refused by a walk, or the step is stopped: at most {@link HUNT_PLACES} places. The result is the
 * last hunt's answer; a walk's failure that is not about the way (a fight, a death, a fire) is the answer as it is.
 */
export async function huntFarther(context: HuntWalkContext, input: HuntWalkInput, attempt: () => Promise<HuntAttempt>): Promise<HuntFarther> {
  const state: WalkState = { result: input.refusal, part: false, arrived: null, attempted: false, moved: false };
  const skipped = new Set<string>();
  if (input.resend === true && await lifeKept(context, input.scope)) Object.assign(state, await attempt());
  while (state.result !== null && isNotLoaded(state.result) && !state.part && !input.scope.ended && input.scope.tried.size < HUNT_PLACES) {
    if (!await hop(context, input, attempt, skipped, state)) break;
  }
  // The distance is from where the bot stood before the step's first walk, not before this animal's.
  const from = input.scope.start?.position;
  const walked = state.attempted && state.arrived !== null && from !== undefined && !state.part && isNotLoaded(state.result)
    ? `walked to where a ${input.mob} was last seen, ${Math.round(Math.hypot(state.arrived.x - from.x, state.arrived.z - from.z))} blocks away: none there; `
    : "";
  return { result: state.result, part: state.part, walked, moved: state.moved };
}

/** One walk and what follows it: false when the loop ends. */
async function hop(context: HuntWalkContext, input: HuntWalkInput, attempt: () => Promise<HuntAttempt>, skipped: Set<string>, state: WalkState): Promise<boolean> {
  if (!await lifeKept(context, input.scope)) return false;
  const turn = await nextPlace(context, input, skipped);
  if (turn === null) return false;
  input.scope.start ??= turn.here;
  const key = placeKey(input.mob, turn.place);
  const way = describeWay(turn.here.position, turn.place);
  context.progress?.(`walking ${way} to where a ${input.mob} was last seen, for ${input.purpose}`);
  state.moved = true;
  const failure = await walkThere(context, input, turn.place, way);
  if (context.signal.aborted || failure?.status === "stopped") {
    state.result = { status: "stopped" };
    return false;
  }
  if (!await lifeKept(context, input.scope)) {
    if (failure !== null) Object.assign(state, { result: failure, attempted: false });
    return false;
  }
  if (failure !== null) return aboutTheWay(failure, input.scope, key, state);
  input.scope.tried.add(key);
  state.arrived = turn.place;
  const got = await attempt();
  Object.assign(state, { result: got.result, part: got.part, attempted: true });
  return true;
}

/**
 * The next place to walk to, read from where the bot stands now: null when the animal is not loaded-checkable (no entry, hostile,
 * a fight it cannot win) or no sighting is left. A place behind water the bot cannot cross (no boat) is skipped, not counted.
 */
async function nextPlace(context: HuntWalkContext, input: HuntWalkInput, skipped: Set<string>): Promise<{ readonly here: Snapshot; readonly place: Place } | null> {
  for (;;) {
    if (context.signal.aborted) return null;
    const here = await context.runtime.status().catch(() => null);
    if (here === null) return null;
    const entry = (await context.runtime.mobWhereabouts([input.mob]).catch(() => null))?.[input.mob];
    if (entry === undefined || entry.hostile || !canFight(entry)) return null;
    const place = nearestPlace(input, entry.sightings ?? [], skipped);
    if (place === undefined) return null;
    if (await waterBetween(context.runtime, here, place)) {
      skipped.add(placeKey(input.mob, place));
      continue;
    }
    return { here, place };
  }
}

function nearestPlace(input: HuntWalkInput, sightings: readonly Sighting[], skipped: ReadonlySet<string>): Place | undefined {
  return sightings
    // A place under a cave roof is not walked to: the herd left from under stone, and a walk there is not a hunt (spec D2).
    .filter((sighting) => sighting.caveDepth === undefined && !input.scope.tried.has(placeKey(input.mob, sighting)) && !skipped.has(placeKey(input.mob, sighting)))
    .sort((a, b) => a.distance - b.distance)[0];
}

/** Across water mostly, with no boat carried: the walk would fail, so the place is not walked to. */
async function waterBetween(runtime: BotRuntime, here: Snapshot, place: Place): Promise<boolean> {
  if (carriesFamily(here.inventory, "boat")) return false;
  const water = await runtime.waterAlong(here.position, { x: place.x, y: here.position.y, z: place.z }, here.dimension).catch(() => null);
  return water !== null && water.share > MOSTLY_WATER;
}

/** Walks there (the heading shows the way while it goes); null when it arrived, else the failure or the stop. */
async function walkThere(context: HuntWalkContext, input: HuntWalkInput, place: Place, way: string): Promise<GatherResult | null> {
  context.heading?.({ x: place.x, z: place.z });
  try {
    return await context.walk(place, `Walk to where I last saw a ${input.mob}, ${way}, for ${input.purpose}.`);
  } finally {
    context.heading?.(null);
  }
}

/**
 * A failed walk that is about the way (no path, a navigation fault other than slow, or deep water) is not the hunt's answer: the
 * place is tried (not for deep water, which a boat may cross), and the loop goes on, or ends with the refusal in hand. Any other
 * failure is the answer. Returns whether the loop goes on.
 */
function aboutTheWay(failure: GatherResult, scope: HuntScope, key: string, state: WalkState): boolean {
  if (failure.status !== "failed") return false;
  const code = errorCode(failure.detail) ?? "";
  if (code === "NAVIGATION_DEEP_WATER") return false;
  if (code.startsWith("NAVIGATION_") && code !== "NAVIGATION_SLOW") {
    scope.tried.add(key);
    return true;
  }
  Object.assign(state, { result: failure, attempted: false });
  return false;
}

/**
 * Whether the bot is still the life and in the dimension the step's first walk saw. A death or another dimension ends the step's walks
 * for every animal (`scope.ended`): nothing more is walked or hunted (spec "Way 1 rules").
 */
async function lifeKept(context: HuntWalkContext, scope: HuntScope): Promise<boolean> {
  if (scope.start === null) return true;
  const now = await context.runtime.status().catch(() => null);
  if (now !== null && sameLife(now, scope.start) && sameDimension(now.dimension, scope.start.dimension)) return true;
  scope.ended = true;
  return false;
}

/** The sameLife test of `fetch-farther.ts` (not exported there): alive, and no new death since the start. */
function sameLife(snapshot: Snapshot, start: Snapshot): boolean {
  return snapshot.health > 0 && (snapshot.lastDeath == null || snapshot.lastDeath.observedAt === start.lastDeath?.observedAt);
}

function placeKey(mob: string, place: { readonly x: number; readonly z: number }): string {
  return `${mob}:${place.x},${place.z}`;
}

/**
 * Whether a hunt was refused because its animal is not loaded, which a walk to where it was seen may answer. A hunt that also
 * stalled (`stalledRequest`) is not: the walk would meet the same fights.
 */
export function isNotLoaded(result: { readonly status: string; readonly detail?: string } | null): boolean {
  return result?.status === "failed" && errorCode(result.detail) === NOT_LOADED && !stalledRequest(result.detail);
}
