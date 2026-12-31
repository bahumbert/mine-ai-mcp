/**
 * Admission: one navigation run at a time, and the handle that observes it.
 *
 * The navigator decides who may move the bot. It does not search, and it does
 * not execute — those belong to `search/` and `execution/`.
 */
import type { NavigationBot } from "../bot.js";
import type { SupportedWalkGuard } from "../execution/movement-controller.js";
import { ExpectedMutationLedger } from "../execution/mutations.js";
import type { Goal } from "../goals/goal.js";
import { FailedEdges } from "./failed-edges.js";
import type { HurtingDropOption } from "./hurting-drop.js";
import { LeftOpenPassages } from "../execution/left-open-passages.js";
import { OpenedPassages, leftPassage, type LeftGate } from "../execution/opened-passages.js";
import { createMovementCatalogue, type MovementCatalogue } from "../movements/catalogue.js";
import type { MovementPolicy } from "../movements/policy.js";
import type { SearchLimits } from "../search/search-result.js";
import type { RouteAdmission, RouteAdmissionProvider } from "../route-admission.js";
import type { StepFieldProvider } from "../step-field.js";
import { silentTelemetry, type TelemetrySink } from "../telemetry/index.js";
import type { BlockPosition, WorldView } from "../world/world.js";
import { NavigationRun, type RunContext } from "./navigation-run.js";
import { createRunScopedBot } from "./run-scoped-bot.js";
import type { RouteCarry } from "./route-carry.js";
import type { NavigationOutcome, NavigationStatus } from "./outcome.js";
import type {
  HurtingDropRetry,
  NavigationArrival,
  NavigationArrivalResult,
  NavigationCalculationFailureEvent,
  NavigationCalculationFailureResult,
  NavigationSearchSettled,
} from "./process-events.js";

export interface NavigationRequest {
  readonly goal: Goal;
  readonly policy: MovementPolicy;
  /** Additional run-local veto; cannot waive the shared runtime obligation or interrupt an executing operation. */
  readonly routeAdmission?: RouteAdmissionProvider;
  readonly supportedWalkGuard?: SupportedWalkGuard;
  /**
   * Resolve a reached spatial goal without necessarily ending this run.
   *
   * Ordinary navigation omits this and completes on arrival. A process such
   * as mining can pause movement, act at the reached cell, then continue with
   * the same dynamic goal and run lifetime.
   */
  readonly onArrival?: (arrival: NavigationArrival) => NavigationArrivalResult | Promise<NavigationArrivalResult>;
  /**
   * Resolve an inline calculation failure without necessarily ending this run.
   *
   * Baritone reports `CALC_FAILED` to the active process. Mining uses that
   * event to blacklist the closest target from the player's current position,
   * revise its composite goal, and continue under the same pathing lifetime.
   */
  readonly onCalculationFailure?: (
    event: NavigationCalculationFailureEvent,
  ) => NavigationCalculationFailureResult | Promise<NavigationCalculationFailureResult>;
  /**
   * Told once per terminal calculation of this run's searches, foreground or plan-ahead: complete, partial or failed.
   * Synchronous, with no wait, deadline or ownership: an observation, never a decision. Omitted, nothing changes.
   */
  readonly onSearchSettled?: (search: NavigationSearchSettled) => void;
  /** Told the cell and the state id it had of each break the server confirmed for this run, once, including a pinned body's ceiling break. Synchronous; omitted, nothing changes. */
  readonly onBreakConfirmed?: (cell: BlockPosition, stateId: number) => void;
  /**
   * Starts the run as an escape: the bot's style rule against digging straight down is set aside from the first
   * search (every safety rule stays), for a caller that knows the bot is pinned. Without it, a run sets the rule aside
   * once on its own after a search finds the start shut in by that rule alone.
   */
  readonly escape?: boolean;
  /**
   * The run's costly last resorts: after an escape's ordinary searches fail, one surviving dry fall per segment, and beside
   * farmland one landing on it, unless disabled. A function is read when one would arm, so a caller can decide from the
   * state its first searches left; it is given the failure's `held` (`process-events.ts` `isHeld`).
   */
  readonly hurtingDropRetry?: boolean | HurtingDropRetry;
  /**
   * Present, a held walk searches once more, only to name the drop below it (`hurting-drop.ts`). With a consent, a run that is
   * not an escape may also take one such drop, never past the consent's damage or the danger line.
   */
  readonly hurtingDrop?: HurtingDropOption;
  /** Stops the run; the abort reason becomes the stopped outcome's reason. */
  readonly signal?: AbortSignal;
  /** Search budget used while the bot is waiting for its first route or a replan. */
  readonly searchLimits?: SearchLimits;
  /** Larger plan-ahead budget used while the current partial route is already being walked. */
  readonly continuationSearchLimits?: SearchLimits;
  /**
   * Opts this run out of the registered step field.
   *
   * `null` opts out and is the only value a caller can supply, because
   * supplying a field of its own is not something a request may do. Absent, or
   * undefined, means the registered provider. The field is a standing property
   * of the runtime so that every route gets it without wiring, and the routes
   * that must not have it - combat walking toward the thing the field prices -
   * say so here.
   */
  readonly stepField?: null | undefined;
  /**
   * Opts this run out of the dark price (`MovementPolicy.darkStepPrice`: a dark cell costs twice). `false` is the only value a caller can
   * supply. Every ordinary walk pays; what must walk at the old prices says so here: an evade, a fight's own steps, the End, a flight.
   * An `escape` run is never priced either.
   */
  readonly darkCost?: false | undefined;
  /** Told of each block this run's route placed (scaffold) once the world confirmed it, with its block state; also of a placement whose click went out when the run was cut (the block may stand, or not: the caller digs what it finds). */
  readonly onPlacement?: (placement: { readonly position: BlockPosition; readonly stateId: number }) => void;
  /**
   * `false` leaves the doors an earlier run left open where they are, for a caller that closes them itself: the run takes none
   * of them, and still hands back the doors it opens. Absent, the run closes each one it can before its first step, and forgets
   * the ones it cannot.
   */
  readonly closeLeftOpen?: false;
  /**
   * A holder the caller shares across the runs of one attempt: a run stopped with a route committed leaves it there, and the
   * next walks what is left of it without a search when `takeCarried` allows. Absent, every run searches.
   */
  readonly routeCarry?: RouteCarry;
}

