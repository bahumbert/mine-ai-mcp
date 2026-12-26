// The route a stopped run leaves in its caller's holder, and what of it the next run may walk on without a search.
import type { PlanningNode } from "../goals/goal.js";
import { releasesLava } from "../movements/excavation.js";
import { stateMatcher, type PlannedStep, type RoutePlan } from "../movements/movement.js";
import type { MovementPolicy } from "../movements/policy.js";
import { samePosition, type BlockPosition, type WorldView } from "../world/world.js";
import type { ActiveGoal } from "./search-answers.js";

/** A caller hands one holder to several runs of one attempt: each stopped run leaves its committed route there. */
export interface RouteCarry {
  held?: { readonly plan: RoutePlan; readonly plannedGoal: ActiveGoal };
  /** Routes `takeCarried` handed to a run through this holder: the record of a walk on without a search. */
  taken?: number;
}

/** A broken cell is air (state 0): water, a plant or any other block in it is not a finished dig. */
const AIR = stateMatcher(0);

/** A complete route promises arrival; a partial route promises useful progress. */
export function goalRevisesRoute(planned: ActiveGoal, latest: ActiveGoal, plan: RoutePlan, from: PlanningNode, world: WorldView): boolean {
  if (planned.isSatisfied(plan.endNode, world)) return !latest.isSatisfied(plan.endNode, world);
  // A changed target can lie behind an exploration route. Keep partial
  // movement only while its endpoint is no farther from the new goal.
  return planned.revision !== latest.revision && latest.heuristic(plan.endNode) > latest.heuristic(from);
}

/** What a run leaves in its caller's holder: the stopped route with the goal it was planned for, or nothing once a route commits. */
export function putCarried(carry: RouteCarry | undefined, held: RouteCarry["held"]): void {
  if (carry) carry.held = held;
}

/**
 * The step without the breaks whose cell is already air, and without what it assumed about those cells. A break that brings a
 * falling column down stays: its wait for the column to land cannot be skipped, so its air cell fails it and a search follows.
 */
function withoutFinishedBreaks(step: PlannedStep, world: WorldView): PlannedStep {
  const dug = step.operations.flatMap((operation) =>
    operation.kind === "break" && operation.brings.length === 0 &&
      AIR.matches(world.blockAt(operation.position.x, operation.position.y, operation.position.z))
      ? [operation.position] : []);
  if (dug.length === 0) return step;
  const isDug = (cell: { x: number; y: number; z: number }) => dug.some((done) => samePosition(done, cell));
  return {
    ...step,
    operations: step.operations.filter((operation) => operation.kind !== "break" || !isDug(operation.position)),
    preconditions: step.preconditions.filter((condition) => !isDug(condition.position)),
  };
}

/**
 * Whether the steps walk into a cell the present movements veto (breath, fire, lava spreading in) or dig one that would now
 * let lava in. No run watched the world since the route was stopped, and the search judged both only when it planned it.
 */
function turnedUnsafe(steps: readonly PlannedStep[], movements: Pick<MovementPolicy, "decideStep">, world: WorldView): boolean {
  const lavaOver = ({ x, y, z }: BlockPosition): boolean => {
    const above = world.blockAt(x, y + 1, z);
    return above.kind === "loaded" && above.traits.liquid === "lava";
  };
  return steps.some((step) =>
    movements.decideStep(step.to.x, step.to.y, step.to.z, world).kind === "prohibited" ||
    step.operations.some((operation) => operation.kind === "break" &&
      (lavaOver(operation.position) ||
        releasesLava((x, y, z) => world.blockAt(x, y, z), operation.position.x, operation.position.y, operation.position.z))));
}

/**
 * Empty the holder and return what is left of its route from where the body stands, or null when a search is owed: the body
 * is off the route, the goal as it is now revises it or its end is no nearer than the body, the first step's world changed,
 * or the rest turned unsafe.
 */
export function takeCarried(carry: RouteCarry | undefined, latest: ActiveGoal, node: PlanningNode, world: WorldView,
  movements: Pick<MovementPolicy, "decideStep">): { readonly plan: RoutePlan; readonly plannedGoal: ActiveGoal } | null {
  const held = carry?.held;
  if (!held) return null;
  putCarried(carry, undefined);
  const { plan, plannedGoal } = held;
  const from = plan.steps.findIndex((step) => samePosition(step.from, node.feet));
  if (from < 0 || goalRevisesRoute(plannedGoal, latest, plan, node, world)) return null;
  if (latest.heuristic(plan.endNode) >= latest.heuristic(node)) return null;
  const first = withoutFinishedBreaks(plan.steps[from]!, world);
  if (!first.preconditions.every(({ position, expected }) => expected.matches(world.blockAt(position.x, position.y, position.z))))
    return null;
  const steps = [first, ...plan.steps.slice(from + 1)];
  if (turnedUnsafe(steps, movements, world)) return null;
  if (carry) carry.taken = (carry.taken ?? 0) + 1;
  return {
    plannedGoal,
    plan: { ...plan, id: `${plan.id}:carried`, start: node.feet, steps, totalCost: steps.reduce((sum, step) => sum + step.cost.total, 0) },
  };
}
