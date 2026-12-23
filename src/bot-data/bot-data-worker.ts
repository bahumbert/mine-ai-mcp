// The store worker's main-thread client: one worker thread owns one bot-data connection and runs its named operations
// one at a time (the thread's half is `bot-data-worker-thread.ts`). `BotDataWorkerClient` keeps the call queue, the queue
// alarm, the death, replacement and no-reply rules and close.
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { BotDataCommitHold, BotDataWorldSource, CheckpointedFile } from "./bot-data-connection.js";
import type { BotDataWorkerData, WorkerInbound, WorkerOutbound } from "./bot-data-worker-thread.js";
import { BotDataLockError, type StorageConnection, type StorageLockFailure } from "./storage-diagnostics.js";
import { monotonicNow } from "../utils/monotonic-clock.js";
import { type BotDataOperationKind, findBotDataOperation } from "./bot-data-operations.js";
import { nextQueueAlarm, QUEUE_ALARM_HIGH } from "./bot-data-queue-alarm.js";
import { type BotDataTimers, type CallLimitClock, realBotDataTimers, realCallLimitClock, StoreCallLimit, STORE_CALL_LIMIT_MS } from "./bot-data-timers.js";
import { BotDataWorkerLost, lostCall, stoppedStore } from "./bot-data-worker-lost.js";

/** What the client needs to start its worker and to call it; the worker's start data and messages are in the thread file. */
export interface BotDataWorkerOptions {
  readonly file: string;
  readonly metadata: ReadonlyMap<string, string>;
  /** The world file the worker opens beside the bot file, on its own thread. */
  readonly world: BotDataWorldSource;
  readonly commitHold?: BotDataCommitHold;
  readonly closeWaitMs: number;
  readonly replacementWaitMs: number;
  readonly timers: BotDataTimers;
  /** The timers of the bounds of a first open and of a replacement's open: real time by default, a test's recording pair to see them cleared. */
  readonly replacementTimers?: BotDataTimers;
  /** The time and timer of the no-reply limit: real time by default, a test's fake clock to pass it. */
  readonly callLimitClock?: CallLimitClock;
  /** Test seam: receives each worker as it starts, so a test can end it (the death case) or watch its listeners. */
  readonly onWorker?: (worker: Worker) => void;
  /** The operation names the store was built with: a worker missing one fails the open (or the replacement). */
  readonly operationNames: readonly string[];
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly kind: BotDataOperationKind | undefined;
  readonly postedAt: number;
  /** The post's time on the call limit's clock. */
  readonly sentAt: number;
}

type Phase = "opening" | "running" | "restarting" | "closing" | "closed" | "stopped";

/**
 * The main thread's client of one store worker. It queues named calls to the worker and answers each with its reply;
 * a death rejects the calls in flight and starts one replacement (`restarted`); a second death, a replacement not
 * ready in time or a thread that answers nothing stops the store (`stopped`, with the cause). `close` waits its bounded
 * time, then stops the thread without waiting for a thread that may be blocked in a commit.
 */
export class BotDataWorkerClient extends EventEmitter {
  private phase: Phase = "opening";
  private worker: Worker | null = null;
  private handlers: { message(m: WorkerOutbound): void; error(e: Error): void; exit(code: number): void } | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private restarts = 0;
  private info!: StorageConnection;
  private lockFailures = 0;
  private lastLockFailure: StorageLockFailure | null = null;
  private alarmArmed = true;
  private stopCause = "";
  private openWait: { resolve: () => void; reject: (error: Error) => void } | null = null;
  /** The bound of a first open or of a replacement's open: armed while the worker is not ready, cleared by every exit of that. */
  private boundTimer: unknown = null;
  /**
   * Why a checkpoint worker fell back, once it has, per file (the bot file's, the world file's): every worker, a
   * replacement too, restores SQLite's checkpoints of that file.
   */
  private readonly restoreCauses = new Map<CheckpointedFile, string>();
  private closeSettle: (() => void) | null = null;
  private closing: Promise<void> | null = null;
  /** The `replayOnReopen` calls in their first order, each with its latest args: a replacement runs them before any call. */
  private readonly replays = new Map<string, unknown>();
  private readonly callLimit: StoreCallLimit;

