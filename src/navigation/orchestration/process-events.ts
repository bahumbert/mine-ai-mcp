/**
 * How a goal-directed process stays in charge of its own objective.
 *
 * Reaching a spatial goal, or failing one inline calculation, is an event the
 * caller resolves — navigation does not decide whether the process is done.
 */
import type { PlanningNode } from "../goals/goal.js";
import { type PlannedStep, type RefusedRisk, stepDownOf } from "../movements/movement.js";
import { LAVA_SPREAD_REASON } from "../movements/policy.js";
import type { HarmKind } from "../movements/step-harm.js";
import { MINIMUM_PARTIAL_ROUTE_BLOCKS } from "../search/search.js";
import { neverLeftStart } from "../search/start-refusals.js";
import type { NavigationObservation } from "../world/world.js";
import type { NavigationFailure } from "./outcome.js";

/** A spatial goal was reached, but the caller decides whether its process is done. */
export interface NavigationArrival {
  readonly goalRevision: string;
  readonly node: PlanningNode;
  readonly observation: NavigationObservation;
  readonly signal: AbortSignal;
}

export type NavigationArrivalResult = { readonly kind: "completed" } | { readonly kind: "continue" };

export type NavigationCalculationFailure = Extract<
  NavigationFailure,
  { readonly kind: "no_path" } | { readonly kind: "search_limit" }
>;

/**
 * A walk held where it stands: its search ran out (no path) without ever going more than the partial-route radius from the
 * start. A search that timed out or hit its radius has not run out, so it is never held.
 */
export function isHeld(failure: NavigationCalculationFailure): boolean {
  return failure.kind === "no_path" && failure.search.farthestVisited <= MINIMUM_PARTIAL_ROUTE_BLOCKS;
}

/** The hurting-drop retry: a word given the failed search's `held` (`isHeld`), answering whether the drop is retried. */
export type HurtingDropRetry = (failed: { readonly held: boolean }) => boolean;

/** An inline path calculation failed; the caller may revise its process goal and continue. */
export interface NavigationCalculationFailureEvent {
  readonly failure: NavigationCalculationFailure;
  readonly observation: NavigationObservation;
  readonly signal: AbortSignal;
}

export type NavigationCalculationFailureResult = { readonly kind: "completed" } | { readonly kind: "continue" };

/**
 * One search's terminal calculation, reported once: `complete` reached the goal's route, `partial` is a route segment
 * that the run will continue from, `failed` found none within its limits. `unharvestable` counts, per registry block
 * identity, the distinct cells this search's policy refused because no carried tool can harvest them. `searchId` is the
 * `<runId>:search:<n>` of the run's telemetry: unique per search, across the run's route restarts too.
 */
export interface NavigationSearchSettled {
  readonly searchId: string;
  readonly kind: "complete" | "partial" | "failed";
  readonly unharvestable: ReadonlyMap<number, number>;
}

const REFUSAL_PHRASES: Readonly<Record<string, (count: number) => string>> = {
  opens_into_liquid: (count) => `${count} digs would open into water or lava`,
  under_water: (count) => `${count} under water`,
  protected: (count) => `${count} protected`,
  dig_disabled: (count) => `${count} not dug because this request has digging off`,
  policy_dig_down: (count) => `${count} refused by your rule against digging straight down`,
  unloaded: (count) => `${count} not loaded`,
  [LAVA_SPREAD_REASON]: (count) => `${count} exits lava is about to flow into`,
};

/** What the first digs around the start were refused for, or "" when none was counted. */
function describeStartRefusals(refusals: Readonly<Record<string, number>> | undefined): string {
  const named = Object.entries(refusals ?? {}).sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).map(([cause, count]) => REFUSAL_PHRASES[cause]?.(count) ?? `${count} ${cause}`);
  return named.length === 0 ? "" : `; shut in at the start: ${named.join(", ")}`;
}

/** What a model reads after a search that ran out of time or radius: the next move it has. */
const SEARCH_LIMIT_NEXT_STEP = "Try a nearer target, or walk part of the way first and ask again.";

const blockCount = (blocks: number): string => `${blocks} ${blocks === 1 ? "block" : "blocks"}`;

/**
 * A move a miss of which could hurt, in words: over a fall of `blocks`, over lava, or (0 blocks down) beside it. `stepDown`
 * is set for a move that is no jump: the blocks it goes down itself. `orLava`: the same miss can end in lava.
 */