export interface NavigationHandle {
  readonly runId: string;
  readonly outcome: Promise<NavigationOutcome>;
  cancel(reason?: string): void;
}

export type NavigationAdmission =
  | { readonly kind: "started"; readonly handle: NavigationHandle }
  | { readonly kind: "busy"; readonly activeRunId: string };

export interface Navigator {
  startRun(request: NavigationRequest): NavigationAdmission;
  /**
   * Register the one provider every search here asks for its step field.
   *
   * Registered rather than passed per call: avoidance is a property of the bot,
   * not of one route, and a per-call option would be one more thing for every
   * caller to remember and for a model to get wrong.
   */
  setStepFieldProvider(provider: StepFieldProvider): void;
  /**
   * Register the one provider every run asks, at each route commit and step boundary, for the caller's route veto.
   *
   * Registered like the step field, and read afresh each time (null clears it): the obligation it enforces appears and
   * ends outside navigation, and a run never learns who holds it.
   */
  setRouteAdmissionProvider(provider: RouteAdmissionProvider | null): void;
  /**
   * Gates opened outside navigation that the caller leaves open: the next run closes them as it closes a gate a run left open.
   * A gate whose use has no answer yet is named `unanswered` and waited for (`leftPassage` says which are kept). Returns how many were kept.
   */
  keepLeftOpen(gates: readonly LeftGate[]): number;
  /** Whether a use of the gate at `position`, in the bot's dimension, still waits for its answer, counted on the server's ticks: send no second one. */
  awaitsUse(position: BlockPosition): boolean;
  /** Forgets the answered uses of the gate at `position` (`OpenedPassages.settle`): called right before a new use of it goes out. */
  settle(position: BlockPosition): void;
  readonly active: NavigationStatus | null;
  cancelActive(reason?: string): void;
  terminateActive(reason: string): void;
  /**
   * Stop the active run and free admission now, without waiting for it to settle: its owner is gone and it waits for a
   * physics tick that does not come (run 14b). Its control stays aborted, so it stops at its first check if ticks return.
   */
  abandonActive(reason: string): void;
}

