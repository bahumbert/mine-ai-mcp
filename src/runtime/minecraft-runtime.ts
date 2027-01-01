import { ProtectedRegionStore } from "../bot-data/protected-regions.js";
import { regionProviderFor } from "../bot-data/shared-regions.js";
import { setProtectedRegionsProvider } from "../world/protected-regions.js";
import { SignMemory } from "../bot-data/sign-claims.js";
import { setSignClaimsProvider, setSignScanner } from "../world/claim-provider.js";
import { attachSignWatch, DEFAULT_SIGN_SETTINGS, type SignSettings } from "./sign-watch.js";
import { attachZoneWatch } from "./zone-watch.js";
import type { BlockHighlighter } from "@aibengineering/minecraft-block-highlighter";
import type { Bot } from "mineflayer";
import type { Action, ActionOutput, ActionResult } from "../actions/index.js";
import { createActions, StrongholdEyeFlights } from "../actions/index.js";
import { AsyncActions, ExecutionStore, openExecutionRecords, type ExecutionRecord } from "../session/async-actions.js";
import {
  readRequestIncidents,
  type IncidentReference,
  type IncidentRetention,
} from "../bot-data/incident-log.js";
import {
  createFightEvents,
  installMinecraftKnowledge,
  readNotificationSummary,
  recordActionRequest,
  recordActionResponse,
  SqlBotData,
  type ActionCallStatus,
  type ActionRequestInput,
  type ActionResponseInput,
  type BotDataScopeKind,
  type NotificationSummary,
  type SqlBotDataOptions,
} from "../bot-data/index.js";
import { observeIncidents, type IncidentWriter } from "../diagnostics/incident-observer.js";
import type { IncidentProvenance } from "../diagnostics/incident-recorder.js";
import { ExecutionScope } from "../execution/execution-scope.js";
import { RouteOutcomes, type NavigationRuntime } from "../navigation/index.js";
import { createForegroundNavigation } from "./foreground-cover.js";
import type { StepFieldProvider } from "../navigation/step-field.js";
import { ActionRunner, type ActionRunnerStatus } from "../session/action-runner.js";
import { watchConnectionEnd } from "./connection-end.js";
import { createPinnedEscape } from "../session/pinned-escape.js";
import { PinnedWatch } from "../session/pinned-watch.js";
import { serverTickPace } from "../world/server-tick-pace.js";
import { swingReadiness } from "../survival/weapons/swing-readiness.js";
import { ReflexDriver } from "../survival/control/driver.js";
import type { SurvivalReceipt, SurvivalStatus } from "../survival/evidence/contract.js";
import { attachSurvivalReceipts } from "../survival/evidence/receipts.js";
import { SurvivalObserver } from "../survival/evidence/status.js";
import { createCombatController, type CombatController } from "../survival/index.js";
import { CombatPerception } from "../survival/perception/combat/observations.js";
import { dropMarksOnDeath, FoeMarks } from "../survival/state/foe-marks.js";
import { isInWater } from "../survival/perception/body.js";
import { createRuntimeResources } from "./runtime-resources.js";
import { createFootingClaim } from "../survival/control/combat/context.js";
import { FootingRecovery } from "../survival/responses/footing.js";
import { attachSessionFrontier, type SessionFrontier, type SessionFrontierStatus } from "./frontier.js";
import { createRuntimeActions, recordCombatDecisions, recordExecutionEvents, watchDimensionChanges } from "./runtime-wiring.js";
import { observeCombatResourceEvents } from "./combat-resource-events.js";
import { currentVehicle, recoverPhysics } from "../actions/navigate/vehicle-sync.js";
import { watchGhostBlocks } from "./ghost-block.js";
import { placeOffsetShapes } from "./offset-shapes.js";
import { watchServerSeat } from "../actions/navigate/server-seat-watch.js";
import { observeReflexActivity } from "./reflex-activity.js";
import type { ChatCommandRing } from "./chat-commands.js";
import { openStoreListening } from "./open-store-listening.js";
import { snapshotTools } from "../world/tool-tiers.js";
import { carriedCounts } from "../session/reflex-inventory.js";
import { attachReflexes } from "./attach-reflexes.js";
import {
  notifySurvivalReceipt,
  observeBotEvents,
  openIncidents,
  type BodyIncidents,
} from "./runtime-incidents.js";

