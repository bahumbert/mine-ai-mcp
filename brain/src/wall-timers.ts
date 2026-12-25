/**
 * The brain's own copy of `src/utils/wall-timers.ts`, as it is a separate package (like `monotonic-clock.ts`).
 * Global timers let mocked clocks reach sleeps and request deadlines (plan 2026-11-15-unit-suite-parallel T9a).
 */

/** Resolves after `ms`, or rejects with an abort's reason, releasing its timer and abort listener on either path. */
export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Arms a deadline signal with the same `TimeoutError` as `AbortSignal.timeout`, without keeping the process alive.
 * Dispose it when the bounded work ends to clear the timer without aborting the signal (the same as `src/utils/wall-timers.ts`).
 */
export function armTimeout(ms: number): { readonly signal: AbortSignal } & Disposable {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
  if (typeof timer?.unref === "function") timer.unref();
  return {
    signal: controller.signal,
    [Symbol.dispose]: () => clearTimeout(timer),
  };
}

/** Aborts after `ms` with TimeoutError, like AbortSignal.timeout, without keeping the process alive; its timer is never cleared. */
export function timeoutSignal(ms: number): AbortSignal {
  return armTimeout(ms).signal;
}