  private constructor(private readonly options: BotDataWorkerOptions) {
    super();
    this.callLimit = new StoreCallLimit(
      options.callLimitClock ?? realCallLimitClock,
      () => this.pending.values().next().value?.sentAt ?? null,
      () => this.stop(`no reply for ${STORE_CALL_LIMIT_MS / 1000} s`),
    );
  }

  /** Starts the worker and resolves once it has opened its connection and has every operation the store needs. */
  static open(options: BotDataWorkerOptions): Promise<BotDataWorkerClient> {
    const client = new BotDataWorkerClient(options);
    return new Promise((resolve, reject) => {
      client.openWait = { resolve: () => resolve(client), reject };
      client.spawn();
      client.armOpenBound();
    });
  }

  /**
   * A first open that is not ready within `STORE_CALL_LIMIT_MS` rejects and stops the thread: the same timer pair as a
   * replacement's bound (`replacementTimers`, real time). `ready`, a death and an open failure clear it.
   */
  private armOpenBound(): void {
    const timers = this.options.replacementTimers ?? realBotDataTimers;
    this.boundTimer = timers.setTimeout(() => {
      this.boundTimer = null;
      this.unready(new Error(`bot-data worker did not open within ${STORE_CALL_LIMIT_MS / 1000} s`));
    }, STORE_CALL_LIMIT_MS);
  }

  /** Queues one named operation on the worker. A stopped store rejects at once; the args are cloned by the caller. */
  call(name: string, args: unknown): Promise<unknown> {
    if (this.phase === "stopped") return Promise.reject(stoppedStore(this.stopCause));
    if (this.phase === "closing" || this.phase === "closed") return Promise.reject(new Error("SqlBotData is closed."));
    const worker = this.worker;
    if (worker === null) return Promise.reject(new BotDataWorkerLost("bot-data worker is not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const operation = findBotDataOperation(name);
      this.pending.set(id, { resolve, reject, kind: operation?.kind, postedAt: monotonicNow(), sentAt: this.callLimit.sentAt() });
      try {
        worker.postMessage({ kind: "run", id, op: name, args } satisfies WorkerInbound);
      } catch (error) {
        // A message that cannot be cloned never reached the worker: nothing waits for its answer, and it is not replayed.
        this.pending.delete(id);
        reject(error);
        return;
      }
      if (operation?.replayOnReopen === true) this.replays.set(name, args);
      this.pendingChanged();
    });
  }

  /** The worker connection's identity, for lifecycle lines. Set once the worker is ready. */
  get connectionInfo(): StorageConnection {
    return this.info;
  }

  /** The checkpoint worker is gone: the worker restores SQLite's own checkpoints, and so does every replacement. */
  restoreAutomaticCheckpoints(cause: string, file: CheckpointedFile = "bot"): void {
    this.restoreCauses.set(file, cause);
    if (this.phase === "running" || this.phase === "restarting") {
      this.worker?.postMessage({ kind: "restore-autocheckpoint", cause, file } satisfies WorkerInbound);
    }
  }

  diagnostics() {
    const oldest = this.pending.values().next();
    return {
      ...this.info,
      executor: "worker" as const,
      state: this.phase,
      lockFailures: this.lockFailures,
      lastLockFailure: this.lastLockFailure,
      queue: {
        pending: this.pending.size,
        oldestAgeMs: oldest.done ? 0 : monotonicNow() - oldest.value.postedAt,
      },
    };
  }

  /** Posts `close`, waits for its answer for `closeWaitMs`, then stops the thread without waiting for it. */
  close(): Promise<void> {
    if (this.phase === "closed" || this.phase === "stopped") {
      this.phase = "closed";
      return Promise.resolve();
    }
    if (this.closing !== null) return this.closing;
    // A replacement still opening is not waited for: its restart bound must not stop the store after close.
    this.clearBoundTimer();
    this.callLimit.disarm();
    const worker = this.worker;
    const id = this.nextId++;
    this.phase = "closing";
    this.closing = new Promise<void>((resolve) => {
      const finish = () => {
        this.closeSettle = null;
        this.worker = null;
        if (worker !== null) this.detach(worker);
        this.rejectPending(() => new BotDataWorkerLost("bot-data store closed before the call was answered"));
        this.phase = "closed";
        resolve();
      };
      const timer = this.options.timers.setTimeout(() => {
        if (worker !== null) this.terminate(worker);
        finish();
      }, this.options.closeWaitMs);
      this.closeSettle = () => {
        this.options.timers.clearTimeout(timer);
        finish();
      };
      if (worker === null) finish();
      else worker.postMessage({ kind: "close", id } satisfies WorkerInbound);
    });
    return this.closing;
  }

