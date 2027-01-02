// Turning a search's node chain into the route it commits: the steps rebuilt in the world, where it is cut, and what it depends on.
import type { PlannedStep, RoutePlan } from "../movements/movement.js";
import { breakRemovesEdgeSupport } from "../world/body-support.js";
import { lavaWatchCells, routeLavaDependencies } from "../world/lava-watch.js";
import { blockKey, packKey, type NavigationObservation, type WorldView } from "../world/world.js";
import { digContextAt } from "./dig-context.js";
import { type NodeStore, routeFeetOf, routeNodes } from "./node-store.js";
import { NO_NODE } from "./partial-route-candidates.js";
import type { SearchOptions } from "./search.js";

/** Keep the actual body's edge support until a movement has carried it elsewhere. */
export function rootMovementRetainsSupport(step: PlannedStep, actualStart: NavigationObservation | undefined, world: WorldView): boolean {
  if (!actualStart) return true;
  const { position, stance } = actualStart;
  for (const operation of step.operations) {
    if (operation.kind === "move") break;
    if (operation.kind !== "break") continue;
    if (breakRemovesEdgeSupport(position, stance === "swimming", operation.position,
      (x, y, z) => world.blockAt(x, y, z))) return false;
  }
  return true;
}

function reconstructStep(options: SearchOptions, store: NodeStore, node: number): PlannedStep | null {
  const finish = store.finish[node];
  if (finish) return finish.step;
  const parent = store.parent[node]!;
  if (parent === NO_NODE) throw new Error("A route node has no incoming movement.");
  const state = store.state[parent]!;
  const key = store.key[node]!;
  const remaining = store.remaining[node]!;
  const movements = options.context.catalogue.generate(state, { ...options.context, refusedDrop: undefined, refusedRisk: undefined }, digContextAt(options.context, state), routeFeetOf(store, parent));
  for (let index = 0; index < movements.length; index += 1) {
    if (movements.remainingScaffolds[index] !== remaining) continue;
    if (movements.hurtDrops[index] !== store.hurtDrops[node]) continue;
    if (packKey(movements.toX[index]!, movements.toY[index]!, movements.toZ[index]!) !== key) continue;
    if (!movements.settle(index)) continue;
    const step = movements.movement(index).step;
    const actualStart = store.parent[parent] === NO_NODE ? options.observedStart : undefined;
    if (!rootMovementRetainsSupport(step, actualStart, options.context.world)) continue;
    return step;
  }
  return null;
}

/** A route, and the step needing the caller's consent it was cut before, when it was. */
export type CutRoutePlan = RoutePlan & { readonly cutBefore?: PlannedStep };

/** Drop the first step that needed the caller's consent and everything after it; returns that step. */
function cutBeforeConsent(steps: PlannedStep[]): PlannedStep | undefined {
  const held = steps.findIndex((step) => step.risk?.needsAccepted);
  return held < 0 ? undefined : steps.splice(held)[0];
}

/** The route to `node`, cut where it may not be walked; null when not one step of it holds in the world any more. */
export function buildPlan(
  options: SearchOptions,
  store: NodeStore,
  node: number,
  visited: number,
  complete: boolean,
): CutRoutePlan | null {
  const route = routeNodes(store, node);
  const steps: PlannedStep[] = [];
  for (const item of route) {
    const step = reconstructStep(options, store, item);
    // Baritone's Path.postProcess cuts a path at the first movement that
    // became impossible while calculation was running. The executor will
    // replan from this valid prefix instead of trusting stale search state.
    if (step === null) break;
    steps.push(step);
    if (step.hurtingDrop) break;
  }
  if (route.length > 0 && steps.length === 0) return null;
  // Only a route that reaches the goal is walked past a step that needed the caller's consent: a partial one stops before it.
  const whole = complete && (steps.length === route.length || endsOnHurtingGoal(options, store, route, steps));
  const cutBefore = whole ? undefined : cutBeforeConsent(steps);
  const endpoint = steps.length > 0 ? route[steps.length - 1]! : route.length > 0 ? store.parent[route[0]!]! : node;
  const dependencies = new Set<number>();
  for (const step of steps) {
    for (const condition of step.preconditions) {
      const { x, y, z } = condition.position;
      if (options.context.world.blockAt(x, y, z).kind === "loaded") {
        dependencies.add(blockKey(condition.position));
      }
    }
  }
  // Lava that flows in beside a route cell makes the route unsafe: its neighbours are dependencies too.
  for (const step of steps) for (const cell of lavaWatchCells(options.context.world, step.to)) dependencies.add(blockKey(cell));
  const endState = store.state[endpoint]!;
  return Object.freeze({
    id: `${options.id}:route:${visited}`,
    goalRevision: options.goal.revision,
    start: options.start.node.feet,
    end: endState.node.feet,
    endNode: endState.node,
    steps: Object.freeze(steps),
    dependencies,
    lavaDependencies: routeLavaDependencies(steps.map((step) => step.to)),
    totalCost: steps.reduce((total, step) => total + step.cost.total, 0),
    complete: whole,
    ...(cutBefore && { cutBefore }),
  });
}

/** Whether a route cut after its hurting drop already stands where the goal holds. */
function endsOnHurtingGoal(options: SearchOptions, store: NodeStore, route: readonly number[], steps: readonly PlannedStep[]): boolean {
  if (steps.at(-1)?.hurtingDrop === undefined) return false;
  const end = store.state[route[steps.length - 1]!]!;
  return options.goal.isSatisfied(end.node, end.overlay.view(options.context.world));
}
