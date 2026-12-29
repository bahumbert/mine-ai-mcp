/** One pass of a build's loop: the work in reach, else one route toward the workable cells, and the idle passes it counts. */
import type { Bot } from "mineflayer";
import { describeCalculationFailure, type BlockPosition, type Goal, type MovementPolicy, type NavigationResult } from "../../index.js";
import { feetOf } from "./build-enclosure.js";
import { workInReach } from "./build-in-reach.js";
import type { BuildRequest, BuildTargeting, PlacedScaffold } from "./build-process.js";

/**
 * Passes that change nothing before the process stops. One covers a route that
 * completed without bringing anything into reach; a second in a row means the
 * world and the loop disagree about what is workable, and continuing would
 * only repeat the disagreement. A step out that moved the bot between two idle
 * routes does not reset the count (it neither counts nor forgives), so "step
 * out, route back in" cannot alternate for ever.
 */
export const IDLE_PASSES = 2;

/**
 * What a pass leaves: the idle count the next pass starts from, or the reason the build would end short here
 * (`routeStop` when a route failure or the idle-passes stop explains it).
 */
type WorkPass = { readonly idlePasses: number } | { readonly shortReason: string | null; readonly routeStop?: true };

/** Work what is in reach, else walk one leg toward the workable cells, counting passes that change nothing. */
export async function workOrWalk(
  bot: Bot,
  request: BuildRequest,
  targeting: BuildTargeting,
  movements: MovementPolicy,
  idlePasses: number,
  onPlacement: (placed: PlacedScaffold) => void,
  onBreakConfirmed?: (cell: BlockPosition, stateId: number) => void,
): Promise<WorkPass> {
  const progressBefore = targeting.passProgress;
  if (await workInReach(bot, request, targeting, movements, request.signal)) return { idlePasses: 0 };
  if (targeting.targets().length === 0) return { shortReason: null };

  const routed = targeting.identity();
  const route = await runRoute(bot, request, targeting, movements, onPlacement, onBreakConfirmed);
  if (route.status === "stopped") {
    targeting.refresh();
    if (request.stopSignal?.aborted) return { shortReason: String(request.stopSignal.reason) };
    // A goal the search could not reach is not a reason to abandon the build,
    // only that cell — unless the targets already changed underneath it.
    if (targeting.identity() === routed && !targeting.refuseClosest(feetOf(bot), route.reason, "route")) {
      return { shortReason: route.reason, routeStop: true };
    }
  }

  const idle = targeting.passProgress === progressBefore ? idlePasses + 1 : 0;
  if (idle < IDLE_PASSES) return { idlePasses: idle };
  const lastRoute = targeting.lastRouteRefusal === undefined
    ? `last route ${route.status}`
    : `last work route refusal: ${targeting.lastRouteRefusal}`;
  return { shortReason: `${IDLE_PASSES} passes changed nothing; ${lastRoute}`, routeStop: true };
}

/** One leg: walk under a goal that keeps re-evaluating, working every arrival, until nothing workable remains. */
async function runRoute(
  bot: Bot,
  request: BuildRequest,
  targeting: BuildTargeting,
  movements: MovementPolicy,
  onPlacement: (placed: PlacedScaffold) => void,
  onBreakConfirmed?: (cell: BlockPosition, stateId: number) => void,
): Promise<NavigationResult> {
  const goal = targeting.goal();
  const stampsRefusals = request.routeObservation !== undefined;
  let revision: string | null | undefined;
  const trackedGoal: Goal = {
    resolve(observation) {
      const resolved = goal.resolve(observation);
      revision = resolved.kind === "active" && (revision === undefined || revision === resolved.revision)
        ? resolved.revision
        : null;
      return resolved;
    },
  };
  return request.route({
    movements: request.routeMovements?.(targeting.protectedCells) ?? movements,
    onPlacement, ...(onBreakConfirmed && { onBreakConfirmed }),
    goal: stampsRefusals ? trackedGoal : goal,
    onArrival: async ({ signal }) => {
      // An arrival that works nothing ends the route: continuing would ask the
      // navigator the same question from the same place, and the loop above
      // counts idle passes where a route cannot.
      if (!(await workInReach(bot, request, targeting, movements, signal))) return { kind: "completed" };
      targeting.refresh();
      const more = targeting.targets().length > 0 && !targeting.standingInStructure() && targeting.unconfirmedStop === null;
      revision = undefined;
      return more ? { kind: "continue" } : { kind: "completed" };
    },
    onCalculationFailure: async ({ failure, observation }) => {
      if (stampsRefusals) {
        // The navigator may finish a search after a refused cell has rejoined its live goal.
        targeting.refresh();
        trackedGoal.resolve(observation);
        if (revision === null) return { kind: "completed" };
      }
      const workBefore = targeting.workDone;
      targeting.refuseClosest(observation.position, describeCalculationFailure(failure), "route");
      // A repeat can leave a moving set of targets inside this route. Let the outer pass count the idle work.
      if (stampsRefusals && targeting.workDone === workBefore) return { kind: "completed" };
      targeting.refresh();
      revision = undefined;
      return targeting.targets().length > 0 ? { kind: "continue" } : { kind: "completed" };
    },
    signal: request.signal,
    stopSignal: request.stopSignal,
  });
}