/** What every run of one navigator shares: one per bot, so what one bot's routes failed on is not another's to avoid. */
interface SharedRunState {
  readonly catalogue: MovementCatalogue;
  readonly ledger: ExpectedMutationLedger;
  readonly failedEdges: FailedEdges;
  /** The doors each finished run left open, which the next run of this bot closes before its first step. */
  readonly leftOpen: LeftOpenPassages;
  readonly telemetry: TelemetrySink;
  readonly stepFieldProvider: StepFieldProvider | null;
  /** Read through this each time: a provider registered after a run starts still reaches its next commit. */
  readonly routeAdmission: () => RouteAdmission | null;
}

/** Read both obligations at each check, short-circuiting on the shared refusal before consulting the request. */
function composeRouteAdmission(global: RouteAdmissionProvider, local: RouteAdmissionProvider | undefined): RouteAdmissionProvider {
  if (!local) return global;
  return () => ({
    refuteEndpoints: (plan, world) => global()?.refuteEndpoints?.(plan, world) ?? local()?.refuteEndpoints?.(plan, world) ?? null,
    check: (plan, world) => global()?.check(plan, world) ?? local()?.check(plan, world) ?? null,
  });
}

function createRunContext(
  dependencies: { readonly world: WorldView; readonly bot: NavigationBot; readonly now?: () => number },
  shared: SharedRunState,
  request: NavigationRequest,
  runId: string,
  control: AbortController,
): { readonly context: RunContext; readonly revoke: () => void; readonly passages: OpenedPassages } {
  const scoped = createRunScopedBot(dependencies.bot);
  // Built here, not by the run, so the navigator keeps the same registry to hand its open gates on when the run is abandoned.
  // A run that asks not to close inherited gates takes none of them, but still hands back the gates it opens (a flee or a fight never stops for one).
  const passages = new OpenedPassages(
    dependencies.world,
    dependencies.bot.observe().dimension,
    shared.leftOpen,
    request.closeLeftOpen !== false,
    () => dependencies.bot.worldAge?.(),
  );
  const context: RunContext = {
    passages,
    runId,
    world: dependencies.world,
    bot: scoped.bot,
    isRevoked: () => scoped.revoked,
    catalogue: shared.catalogue,
    ledger: shared.ledger,
    failedEdges: shared.failedEdges,
    now: dependencies.now,
    telemetry: shared.telemetry,
    signal: request.signal ? AbortSignal.any([request.signal, control.signal]) : control.signal,
    // The request either opted out with an explicit null, or said nothing
    // and gets whatever is registered - which is itself null until the
    // session registers one.
    stepField: request.stepField === null ? null : shared.stepFieldProvider,
    routeAdmission: composeRouteAdmission(shared.routeAdmission, request.routeAdmission),
  };
  return { context, revoke: scoped.revoke, passages };
}

/** The one run holding admission: it, its own stop, the withdrawal of its view of the bot, and the doors it opened. */
type ActiveRun = {
  readonly run: NavigationRun;
  readonly control: AbortController;
  readonly revoke: () => void;
  readonly passages: OpenedPassages;
};

/** Keeps the gates a caller left open, as the navigator's own leftover doors (`leftPassage`: which of them). */
function keepLeftOpenGates(
  dependencies: { readonly world: WorldView; readonly bot: NavigationBot },
  leftOpen: LeftOpenPassages,
  gates: readonly LeftGate[],
): number {
  const kept = gates.flatMap((gate) => leftPassage(dependencies.world, gate, () => dependencies.bot.worldAge?.()) ?? []);
  const dimension = dependencies.bot.observe().dimension;
  leftOpen.keep(kept.map((entry) => ({ ...entry, dimension })));
  return kept.length;
}