export interface MinecraftRuntimeOptions {
  readonly botData: SqlBotDataOptions;
  readonly onSurvivalReceipt?: (receipt: SurvivalReceipt) => void;
  readonly highlighter?: BlockHighlighter;
  readonly debugExecuteJavaScript?: boolean;
  readonly collectionRandom?: () => number;
  readonly onDisconnect?: (reason: string) => void;
  /** The bot-data store stopped for good: nothing can be saved or read until the process starts again. */
  readonly onStoreStopped?: (cause: string) => void;
  /** Set: incoming lines that are command lines for the launcher (`!bots`) go to `chatCommands`, not the event log. */
  readonly chatCommandPrefix?: string | null;
  /** A replacement receives the same perception, footing and budgets as every reflex. */
  readonly createCombatController?: typeof createCombatController;
  /** The pinned-bot watch (ten minutes in one place by default); a scenario shortens the window to see it within seconds. */
  readonly pinned?: { readonly windowMs: number };
  /** Optional field replacement for controlled navigation comparisons. */
  readonly stepFieldProvider?: StepFieldProvider;
  /** The sign watch's scan and claim settings (host flags `--sign-*`, `--claim-*`); absent: `DEFAULT_SIGN_SETTINGS`. */
  readonly signs?: SignSettings;
  /**
   * The bot also reads the protected regions the other bots of its world wrote in their own files (host flag
   * `--share-regions`). Absent or false: no file of another bot is opened and the bot knows its own regions only.
   */
  readonly shareRegions?: boolean;
  /** The host supplies process/source identity; scenario callers may select their artifact directory. */
  readonly incidents?: {
    readonly directory?: string;
    readonly provenance?: IncidentProvenance;
    readonly retention?: IncidentRetention;
    /** Replaces the artifact file write (a test passes one that touches no disk); absent: the file write. */
    readonly write?: IncidentWriter;
  };
}

type RuntimeRun = <Name extends string, Request, Result extends ActionResult>(
  definition: Action<Name, Request, Result>,
  input: unknown,
  signal?: AbortSignal,
  requestId?: number,
  actionId?: string,
) => Promise<ActionOutput<Name, Result>>;

export interface MinecraftRuntimeStatus extends ActionRunnerStatus {
  readonly foreground: ReturnType<AsyncActions["status"]>;
  readonly survival: SurvivalStatus;
  readonly combat: { targetId: number; execution: ReturnType<CombatController["execution"]> } | null;
  readonly survivalPolicy: import("../survival/policy/contract.js").PolicySnapshot;
  readonly incidents: ReturnType<ReturnType<typeof observeIncidents>["status"]>;
  readonly frontier: SessionFrontierStatus;
  readonly botData: {
    readonly persistence: "persistent" | "temporary";
    readonly scope: BotDataScopeKind;
    readonly file: string | null;
    readonly diagnostics: ReturnType<SqlBotData["diagnostics"]>;
  };
}

export interface MinecraftRuntime extends AsyncDisposable {
  readonly asyncActions: AsyncActions;
  readonly actions: ReturnType<typeof createActions>;
  readonly run: RuntimeRun;
  readRequestIncidents(requestId: number): Promise<IncidentReference[]>;
  captureIncident(): ReturnType<ReturnType<typeof observeIncidents>["capture"]>;
  /** Developer/scenario synchronization; normal MCP replies never wait on diagnostic I/O. */
  flushIncidents(): Promise<void>;
  /** Observe navigation without acquiring its physical controls. */
  readonly navigation: Pick<NavigationRuntime, "onEvent">;
  /** The command lines kept out of the event log; null when the host has no chat command prefix. */
  readonly chatCommands: ChatCommandRing | null;
  notificationSummary(): Promise<NotificationSummary>;
  /** Resolves once the request row is written: the caller's reply carries the id. */
  recordActionRequest(request: ActionRequestInput): Promise<number>;
  /** Resolves once the response row is written; the reply waits for it. */
  recordActionResponse(response: ActionResponseInput): Promise<void>;
  /** The newest MCP calls, newest first, so an observer polling /health can show what the bot was asked and why. */
  recentCalls(): ActionCall[];
  status(): MinecraftRuntimeStatus;
  disconnect(reason: string): void;
  close(): Promise<void>;
}

