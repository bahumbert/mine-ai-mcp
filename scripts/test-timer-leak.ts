/**
 * Fails the test that leaves a real timer of the test limit or more pending, ref'd or unref'd, and names the line that made it.
 *
 * Why: a ref'd real timer keeps the event loop awake after its test, and Bun then idles the next fake-clock test until it
 * fires: a 240 s timer made by one scheduler-rig test stalled `animal-pen-observer.test.ts` for 230 s (plan
 * 2026-12-14-animal-farm-pen-a3, analysis `reports/2026-12-19-pen-doorway-full-suite-analysis.md`; measured on Bun 1.4.2:
 * a ref'd 12 s timer held a fake-clock test 11.5 s, an unref'd one 0.18 s). An unref'd timer does not idle Bun, but it still
 * fires later, inside another test: its callback runs a `setTimeout` that the next test's mocked clock counts (plan
 * 2026-12-25-timers-left-behind, the `bedtime-loop` red). So either kind is a leak, and this file makes it red at once, in the
 * test that leaked it.
 *
 * How: it replaces the global `setTimeout`, `clearTimeout`, `setInterval` and `clearInterval` once at load (a `setTimeout`
 * or `setInterval` call goes to the real one). A timer whose delay is the test limit (`DEFAULT_TEST_TIMEOUT_MS`) or
 * more is recorded with its delay and its creation site (`file:line`, the first stack frame outside this file). A
 * timeout that fires, or a clear, removes its record. An `afterEach` throws one `Error` when a recorded timer is still
 * pending, naming each one's delay, site and consequence, then forgets all records, so one leak fails one test.
 * It runs after a test's own `afterEach`, `t.after` and `finally`, so a timer they clear is not reported.
 *
 * No baseline: a timer armed at module level or in `beforeAll` is reported at the first test's end. A timer made while a
 * fake clock is installed belongs to the mock and is not seen (`installGlobals` puts this wrapper back when it is
 * disposed). Not seen: `timers/promises`, `node:timers` imports, `Bun.sleep`, and a timer shorter than the limit
 * (mineflayer's 20 s ones among them).
 *
 * Loaded by `bunfig.toml` (`[test] preload`), so it runs before any test file. It lives in `scripts/` for the Bun types,
 * as `test-limit.ts` does.
 */
import { afterEach } from "bun:test";
import { DEFAULT_TEST_TIMEOUT_MS } from "./test-limit.ts";

interface TrackedTimer {
  readonly delayMs: number;
  readonly site: string;
  /** Clears the real timer, so a reported leak does not keep the event loop awake after its red. */
  readonly release: () => void;
}

const thisFile = import.meta.path;
const pending = new Map<unknown, TrackedTimer>();
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const realClearTimeout = globalThis.clearTimeout;
const realClearInterval = globalThis.clearInterval;

/** The first stack frame outside this file, as `file:line`. A frame is `at <fn> (<path>:<line>:<col>)` or `at <path>:<line>`; the path may hold spaces and parentheses. */
function creationSite(): string {
  for (const frame of (new Error().stack ?? "").split("\n")) {
    const match = /(?:^|\()((?:file:\/\/)?\/.*?):(\d+)(?::\d+)?\)?\s*$/u.exec(frame.trim().replace(/^at\s+/u, ""));
    if (match === null) continue;
    const file = match[1]!.replace(/^file:\/\//u, "");
    if (file !== thisFile) return `${file}:${match[2]}`;
  }
  return "an unknown site";
}

/** A timer function as Bun's global has it (`setTimeout`, `setInterval`, or a clear of either). */
type RealTimerFunction = (...args: never[]) => unknown;

/** A `setTimeout` or `setInterval` that reports its handle. A timeout's handler forgets its record when it fires. */
function trackingSetter(real: RealTimerFunction, repeating: boolean, realClear: RealTimerFunction): typeof setTimeout {
  const callReal = real as (...args: unknown[]) => unknown;
  const callRealClear = realClear as (handle: unknown) => unknown;
  return function trackedTimer(handler: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) {
    const delayMs = Number(delay ?? 0);
    const site = delayMs >= DEFAULT_TEST_TIMEOUT_MS ? creationSite() : null;
    let handle: unknown;
    const wrapped = site !== null && !repeating
      ? (...fired: unknown[]) => {
          pending.delete(handle);
          return handler(...fired);
        }
      : handler;
    handle = callReal.call(globalThis, wrapped, delay, ...args);
    if (site !== null) pending.set(handle, { delayMs, site, release: () => void callRealClear(handle) });
    return handle;
  } as unknown as typeof setTimeout;
}

/** A `clearTimeout` or `clearInterval` that forgets the record of the handle it clears. */
function trackingClearer(real: RealTimerFunction): typeof clearTimeout {
  const callReal = real as (...args: unknown[]) => unknown;
  return function trackedClear(handle?: unknown) {
    pending.delete(handle);
    return callReal.call(globalThis, handle);
  } as unknown as typeof clearTimeout;
}

globalThis.setTimeout = trackingSetter(realSetTimeout, false, realClearTimeout);
globalThis.setInterval = trackingSetter(realSetInterval, true, realClearInterval) as typeof setInterval;
globalThis.clearTimeout = trackingClearer(realClearTimeout);
globalThis.clearInterval = trackingClearer(realClearInterval) as typeof clearInterval;

afterEach(() => {
  const leaks = [...pending.values()];
  pending.clear();
  if (leaks.length === 0) return;
  for (const leak of leaks) leak.release();
  throw new Error(
    leaks
      .map(
        (timer) =>
          `a real timer of ${timer.delayMs} ms made at ${timer.site} is still pending after its test: a ref'd one idles Bun before a later fake-clock test, and either kind later fires inside another test; clear it or end what started it (plans 2026-12-14-animal-farm-pen-a3, 2026-12-25-timers-left-behind)`,
      )
      .join("\n"),
  );
});
