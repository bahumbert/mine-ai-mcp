/**
 * Incremental A* over planning states.
 *
 * A planning state is where the bot's feet are, how many scaffold blocks it
 * has left, and the overlay of edits its route so far has predicted. Search
 * asks the catalogue for the edges out of each state, prices them with the
 * goal's heuristic (in ticks, the same unit as costs), and expands the
 * cheapest estimate first.
 *
 * It runs in slices. `advance` spends a small compute budget and returns a
 * `SearchUpdate`: progress, a complete route, a partial segment worth walking,
 * no path, a limit reached, stale, or cancelled. The run yields to the event
 * loop between slices so physics keeps running, and only compute time counts
 * against the search's timeouts.
 *
 * Nodes are indices into a `NodeStore` of columns; the `OpenSet` and the
 * `ArrivalFrontier` read the numbers they compare straight out of it. Partial
 * routes follow Baritone. `PartialRouteCandidates` keeps, for each of several
 * appetites for spending, the node the search would walk to if it had to
 * stop now; once one of them has travelled far enough the short primary
 * timeout applies, and on expiry a segment toward the strictest travelled
 * candidate is cut and returned. The frontier keeps the Pareto set of ways to
 * reach a cell with different scaffold counts, so scaffolds do not multiply
 * the graph. A route's own preconditions name the blocks a change to which
 * invalidates it; the run watches those.
 */
import type { ResolvedGoal } from "../goals/goal.js";
import type { PlannedStep, RoutePlan } from "../movements/movement.js";
import type { ClosestNodeEvidence, SearchLimitEvidence } from "../orchestration/outcome.js";
import { type PartialRouteCheckpoint, type SearchLimits, type SearchEvidence, SearchRefusals } from "./search-result.js";
import { lavaWatchCells, routeLavaDependencies } from "../world/lava-watch.js";
import { blockKey, packKey, type NavigationObservation, type WorldView } from "../world/world.js";
import { cutShortMayEndAt, partialNodeMayEndAt, routeMayEndAt } from "./route-end.js";
import { breakRemovesEdgeSupport } from "../world/body-support.js";
import type { GenerationContext, MovementCatalogue, PlanningState } from "../movements/catalogue.js";
import { digContextAt } from "./dig-context.js";
import { ArrivalFrontier } from "./arrival-frontier.js";
import { endsStrandedUnderWater } from "./stranded-segment.js";
import { countStartRefusals } from "./start-refusals.js";
import { NodeStore, bestHurtingArrival, routeFeetOf, routeNodes } from "./node-store.js";
import { startWaterRegion } from "./start-water.js";
import { OpenSet } from "./open-set.js";
import { MINIMUM_PARTIAL_ROUTE_BLOCKS, NO_NODE, PartialRouteCandidates, type ProgressSelection } from "./partial-route-candidates.js";

export type { SearchEvidence } from "./search-result.js";
export type SearchUpdate =
  | { readonly kind: "progress"; readonly evidence: SearchEvidence; readonly checkpoint?: PartialRouteCheckpoint }
  | {
      readonly kind: "segment_ready" | "complete";
      readonly plan: RoutePlan;
      readonly evidence: SearchEvidence;
      readonly checkpoint?: PartialRouteCheckpoint;
    }
  | {
      readonly kind: "no_path";
      readonly closest: ClosestNodeEvidence;
      readonly evidence: SearchEvidence;
      readonly checkpoint?: PartialRouteCheckpoint;
    }
  | {
      readonly kind: "limit";
      readonly limit: SearchLimitEvidence;
      readonly evidence: SearchEvidence;
      readonly checkpoint?: PartialRouteCheckpoint;
    }
  | { readonly kind: "stale"; readonly evidence: SearchEvidence }
  | { readonly kind: "cancelled"; readonly evidence: SearchEvidence };
export interface PlanningBudget {
  readonly maximumMilliseconds?: number;
  readonly maximumExpansions?: number;
}

export { MINIMUM_PARTIAL_ROUTE_BLOCKS };

/** What is true for the whole of one search: what the catalogue needs, and the catalogue itself. */
export interface SearchContext extends GenerationContext {
  readonly catalogue: MovementCatalogue;
}

