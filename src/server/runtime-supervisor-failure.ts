/** What the supervisor does when the runtime fails: the incident, the answer to every call in flight, the restart (split from runtime-supervisor.ts). */
import os from "node:os";
import type { ServerResponse } from "node:http";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { IncidentReference } from "../bot-data/incident-log.js";
import type { IncidentRecorder } from "../diagnostics/incident-recorder.js";
import type { FinalRefusal } from "./lost-connection.js";
import { decideRestart, streakAt, type RestartDecision } from "./restart-policy.js";
import { reconnectDelayMs } from "./reconnect-policy.js";
import { RUNTIME_RESTART, RUNTIME_RESTART_WINDOW_MS, type RestartSettings } from "./runtime-liveness.js";
import { decideRestart as decideWindowRestart, restartSentence, type RestartDecision as WindowRestartDecision } from "./runtime-restart.js";
import {
  printSupervisorLine,
  requestContextOf,
  restartRuleOf,
  TICK_HISTORY_MS,
  type McpSupervisorOptions,
  type ObservedFailureCode,
  type RuntimeFailure,
  type SupervisorParts,
  type SupervisorState,
} from "./runtime-supervisor-state.js";

/**
 * The runtime failed (once: a failure being recorded or saved ignores the next): the child is killed, the incident
 * captured, every call in flight on HTTP and on the links answered with the failure, and the restart scheduled.
 */
export async function failRuntime(parts: SupervisorParts, code: ObservedFailureCode, message: string): Promise<void> {
  const { sup, pending, links } = parts;
  // While a restart waits for its delay (`restartTimer`), an exit of the killed child (its event can come late) is not a new failure.
  if (sup.stopping || sup.runtime.kind === "failed" || sup.runtime.kind === "failing" || sup.restartTimer !== null) return;
  // A child that never reached `ready` counts as a failed start-up (rule `window`); the decision is taken before anything is recorded.
  const wasStarting = sup.runtime.kind === "starting";
  sup.runtime = { kind: "failing" };
  const observedAt = new Date().toISOString();
  const { requestId, precedingRequestId } = requestContextOf(sup.activity);
  const machine = tickDelaysAtFailure(sup); // Read before the capture: it is the supervisor's lateness at the failure.
  const planned = planRestart(sup, code, wasStarting);
  sup.recorder.record("runtime_failure", {
    code,
    message,
    pid: sup.child?.pid,
    heartbeatAgeMs: sup.clock.now() - sup.lastHeartbeat,
    supervisorTickDelayMs: machine.supervisorTickDelayMs,
    activity: sup.activity,
    activityAgeMs: sup.activity === null ? null : Date.now() - sup.activity.observedAt,
    pending: [
      ...[...pending].map(({ id, method, tool, path, httpMethod }) => ({ id, method, tool, path, httpMethod })),
      ...links.pendingRequests(),
    ],
    restart: planned?.decision ?? null,
    freeze: sup.freeze,
  });
  // Stop only the child we spawned. SIGKILL also covers an event loop that
  // cannot process SIGTERM; it never asks that loop to perform its own rescue.
  sup.child?.kill("SIGKILL");
  const captured = await sup.recorder.capture(incidentTriggerOf(code), requestId, precedingRequestId);
  const incident = incidentReferenceOf(captured, code, requestId, precedingRequestId);
  const decision = sup.stopping ? null : planned; // A close during the capture schedules nothing, and the failure says so.
  const outlook = restartOutlook(sup.options, decision);
  const failure: RuntimeFailure = {
    ...(sup.activity?.active.find((scope) => scope.owner.actionId)?.owner.actionId
      ? { actionId: sup.activity.active.find((scope) => scope.owner.actionId)!.owner.actionId! } : {}),
    code,
    observedAt,
    message: `${message} Failure observed at ${observedAt}; ${outlook.tail}`,
    incident,
    activity: sup.activity,
    restart: outlook.restart,
  };
  for (const entry of pending) {
    pending.delete(entry); // Its upstream error below is ours, not a second failure of the restarted runtime.
    entry.upstream.destroy();
    answerFailure(entry.response, entry.id, failure);
  }
  // Requests that reached the supervisor during the capture are in the list now: every link call ends with the failure.
  links.failAll((id) => failureMessage(id, failure) as JSONRPCMessage);
  printSupervisorLine(sup, failure);
  scheduleRestart(sup, code, decision, failure, machine, parts.startChild);
}