export function jumpWords(kind: HarmKind, blocks: number, { stepDown, orLava }: { readonly stepDown?: number | undefined; readonly orLava?: true | undefined } = {}): string {
  const jumped = stepDown === undefined;
  const move = jumped ? "jump" : stepDown > 0 ? `step down of ${blockCount(stepDown)}` : "step";
  if (kind === "lava") return `${move} ${blocks > 0 ? "over" : "beside"} lava`;
  const fall = `a fall of ${blockCount(blocks)}`;
  const miss = orLava ? " or into lava" : "";
  if (jumped) return `jump over ${fall}${miss}`;
  return stepDown > 0 ? `${move} with a fall of ${blocks} past it${miss}` : `step beside ${fall}${miss}`;
}

/** The consented step a route was cut before, as the refused-jump sentence reads one. */
function leftJump(step: PlannedStep | undefined): RefusedRisk | undefined {
  if (!step?.risk) return undefined;
  const { kind, blocks, damage } = step.risk;
  const stepDown = stepDownOf(step);
  return { kind, blocks, damage, landing: step.to, ...(stepDown !== undefined && { stepDown }) };
}

/** The jump or step a failed walk left: refused by the body, or cut from a route that never reached the goal. */
export function jumpLeftBy(failure: NavigationCalculationFailure): RefusedRisk | undefined {
  return failure.kind === "no_path" ? failure.search.refusedRisk ?? leftJump(failure.cutBefore) : undefined;
}

/**
 * What is said of a jump or step the walk left. Beside a certain drop the bot may take, a walk to the landing would name
 * that drop before the jump, so the jump's damage is said here; once the consented drop led nowhere, the walk to the
 * landing is the next step (that walk is told the drop, and the drop tried from there names the jump).
 */
function leftSentence(left: RefusedRisk, failure: NavigationCalculationFailure): string {
  const landing = `${left.landing.x} ${left.landing.y} ${left.landing.z}`;
  const dropNamed = failure.kind === "no_path" && failure.heldDrop?.takeable === true && failure.heldDrop.risk === undefined;
  const words = jumpWords(left.kind, left.blocks, left);
  const cost = ` (about ${Math.ceil(left.damage)} health if missed)`;
  const next = !dropNamed ? `; go_to ${landing} tells what it costs` : failure.dropLedNowhere ? `${cost}; to go by it, go_to ${landing}` : cost;
  return `. One ${words} (landing ${landing}) was not taken${next}`;
}

/** The one sentence every caller reports for a failed calculation: what ran out, how close it got, and what it was replanning around. */
export function describeCalculationFailure(failure: NavigationCalculationFailure): string {
  const closest = failure.kind === "no_path" ? failure.closest : failure.limit.closest;
  const where = `closest node was ${closest.position.x},${closest.position.y},${closest.position.z}`;
  const { visited, generated, computeMs } = failure.search;
  const spent = `${Math.round(computeMs)} ms compute`;
  const work = `visited ${visited} nodes, generated ${generated}`;
  const stopped =
    failure.kind === "no_path"
      ? `no path found after ${spent}`
      : failure.limit.kind === "search_time"
        ? `search timed out after ${spent} (limit ${failure.limit.limit} ms); no path or usable partial route found`
        : `search radius limit ${failure.limit.limit} blocks reached after ${spent}; no path or usable partial route found`;
  const near = closest.withinStartBlocks;
  // What is known: the node nearest the goal is within `near` blocks of the bot. Only an exhausted search
  // (no_path) shows nothing else is reachable; a timeout or radius limit may just have stopped too soon. The
  // refusals counted at the start explain it only when the search never left the start cell (run 15 review).
  const shutIn = near === undefined || !neverLeftStart(failure.search) ? "" : describeStartRefusals(failure.search.startRefusals);
  // A jump left out is a way the search did not look down, so an exhausted search is no dead end then: refused by the
  // body, or offered by a consent and cut from a route that could not reach the goal.
  const refused = jumpLeftBy(failure);
  const standing =
    near === undefined
      ? ""
      : `; the node nearest the goal is within ${near} blocks of where the bot stands, so no route found gets it more than ${near} blocks nearer` +
        (shutIn !== "" ? shutIn : failure.kind === "no_path" && !refused ? "; every reachable place was searched, so this direction is a dead end from here" : "");
  const notTaken = refused && !(failure.kind === "no_path" && failure.acceptsRisk) ? leftSentence(refused, failure) : "";
  const what = `${stopped}; ${work}; ${where}${standing}${notTaken}`;
  const replanning = failure.after ? `${what}, while replanning after a movement failure: ${failure.after.observation}` : what;
  // A search that ran out of time or radius says nothing about the goal's reachability; the model's move is a shorter ask.
  return failure.kind === "search_limit" ? `${replanning}${replanning.endsWith(".") ? "" : "."} ${SEARCH_LIMIT_NEXT_STEP}` : replanning;
}
