// The last resort of a run with no route beside farmland: one more search that may land on it, and where it came down.
import { landsOnFarmland } from "../movements/expansion-cells.js";
import type { MovementKind, PlannedStep, RoutePlan } from "../movements/movement.js";
import type { MovementPolicy } from "../movements/policy.js";
import { navigationFeet } from "../world/block-geometry.js";
import { blockKey, type BlockPosition, type NavigationObservation, samePosition, type WorldView } from "../world/world.js";
import { isHeld, type HurtingDropRetry, type NavigationCalculationFailure } from "./process-events.js";

/** The moves that come down on their cell from above or by a jump. A walk or a step up onto farmland tramples nothing. */
const LANDS_FROM_ABOVE: ReadonlySet<MovementKind> = new Set(["jump", "sprint_jump", "parkour", "drop", "bucket_drop", "downward"]);

/**
 * One run's single permission to land on farmland (review 2026-12-22 l6d s13 B2: a bot on a block in a field had no way
 * down). It opens after a search that found no route and had refused such a landing, and ends with the first landing,
 * with the next search that fails, or with a complete route that needs none.
 */
export class FarmlandLastResort {
  #state: "unused" | "open" | "spent" = "unused";
  /** The failure the permission was opened on, where the body stood, and the goal it was asked for. */
  #first: { readonly failure: NavigationCalculationFailure; readonly feet: BlockPosition; readonly goal: string } | null = null;
  /** The farmland the step in progress may come down on. */
  #underStep: ReadonlySet<number> = new Set();
  #cameDownOn: BlockPosition | null = null;

  /** Whether the run's searches may land on farmland now. */
  get open(): boolean {
    return this.#state === "open";
  }

  /**
   * Whether a failed search is owed one more that may land on farmland; the permission then opens. `allowed` is the
   * caller's word on its costly last resorts (`hurtingDropRetry`), given the failure's `held`: it says no while it still has a
   * harmless way to try.
   */
  openFor(
    failure: NavigationCalculationFailure,
    feet: BlockPosition,
    goal: string,
    allowed?: boolean | HurtingDropRetry,
  ): boolean {
    if (this.#state !== "unused" || failure.kind !== "no_path" || !failure.search.refusedFarmland) return false;
    if (typeof allowed === "function" ? !allowed({ held: isHeld(failure) }) : allowed === false) return false;
    this.#state = "open";
    this.#first = { failure, feet, goal };
    return true;
  }

  /**
   * The failure the run judges. A search that fails under the permission ends it, and the failure it was opened on
   * stands: the run's other ways out and its refusal read as they would without it. A body that has moved since is
   * judged where it is.
   */
  judged(failure: NavigationCalculationFailure, feet: BlockPosition): NavigationCalculationFailure {
    if (!this.open) return failure;
    this.#state = "spent";
    return this.#first && samePosition(this.#first.feet, feet) ? this.#first.failure : failure;
  }

  /** A step begins: note the farmland it may come down on, read before a landing can turn it to dirt. */
  stepStarted(step: PlannedStep, refused: MovementPolicy, world: WorldView): void {
    if (this.open) this.#underStep = new Set(farmlandUnder(step, refused, world).map(blockKey));
  }

  /** The body stands in this cell: on farmland of the step in progress it has come down, which ends the permission. */
  standsAt({ x, y, z }: BlockPosition): void {
    const support = { x, y: y - 1, z };
    if (!this.open || !this.#underStep.has(blockKey(support))) return;
    this.#state = "spent";
    this.#cameDownOn = support;
  }

  /**
   * A look at the body, for a landing whose step never completed (the trample itself can invalidate the route). A `goal`
   * other than the one the permission was opened for refuses farmland again: it has to fail its own search first.
   */
  look(observation: NavigationObservation, goal?: string): void {
    if (observation.stance === "supported") this.standsAt(navigationFeet(observation.position, true));
    if (goal !== undefined && this.open && goal !== this.#first?.goal) this.#state = "unused";
  }

  /** A route was planned. A complete one with no landing in it leaves the permission nothing to do. */
  planned(plan: RoutePlan, refused: MovementPolicy, world: WorldView): void {
    if (this.open && plan.complete && !plan.steps.some((step) => farmlandUnder(step, refused, world).length > 0)) this.#state = "spent";
  }

  /** Whether what is left of a route comes down on farmland again after the one landing. */
  landsAgain(steps: readonly PlannedStep[], refused: MovementPolicy, world: WorldView): boolean {
    return this.#cameDownOn !== null && steps.some((step) => farmlandUnder(step, refused, world).length > 0);
  }

  /** The run's evidence of where it came down on farmland, after one more look at the body. */
  evidence(observation: NavigationObservation): { readonly farmlandLanding?: BlockPosition } {
    this.look(observation);
    return this.#cameDownOn ? { farmlandLanding: this.#cameDownOn } : {};
  }
}

/** The farmland blocks `step` may come down on, by the policy that refuses them. */
function farmlandUnder(step: PlannedStep, refused: MovementPolicy, world: WorldView): BlockPosition[] {
  if (!LANDS_FROM_ABOVE.has(step.kind)) return [];
  return [step.to, ...step.validArrivals]
    .map(({ x, y, z }) => ({ x, y: y - 1, z }))
    .filter(({ x, y, z }) => landsOnFarmland(refused, world.blockAt(x, y, z)));
}