/** The JSON-RPC error that answers a call with the saved failure; HTTP and links send the same body. */
function failureMessage(id: string | number | null, failure: RuntimeFailure) {
  return {
    jsonrpc: "2.0" as const,
    id,
    error: { code: -32603, message: `[${failure.code}] ${failure.message}`, data: failure },
  };
}

/** Answers one pending or later MCP call with the saved failure, as a JSON-RPC error over the channel the call came in on. */
export function answerFailure(response: ServerResponse, id: string | number | null, failure: RuntimeFailure): void {
  if (response.writableEnded || response.destroyed) return;
  const body = JSON.stringify(failureMessage(id, failure));
  if (response.headersSent) {
    if (String(response.getHeader("content-type")).includes("text/event-stream"))
      response.end(`\n\nevent: message\ndata: ${body}\n\n`);
    else response.destroy(new Error(failure.message));
    // A completed JSON-RPC exchange uses HTTP 200 even when its result is an
    // error. HTTP 503 makes the SDK discard the structured MCP error as a
    // transport failure. Observational HTTP requests still receive 503.
  } else response.writeHead(id === null ? 503 : 200, { "content-type": "application/json" }).end(body);
}

/** The receipt of the failure's incident: the saved artifact's, or one saying the supervisor could not write it. */
function incidentReferenceOf(
  captured: Awaited<ReturnType<IncidentRecorder["capture"]>>,
  code: ObservedFailureCode,
  requestId: number | null,
  precedingRequestId: number | null,
): IncidentReference {
  if (captured.kind === "completed") return captured.reference;
  return {
    incidentId: "supervisor-write-failed",
    trigger: incidentTriggerOf(code),
    requestId,
    precedingRequestId,
    artifact: { kind: "failed", error: captured.kind === "failed" ? captured.error : "Capture was coalesced." },
  };
}

/** The restart settings the supervisor runs with: the option, else production's; `null` (never restart) is kept as given. */
const restartSettingsOf = (options: McpSupervisorOptions): RestartSettings | null =>
  options.restart === undefined ? RUNTIME_RESTART : options.restart;

/** The supervisor's lateness now and its largest over the last minute: whether the machine was starving it at the failure. */
function tickDelaysAtFailure(sup: SupervisorState): { supervisorTickDelayMs: number; maxTickDelayMs: number } {
  const since = sup.clock.now() - TICK_HISTORY_MS;
  const recent = sup.tickDelays.filter((tick) => tick.at >= since).map((tick) => tick.delayMs);
  return { supervisorTickDelayMs: sup.watchdogDelayMs, maxTickDelayMs: Math.max(0, ...recent) };
}

/**
 * What the reconnect decides after a lost connection: a try after its wait, or no try (a refusal the server named, or
 * restarts off). Its tries are not budgeted: they go on until the server lets the bot in or the host is restarted.
 */
export type ReconnectDecision =
  | { readonly kind: "retry"; readonly attempt: number; readonly delayMs: number }
  | { readonly kind: "stop"; readonly reason: "final"; readonly final: FinalRefusal }
  | { readonly kind: "stop"; readonly reason: "restarts_off" };

/** What the supervisor's rule decided for one failure: the decision of the rule that ran. */
type PlannedRestart =
  | { readonly rule: "delays"; readonly decision: RestartDecision }
  | { readonly rule: "window"; readonly decision: WindowRestartDecision }
  | { readonly rule: "reconnect"; readonly decision: ReconnectDecision };

/**
 * What the rule decides for a failure seen now (its counts move with it), else `null` when the supervisor is
 * stopping or, under the rule `delays`, runs without restart settings. The delay is whole milliseconds: the line, the
 * timer and `at` agree. A lost connection (`RUNTIME_DISCONNECTED`) is decided by the reconnect under either rule.
 */
function planRestart(sup: SupervisorState, code: ObservedFailureCode, wasStarting: boolean): PlannedRestart | null {
  if (sup.stopping) return null;
  settleReconnects(sup);
  if (code === "RUNTIME_DISCONNECTED") return { rule: "reconnect", decision: planReconnect(sup) };
  if (restartRuleOf(sup.options) === "window") {
    if (wasStarting) sup.startFailures += 1;
    return { rule: "window", decision: decideWindowRestart(sup, wasStarting) };
  }
  const settings = restartSettingsOf(sup.options);
  if (settings === null) return null;
  const decision = decideRestart(sup.streak, sup.clock.now(), settings, Math.random);
  sup.streak = decision.streak;
  return { rule: "delays", decision: decision.kind === "restart" ? { ...decision, delayMs: Math.round(decision.delayMs) } : decision };
}