interface SearchOptions {
  readonly id: string;
  readonly start: PlanningState;
  /** Physical root provenance, independent of its coordinates or predicted edits. */
  readonly observedStart?: NavigationObservation;
  readonly goal: Extract<ResolvedGoal, { kind: "active" }>;
  readonly context: SearchContext;
  readonly limits?: SearchLimits;
  readonly now?: () => number;
}

/** Keep the actual body's edge support until a movement has carried it elsewhere. */
function rootMovementRetainsSupport(step: PlannedStep, actualStart: NavigationObservation | undefined, world: WorldView): boolean {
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

/** Drop the first step that needed the caller's consent and everything after it. */
function cutBeforeConsent(steps: PlannedStep[]): void {
  const held = steps.findIndex((step) => step.risk?.needsAccepted);
  if (held >= 0) steps.length = held;
}

function buildPlan(
  options: SearchOptions,
  store: NodeStore,
  node: number,
  visited: number,
  complete: boolean,
): RoutePlan | null {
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
  if (!whole) cutBeforeConsent(steps);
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
  });
}

/** Whether a route cut after its hurting drop already stands where the goal holds. */
function endsOnHurtingGoal(options: SearchOptions, store: NodeStore, route: readonly number[], steps: readonly PlannedStep[]): boolean {
  if (steps.at(-1)?.hurtingDrop === undefined) return false;
  const end = store.state[route[steps.length - 1]!]!;
  return options.goal.isSatisfied(end.node, end.overlay.view(options.context.world));
}

/** What one attempt to cut a partial route yielded. */
type SegmentAttempt =
  | { readonly kind: "segment"; readonly plan: RoutePlan }
  /** A node was worth walking toward, but the movements to it no longer hold in the world. */
  | { readonly kind: "stale" }
  /** Nothing has travelled far enough to be worth walking. */
  | { readonly kind: "none" };

/**
 * Turn a partial-route selection into a committed segment, or refuse it.
 *
 * Baritone gives up rather than hand back a path that barely moves, and the
 * lowest-heuristic node is where that matters here. It is not a member of the
 * coefficient family, and with a target below it is reliably the node one step
 * up the column above that target — a tick of estimate bought with a movement
 * `maximumDrop` will not undo. Collection walked onto a canopy that way and
 * abandoned a drop and half a trunk. A `closest` that has genuinely travelled
 * is still worth committing; one that has not is refused.
 */
function attemptSegment(
  options: SearchOptions,
  store: NodeStore,
  selection: ProgressSelection,
  visited: number,
): SegmentAttempt {
  if (store.parent[selection.node] === NO_NODE) return { kind: "none" };
  if (selection.selectedBy === "closest" && (!selection.travelled || !partialNodeMayEndAt(store, selection.node, options.context.world, options.context.policy.maximumDrop))) return { kind: "none" };
  // Keep the useful endpoint that earned this selection. A fixed prefix can
  // end during a detour's initial retreat, where the next search cheaply walks
  // straight back and repeats the same detour forever.
  const plan = buildPlan(options, store, selection.node, visited, false);
  // A route whose first step needs the consent has nothing to walk; no world change made it so.
  if (plan && plan.steps.length === 0) return { kind: "none" };
  if (!plan || !cutShortMayEndAt(store, selection.node, plan.steps.length, options.context.world, options.context.policy.maximumDrop)) return { kind: "stale" };
  // Out of one breath of air at its end, under a roof: the search goes on (or fails) rather than commit the dive.
  if (!plan.complete && endsStrandedUnderWater(options.context.world, options.context.policy, plan)) return { kind: "none" };
  return { kind: "segment", plan };
}

/**
 * One incremental A* search, advanced a slice at a time.
 *
 * Construction seeds the open set with the start state; `advance` expands
 * until the slice's budget is spent or something terminal is known, and
 * reports it as a `SearchUpdate`. The search owns its node store, its open
 * set, its arrival frontier, its progress selector, and its evidence
 * counters, and nothing outside it touches them.
 */