/**
 * How many calls the runtime keeps for observers. Enough to read the run-up to
 * whatever is on screen; a session's full history belongs to the call log.
 */
const RECENT_CALL_LIMIT = 8;
/** An action that owns the body with no physics tick for this long fails RUNTIME_PHYSICS_STALLED (ticks come 20 times a second). */
const PHYSICS_STALL_MS = 30_000;

export interface ActionCall {
  readonly requestId: number;
  readonly action: string;
  /** The call's own arguments, without the rationale and response format every call carries. */
  readonly arguments: Record<string, unknown>;
  readonly rationale: string;
  readonly requestedAt: string;
  readonly status: ActionCallStatus | null;
  readonly respondedAt: string | null;
  readonly durationMs: number | null;
}

/** The observers and controllers the runtime built that its own methods read, handed over together. */
interface RuntimeParts {
  readonly incidents: ReturnType<typeof observeIncidents>;
  readonly policy: import("../survival/state/survival-policy.js").SurvivalPolicyState;
  readonly connectionLost: (reason: string) => void;
  readonly combat: CombatController;
  readonly survival: SurvivalObserver;
  readonly chatCommands: ChatCommandRing | null;
  readonly openExecutions: readonly ExecutionRecord[];
}

class AttachedMinecraftRuntime implements MinecraftRuntime {
  readonly chatCommands: ChatCommandRing | null;
  readonly asyncActions: AsyncActions;
  readonly actions: ReturnType<typeof createActions>;
  readonly run: RuntimeRun;
  readonly navigation: Pick<NavigationRuntime, "onEvent">;

  readonly #bot: Bot;
  readonly #botData: SqlBotData;
  readonly #botDataScope: BotDataScopeKind;
  readonly #frontier: SessionFrontier;
  readonly #runner: ActionRunner;
  readonly #resources: AsyncDisposableStack;
  #closePromise: Promise<void> | undefined;
  /** Newest first, at most RECENT_CALL_LIMIT entries. */
  #recentCalls: ActionCall[] = [];

  constructor(
    bot: Bot,
    botData: SqlBotData,
    botDataScope: BotDataScopeKind,
    frontier: SessionFrontier,
    runner: ActionRunner,
    actions: ReturnType<typeof createActions>,
    navigation: NavigationRuntime,
    resources: AsyncDisposableStack,
    private readonly parts: RuntimeParts,
  ) {
    const { incidents, policy, survival } = parts;
    this.chatCommands = parts.chatCommands;
    this.#bot = bot;
    this.#botData = botData;
    this.#botDataScope = botDataScope;
    this.#frontier = frontier;
    this.#runner = runner;
    this.#resources = resources;
    this.actions = actions;
    this.navigation = { onEvent: navigation.onEvent };
    this.run = async (definition, input, signal, requestId, actionId) => {
      incidents.recorder.record("request_started", { requestId: requestId ?? null, action: definition.name });
      using execution = new ExecutionScope({
        bot: bot.username,
        operation: definition.name,
        targetId: null,
        requestId: requestId ?? null,
        ...(actionId ? { actionId } : {}),
      });
      const output = await execution.run("execute", () => runner.run(definition, input, signal, requestId, actionId));
      incidents.recorder.record("request_settled", {
        requestId: requestId ?? null,
        action: definition.name,
        status: output.result.status,
        interruptions: output.interruptions ?? [],
      });
      const status = survival.snapshot();
      return {
        ...output,
        survivalPolicy: policy.snapshot(),
        survival: { ...status, request: output.request ?? status.request },
      };
    };
    this.asyncActions = new AsyncActions(runner, this.run, new ExecutionStore(botData, bot.username), parts.openExecutions);
  }