/**
 * Any failure ends the play since the last `ready`: the reconnect streak starts again when that play reached
 * `healthyMs` (under either rule). Its `readyAt` is dropped, so the time the runtime is down never counts as play.
 */
function settleReconnects(sup: SupervisorState): void {
  const healthyMs = restartSettingsOf(sup.options)?.healthyMs ?? RUNTIME_RESTART.healthyMs;
  sup.reconnects = { ...streakAt(sup.reconnects, sup.clock.now(), healthyMs), readyAt: null };
}

/**
 * The reconnect's decision, from the outage the handler set: a refusal the server named, or restarts off, stops it;
 * otherwise this is the streak's next try, after the backoff the reconnect policy gives. Restarts are on under the rule
 * `window` when its window is not 0, under `delays` when it has settings.
 */
function planReconnect(sup: SupervisorState): ReconnectDecision {
  const outage = sup.outage!;
  outage.attempts = sup.reconnects.attempts;
  if (outage.final !== null) return { kind: "stop", reason: "final", final: outage.final };
  const windowRule = restartRuleOf(sup.options) === "window";
  const settings = restartSettingsOf(sup.options);
  const restartsOn = windowRule ? (sup.options.restartWindowMs ?? RUNTIME_RESTART_WINDOW_MS) > 0 : settings !== null;
  if (!restartsOn) return { kind: "stop", reason: "restarts_off" };
  // Under the rule delays the play before this loss ends the stall streak now: the reconnect's `ready` keeps only the
  // time it reported, so a later stall would count the play as no play.
  if (!windowRule && settings !== null) sup.streak = streakAt(sup.streak, sup.clock.now(), settings.healthyMs);
  outage.attempts += 1;
  sup.reconnects = { attempts: outage.attempts, readyAt: null };
  return { kind: "retry", attempt: outage.attempts, delayMs: reconnectDelayMs(outage.attempts, Math.random) };
}

/** The wait before the planned restart, or null when the runtime is not started again. */
function restartDelayOf(planned: PlannedRestart | null): number | null {
  if (planned === null) return null;
  if (planned.rule === "window") return planned.decision.next === "starting" ? planned.decision.delayMs : null;
  if (planned.rule === "reconnect") return planned.decision.kind === "retry" ? planned.decision.delayMs : null;
  return planned.decision.kind === "restart" ? planned.decision.delayMs : null;
}

/**
 * The failure's `restart` field and the tail of its message: when the runtime starts again, that it stays down for
 * good, or (no decision: no restart option, or stopping) that it requires a restart. `at` is display only. A runtime
 * that stays down for good says `[RUNTIME_STOPPED]` under either rule: the brain reads the mark (`brain/src/runtime-stopped.ts`).
 */
function restartOutlook(options: McpSupervisorOptions, planned: PlannedRestart | null): { restart: RuntimeFailure["restart"]; tail: string } {
  if (planned?.rule === "window") {
    const { decision } = planned;
    const tail = restartSentence(decision);
    if (decision.next === "none") return { restart: null, tail };
    return { restart: { attempt: decision.used, of: decision.budget, at: new Date(Date.now() + decision.delayMs).toISOString() }, tail };
  }
  if (planned?.rule === "reconnect") {
    const { decision } = planned;
    if (decision.kind === "retry") {
      const at = new Date(Date.now() + decision.delayMs).toISOString();
      return { restart: { attempt: decision.attempt, at }, tail: `the runtime joins the server again at ${at} (try ${decision.attempt}).` };
    }
    if (decision.reason === "final") {
      return { restart: null, tail: `[RUNTIME_STOPPED] the server refused this bot (${decision.final}): it does not try again. Fix that, then restart the host.` };
    }
    return { restart: null, tail: "[RUNTIME_STOPPED] the runtime will not join the server again: restarts are off. Restart the host." };
  }
  const decision = planned?.decision;
  if (decision?.kind === "restart") {
    const at = new Date(Date.now() + decision.delayMs).toISOString();
    return {
      restart: { attempt: decision.attempt, of: decision.of, at },
      tail: `this runtime has been stopped; it starts again at ${at} (restart ${decision.attempt} of ${decision.of}).`,
    };
  }
  if (decision?.kind === "give_up") {
    const healthyMinutes = Number((restartSettingsOf(options)!.healthyMs / 60_000).toFixed(1));
    return {
      restart: null,
      tail: `[RUNTIME_STOPPED] this runtime has been stopped and stays down after ${decision.of} restarts in a row without ${healthyMinutes} min of play: restart the host.`,
    };
  }
  return { restart: null, tail: "this runtime has been stopped and requires a restart." };
}