export class IncrementalSearch {
  readonly #options: SearchOptions;
  readonly #context: SearchOptions["context"];
  readonly #now: () => number;
  /** The goal with its heuristic scaled by the policy's weight; nothing reads `options.goal` after construction. */
  readonly #goal: SearchOptions["goal"];
  readonly #store = new NodeStore();
  readonly #open = new OpenSet(this.#store);
  readonly #arrivals = new ArrivalFrontier(this.#store);
  readonly #root: number;
  readonly #candidates: PartialRouteCandidates;
  /** The lowest-progress node expanded so far, ties to the cheaper route; what a failure points at. */
  #closest: number;
  /** The cheapest goal-satisfying node generated so far, offered first when a partial route is cut. */
  #bestGoal = NO_NODE;
  #visited = 0;
  /** The largest Chebyshev distance of a visited node's feet cell from the root's (0 while only the root was visited). */
  #farthestVisited = 0;
  #generated = 1;
  #slices = 0;
  #computeMs = 0;
  #outsideRadius: number | null = null;
  #cancelled = false;
  readonly #refusals = new SearchRefusals();
  /** Set the first time a timeout finds nothing worth walking, so that checkpoint is reported once. */
  #unavailablePartialRouteReported = false;
  /** Selected nodes `attemptSegment` refused, with what selected them: the refusal is read from the node, so it stays until the search ends. */
  readonly #refused = new Map<number, ProgressSelection["selectedBy"]>();
  /** When the current slice began, and the checkpoint it will report if a timeout found no candidate. */
  #slice: { began: number; checkpoint: PartialRouteCheckpoint | undefined } = { began: 0, checkpoint: undefined };

