// The runtime's incident facilities: the incident observer, its folder and the receipt observer; and the start of the
// bot's event observers.
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Bot } from "mineflayer";
import { recordIncident, type IncidentRetention } from "../bot-data/incident-log.js";
import type { SqlBotData, SqlBotDataOptions } from "../bot-data/index.js";
import { observeIncidents, type IncidentWriter } from "../diagnostics/incident-observer.js";
import type { IncidentProvenance } from "../diagnostics/incident-recorder.js";
import type { NavigationRuntime } from "../navigation/index.js";
import type { ReflexLimitKind } from "../session/abort.js";
import type { ActionRunner } from "../session/action-runner.js";
import type { SurvivalReceipt } from "../survival/evidence/contract.js";
import type { SurvivalObserver } from "../survival/evidence/status.js";
import type { CombatController } from "../survival/index.js";
import type { CombatPerception } from "../survival/perception/combat/observations.js";
import type { FootingRecovery } from "../survival/responses/footing.js";
import { createMobSightings } from "../world/mob-sightings.js";
import { attachPickupTotals } from "../world/pickup-totals.js";
import { watchNightFacts } from "../actions/view-status/night-facts.js";
import { observeBotStatus } from "./bot-status.js";
import { watchCaves } from "./cave-watch.js";
import { observeNavigationEvents } from "./navigation-events.js";
import { incidentOwnerSnapshot } from "./runtime-wiring.js";

/** What the incident facilities read from the runtime's options: the identity, the folder, the retention and provenance. */
interface IncidentOptions {
  readonly botData: Pick<SqlBotDataOptions, "identity">;
  readonly incidents?: {
    readonly directory?: string;
    readonly provenance?: IncidentProvenance;
    readonly retention?: IncidentRetention;
    /** Replaces the artifact file write (a test passes one that touches no disk); absent: the file write. */
    readonly write?: IncidentWriter;
  };
}

/** The observers and controllers the incident observer reads, handed over together. */
interface IncidentParts {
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
  /** The players whose foe mark a death dropped, so the event log shows the mark ended (spec D8). */
  foesDropped: (usernames: readonly string[]) => void;
}

/**
 * Register event observers with the runtime's disposal stack, before its database closes. The player and equipment
 * events are not here: their listeners attach before the store opens (`open-store-listening.ts`).
 */
export function observeBotEvents(
  bot: Bot,
  botData: SqlBotData,
  navigation: NavigationRuntime,
  resources: AsyncDisposableStack,
): void {
  resources.adopt(createMobSightings(bot), (sightings) => sightings.dispose());
  resources.adopt(attachPickupTotals(bot), (totals) => totals.dispose());
  resources.adopt(watchNightFacts(bot), (watch) => watch.dispose());
  resources.adopt(watchCaves(bot, botData), (watcher) => watcher.stop());
  const stops = [
    observeNavigationEvents(navigation, bot.username, botData),
    observeBotStatus(bot, botData),
  ];
  for (const stop of stops) resources.defer(stop);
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
      write: options.incidents?.write,
      owner: incidentOwnerSnapshot(runner, footingRecovery, combat),
      published: (reference) => recordIncident(botData, reference),
    }),
    (observer) => observer.close(),
  );
}
