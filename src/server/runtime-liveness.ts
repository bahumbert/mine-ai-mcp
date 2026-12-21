import { z } from "zod";
import { observeExecution, type ExecutionEvent } from "../execution/execution-scope.js";
import { processFaultSchema } from "./process-faults.js";

// Four liveness observations per second; five seconds leaves 25 seconds before
// the observed Minecraft keepalive timeout. This never limits action duration.
export const RUNTIME_HEARTBEAT_MS = 250;
export const RUNTIME_UNRESPONSIVE_MS = 5_000;
/**
 * The silence allowed before the runtime reports `ready`: loading its modules blocks the event loop for seconds, more
 * with the server, Ollama and other hosts starting beside it (live 2026-10-11: a host killed at start, heartbeat absent
 * 5 s, while its module graph loaded). After `ready`, {@link RUNTIME_UNRESPONSIVE_MS} applies.
 */
export const RUNTIME_STARTUP_MS = 30_000;
/**
 * A stalled runtime (the watchdog killed it) is started again while fewer than {@link RUNTIME_RESTARTS_PER_WINDOW} of
 * its restarts fall in this window; the next failure stays down with `[RUNTIME_STOPPED]`, so a crash loop is not hidden
 * behind restarts (a frozen runtime costs its bot a few seconds out of the world, not the whole session).
 */
export const RUNTIME_RESTART_WINDOW_MS = 10 * 60_000;
/** Stall restarts allowed inside {@link RUNTIME_RESTART_WINDOW_MS} (spec host-restart-window, open choice O1 a). */
export const RUNTIME_RESTARTS_PER_WINDOW = 3;
/**
 * A runtime that dies before `ready` (a start-up failure, not a stall) is started again after this delay, so a
 * crash at start does not spin the host. The delay is long enough for a failing dependency to come back.
 */
export const RUNTIME_START_RETRY_MS = 30_000;
/** Start-ups that may fail in a row before the supervisor stays down; a `ready` resets the count. */
export const RUNTIME_START_RETRIES = 3;

const ownerSchema = z.object({
  bot: z.string(),
  operation: z.string(),
  targetId: z.number().nullable(),
  requestId: z.number().nullable().optional(),
  actionId: z.string().optional(),
});
const executionSchema = z.object({
  scopeId: z.string(),
  owner: ownerSchema,
  at: z.number(),
  sequence: z.number(),
  phase: z.string(),
  activePhase: z.string().nullable(),
  kind: z.enum(["entered", "returned", "closed", "yielded", "progress"]),
  reason: z.string().nullable().optional(),
  iterations: z.number().optional(),
  uninterruptedMs: z.number().optional(),
  firstYield: z.boolean().optional(),
});
const activitySchema = z.object({
  observedAt: z.number(),
  active: z.array(executionSchema),
  precedingRequestId: z.number().nullable(),
});
/**
 * The heartbeat timer as the runtime saw it. `sinceLastFireMs`: on a heartbeat, the gap between that beat's fire and
 * the previous fire (null before the first); on an execution message, the time since the last fire, read when the
 * message is sent (null before the first). `lastLateMs`: how far past {@link RUNTIME_HEARTBEAT_MS} the last fire's gap
 * ran, never negative. `skipped`: the fires dropped behind a heartbeat send still in flight, since the last beat was
 * sent. A child whose timer is a fake may omit it (`fake-runtime-child.ts`).
 */
const timerSchema = z.object({
  sinceLastFireMs: z.number().nullable(),
  lastLateMs: z.number(),
  skipped: z.number().int(),
});
export type RuntimeActivity = z.infer<typeof activitySchema>;
export const runtimeMessageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ready"), port: z.number().int().positive() }),
  z.object({
    kind: z.literal("heartbeat"),
    sequence: z.number().int(),
    executionEvents: z.number().int(),
    omitted: z.number().int(),
    memory: z.object({ rss: z.number(), heapUsed: z.number(), heapTotal: z.number(), external: z.number() }),
    activity: activitySchema,
    timer: timerSchema.optional(),
  }),
  z.object({
    kind: z.literal("execution"),
    event: executionSchema,
    activity: activitySchema,
    timer: timerSchema.optional(),
  }),
  /** A promise the runtime left unhandled: the supervisor records it as a `process_fault` incident. */
  z.object({ kind: z.literal("fault"), fault: processFaultSchema }),
]);
export type RuntimeMessage = z.infer<typeof runtimeMessageSchema>;