  readRequestIncidents(requestId: number): Promise<IncidentReference[]> {
    return readRequestIncidents(this.#botData, requestId);
  }

  captureIncident(): ReturnType<ReturnType<typeof observeIncidents>["capture"]> {
    if (this.#closePromise) return Promise.resolve({ kind: "failed", error: "The Minecraft runtime is closed." });
    return this.parts.incidents.capture();
  }

  flushIncidents(): Promise<void> {
    return this.parts.incidents.recorder.flush();
  }

  notificationSummary(): Promise<NotificationSummary> {
    return readNotificationSummary(this.#botData, this.#bot.username);
  }

  async recordActionRequest(request: ActionRequestInput): Promise<number> {
    const requestId = await recordActionRequest(this.#botData, this.#bot.username, request);
    const raw = typeof request.request === "object" && request.request !== null ? request.request : {};
    const callArguments = Object.fromEntries(
      Object.entries(raw).filter(([key]) => key !== "rationale" && key !== "response_format"),
    );
    this.#recentCalls.unshift({
      requestId,
      action: request.actionName,
      arguments: callArguments,
      rationale: request.rationale,
      requestedAt: request.requestedAt,
      status: null,
      respondedAt: null,
      durationMs: null,
    });
    this.#recentCalls.length = Math.min(this.#recentCalls.length, RECENT_CALL_LIMIT);
    return requestId;
  }

  async recordActionResponse(response: ActionResponseInput): Promise<void> {
    await recordActionResponse(this.#botData, response);
    const index = this.#recentCalls.findIndex((call) => call.requestId === response.requestId);
    if (index === -1) return;
    this.#recentCalls[index] = {
      ...this.#recentCalls[index]!,
      status: response.status,
      respondedAt: response.respondedAt,
      durationMs: response.durationMs,
    };
  }

  recentCalls(): ActionCall[] {
    return [...this.#recentCalls];
  }

  status(): MinecraftRuntimeStatus {
    return {
      ...this.#runner.status(),
      foreground: this.asyncActions.status(),
      survival: this.parts.survival.snapshot(),
      combat: this.parts.combat.activeEngagement()
        ? { targetId: this.parts.combat.activeEngagement()!.targetId, execution: this.parts.combat.execution() }
        : null,
      survivalPolicy: this.parts.policy.snapshot(),
      frontier: this.#frontier.status(),
      incidents: this.parts.incidents.status(),
      botData: {
        persistence: this.#botData.location.kind,
        scope: this.#botDataScope,
        file: this.#botData.location.kind === "persistent" ? this.#botData.location.file : null,
        diagnostics: this.#botData.diagnostics(),
      },
    };
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#stopEverything();
    return this.#closePromise;
  }

  disconnect(reason: string): void {
    this.parts.connectionLost(reason);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async #stopEverything(): Promise<void> {
    this.#runner.disconnect("Minecraft runtime closed");
    await this.asyncActions.settled();
    await this.#resources.disposeAsync();
  }
}

/**
 * `routesAsEscape` reaches the navigation built after the runner, which needs it only once a pinned bot escapes.
 * The action runner and the body observations it reads: physics ticks (the stall watch's clock), server repositions,
 * and the seat the server keeps. A stall or a reflex limit is recorded and physics turned back on where she is (run 14b).
 * `foes` are the players the brain chose to fight, dropped with the life.
 */
function createBodyRunner(bot: Bot, routesAsEscape: () => Disposable, options: MinecraftRuntimeOptions, resources: AsyncDisposableStack, record: BodyIncidents): { readonly runner: ActionRunner; readonly routes: RouteOutcomes; readonly foes: FoeMarks } {
  resources.use(serverTickPace(bot));
  resources.use(swingReadiness(bot));
  const position = () => bot.entity?.position ? {
    dimension: bot.game.dimension, x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z,
  } : null;
  // One watch per runtime: a bot pinned for ten minutes escapes on its next movement action (run 15: 14 % of bot time).
  const pinnedEscape = createPinnedEscape(bot, routesAsEscape);
  const pinned = new PinnedWatch({ position, windowMs: options.pinned?.windowMs, facts: pinnedEscape.facts });
  // The one record of how this bot's routes end: navigation notes them, the runner counts a movement failure only if one failed.
  const routes = new RouteOutcomes();
  const runner = new ActionRunner({
    worldAge: () => bot.time?.age ?? null,
    highlighter: options.highlighter,
    pinned,
    pinnedEscape,
    routes,
    physicsStallMs: PHYSICS_STALL_MS,
    physicsExpected: () => currentVehicle(bot) === null,
    onPhysicsStall: (action) => {
      record.physicsStalled(action);
      recoverPhysics(bot);
    },
    // A reflex held to a limit: the same recovery as a stalled action, and an incident that names the reflex and the limit.
    onBodyLimit: (owner, limit) => {
      if (limit === "physics_stalled") record.physicsStalled(owner);
      else record.reflexLimit(owner, limit);
      recoverPhysics(bot);
    },
    tools: () => snapshotTools(bot),
    inventory: () => carriedCounts(bot),
    inWater: () => isInWater(bot),
    position,
  });
  const sampleProgress = () => {
    runner.observePhysicsTick();
    runner.samplePosition();
  };
  const resetProgress = () => runner.samplePosition("server_reposition");
  const foes = new FoeMarks();
  // A new life starts where it respawns: the old place, failures, refusal and fights (the marks drop below, spec D8) are not its.
  const died = () => {
    resetProgress();
    pinned.clear();
  };
  resources.use(dropMarksOnDeath(bot, foes, (usernames) => record.foesDropped(usernames)));
  resources.defer(observeCombatResourceEvents(bot, runner));
  bot.on("physicsTick", sampleProgress);
  bot.on("forcedMove", resetProgress);
  bot.on("death", died);
  bot.on("game", resetProgress);
  resources.defer(() => {
    bot.off("physicsTick", sampleProgress); bot.off("forcedMove", resetProgress);
    bot.off("death", died); bot.off("game", resetProgress);
    pinned.close();
  });
  // The vehicle watch is not here: it listens before the store opens (`open-store-listening.ts`).
  resources.defer(placeOffsetShapes(bot));
  resources.defer(watchGhostBlocks(bot));
  resources.defer(watchServerSeat(bot).stop);
  return { runner, routes, foes };
}

/**
 * The bot's sign memory, handed to keep-off, the watch that fills it and the zone watch that stores a signed land's
 * plots after each of its scans. The memory's first load was awaited by the caller; a stored row it cannot read leaves
 * the bot without those sign claims, logged by the store's write guard, rather than without a runtime; each watch's
 * errors are its own.
 */
function attachSignAndZoneWatches(bot: Bot, memory: SignMemory, regions: ProtectedRegionStore, settings: SignSettings, resources: AsyncDisposableStack): void {
  setSignClaimsProvider(bot, () => memory);
  const watch = resources.use(attachSignWatch(bot, memory, settings));
  const zones = resources.use(attachZoneWatch(bot, regions, memory));
  watch.onScan(() => zones.signsScanned());
  // The chest judge scans the signs around it before it reads the claims (spec D2): the watch's scan, run now.
  setSignScanner(bot, () => { watch.scanNow(); });
  resources.defer(() => setSignScanner(bot, null));
}

/**
 * What the bot learns of the world passing through it: the explored chunks (the frontier, returned), the signs and the
 * zones of signed lands. Called after the body runner: its server tick pace owns the runtime's first physics listener
 * (`server-tick-pace.test.ts` "failed runtime startup" rolls it back).
 */
function observeWorld(
  bot: Bot,
  stores: { readonly botData: SqlBotData; readonly signs: SignMemory; readonly regions: ProtectedRegionStore },
  options: MinecraftRuntimeOptions,
  resources: AsyncDisposableStack,
): SessionFrontier {
  const frontier = resources.use(attachSessionFrontier(bot, stores.botData));
  attachSignAndZoneWatches(bot, stores.signs, stores.regions, options.signs ?? DEFAULT_SIGN_SETTINGS, resources);
  return frontier;
}

/** Own every long-lived facility attached to one connected Minecraft bot. */
export async function createMinecraftRuntime(bot: Bot, options: MinecraftRuntimeOptions): Promise<MinecraftRuntime> {
  await using resources = createRuntimeResources(bot);
  const { botData, chatCommands, cancelOnDeath } = await openStoreListening(
    bot, options.botData, options.chatCommandPrefix, resources, options.onStoreStopped,
  );
  // Read or written before anything that acts attaches: a failed read or install leaves no timer behind, and the stack
  // removes the listeners of `openStoreListening`. The region list is one per bot: routes read it through the provider,
  // the region tools write it (ADR-012).
  const signs = new SignMemory(botData, bot.username);
  const [openExecutions, protectedRegions] = await Promise.all([openExecutionRecords(botData, bot.username),
    ProtectedRegionStore.open(botData, bot.username), installMinecraftKnowledge(botData, bot.registry), signs.settled()]);
  // The other bots' regions are read only with `shareRegions` (off by default); the provider's timer is on `resources`.
  setProtectedRegionsProvider(
    bot,
    await regionProviderFor(protectedRegions, botData, options.botData.identity.scope, resources, options.shareRegions ?? false),
  );
  const strongholdEyeFlights = resources.use(new StrongholdEyeFlights(bot));
  // Set once the incident observer exists: no action, so no stall, comes before the runtime is built.
  // The incident observer is built after the runner and reads it: the runner records through this until it exists.
  const bodyIncidents: BodyIncidents = { physicsStalled: () => {}, reflexLimit: () => {}, foesDropped: () => {} };
  const { runner, routes, foes } = createBodyRunner(bot, () => navigation.routesAsEscape(), options, resources, bodyIncidents);
  cancelOnDeath(runner.cancelActive);
  const reflexes = resources.use(new ReflexDriver(bot, runner, { lifeSaving: { data: botData, navigate: (route) => navigation.navigate(route) } }));
  const navigation = createForegroundNavigation(bot, runner, routes, resources, () => combat.activeEngagement() !== null);
  const frontier = observeWorld(bot, { botData, signs, regions: protectedRegions }, options, resources);
  const perception = resources.use(new CombatPerception(bot, foes));
  const footingRecovery = resources.use(new FootingRecovery(bot, navigation.world));
  const footingClaim = createFootingClaim();
  const combat = resources.adopt((options.createCombatController ?? createCombatController)(
    bot, navigation, perception, footingRecovery, reflexes,
  ), (owned) => owned.releasePolicyObservation?.());
  const survival = resources.use(new SurvivalObserver(bot, runner, reflexes, combat));
  const incidents = openIncidents(bot, options, botData, resources, { navigation, perception, survival, runner, footingRecovery, combat });
  bodyIncidents.physicsStalled = incidents.physicsStalled;
  bodyIncidents.reflexLimit = incidents.reflexLimit;
  const fightEvents = createFightEvents(botData, bot.username);
  bodyIncidents.foesDropped = (usernames) => usernames.forEach((username) => fightEvents.foeMark(username, false, "death"));
  resources.use(
    attachSurvivalReceipts(bot, botData, runner, reflexes, combat, survival, navigation,
      (receipt) => { incidents.recorder.record("survival_receipt", { receipt }); notifySurvivalReceipt(options.onSurvivalReceipt, receipt); }),
  );
  resources.defer(observeReflexActivity(reflexes, combat, runner));
  recordExecutionEvents(bot, runner, incidents, resources);
  recordCombatDecisions(combat, runner, incidents, resources);
  const connectionLost = watchConnectionEnd(bot, { runner, combat, incidents, options }, resources);
  observeBotEvents(bot, botData, navigation, resources);
  watchDimensionChanges(bot, runner, resources);
  // The actions' SQL query catalog is installed with them (`createRuntimeActions`), as a post to the store.
  const actions = createRuntimeActions(
    { bot, botData, reflexes, runner, protectedRegions, frontier, navigation, strongholdEyeFlights, foes, perception, fightEvents, combat },
    { debugExecuteJavaScript: options.debugExecuteJavaScript, collectionRandom: options.collectionRandom },
  );
  attachReflexes(bot, resources, { reflexes, navigation, runner, combat, perception, footingRecovery, footingClaim }, options.stepFieldProvider);
  await frontier.started();

  return new AttachedMinecraftRuntime(
    bot, botData, options.botData.identity.scope.kind, frontier, runner,
    actions, navigation, resources.move(),
    { incidents, policy: combat.policy, connectionLost, combat, survival, chatCommands, openExecutions },
  );
}
