/** What a run's planning and walking report, and the plan-ahead search it holds while a route is walked. */
import type { PlanningNode } from "../goals/goal.js";
import type { PredictedWorldEffect, RoutePlan } from "../movements/movement.js";
import type { ScaffoldSelection } from "../movements/policy.js";
import type { NavigationOutcome, SearchReason } from "./outcome.js";
import type { ActiveGoal } from "./search-answers.js";

export type PlanningResult =
  | {
      readonly kind: "plan";
      /** The immutable goal this plan actually answers. */
      readonly plannedGoal: ActiveGoal;
      /** The newest goal observed when the plan was ready, used by plan-ahead. */
      readonly latestGoal: ActiveGoal;
      readonly plan: RoutePlan;
    }
  | { readonly kind: "retry"; readonly reason: SearchReason }
  | { readonly kind: "outcome"; readonly outcome: NavigationOutcome };

/**
 * A search run while the current route is walked. It starts where that route
 * ends, in the world the route leaves behind: the segment's own digs and
 * placements are applied before the search reads a cell, or a segment that
 * ends inside rock it is about to dig would be searched from inside that rock
 * and find nothing, leaving the next segment to be searched standing still.
 */
export interface PlanAhead {
  readonly effects: readonly PredictedWorldEffect[];
}

/** The plan-ahead search: started from the end of a partial segment while that segment is walked. */
export interface PendingContinuation {
  readonly from: PlanningNode;
  /** The block the continuation places; `from.remainingScaffolds` counts this one. */
  readonly scaffold: ScaffoldSelection | null;
  readonly result: Promise<PlanningResult>;
  /** Stop the search now; `result` then settles within one slice. */
  readonly abandon: () => void;
}

/** What walking a plan reports: the same as planning, minus a plan. */
export type ExecutionResult = Exclude<PlanningResult, { readonly kind: "plan" }>;