  constructor(options: SearchOptions) {
    const region = options.observedStart && startWaterRegion(options.context.world, options.context.policy, options.start.node.feet);
    this.#context = { ...options.context, ...(region && region.size ? { startWater: region } : {}),
      refusedDrop: this.#refusals.refusedDrop, refusedRisk: this.#refusals.refusedRisk, refusedFarmland: this.#refusals.refusedFarmland };
    this.#options = { ...options, context: this.#context };
    this.#now = options.now ?? performance.now.bind(performance);
    // Goals report ticks, the same unit as costs, so nothing is converted here.
    // They used to report blocks and be scaled by the cheapest per-block edge,
    // which is admissible and far too weak: the cheapest edge is a deep drop at
    // about 2.85 ticks a block while ordinary travel costs four or five, so the
    // estimate under-promised on nearly every real route. Worse, it flattened
    // the axes — ten blocks up scored the same as ten blocks along, when it
    // costs more than twice as much — and `cavern-ore-return` went from 13
    // visited nodes to 6,230 and failed.
    this.#goal = { // a search starting in the dark pays extra for its dark steps: its estimate is scaled by the price's `heuristicScale` (the start's own price), fixed at its start
      ...options.goal,
      heuristic: (node) => options.goal.heuristic(node) * this.#context.policy.heuristicWeight * (this.#context.darkPrice?.heuristicScale ?? 1),
      progress: (node) => (options.goal.progress ?? options.goal.heuristic)(node) * this.#context.policy.heuristicWeight * (this.#context.darkPrice?.progressScale ?? this.#context.darkPrice?.heuristicScale ?? 1),
    };
    const heuristic = this.#goal.heuristic(options.start.node);
    this.#root = this.#store.add(
      blockKey(options.start.node.feet),
      options.start,
      0,
      heuristic,
      heuristic,
      0,
      NO_NODE,
      null,
    );
    this.#store.progress[this.#root] = this.#goal.progress!(options.start.node);
    this.#open.push(this.#root);
    this.#arrivals.keep(this.#root);
    this.#closest = this.#root;
    this.#candidates = new PartialRouteCandidates(this.#store, this.#root);
  }

  cancel(): void {
    this.#cancelled = true;
  }
  /** Expand until this slice's budget is spent or something terminal is known. */
  advance(budget: PlanningBudget = {}): SearchUpdate {
    this.#slices += 1;
    this.#slice = { began: this.#now(), checkpoint: undefined };
    const maxMs = budget.maximumMilliseconds ?? 8;
    const maxExpansions = budget.maximumExpansions ?? Number.POSITIVE_INFINITY;
    const store = this.#store;
    let expanded = 0;
    while (this.#open.size && expanded < maxExpansions && this.#now() - this.#slice.began < maxMs) {
      if (this.#cancelled) return { kind: "cancelled", evidence: this.#evidence() };
      const current = this.#open.pop();
      // A queued node that a cheaper arrival has since superseded, or that
      // the scaffold frontier has dominated, is skipped rather than deleted.
      if (store.finish[current] === null && !this.#arrivals.isLive(current)) continue;
      this.#visited += 1;
      this.#noteFarthest(current);
      expanded += 1;
      this.#noteClosest(current);
      if (store.finish[current] || routeMayEndAt(this.#goal, store.state[current]!.node, store.state[current]!.overlay.view(this.#context.world),
        store.parent[current] === NO_NODE ? null : store.feet(store.parent[current]!))) {
        return this.#finish(() => {
          const plan = buildPlan(this.#options, store, current, this.#visited, true);
          if (plan === null) return { kind: "stale", evidence: this.#evidence() };
          return {
            kind: plan.complete ? "complete" : "segment_ready",
            plan,
            evidence: this.#evidence(),
            checkpoint: this.#slice.checkpoint,
          };
        });
      }
      const limit = this.#limitReached();
      if (limit) return limit;
      this.#expand(current);
    }
    return this.#finish(() =>
      this.#open.size
        ? { kind: "progress", evidence: this.#evidence(), checkpoint: this.#slice.checkpoint }
        : this.#exhausted(),
    );
  }

  /** Every exit charges this slice's compute time to the search before the update is built. */
  #finish(build: () => SearchUpdate): SearchUpdate {
    this.#computeMs += this.#now() - this.#slice.began;
    return build();
  }
  #exhausted(): SearchUpdate {
    const hurting = bestHurtingArrival(this.#store, this.#arrivals);
    if (hurting !== NO_NODE) {
      const plan = buildPlan(this.#options, this.#store, hurting, this.#visited, false);
      if (plan && plan.steps.length > 0 && cutShortMayEndAt(this.#store, hurting, plan.steps.length, this.#context.world, this.#context.policy.maximumDrop) &&
        !endsStrandedUnderWater(this.#context.world, this.#context.policy, plan))
        return { kind: "segment_ready", plan, evidence: this.#evidence(), checkpoint: this.#slice.checkpoint };
    }
    const maximumRadius = this.#options.limits?.maximumRadius;
    if (maximumRadius !== undefined && this.#outsideRadius !== null) {
      const selection = this.#candidates.select(this.#bestGoal, this.#closest);
      const attempt = this.#attemptSelected(selection);
      if (attempt.kind === "stale") return { kind: "stale", evidence: this.#evidence() };
      if (attempt.kind === "segment")
        return {
          kind: "segment_ready",
          plan: attempt.plan,
          evidence: this.#evidence(),
          checkpoint: this.#slice.checkpoint,
        };
      return {
        kind: "limit",
        limit: {
          kind: "radius",
          limit: maximumRadius,
          observed: this.#outsideRadius,
          closest: this.#closestEvidence(),
        },
        evidence: this.#evidence(),
      };
    }
    const { world, policy } = this.#context;
    return {
      kind: "no_path",
      closest: this.#closestEvidence(),
      evidence: { ...this.#evidence(), startRefusals: countStartRefusals(world, policy, this.#store.feet(this.#root)) },
      checkpoint: this.#slice.checkpoint,
    };
  }

  /**
   * The short budget applies once a segment is worth walking; the long
   * budget applies while nothing is. The radius clips the frontier separately.
   */
  #limitReached(): SearchUpdate | undefined {
    const limits = this.#options.limits;
    if (!limits) return undefined;
    const spent = this.#computeMs + (this.#now() - this.#slice.began);
    const primary = limits.primaryTimeoutMs;
    if (this.#candidates.hasTravelled && primary !== undefined && spent >= primary) {
      const selection = this.#candidates.select(this.#bestGoal, this.#closest);
      const attempt = this.#attemptSelected(selection);
      if (attempt.kind === "segment") {
        return this.#finish(() => ({
          kind: "segment_ready",
          plan: attempt.plan,
          evidence: this.#evidence(),
          checkpoint: this.#partialRouteCheckpoint(primary, selection, "segment_ready"),
        }));
      }
      if (attempt.kind === "stale") return this.#finish(() => ({ kind: "stale", evidence: this.#evidence() }));
      if (!this.#unavailablePartialRouteReported) {
        this.#unavailablePartialRouteReported = true;
        this.#slice.checkpoint = this.#partialRouteCheckpoint(primary, selection, "no_progress_candidate");
      }
    }
    const failure = limits.failureTimeoutMs;
    if (failure !== undefined && spent >= failure) {
      const selection = this.#candidates.select(this.#bestGoal, this.#closest);
      const attempt = this.#attemptSelected(selection);
      if (attempt.kind === "stale") return this.#finish(() => ({ kind: "stale", evidence: this.#evidence() }));
      const checkpoint = this.#partialRouteCheckpoint(
        failure,
        selection,
        attempt.kind === "segment" ? "segment_ready" : "no_progress_candidate",
      );
      if (attempt.kind === "segment") {
        return this.#finish(() => ({
          kind: "segment_ready",
          plan: attempt.plan,
          evidence: this.#evidence(),
          checkpoint,
        }));
      }
      return this.#finish(() => ({
        kind: "limit",
        limit: { kind: "search_time", limit: failure, observed: Math.round(spent), closest: this.#closestEvidence() },
        evidence: this.#evidence(),
        checkpoint,
      }));
    }
    return undefined;
  }

  /**
   * `attemptSegment` for the selection, remembering a refusal. Past the primary budget the limit check asks for every
   * expanded node, usually about the same selected node, and a refusal costs a plan build plus a swim search; a
   * `segment` or `stale` answer ends the slice or the search, so only `none` is kept.
   */
  #attemptSelected(selection: ProgressSelection): SegmentAttempt {
    if (this.#refused.get(selection.node) === selection.selectedBy) return { kind: "none" };
    const attempt = attemptSegment(this.#options, this.#store, selection, this.#visited);
    if (attempt.kind === "none") this.#refused.set(selection.node, selection.selectedBy);
    return attempt;
  }

  #noteClosest(current: number): void {
    const store = this.#store;
    const closest = this.#closest;
    const heuristic = store.progress[current]!;
    const closestHeuristic = store.progress[closest]!;
    if (
      heuristic < closestHeuristic ||
      (heuristic === closestHeuristic && store.cost[current]! < store.cost[closest]!)
    ) {
      this.#closest = current;
    }
  }
  /** Clip generated nodes before they can enter either the open set or a partial plan. */
  #withinRadius(x: number, y: number, z: number): boolean {
    const maximum = this.#options.limits?.maximumRadius;
    if (maximum === undefined) return true;
    const start = this.#options.start.node.feet;
    const radius = Math.max(Math.abs(x - start.x), Math.abs(y - start.y), Math.abs(z - start.z));
    if (radius <= maximum) return true;
    this.#outsideRadius = Math.max(this.#outsideRadius ?? 0, radius);
    return false;
  }

  /** Ask the catalogue for every transition out of `current`; queue the ones that improve on a known arrival. */
  #expand(current: number): void {
    const context = this.#context;
    const store = this.#store;
    const state = store.state[current]!;
    const depth = store.depth[current]! + 1;
    const digContext = digContextAt(context, state);
    const actualStart = current === this.#root ? this.#options.observedStart : undefined;
    const finish = this.#goal.finish?.(state, context, digContext, actualStart);
    if (finish && this.#withinRadius(finish.to.x, finish.to.y, finish.to.z)) {
      const cost = store.cost[current]! + finish.cost;
      // A terminal excavation changes the world without changing feet. It
      // competes in the queue, but is not another arrival at that feet cell.
      const terminal = store.add(
        blockKey(finish.to),
        finish.state,
        cost,
        this.#goal.heuristic(finish.state.node),
        cost,
        depth,
        current,
        finish,
      );
      store.progress[terminal] = this.#goal.progress!(finish.state.node);
      if (this.#bestGoal === NO_NODE || cost < store.cost[this.#bestGoal]!) this.#bestGoal = terminal;
      this.#open.push(terminal);
      this.#generated += 1;
    }
    // The catalogue's rows are read by index, and a movement is only made for
    // a row that improves on a known arrival; about half of them do not.
    const movements = context.catalogue.generate(state, context, digContext, routeFeetOf(store, current));
    for (let index = 0; index < movements.length; index += 1) {
      const x = movements.toX[index]!;
      const y = movements.toY[index]!;
      const z = movements.toZ[index]!;
      if (!this.#withinRadius(x, y, z)) continue;
      const key = packKey(x, y, z);
      const cost = store.cost[current]! + movements.cost[index]!;
      if (this.#arrivals.dominated(key, movements.remainingScaffolds[index]!, cost, movements.hurtDrops[index]!)) continue;
      // Only now is the row's sight settled: whether its digs can be seen is
      // the dear part of a dig and can only refuse the row, never reprice it,
      // so the rows a known arrival beats are never asked.
      if (!movements.settle(index)) continue;
      const movement = movements.movement(index);
      if (actualStart && !rootMovementRetainsSupport(movement.step, actualStart, context.world)) continue;
      this.#generated += 1;
      const arrival = movement.state;
      const heuristic = this.#goal.heuristic(arrival.node);
      const node = store.add(key, arrival, cost, heuristic, cost + heuristic, depth, current, null);
      store.progress[node] = this.#goal.progress!(arrival.node);
      this.#arrivals.keep(node);
      if (routeMayEndAt(this.#goal, arrival.node, arrival.overlay.view(context.world), store.feet(current)) && (this.#bestGoal === NO_NODE || cost < store.cost[this.#bestGoal]!)) {
        this.#bestGoal = node;
      }
      if (partialNodeMayEndAt(store, node, context.world, context.policy.maximumDrop)) this.#candidates.consider(node);
      this.#open.push(node);
    }
  }

  #evidence(): SearchEvidence {
    return {
      queued: this.#open.size, visited: this.#visited, farthestVisited: this.#farthestVisited, generated: this.#generated,
      slices: this.#slices, computeMs: this.#computeMs,
      ...this.#refusals.evidence(),
    };
  }
  #noteFarthest(node: number): void {
    const root = this.#store.feet(this.#root);
    const feet = this.#store.feet(node);
    this.#farthestVisited = Math.max(this.#farthestVisited, Math.abs(feet.x - root.x), Math.abs(feet.y - root.y), Math.abs(feet.z - root.z));
  }
  #nodeEvidence(node: number) {
    const store = this.#store;
    return {
      position: store.feet(node),
      heuristic: store.heuristic[node]!,
      routeCost: store.cost[node]!,
      depth: store.depth[node]!,
    };
  }
  #partialRouteCheckpoint(
    threshold: number,
    selection: ProgressSelection,
    outcome: PartialRouteCheckpoint["outcome"],
  ): PartialRouteCheckpoint {
    const nearest = this.#candidates.nearest;
    const permissive = this.#candidates.mostPermissive;
    return {
      threshold,
      outcome,
      selectedBy: selection.selectedBy,
      openNodes: this.#open.size,
      start: this.#nodeEvidence(this.#root),
      closest: this.#nodeEvidence(this.#closest),
      selected: this.#nodeEvidence(selection.node),
      ...(nearest !== NO_NODE && { closestGenerated: this.#nodeEvidence(nearest) }),
      ...(permissive && {
        mostPermissiveProgress: {
          coefficient: permissive.coefficient,
          score: permissive.score,
          requiredBelow: this.#store.progress[this.#root]!,
          node: this.#nodeEvidence(permissive.node),
        },
      }),
    };
  }

  #closestEvidence(): ClosestNodeEvidence {
    return {
      position: this.#store.feet(this.#closest),
      heuristic: this.#store.heuristic[this.#closest]!,
      routeCost: this.#store.cost[this.#closest]!,
      basis: "best_heuristic_search_node",
      ...(!this.#candidates.travelled(this.#closest) && { withinStartBlocks: MINIMUM_PARTIAL_ROUTE_BLOCKS }),
    };
  }
}
