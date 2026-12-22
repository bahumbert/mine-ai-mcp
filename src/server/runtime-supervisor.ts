import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { spawn, type StdioOptions } from "node:child_process";
import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import { z } from "zod";
import { writeIncidentArtifact, type IncidentReference, type IncidentRetention } from "../bot-data/incident-log.js";
import {
  INCIDENT_HISTORY_BYTES,
  INCIDENT_HISTORY_MS,
  IncidentRecorder,
  type SourceIdentity,
} from "../diagnostics/incident-recorder.js";
import { FREEZE_PIPE_FD } from "../diagnostics/freeze-record.js";
import { afterFreezePipeDrained, readFreezePipe, type FreezePipeEvent } from "./runtime-freeze-pipe.js";
import type { ProcessFault } from "./process-faults.js";
import {
  RUNTIME_HEARTBEAT_MS,
  RUNTIME_UNRESPONSIVE_MS,
  RUNTIME_RESTART_WINDOW_MS,
  RUNTIME_RESTARTS_PER_WINDOW,
  RUNTIME_STARTUP_MS,
  runtimeMessageSchema,
  type RuntimeActivity,
} from "./runtime-liveness.js";
import { decideRestart, restartSentence } from "./runtime-restart.js";
import { answerFailure, routeSupervisorRequest, type PendingRequest } from "./runtime-supervisor-requests.js";

/** What the watchdog or the child's exit observed; a failed restart has a code of its own. */
export type ObservedFailureCode = "RUNTIME_UNRESPONSIVE" | "RUNTIME_EXITED";
/**
 * The supervisor's decision after one failure. A `stall` restart counts against the window (`windowMs`); a `start-up`
 * retry counts failed start-ups in a row (`windowMs` 0) and waits `delayMs` before it spawns.
 */
export interface RestartDecision {
  readonly next: "starting" | "none";
  readonly after: "stall" | "start-up";
  readonly used: number;
  readonly budget: number;
  readonly windowMs: number;
  readonly delayMs: number;
}
export interface RuntimeFailure {
  readonly actionId?: string;
  readonly code: ObservedFailureCode | "RUNTIME_RESTART_FAILED";
  readonly observedAt: string;
  readonly message: string;
  readonly incident: IncidentReference;
  readonly activity: RuntimeActivity | null;
  readonly restart: RestartDecision;
}
type RuntimeState =
  | { kind: "starting" }
  | { kind: "ready"; port: number }
  | { kind: "failing" }
  | { kind: "failed"; failure: RuntimeFailure };

/** Monotonic watchdog time and cancellable timers, shared with the manual test clock. */
export interface SupervisorClock {
  now(): number;
  every(tick: () => void, ms: number): () => void;
  after(ms: number, fire: () => void): () => void;
}

