// The waits and timers of the store worker's client. Every bound on the thread's answer is real time by default:
// the close wait, a replacement's open, a first open and the call limit.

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

/**
 * How long a call may be in flight with no reply at all before the store stops. Real time. The longest commit hold
 * measured is 3.1 s (`reports/2026-12-21-host-stall-spike.md`) and the longest answer 653 ms; a store that still
 * answers, however slowly, is never stopped. The same constant bounds a first open that is not ready
 * (`bot-data-worker.ts` `armOpenBound`): retuning it changes both.
 */
export const STORE_CALL_LIMIT_MS = 60_000;

export interface BotDataTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The time and the one-shot timer of the call limit; a test's fake clock has both. */
export interface CallLimitClock {
  now(): number;
  /** Runs `fire` once, `ms` from now; the returned function cancels it. */
  after(ms: number, fire: () => void): () => void;
}

/** Reads the global timers at each call: a test that counts or drives the close wait on its installed fake clock passes it as `timers`. */
export const globalBotDataTimers: BotDataTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

// Global timers and time captured at module load: these bounds are real time and must not follow a fake clock.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realNow = performance.now.bind(performance);

/** Real time; its timer does not keep the process alive by itself (the store's thread does). */
export const realCallLimitClock: CallLimitClock = {
  now: () => realNow(),
  after: (ms, fire) => {
    const timer = realSetTimeout(fire, ms);
    timer.unref();
    return () => realClearTimeout(timer);
  },
};

/**
 * Watches for a store that no longer answers: while a call is in flight, `expired` runs once `STORE_CALL_LIMIT_MS`
 * passed since the oldest call was sent, or since the thread was last heard from, whichever is later.
 */
export class StoreCallLimit {
  private cancel: (() => void) | null = null;
  private heardAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly clock: CallLimitClock,
    /** When the oldest call in flight was sent (`sentAt`), or null with none in flight. */
    private readonly oldestSentAt: () => number | null,
    private readonly expired: () => void,
  ) {}

  /** The clock's time now: what a call records as its `sentAt`. */
  sentAt(): number {
    return this.clock.now();
  }

  /** The thread answered or became ready: the limit counts from now. */
  heard(): void {
    this.heardAt = this.clock.now();
  }

  /** Arms the timer when a call is in flight and none is armed; a `heard` needs no re-arm, the timer looks again. */
  arm(): void {
    const oldest = this.oldestSentAt();
    if (oldest === null) return this.disarm();
    if (this.cancel !== null) return;
    const left = Math.max(oldest, this.heardAt) + STORE_CALL_LIMIT_MS - this.clock.now();
    if (left <= 0) return this.expired();
    this.cancel = this.clock.after(left, () => {
      this.cancel = null;
      this.arm();
    });
  }

  disarm(): void {
    this.cancel?.();
    this.cancel = null;
  }
}

export const realBotDataTimers: BotDataTimers = {
  setTimeout: (callback, ms) => realSetTimeout(callback, ms),
  clearTimeout: (handle) => realClearTimeout(handle as ReturnType<typeof setTimeout>),
};
