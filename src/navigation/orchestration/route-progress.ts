/** The stall judgement of a run: how many routes it executed without the goal getting nearer, and the failure it then reports. */
import type { PlanningNode } from "../goals/goal.js";
import type { NavigationFailure } from "./outcome.js";
import type { ActiveGoal } from "./search-answers.js";

/**
 * How many executed routes may begin, one after another, from a cell no nearer
 * the goal than an earlier one before the run reports no progress.
 *
 * A committed segment always ends nearer the goal than it began, so a run whose
 * routes keep starting no nearer is being moved back between them: water flow,
 * knockback, a slope. Three in a row is the same evidence Baritone's stuck
 * detection reads, and it ends a loop that otherwise swam the same two cells
 * beside an unreachable drop until the caller's deadline.
 */
const STALLED_ROUTES = 3;

/**
 * Whether the run is being moved back between routes; see `STALLED_ROUTES`.
 *
 * Judged where a route is about to be planned, against the goal's own
 * estimate, and only after a route was executed since the last judgement:
 * a search cancelled because the bot drifted, or replanned for a changed
 * world, has not moved the bot and is not counted.
 */
export class RouteProgress {
  /** The nearest the goal has looked from any cell this run planned from, and how many executed routes since began no nearer. */
  #progress: { readonly revision: string; readonly best: number; stalls: number } | null = null;
  /** Whether a route was executed since progress was last judged. */
  #executed = false;

  /** A committed route was walked: the next judgement counts it. */
  executed(): void {
    this.#executed = true;
  }

  /** The failure that ends the run when the routes keep starting no nearer the goal, or null. */
  judge(goal: ActiveGoal, node: PlanningNode): NavigationFailure | null {
    const executed = this.#executed;
    this.#executed = false;
    const estimate = goal.heuristic(node);
    if (this.#progress === null || this.#progress.revision !== goal.revision || estimate < this.#progress.best) {
      this.#progress = { revision: goal.revision, best: estimate, stalls: 0 };
      return null;
    }
    if (!executed) return null;
    this.#progress.stalls += 1;
    if (this.#progress.stalls < STALLED_ROUTES) return null;
    return {
      kind: "no_progress",
      reason: "repeated_execution_checkpoint",
      observation:
        `${STALLED_ROUTES} executed routes in a row began no nearer the goal than ${this.#progress.best.toFixed(1)} ` +
        `ticks away; the last from ${node.feet.x},${node.feet.y},${node.feet.z}`,
    };
  }
}