/** Only the child-process lifecycle and IPC surface the supervisor owns. */
export interface RuntimeChild {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  on(event: "message", listener: (message: unknown) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  kill(signal: NodeJS.Signals): boolean;
  /** The freeze pipe (fd 4) the runtime writes its freeze records to; null or absent when the child has none. */
  readonly freeze?: Readable | null;
}

const realClock: SupervisorClock = {
  now: () => performance.now(),
  every: (tick, ms) => { const timer = setInterval(tick, ms); return () => clearInterval(timer); },
  after: (ms, fire) => { const timer = setTimeout(fire, ms); return () => clearTimeout(timer); },
};

/**
 * Production retains the inherited logs and IPC channel of the runtime process; with the freeze pipe, fd 4 is the
 * pipe its freeze records come through.
 */
const spawnRealRuntime = (executable: string, args: readonly string[], freezePipe: boolean): RuntimeChild => {
  const stdio: StdioOptions = freezePipe
    ? ["ignore", "inherit", "inherit", "ipc", "pipe"]
    : ["ignore", "inherit", "inherit", "ipc"];
  const child = spawn(executable, [...args], { windowsHide: true, stdio });
  const pipe = child.stdio[FREEZE_PIPE_FD];
  return Object.assign(child, { freeze: pipe instanceof Readable ? pipe : null });
};

export interface McpSupervisorOptions {
  readonly executable: string;
  readonly args: readonly string[];
  readonly host: string;
  readonly port: number;
  readonly instanceId: string;
  readonly source: SourceIdentity;
  readonly incidents: { directory: string; retention: IncidentRetention };
  readonly clock?: SupervisorClock;
  /** Wall-clock reading of the incident ring's row times and ageing (default `Date.now`); tests pass their manual clock's `now`. */
  readonly wallClock?: () => number;
  /** Starts the runtime; `freezePipe` says whether it gets fd 4 for its freeze records. */
  readonly spawnRuntime?: (executable: string, args: readonly string[], freezePipe: boolean) => RuntimeChild;
  /** Whether the runtime gets the freeze pipe and its freeze records are read (default true). */
  readonly freezePipe?: boolean;
  /**
   * Silence allowed before `ready` and after it, the watchdog's interval (default {@link RUNTIME_HEARTBEAT_MS}) and the
   * wait between SIGTERM and SIGKILL at close (default {@link RUNTIME_UNRESPONSIVE_MS}). Tests can inject a clock and
   * child to move these deadlines without waiting for real time.
   */
  readonly deadlines?: {
    readonly startupMs: number;
    readonly unresponsiveMs: number;
    readonly heartbeatMs?: number;
    readonly killGraceMs?: number;
  };
  /** The window of stall restarts (default {@link RUNTIME_RESTART_WINDOW_MS}); 0 never restarts. For tests. */
  readonly restartWindowMs?: number;
  /** Stall restarts allowed inside the window (default {@link RUNTIME_RESTARTS_PER_WINDOW}). For tests. */
  readonly restartsPerWindow?: number;
  /** The wait before a start-up retry (default {@link RUNTIME_START_RETRY_MS}). For tests. */
  readonly startRetryMs?: number;
  /** Start-ups that may fail in a row before the supervisor stays down (default {@link RUNTIME_START_RETRIES}). For tests. */
  readonly startRetries?: number;
  /** How far back the supervisor's incident ring keeps rows (default {@link INCIDENT_HISTORY_MS}); a test shortens it to see rows age out. */
  readonly incidentHistoryMs?: number;
}

/** The supervisor's incident ring budget: the age from the options, else production's. */
const incidentHistoryBudget = (options: Pick<McpSupervisorOptions, "incidentHistoryMs">) => ({
  durationMs: options.incidentHistoryMs ?? INCIDENT_HISTORY_MS,
  bytes: INCIDENT_HISTORY_BYTES,
});

type HeartbeatMessage = Extract<z.infer<typeof runtimeMessageSchema>, { kind: "heartbeat" }>;
/** What the supervisor changes while it runs; the steps below the supervisor take it explicitly. */
export interface SupervisorState {
  readonly options: McpSupervisorOptions;
  readonly clock: SupervisorClock;
  readonly recorder: IncidentRecorder;
  runtime: RuntimeState;
  lastHeartbeat: number;
  observationResumedAt: number;
  /** When the watchdog last ran, and how late that run was past its interval (the supervisor's own blind gap). */
  lastWatchdogTick: number;
  watchdogDelayMs: number;
  stopping: boolean;
  child: RuntimeChild | null;
  /** When each stall restart was spawned: the window counts them. */
  restartTimes: number[];
  /** Start-ups that failed in a row (a `ready` resets it). */
  startFailures: number;
  /** The cancel of a start-up retry that has not spawned yet; the watchdog waits while it is set. */
  pendingStart: (() => void) | null;
  activity: RuntimeActivity | null;
  heartbeat: HeartbeatMessage | null;
  /** The last freeze record the current child wrote; the next heartbeat or restart clears it, and a failure carries it. */
  freeze: object | null;
}

/** The supervisor's own incident recorder: artifacts go to the options' directory, history age from {@link incidentHistoryBudget}. */
const supervisorIncidentRecorder = (options: McpSupervisorOptions) =>
  new IncidentRecorder(
    { instanceId: options.instanceId, source: options.source },
    (capture) =>
      writeIncidentArtifact(
        options.incidents.directory,
        capture.trigger,
        capture.requestId,
        capture.contents,
        capture.precedingRequestId,
        options.incidents.retention,
      ),
    () => {},
    incidentHistoryBudget(options),
    undefined,
    options.wallClock,
  );

/** Cancels a start-up retry that has not spawned yet: a closed supervisor spawns nothing. */
function cancelStartRetry(sup: SupervisorState): void {
  sup.pendingStart?.();
  sup.pendingStart = null;
}

/** The supervisor's state at start: the runtime is starting and the watchdog's clocks begin now. */
function newSupervisorState(options: McpSupervisorOptions, clock: SupervisorClock): SupervisorState {
  const startedAt = clock.now();
  return {
    options,
    clock,
    recorder: supervisorIncidentRecorder(options),
    runtime: { kind: "starting" },
    lastHeartbeat: startedAt,
    observationResumedAt: startedAt,
    lastWatchdogTick: startedAt,
    watchdogDelayMs: 0,
    stopping: false,
    child: null,
    restartTimes: [],
    startFailures: 0,
    pendingStart: null,
    activity: null,
    heartbeat: null,
    freeze: null,
  };
}

type FailRuntime = (code: ObservedFailureCode, message: string) => Promise<void>;

/**
 * The runtime failed: records the failure, kills the child, saves the incident, answers every pending call with the
 * failure, then restarts the runtime or stays failed (`startChild` spawns the restart).
 */
async function failRuntime(
  sup: SupervisorState,
  pending: Set<PendingRequest>,
  startChild: () => void,
  code: ObservedFailureCode,
  message: string,
): Promise<void> {
  // While a start-up retry waits, an exit of the killed child (its event can come late) is not a new failure.
  if (sup.stopping || sup.runtime.kind === "failed" || sup.runtime.kind === "failing" || sup.pendingStart !== null) return;
  const wasStarting = sup.runtime.kind === "starting";
  sup.runtime = { kind: "failing" };
  const observedAt = new Date().toISOString();
  // A child that never reached `ready` counts as a failed start-up; the decision is taken before anything is recorded.
  if (wasStarting) sup.startFailures += 1;
  const restart = decideRestart(sup, wasStarting);
  const { requestId, precedingRequestId } = requestContextOf(sup.activity);
  sup.recorder.record("runtime_failure", {
    code,
    message,
    pid: sup.child?.pid,
    heartbeatAgeMs: sup.clock.now() - sup.lastHeartbeat,
    supervisorTickDelayMs: sup.watchdogDelayMs,
    activity: sup.activity,
    activityAgeMs: sup.activity === null ? null : Date.now() - sup.activity.observedAt,
    pending: [...pending].map(({ id, method, tool, path, httpMethod }) => ({ id, method, tool, path, httpMethod })),
    restart,
    freeze: sup.freeze,
  });
  // Stop only the child we spawned. SIGKILL also covers an event loop that
  // cannot process SIGTERM; it never asks that loop to perform its own rescue.
  sup.child?.kill("SIGKILL");
  const captured = await sup.recorder.capture(
    incidentTriggerOf(code),
    requestId,
    precedingRequestId,
  );
  const incident: IncidentReference =
    captured.kind === "completed"
      ? captured.reference
      : {
          incidentId: "supervisor-write-failed",
          trigger: incidentTriggerOf(code),
          requestId,
          precedingRequestId,
          artifact: { kind: "failed", error: captured.kind === "failed" ? captured.error : "Capture was coalesced." },
        };
  const failure: RuntimeFailure = {
    ...(sup.activity?.active.find((scope) => scope.owner.actionId)?.owner.actionId
      ? { actionId: sup.activity.active.find((scope) => scope.owner.actionId)!.owner.actionId! } : {}),
    code,
    observedAt,
    message: `${message} Failure observed at ${observedAt}; ${restartSentence(restart)}`,
    incident,
    activity: sup.activity,
    restart,
  };
  for (const entry of pending) {
    pending.delete(entry); // Its upstream error below is ours, not a second failure of the restarted runtime.
    entry.upstream.destroy();
    answerFailure(entry.response, entry.id, failure);
  }
  console.error(`[minecraft-supervisor] ${JSON.stringify(failure)}`);
  restartOrStayFailed(sup, failure, startChild);
}

/** Starts the runtime child; a handler ignores any child but the current one (a killed one still exits later). */
function spawnRuntimeChild(sup: SupervisorState, fail: FailRuntime): void {
  const { options } = sup;
  const freezePipe = options.freezePipe ?? true;
  const started = (options.spawnRuntime ?? spawnRealRuntime)(options.executable, options.args, freezePipe);
  sup.child = started;
  started.on("message", (raw: unknown) => handleRuntimeMessage(sup, started, raw));
  started.once("error", (error) => {
    if (started === sup.child) void fail("RUNTIME_EXITED", error.message);
  });
  const finishFreeze = freezePipe && started.freeze
    ? readFreezePipe(started.freeze, () => started === sup.child, (event) => applyFreezeEvent(sup, event))
    : () => {};
  started.once("exit", (code, signal) => {
    if (started !== sup.child) return;
    const failExited = () => {
      if (started !== sup.child) return;
      // The failure captures its rows now: a last line the kill cut short is counted before that, not after.
      finishFreeze();
      void fail("RUNTIME_EXITED", `Runtime exited: code=${code}, signal=${signal}.`);
    };
    // The exit event can come before the pipe's last bytes: the failure waits for them (bounded) to carry its freeze record.
    if (freezePipe && started.freeze) afterFreezePipeDrained(started.freeze, (ms, fire) => sup.clock.after(ms, fire), failExited);
    else failExited();
  });
}

/** Binds the public server on the configured host and port. */
async function listenOn(server: Server, options: McpSupervisorOptions): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/** Closes the supervisor: stops the watchdog and the runtime (SIGTERM, then SIGKILL after the grace), then the server. */
async function stopSupervisor(
  sup: SupervisorState,
  pending: Set<PendingRequest>,
  server: Server,
  stopWatchdog: () => void,
): Promise<void> {
  sup.stopping = true;
  stopWatchdog();
  // A start-up retry that has not spawned yet is cancelled: a closed supervisor spawns nothing.
  cancelStartRetry(sup);
  if (sup.child?.pid !== undefined && sup.child.exitCode === null && sup.child.signalCode === null) {
    const stopped = new Promise<void>((resolve) => sup.child!.once("exit", () => resolve()));
    sup.child.kill("SIGTERM");
    // Normal disposal gets the same liveness allowance as execution. A
    // cleanup loop must not keep the owned child alive after service stop.
    const force = sup.clock.after(sup.options.deadlines?.killGraceMs ?? RUNTIME_UNRESPONSIVE_MS, () => { sup.child?.kill("SIGKILL"); });
    try {
      await stopped;
    } finally {
      force();
    }
  }
  for (const entry of pending) {
    entry.response.destroy();
    entry.upstream.destroy();
  }
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await sup.recorder.flush();
}

/** Public HTTP stays outside the bot's event loop, including pending MCP SSE replies. */
export async function startMcpSupervisor(options: McpSupervisorOptions) {
  // Docker binds all container interfaces; Compose restricts the published port to host loopback.
  if (!["127.0.0.1", "localhost", "::1", "0.0.0.0"].includes(options.host)) throw new Error("MCP must bind to loopback or 0.0.0.0 for container port forwarding.");
  const pending = new Set<PendingRequest>();
  const sup = newSupervisorState(options, options.clock ?? realClock);
  const startChild = () => spawnRuntimeChild(sup, fail);
  const fail: FailRuntime = (code, message) => failRuntime(sup, pending, startChild, code, message);
  const app = createMcpExpressApp({ host: options.host, allowedHosts: ["127.0.0.1", "localhost", "[::1]"] });
  app.use((request, response) => routeSupervisorRequest(sup, pending, fail, request, response));
  const server = createServer(app);
  // Actions and SSE have natural lifetimes; only lost event-loop liveness is timed.
  server.requestTimeout = 0;
  await listenOn(server, options);
  startChild();
  const watchdog = startWatchdog(sup, fail);
  let closing: Promise<void> | null = null;
  const close = () => (closing ??= stopSupervisor(sup, pending, server, watchdog));
  return {
    server,
    get child(): RuntimeChild { return sup.child!; },
    /** For the supervisor process's own unhandled rejections (the runtime's arrive over IPC). */
    reportProcessFault: (fault: ProcessFault) => reportProcessFault(sup, fault, "supervisor"),
    close,
    [Symbol.asyncDispose]: close,
  };
}

/**
 * Every `heartbeatMs` (default {@link RUNTIME_HEARTBEAT_MS}), declares the runtime unresponsive once its silence passes
 * the deadline of its state (starting or ready).
 */
function startWatchdog(sup: SupervisorState, fail: (code: ObservedFailureCode, message: string) => Promise<void>): () => void {
  const { deadlines } = sup.options;
  const heartbeatMs = deadlines?.heartbeatMs ?? RUNTIME_HEARTBEAT_MS;
  return sup.clock.every(() => {
    const now = sup.clock.now();
    sup.watchdogDelayMs = Math.max(0, now - sup.lastWatchdogTick - heartbeatMs);
    sup.lastWatchdogTick = now;
    // A watchdog that missed its own liveness window cannot attribute that
    // gap to the child. Resume observation before judging it; queued IPC and
    // a child recovering from the same scheduling pause get a full window.
    const deadlineMs = sup.runtime.kind === "starting" ? (deadlines?.startupMs ?? RUNTIME_STARTUP_MS) : (deadlines?.unresponsiveMs ?? RUNTIME_UNRESPONSIVE_MS);
    if (sup.watchdogDelayMs >= deadlineMs) {
      sup.observationResumedAt = now;
      sup.recorder.record("supervisor_observation_resumed", {
        supervisorTickDelayMs: sup.watchdogDelayMs,
        heartbeatAgeMs: now - sup.lastHeartbeat,
      });
    }
    // A start-up retry waits for its spawn: the child that died has no heartbeat to judge.
    if (sup.pendingStart !== null) return;
    const age = now - Math.max(sup.lastHeartbeat, sup.observationResumedAt);
    if (age >= deadlineMs)
      void fail(
        "RUNTIME_UNRESPONSIVE",
        `Runtime event-loop heartbeat absent for ${Math.round(now - sup.lastHeartbeat)} ms.`,
      );
  }, heartbeatMs);
}

/** Applies one message of the current runtime child; a failed, failing or replaced child's messages are ignored. */
function handleRuntimeMessage(sup: SupervisorState, from: RuntimeChild, raw: unknown): void {
  const parsed = runtimeMessageSchema.safeParse(raw);
  if (from !== sup.child || !parsed.success || sup.runtime.kind === "failed" || sup.runtime.kind === "failing") return;
  const event = parsed.data;
  if (event.kind === "fault") {
    reportProcessFault(sup, event.fault, "runtime");
    return;
  }
  if (event.kind !== "ready") sup.activity = event.activity;
  sup.recorder.record(event.kind, event);
  if (event.kind === "heartbeat") {
    sup.lastHeartbeat = sup.clock.now();
    sup.heartbeat = event;
    sup.freeze = null;
  }
  if (event.kind === "ready") {
    sup.runtime = { kind: "ready", port: event.port };
    sup.startFailures = 0;
    // Ready shows a live loop; the shorter deadline counts from here, not from the last start-up heartbeat.
    sup.lastHeartbeat = sup.clock.now();
  }
}

/** A freeze-pipe line of the current runtime: a record is the failure's `freeze` and a row; an unreadable line is a row. */
function applyFreezeEvent(sup: SupervisorState, event: FreezePipeEvent): void {
  if (event.kind === "record") {
    sup.freeze = event.record;
    sup.recorder.record("freeze_record", { record: event.record });
    return;
  }
  sup.recorder.record("freeze_record_unreadable", { reason: event.reason, text: event.text });
}

/** After a failure: a restart is spawned now, after its start-up delay, or the supervisor stays failed with that failure. */
function restartOrStayFailed(sup: SupervisorState, failure: RuntimeFailure, startChild: () => void): void {
  const { restart } = failure;
  if (sup.stopping || restart.next === "none") {
    sup.runtime = { kind: "failed", failure };
    return;
  }
  if (restart.delayMs > 0) {
    // The dead child stays as `sup.child` until the retry spawns; the watchdog waits (see `pendingStart`).
    sup.runtime = { kind: "starting" };
    sup.pendingStart = sup.clock.after(restart.delayMs, () => {
      sup.pendingStart = null;
      if (!sup.stopping) startAgain(sup, failure, startChild);
    });
    return;
  }
  startAgain(sup, failure, startChild);
}

/** Spawns the runtime again for a decided restart; a spawn that throws leaves the supervisor failed, not `failing`. */
function startAgain(sup: SupervisorState, failure: RuntimeFailure, startChild: () => void): void {
  const now = sup.clock.now();
  if (failure.restart.after === "stall") sup.restartTimes.push(now);
  sup.recorder.record("runtime_restarted", { after: failure.code, previousPid: sup.child?.pid, restart: failure.restart });
  sup.runtime = { kind: "starting" };
  sup.lastHeartbeat = now;
  sup.observationResumedAt = now;
  sup.heartbeat = null;
  sup.activity = null;
  sup.freeze = null;
  try {
    startChild();
  } catch (cause) {
    // A spawn that throws must not leave the supervisor `failing` (it would answer 503 for ever) nor reject into `fail`'s caller.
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
    message: `Starting the runtime again after ${failure.code} failed: ${reason}. Failure observed at ${observedAt}; [RUNTIME_STOPPED] the runtime will not be started again. Restart the host.`,
    restart: { ...failure.restart, next: "none" },
  };
  sup.recorder.record("runtime_restart_failed", { after: failure.code, reason });
  sup.runtime = { kind: "failed", failure: restartFailure };
  console.error(`[minecraft-supervisor] ${JSON.stringify(restartFailure)}`);
}

/** The request an incident belongs to: the one running in the runtime's last activity, else the one that just closed. */
function requestContextOf(activity: RuntimeActivity | null): { requestId: number | null; precedingRequestId: number | null } {
  const requestId = activity?.active.find((scope) => scope.owner.requestId != null)?.owner.requestId ?? null;
  return { requestId, precedingRequestId: requestId === null ? (activity?.precedingRequestId ?? null) : null };
}

function incidentTriggerOf(code: ObservedFailureCode): "runtime_unresponsive" | "runtime_exited" {
  return code === "RUNTIME_UNRESPONSIVE" ? "runtime_unresponsive" : "runtime_exited";
}

/**
 * Records a promise rejection nobody handled, in the runtime or in this process, and saves an incident for it. The
 * runtime keeps running (owner 2026-10-19). After `close` the fault is recorded but no capture starts: the recorder is flushed.
 */
function reportProcessFault(sup: SupervisorState, fault: ProcessFault, origin: "runtime" | "supervisor"): void {
  const { requestId, precedingRequestId } = requestContextOf(sup.activity);
  sup.recorder.record("process_fault", { origin, fault, activity: sup.activity });
  if (sup.stopping) return;
  void sup.recorder.capture("process_fault", requestId, precedingRequestId).then((captured) => {
    if (captured.kind === "failed") process.stderr.write(`[minecraft-supervisor] the process_fault incident was not saved: ${captured.error}
`);
  });
}
