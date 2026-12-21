// The waits and timers of the store worker's client: the close wait follows the globals (a test's fake clock), the
// replacement's bound is real time.

/** How long `close()` waits for the worker's `closed` answer before it stops the thread without waiting for it. */
export const BOT_DATA_CLOSE_WAIT_MS = 2_000;
/**
 * How long a replacement worker may take to open before the store stops. Real time: a fake clock must not freeze it.
 * Derived: the open waits at most `busy_timeout` = 5 000 ms for a lock (`bot-data-connection.ts`), and a commit stalled
 * up to 3 398 ms (`facts/bot-data-wal-and-commits.md`) can delay its metadata transaction; a free-lock start takes about
 * 17 ms (B0 probe, `reports/2026-12-21-bot-data-worker-lock-probe.md`). 6 000 ms is the busy wait plus 1 000 ms for
 * the thread's start; a longer wait would only hold every call of the bot behind a worker that cannot open.
 */
export const BOT_DATA_REPLACEMENT_WAIT_MS = 6_000;

export interface BotDataTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Reads the global timers at each call, so a test's installed fake clock is the one that sees the close wait. */
export const defaultBotDataTimers: BotDataTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

// Global timers captured at module load: the replacement's bound is real time and must not follow a fake clock.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

export const realBotDataTimers: BotDataTimers = {
  setTimeout: (callback, ms) => realSetTimeout(callback, ms),
  clearTimeout: (handle) => realClearTimeout(handle as ReturnType<typeof setTimeout>),
};