/**
 * After a failure the supervisor is `failed` with that failure; for a `restart` decision a timer starts the runtime
 * again after the delay (calls meanwhile get the failure). A close, before or during the wait, starts nothing.
 */
function scheduleRestart(
  sup: SupervisorState,
  code: ObservedFailureCode,
  planned: PlannedRestart | null,
  failure: RuntimeFailure,
  machine: { supervisorTickDelayMs: number; maxTickDelayMs: number },
  startChild: () => void,
): void {
  sup.runtime = { kind: "failed", failure };
  const delayMs = restartDelayOf(planned);
  if (sup.stopping || planned === null || delayMs === null || failure.restart === null) return;
  // The rule `window` restarts a stall at once: no wait, so nothing to schedule.
  if (planned.rule === "window" && delayMs === 0) {
    startAfterFailure(sup, code, failure, planned, startChild);
    return;
  }
  const scheduled = {
    event: "restart_scheduled",
    observedAt: new Date().toISOString(),
    attempt: failure.restart.attempt,
    of: failure.restart.of,
    delayMs,
    ...machine,
    loadavg: os.loadavg(),
    hostFreeMemMB: Math.round(os.freemem() / 1_048_576), // The OS the host runs in: WSL's under WSL.
  };
  const { event: _event, ...recorded } = scheduled;
  sup.recorder.record("runtime_restart_scheduled", recorded);
  printSupervisorLine(sup, scheduled);
  // Rule `window`: a start-up retry that waits is `starting`, not `failed` (a call meanwhile is answered 503); the dead
  // child stays as `sup.child` until the retry spawns, and the watchdog and a late exit wait while `restartTimer` is set.
  if (planned.rule === "window") sup.runtime = { kind: "starting" };
  // Not kept alive by the wait: a process that is otherwise done does not wait to restart a runtime.
  sup.restartTimer = sup.clock.after(delayMs, () => {
    sup.restartTimer = null;
    if (sup.stopping) return;
    startAfterFailure(sup, code, failure, planned, startChild);
  }, { unref: true });
}

/** The restart's turn (the timer's, or at once): the runtime is `starting` with fresh liveness clocks, or the supervisor stays failed if the spawn throws. */
function startAfterFailure(
  sup: SupervisorState,
  code: ObservedFailureCode,
  failure: RuntimeFailure,
  planned: PlannedRestart,
  startChild: () => void,
): void {
  const now = sup.clock.now();
  // Rule `window`: the window counts the stall restarts from their spawn.
  if (planned.rule === "window" && planned.decision.after === "stall") sup.restartTimes.push(now);
  sup.recorder.record("runtime_restarted", { after: code, previousPid: sup.child?.pid, restart: planned.decision });
  sup.runtime = { kind: "starting" };
  sup.lastHeartbeat = now;
  sup.observationResumedAt = now;
  sup.heartbeat = null;
  sup.activity = null;
  sup.freeze = null;
  try {
    startChild();
  } catch (cause) {
    // A spawn that throws must not leave the supervisor `failing` (it would answer 503 for ever) nor reject into the timer.
    stayFailedAfterRestartFailed(sup, failure, cause);
  }
}

/** The restart itself failed: the supervisor stays failed and every later call is answered with why the runtime is not back. */
function stayFailedAfterRestartFailed(sup: SupervisorState, failure: RuntimeFailure, cause: unknown): void {
  const observedAt = new Date().toISOString();
  const reason = cause instanceof Error ? cause.message : String(cause);
  const restartFailure: RuntimeFailure = {
    ...failure,
    code: "RUNTIME_RESTART_FAILED",
    observedAt,
    message: `Starting the runtime again after ${failure.code} failed: ${reason}. Failure observed at ${observedAt}; [RUNTIME_STOPPED] the runtime will not be started again: this runtime has been stopped and requires a restart of the host.`,
    restart: null,
  };
  sup.recorder.record("runtime_restart_failed", { after: failure.code, reason });
  sup.runtime = { kind: "failed", failure: restartFailure };
  printSupervisorLine(sup, restartFailure);
}

function incidentTriggerOf(code: ObservedFailureCode): "runtime_unresponsive" | "runtime_exited" {
  return code === "RUNTIME_UNRESPONSIVE" ? "runtime_unresponsive" : "runtime_exited";
}
