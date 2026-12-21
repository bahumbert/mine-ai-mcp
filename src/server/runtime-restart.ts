// The restart decision after a runtime failure: stall restarts inside a window, start-up retries, and the sentence that says which.
import {
  RUNTIME_RESTART_WINDOW_MS,
  RUNTIME_RESTARTS_PER_WINDOW,
  RUNTIME_START_RETRIES,
  RUNTIME_START_RETRY_MS,
} from "./runtime-liveness.js";
import type { McpSupervisorOptions, RestartDecision, SupervisorClock } from "./runtime-supervisor.js";

/** What a restart decision reads from the supervisor's state. */
export interface RestartState {
  clock: SupervisorClock;
  restartTimes: readonly number[];
  startFailures: number;
  options: Pick<McpSupervisorOptions, "restartWindowMs" | "restartsPerWindow" | "startRetryMs" | "startRetries">;
}

/** The stall restarts still inside the window, counted from the supervisor's clock. */
export function recentRestarts(sup: RestartState, windowMs: number): number[] {
  const now = sup.clock.now();
  return sup.restartTimes.filter((at) => now - at < windowMs);
}

/**
 * Decides after one failure whether the runtime is started again. A failure of a child that never reached `ready` is a
 * start-up failure (retried, up to the start-up budget); any other is a stall (at most the window's budget of restarts).
 * `windowMs` 0 never restarts a stall.
 */
export function decideRestart(sup: RestartState, wasStarting: boolean): RestartDecision {
  const { options } = sup;
  // A window of 0 never restarts, a start-up included (spec D1 "Test options").
  const windowMs = options.restartWindowMs ?? RUNTIME_RESTART_WINDOW_MS;
  if (wasStarting) {
    const budget = options.startRetries ?? RUNTIME_START_RETRIES;
    const used = sup.startFailures; // Already counts the failure being decided.
    return {
      next: windowMs > 0 && used <= budget ? "starting" : "none",
      after: "start-up",
      used,
      budget,
      windowMs: 0,
      delayMs: options.startRetryMs ?? RUNTIME_START_RETRY_MS,
    };
  }
  const budget = options.restartsPerWindow ?? RUNTIME_RESTARTS_PER_WINDOW;
  const recent = recentRestarts(sup, windowMs).length;
  const allowed = windowMs > 0 && recent < budget;
  return { next: allowed ? "starting" : "none", after: "stall", used: allowed ? recent + 1 : recent, budget, windowMs, delayMs: 0 };
}

/** The sentence after a failure's message: the restart it gets, or why the runtime stays down. */
export function restartSentence(restart: RestartDecision): string {
  if (restart.after === "start-up") {
    return restart.next === "starting"
      ? `the runtime is being started again in ${Math.round(restart.delayMs / 1000)} s (start-up retry ${restart.used} of ${restart.budget}).`
      : `[RUNTIME_STOPPED] the runtime will not be started again: ${restart.used} failed start-ups in a row. Restart the host.`;
  }
  const seconds = Math.round(restart.windowMs / 1000);
  return restart.next === "starting"
    ? `the runtime is being started again (restart ${restart.used} of ${restart.budget} in ${seconds} s).`
    : `[RUNTIME_STOPPED] the runtime will not be started again: ${restart.used} restarts in the last ${seconds} s. Restart the host.`;
}