/**
 * What a sender of a gate use outside a run asks of the navigator. Both are answered in the bot's dimension: by the run holding admission for its
 * own gates, else by an instance that takes none from the registry.
 */
function outsideUses(
  dependencies: { readonly world: WorldView; readonly bot: NavigationBot },
  leftOpen: LeftOpenPassages,
  running: () => OpenedPassages | undefined,
): Pick<Navigator, "awaitsUse" | "settle"> {
  const passages = (): OpenedPassages => {
    const dimension = dependencies.bot.observe().dimension;
    const own = running();
    return own?.dimension === dimension ? own : new OpenedPassages(dependencies.world, dimension, leftOpen, false, () => dependencies.bot.worldAge?.());
  };
  return { awaitsUse: (position) => passages().awaitsUse(position), settle: (position) => passages().settle(position) };
}

export function createNavigator(dependencies: {
  readonly world: WorldView;
  readonly bot: NavigationBot;
  readonly catalogue?: MovementCatalogue;
  readonly telemetry?: TelemetrySink;
  readonly createId?: () => string;
  /** The monotonic clock the failed-edge memory expires by; tests move it. */
  readonly now?: () => number;
}): Navigator {
  let active: ActiveRun | undefined;
  let activeStatus: NavigationStatus | null = null;
  let sequence = 0;
  const ledger = new ExpectedMutationLedger();
  // One memory per navigator, which is one per bot: what one bot's routes failed on is not another's to avoid.
  const failedEdges = new FailedEdges(dependencies.now);
  // One set of open doors per navigator too: the gates a finished run left open are the next run's to close.
  const leftOpen = new LeftOpenPassages();
  const handOff = (passages: OpenedPassages) => passages.handOff(dependencies.bot.observe());
  const catalogue = dependencies.catalogue ?? createMovementCatalogue();
  const telemetry = dependencies.telemetry ?? silentTelemetry;
  const createId = dependencies.createId ?? (() => `navigation-${Date.now()}-${++sequence}`);
  let stepFieldProvider: StepFieldProvider | null = null;
  let routeAdmissionProvider: RouteAdmissionProvider | null = null;
  return {
    get active() {
      return activeStatus;
    },
    setStepFieldProvider(provider) {
      stepFieldProvider = provider;
    },
    setRouteAdmissionProvider(provider) {
      routeAdmissionProvider = provider;
    },
    keepLeftOpen: (gates) => keepLeftOpenGates(dependencies, leftOpen, gates),
    ...outsideUses(dependencies, leftOpen, () => active?.passages),
    startRun(request: NavigationRequest): NavigationAdmission {
      if (active) return { kind: "busy", activeRunId: active.run.context.runId };
      const runId = createId();
      // The navigator's own stop, composed with the caller's: the run sees one
      // signal and never learns who aborted it.
      const control = new AbortController();
      const shared = { catalogue, ledger, failedEdges, leftOpen, telemetry, stepFieldProvider, routeAdmission: () => routeAdmissionProvider?.() ?? null };
      const { context, revoke, passages } = createRunContext(dependencies, shared, request, runId, control);
      const run = new NavigationRun({
        context,
        request,
        status: (status) => {
          if (active?.run === run) activeStatus = status;
        },
        release: () => {
          if (active?.run === run) active = undefined;
        },
      });
      active = { run, control, revoke, passages };
      const outcome = run.execute();
      // Once the outcome is decided and cleanup has run, the doors it left open go to the next run of this bot.
      void outcome.then(() => handOff(passages), () => handOff(passages));
      return { kind: "started", handle: { runId, outcome, cancel: (reason = "cancelled") => control.abort(reason) } };
    },
    cancelActive(reason = "cancelled") {
      active?.control.abort(reason);
    },
    terminateActive(reason) {
      active?.control.abort(reason);
      active?.run.terminate();
    },
    abandonActive(reason) {
      active?.control.abort(reason);
      active?.run.terminate();
      try {
        // Before admission is freed: the old run's holds go and its later writes become no-ops, so the next run's body is its own.
        if (active) handOff(active.passages);
        active?.revoke();
      } finally {
        active = undefined;
        activeStatus = null;
      }
    },
  };
}
