// The runtime's incident facilities: the incident observer, its folder, the execution and combat-decision records, the receipt observer.
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Bot } from "mineflayer";
import { recordIncident, type IncidentRetention } from "../bot-data/incident-log.js";
import type { SqlBotData, SqlBotDataOptions } from "../bot-data/index.js";
import { observeIncidents } from "../diagnostics/incident-observer.js";
import { INCIDENT_HISTORY_MS, type IncidentProvenance } from "../diagnostics/incident-recorder.js";
import { observeExecution } from "../execution/execution-scope.js";
import type { NavigationRuntime } from "../navigation/index.js";
import type { ReflexLimitKind } from "../session/abort.js";
import type { ActionRunner } from "../session/action-runner.js";
import type { SurvivalReceipt } from "../survival/evidence/contract.js";
import type { SurvivalObserver } from "../survival/evidence/status.js";
import type { CombatController } from "../survival/index.js";
import type { CombatPerception } from "../survival/perception/combat/observations.js";
import type { FootingRecovery } from "../survival/responses/footing.js";
import { monotonicNow } from "../utils/index.js";

/** What the incident facilities read from the runtime's options: the identity, the folder, the retention and provenance. */
export interface IncidentOptions {
  readonly botData: Pick<SqlBotDataOptions, "identity">;
  readonly incidents?: {
    readonly directory?: string;
    readonly provenance?: IncidentProvenance;
    readonly retention?: IncidentRetention;
  };
}

/** The observers and controllers the incident observer reads, handed over together. */
export interface IncidentParts {
  readonly navigation: NavigationRuntime;
  readonly perception: CombatPerception;
  readonly survival: SurvivalObserver;
  readonly runner: ActionRunner;
  readonly footingRecovery: FootingRecovery;
  readonly combat: CombatController;
}

export type Incidents = ReturnType<typeof observeIncidents>;

/** What the runner records into the incident log when it stops a body owner. */
export interface BodyIncidents {
  physicsStalled: (action: string) => void;
  reflexLimit: (reflex: string, limit: ReflexLimitKind) => void;
}

/** Select an incident directory and register cleanup when the runtime owns it. */
export function incidentDirectory(options: IncidentOptions, botData: SqlBotData, resources: AsyncDisposableStack): string {
  if (options.incidents?.directory !== undefined) return options.incidents.directory;
  if (botData.location.kind === "persistent") return path.join(path.dirname(botData.location.file), "incidents");
  const directory = path.join(os.tmpdir(), "mine-ai-incidents", randomUUID());
  resources.defer(async () => { try { await rm(directory, { recursive: true, force: true }); } catch { /* Best effort. */ } });
  return directory;
}

/** A diagnostic observer cannot interrupt receipt publication or mutate its evidence. */
export function notifySurvivalReceipt(observer: ((receipt: SurvivalReceipt) => void) | undefined, receipt: SurvivalReceipt): void {
  if (observer) { try { observer(structuredClone(receipt)); } catch { /* Diagnostics cannot interrupt survival. */ } }
}

/** The incident observer: built after the runner, closed with the runtime's resources. */
export function openIncidents(
  bot: Bot,
  options: IncidentOptions,
  botData: SqlBotData,
  resources: AsyncDisposableStack,
  parts: IncidentParts,
): Incidents {
  const { navigation, perception, survival, runner, footingRecovery, combat } = parts;
  return resources.adopt(
    observeIncidents(bot, navigation, {
      perception,
      survival: () => survival.snapshot(),
      directory: incidentDirectory(options, botData, resources),
      identity: {
        ...options.botData.identity,
        username: bot.username,
        provenance: options.incidents?.provenance ?? null,
      },
      retention: options.incidents?.retention,
      owner: () => {
        const { requestId, preceding } = runner.requestContext();
        return {
          requestId,
          session: runner.status(),
          footing: footingRecovery.snapshot(),
          combat: {
            targetId: combat.activeEngagement()?.targetId ?? null,
            position: combat.activePosition(),
            execution: combat.execution(),
          },
          precedingRequestId:
            requestId === null && preceding && monotonicNow() - preceding.completedAtMs <= INCIDENT_HISTORY_MS
              ? preceding.requestId
              : null,
        };
      },
      published: (reference) => recordIncident(botData, reference),
    }),
    (observer) => observer.close(),
  );
}

/** Each execution of this bot's work is recorded; a slice that ran out of time is captured at its first yield. */
export function recordExecutions(bot: Bot, runner: ActionRunner, incidents: Incidents, resources: AsyncDisposableStack): void {
  resources.defer(
    observeExecution((event) => {
      if (event.owner.bot !== bot.username) return;
      const { requestId } = runner.requestContext();
      incidents.recorder.record("execution", { requestId, event });
      if (event.kind === "yielded" && event.firstYield)
        void incidents.recorder.capture("execution_slice_exhausted", requestId);
    }),
  );
}

/** Each combat decision is recorded with the request that began its engagement; a wait or a stall is captured. */
export function recordCombatDecisions(combat: CombatController, runner: ActionRunner, incidents: Incidents, resources: AsyncDisposableStack): void {
  // One originating request remains attached even after that caller returns
  // while defence continues. The map is scoped to active engagements only.
  const engagementRequests = new Map<string, number | null>();
  resources.defer(
    combat.onDecision((event) => {
      incidents.recorder.record("combat_decision", {
        requestId: runner.requestContext().requestId,
        session: runner.status(),
        event,
      });
      if (event.kind !== "engagement") return;
      const id = event.execution.progress.engagementId;
      if (event.state === "started") engagementRequests.set(id, runner.requestContext().requestId);
      const requestId = engagementRequests.get(id) ?? null;
      if (event.state === "waiting" || event.state === "stall")
        void incidents.recorder.capture("combat_waiting", requestId);
      if (event.state === "ended") engagementRequests.delete(id);
    }),
  );
}