  private spawn(): Worker {
    const { file, metadata, world, commitHold } = this.options;
    const worker = new Worker(botDataWorkerPath(), { workerData: { botDataWorker: true, file, metadata, world, commitHold } satisfies BotDataWorkerData });
    this.options.onWorker?.(worker);
    const handlers = {
      message: (message: WorkerOutbound) => this.receive(worker, message),
      error: (error: Error) => this.died(worker, messageOf(error)),
      exit: (code: number) => this.died(worker, `exit code ${code}`),
    };
    worker.on("message", handlers.message);
    worker.on("error", handlers.error);
    worker.on("exit", handlers.exit);
    this.handlers = handlers;
    this.worker = worker;
    // A replacement runs the replayed calls first: its messages are handled in order, so queued calls come after them.
    for (const [name, args] of this.replays) this.postReplay(worker, name, args);
    for (const [restored, cause] of this.restoreCauses) {
      worker.postMessage({ kind: "restore-autocheckpoint", cause, file: restored } satisfies WorkerInbound);
    }
    return worker;
  }

  /**
   * A replayed call that fails is one stderr line, never a stop: the replacement still serves the store's other calls,
   * and a call that needs what the replay installs fails on its own message. A death or close rejecting it is not a
   * failure of the replay (the death has its own line).
   */
  private postReplay(worker: Worker, name: string, args: unknown): void {
    const id = this.nextId++;
    const failed = (error: Error) => process.stderr.write(`[minecraft-bot-data] replay of ${name} failed: ${error.message}\n`);
    this.pending.set(id, {
      resolve: () => undefined,
      reject: (error) => {
        if (!(error instanceof BotDataWorkerLost)) failed(error);
      },
      kind: findBotDataOperation(name)?.kind,
      postedAt: monotonicNow(),
      sentAt: this.callLimit.sentAt(),
    });
    try {
      worker.postMessage({ kind: "run", id, op: name, args } satisfies WorkerInbound);
    } catch (error) {
      this.pending.delete(id);
      failed(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.pendingChanged();
  }

  private detach(worker: Worker): void {
    const handlers = this.handlers;
    if (handlers !== null) {
      worker.off("message", handlers.message);
      worker.off("error", handlers.error);
      worker.off("exit", handlers.exit);
    }
    this.handlers = null;
  }

  private terminate(worker: Worker): void {
    // A thread blocked in a commit may not return from terminate: nothing waits for it.
    worker.terminate().catch(() => undefined);
  }

  private receive(worker: Worker, message: WorkerOutbound): void {
    if (worker !== this.worker) return;
    switch (message.kind) {
      case "ready":
        this.onReady(message);
        return;
      case "open-failed":
        this.unready(new Error(`bot-data worker did not open: ${message.message}`));
        return;
      case "reply":
        this.onReply(message);
        return;
      case "closed":
        this.closeSettle?.();
    }
  }

  private onReady(message: Extract<WorkerOutbound, { kind: "ready" }>): void {
    if (this.phase === "closing" || this.phase === "closed" || this.phase === "stopped") return;
    const missing = this.options.operationNames.find((name) => !message.names.includes(name));
    if (missing !== undefined) {
      this.unready(new Error(`bot-data worker lacks operation ${missing}`));
      return;
    }
    const restarting = this.phase === "restarting";
    this.info = message.info;
    this.phase = "running";
    this.callLimit.heard();
    this.clearBoundTimer();
    if (restarting) this.emit("restarted");
    const open = this.openWait;
    this.openWait = null;
    open?.resolve();
  }

  /** The worker could not be ready: an open fails; a replacement stops the store. */
  private unready(error: Error): void {
    if (this.phase === "opening") {
      const worker = this.worker;
      this.clearBoundTimer();
      this.phase = "stopped";
      this.stopCause = error.message;
      this.worker = null;
      if (worker !== null) {
        this.detach(worker);
        this.terminate(worker);
      }
      this.openWait?.reject(error);
      this.openWait = null;
      return;
    }
    this.stop(error.message);
  }

  // Each reply settles in its own `message` event, and the runtime runs a reply's continuations before it hands the
  // thread the next event: two replies that arrive together are not settled in one turn (explore_frontier relies on it;
  // plan 2026-12-21-bot-data-off-main-thread, B9a). Nothing here batches replies; the test "two replies back to back" pins
  // the runtime's behaviour.
  private onReply(message: Extract<WorkerOutbound, { kind: "reply" }>): void {
    const entry = this.pending.get(message.id);
    if (entry === undefined) return;
    this.pending.delete(message.id);
    this.callLimit.heard();
    if (!message.ok && message.lockFailure !== undefined) {
      this.lockFailures++;
      this.lastLockFailure = message.lockFailure;
    }
    this.pendingChanged();
    if (message.ok) entry.resolve(message.value);
    else if (message.lockFailure !== undefined) {
      entry.reject(new BotDataLockError(message.lockFailure, new Error(message.message)));
    } else entry.reject(new Error(message.message));
  }

  private died(worker: Worker, cause: string): void {
    if (worker !== this.worker) return;
    if (this.phase === "closing") {
      // The worker ended while close waited for its answer: nothing is left to wait for.
      this.closeSettle?.();
      return;
    }
    if (this.phase === "closed" || this.phase === "stopped") return;
    this.detach(worker);
    // An `error` may arrive before the thread has ended: end it, so no dead worker still holds the file's lock.
    this.terminate(worker);
    this.worker = null;
    if (this.phase === "opening") {
      this.clearBoundTimer();
      this.phase = "stopped";
      this.stopCause = cause;
      this.openWait?.reject(new BotDataWorkerLost(`bot-data worker lost before it opened: ${cause}`));
      this.openWait = null;
      return;
    }
    if (this.restarts >= 1) {
      this.stop(`second death: ${cause}`); // its line is the one line of this death (spec D1)
      return;
    }
    process.stderr.write(`[minecraft-bot-data] bot-data worker lost: ${cause}\n`);
    // The model reads this as its call's failure: whether a write committed is unknown, and the replacement takes calls.
    this.rejectPending((entry) => lostCall(cause, entry.kind));
    this.restarts++;
    this.phase = "restarting";
    this.spawn();
    // `onReady`, `stop` and `close` clear this timer, so it fires only while the replacement is still opening.
    const timers = this.options.replacementTimers ?? realBotDataTimers;
    this.boundTimer = timers.setTimeout(() => this.stop("not ready in time"), this.options.replacementWaitMs);
  }

  private clearBoundTimer(): void {
    if (this.boundTimer !== null) (this.options.replacementTimers ?? realBotDataTimers).clearTimeout(this.boundTimer);
    this.boundTimer = null;
  }

  /** Stops the store for good: calls reject at once, the thread is stopped without waiting, `stopped` is emitted. */
  private stop(cause: string): void {
    if (this.phase === "stopped" || this.phase === "closed" || this.phase === "closing") return;
    this.phase = "stopped";
    this.stopCause = cause;
    this.clearBoundTimer();
    const worker = this.worker;
    this.worker = null;
    if (worker !== null) {
      this.detach(worker);
      this.terminate(worker);
    }
    process.stderr.write(`[minecraft-bot-data] bot-data store stopped: ${cause}\n`);
    this.rejectPending(() => stoppedStore(cause));
    this.emit("stopped", cause);
  }

  private rejectPending(failure: (entry: Pending) => Error): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    this.pendingChanged();
    for (const entry of entries) entry.reject(failure(entry));
  }

  /**
   * The no-reply limit runs only while a call is in flight on a store that is not closing. The queue writes one line per
   * crossing above the high mark; silent until it drops below the low mark.
   */
  private pendingChanged(): void {
    if (this.phase === "running" || this.phase === "restarting") this.callLimit.arm();
    else this.callLimit.disarm();
    const step = nextQueueAlarm(this.alarmArmed, this.pending.size);
    this.alarmArmed = step.armed;
    if (step.write) {
      process.stderr.write(`[minecraft-bot-data] queue pending ${this.pending.size} above ${QUEUE_ALARM_HIGH}\n`);
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function botDataWorkerPath(): string {
  return fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./bot-data-worker-thread.ts" : "./bot-data-worker-thread.js", import.meta.url));
}