/**
 * The runtime's link to its supervisor and its clock. Production is the IPC channel, `performance.now()` and an
 * unref'd `setInterval`; a test supplies a recording port and a manual clock.
 */
export interface LivenessPort {
  send(message: RuntimeMessage, done: () => void): void;
  connected(): boolean;
  now(): number;
  every(tick: () => void, ms: number): () => void;
}

const productionPort: LivenessPort = {
  send(message, done) {
    process.send?.(message, () => done());
  },
  connected: () => process.connected === true && typeof process.send === "function",
  now: () => performance.now(),
  every(tick, ms) {
    const timer = setInterval(tick, ms);
    timer.unref();
    return () => clearInterval(timer);
  },
};

/** The heartbeat timer's record: the last fire's time and lateness, and the fires dropped behind a held send. */
function heartbeatTimer(port: LivenessPort) {
  let lastFireAt: number | null = null;
  let lastLateMs = 0;
  let skipped = 0;
  return {
    /** Records a fire; returns the gap to the previous fire, null before the first. */
    fire(): number | null {
      const now = port.now();
      const sinceLastFireMs = lastFireAt === null ? null : now - lastFireAt;
      lastLateMs = sinceLastFireMs === null ? 0 : Math.max(0, sinceLastFireMs - RUNTIME_HEARTBEAT_MS);
      lastFireAt = now;
      return sinceLastFireMs;
    },
    sinceLastFire(): number | null {
      return lastFireAt === null ? null : port.now() - lastFireAt;
    },
    skip() {
      skipped++;
    },
    resetSkipped() {
      skipped = 0;
    },
    snapshot(sinceLastFireMs: number | null): z.infer<typeof timerSchema> {
      return { sinceLastFireMs, lastLateMs, skipped };
    },
  };
}

/**
 * The heartbeat is sent only by a timer, never from an execution checkpoint.
 * IPC has at most one write in flight and one latest transition waiting: a
 * stopped supervisor cannot make execution telemetry allocate without bound.
 * Omitted transitions are counted, not silently presented as a complete trace.
 */
export function reportRuntimeLiveness(port: LivenessPort = productionPort): Disposable {
  // Lifetimes, not a time window: a quiet route remains attributable after its
  // entered event leaves the incident ring. Full snapshots survive IPC coalescing.
  const active = new Map<string, ExecutionEvent>();
  let precedingRequestId: number | null = null;
  const activity = (): RuntimeActivity => ({
    observedAt: Date.now(),
    active: [...active.values()],
    precedingRequestId,
  });
  const timer = heartbeatTimer(port);
  let writing = false;
  let pending: ExecutionEvent | null = null;
  let omitted = 0;
  let executionEvents = 0;
  let sequence = 0;
  let heartbeatWriting = false;
  const publish = (event: ExecutionEvent) => {
    if (!port.connected()) return;
    if (writing) {
      if (pending) omitted++;
      pending = event;
      return;
    }
    writing = true;
    port.send(
      { kind: "execution", event, activity: activity(), timer: timer.snapshot(timer.sinceLastFire()) },
      () => {
        writing = false;
        const latest = pending;
        pending = null;
        if (latest) publish(latest);
      },
    );
  };
  const remove = observeExecution((event) => {
    if (event.activePhase === null) active.delete(event.scopeId);
    else active.set(event.scopeId, event);
    if (event.kind === "closed" && event.owner.requestId != null) precedingRequestId = event.owner.requestId;
    executionEvents++;
    publish(event);
  });
  const stopTimer = port.every(() => {
    const sinceLastFireMs = timer.fire();
    if (!port.connected()) return;
    if (heartbeatWriting) {
      timer.skip();
      return;
    }
    heartbeatWriting = true;
    const beatTimer = timer.snapshot(sinceLastFireMs);
    timer.resetSkipped();
    port.send(
      {
        kind: "heartbeat",
        sequence: ++sequence,
        executionEvents,
        omitted,
        memory: process.memoryUsage(),
        activity: activity(),
        timer: beatTimer,
      },
      () => {
        heartbeatWriting = false;
      },
    );
  }, RUNTIME_HEARTBEAT_MS);
  return {
    [Symbol.dispose]() {
      stopTimer();
      remove();
    },
  };
}
