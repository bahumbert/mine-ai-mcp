import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import type { Worker } from "node:worker_threads";
import { BotDataConnection, type BotDataCommitHold, type BotDataWorldSource } from "./bot-data-connection.js";
import { botDataDirectoryFor, worldDataFileFor } from "./bot-data-paths.js";
import { resolveBotDataIdentity, type BotDataIdentity, type BotDataScope } from "./bot-data-identity.js";
import { type BotDataOperation, botDataOperationNames, rows, sqlRead } from "./bot-data-operations.js";
import "./operations/index.js";
import { BOT_DATA_SCHEMA } from "./bot-data-schema.js";
import { BotDataWorkerClient } from "./bot-data-worker.js";
import { BOT_DATA_STEPS, newestVersion } from "./migrations.js";
import type { SqlWorldData } from "./sql-world-data.js";
import {
  BOT_DATA_CLOSE_WAIT_MS,
  BOT_DATA_REPLACEMENT_WAIT_MS,
  defaultBotDataTimers,
  type BotDataTimers,
  type CallLimitClock,
} from "./bot-data-timers.js";
import type { StorageOperation } from "./storage-diagnostics.js";
import { startWalCheckpointer } from "./wal-checkpointer.js";

/**
 * The operations a store's worker must also define: those registered once the domain groups have loaded (the import of
 * `operations/index.js` above runs first). A worker that lacks one is refused at open. Operations registered later (a
 * test's, a module's loaded after this one) are not required there; a call to one the worker lacks fails on that call.
 */
const STORE_OPERATION_NAMES: readonly string[] = Object.freeze(botDataOperationNames());

export { BOT_DATA_SCHEMA };
export { closeSqlDatabase } from "./bot-data-connection.js";
export { sqlWrite, type SqlWriteArgs } from "./bot-data-operations.js";
export { nextQueueAlarm } from "./bot-data-queue-alarm.js";
export { BOT_DATA_CLOSE_WAIT_MS } from "./bot-data-timers.js";
export { BotDataWorkerLost } from "./bot-data-worker-lost.js";
export const SQL_BOT_DATA_SCHEMA_VERSION = newestVersion(BOT_DATA_STEPS);

export type SqlBotDataRow = Record<string, SQLOutputValue>;

export type BotDataStorage =
  | {
      readonly kind: "persistent";
      readonly root: string;
    }
  | {
      readonly kind: "temporary";
    };

export type SqlBotDataLocation =
  { readonly kind: "persistent"; readonly file: string } | { readonly kind: "temporary" };

export interface SqlBotDataOptions {
  readonly storage: BotDataStorage;
  readonly identity: BotDataIdentity;
  /** Replaces the checkpoint worker, for tests that need to see it started, fall back or be disposed. */
  readonly startWalCheckpointer?: typeof startWalCheckpointer;
  /** The same for the world file's checkpoint worker. */
  readonly startWorldWalCheckpointer?: typeof startWalCheckpointer;
  /**
   * Test seam: before each COMMIT, stores 1 in `flag[1]` and notifies it, then waits while `flag[0]` is 1, at most
   * `maxMs` (wall clock). A releaser stores 0 in `flag[0]`, then `Atomics.notify(flag, 0)`.
   */
  readonly commitHold?: BotDataCommitHold;
}

export interface SqlBotDataOpenOptions extends SqlBotDataOptions {
  /** Persistent storage runs on a store worker by default; `inline` keeps the connection on the calling thread. */
  readonly executor?: "worker" | "inline";
  /** How long `close()` waits for the worker's answer before it stops the thread. */
  readonly closeWaitMs?: number;
  /** How long a replacement worker may take to open (real time) before the store stops. */
  readonly replacementWaitMs?: number;
  /** The timers `close()` waits with; read at each call from the globals by default. */
  readonly timers?: BotDataTimers;
  /** The timers of the bounds of a first open and of a replacement's open: real time by default, never the fake clock's. */
  readonly replacementTimers?: BotDataTimers;
  /** The time and timer of the no-reply limit: real time by default, never the fake clock's. */
  readonly callLimitClock?: CallLimitClock;
  /** Test seam: receives each worker as it starts (a test ends one to exercise a death). */
  readonly onWorker?: (worker: Worker) => void;
}

type Backing =
  | { readonly kind: "inline"; readonly connection: BotDataConnection }
  | { readonly kind: "worker"; readonly remote: BotDataWorkerClient };

/** The two checkpoint workers of a persistent store: the bot file's and the world file's. */
interface Checkpointers {
  readonly bot: typeof startWalCheckpointer;
  readonly world: typeof startWalCheckpointer;
}

/**
 * Owns the SQLite representation and connection for one bot-data identity, and with it the world file of the
 * identity's world (the chunk scans every bot of the world shares): the store's connection opens it on its own thread,
 * attaches it read-only and closes it. A read of it is a store read (`world.frontier_chunks`, or the frontier views);
 * a write of it is a `world-write` operation (`defineWorldWriteOperation`).
 */
export class SqlBotData {
  readonly location: SqlBotDataLocation;

  private closed = false;
  /** The first close's promise, returned by every later close. */
  private closing: Promise<void> | null = null;
  private readonly backing: Backing;
  private walCheckpointer: Disposable | null = null;
  private worldWalCheckpointer: Disposable | null = null;
  /** The last failure message each `post`ed operation wrote, so one failure is written once until a success. */
  private readonly postFailures = new Map<string, string>();

  private constructor(
    location: SqlBotDataLocation,
    backing: Backing,
    worldFile: string | null,
    checkpointers: Checkpointers,
  ) {
    this.location = location;
    this.backing = backing;

    try {
      if (location.kind === "persistent") {
        this.walCheckpointer = checkpointers.bot(location.file, { fellBack: (cause) => this.restoreAutomaticCheckpoints(cause) });
      }
      // A worker store's world file: its checkpoint worker starts here, beside the bot file's (an inline store's world
      // starts its own, `worldFile` null).
      if (worldFile !== null) {
        this.worldWalCheckpointer = checkpointers.world(worldFile, { fellBack: (cause) => this.restoreWorldAutomaticCheckpoints(cause) });
      }
    } catch (error) {
      // A checkpoint worker that does not start leaves no open file behind.
      this.walCheckpointer?.[Symbol.dispose]();
      if (backing.kind === "worker") void backing.remote.close();
      else backing.connection.close();
      throw error;
    }
    this.writeLifecycleLine("opened");
    // A replacement worker opens a connection of its own: it gets its own `opened` record.
    if (backing.kind === "worker") backing.remote.on("restarted", () => this.writeLifecycleLine("opened"));
  }

  /** Creates the selected durable or session-only representation of one bot-data identity, on this thread. */
  static create(options: SqlBotDataOptions): SqlBotData {
    const { metadata, location, world } = resolveStore(options);
    const checkpointers = checkpointersOf(options);
    // Inline, the world is on this thread: it starts and stops its own checkpoint worker (so a refused bot file stops it).
    const connection = BotDataConnection.open(location, metadata, {
      world,
      startWorldWalCheckpointer: checkpointers.world,
      commitHold: options.commitHold,
    });
    return new SqlBotData(location, { kind: "inline", connection }, null, checkpointers);
  }

  /**
   * Creates the store. Persistent storage runs on a store worker (`executor` defaults to `worker`), which opens its
   * connection before this resolves; temporary storage has no file another thread could share, so it stays inline.
   */
  static async open(options: SqlBotDataOpenOptions): Promise<SqlBotData> {
    if (options.executor === "inline" || options.storage.kind === "temporary") return SqlBotData.create(options);
    const { metadata, location, world, worldFile } = resolveStore(options);
    if (location.kind !== "persistent") return SqlBotData.create(options);
    const remote = await BotDataWorkerClient.open({
      file: location.file,
      metadata,
      world,
      commitHold: options.commitHold,
      closeWaitMs: options.closeWaitMs ?? BOT_DATA_CLOSE_WAIT_MS,
      replacementWaitMs: options.replacementWaitMs ?? BOT_DATA_REPLACEMENT_WAIT_MS,
      timers: options.timers ?? defaultBotDataTimers,
      replacementTimers: options.replacementTimers,
      callLimitClock: options.callLimitClock,
      onWorker: options.onWorker,
      operationNames: STORE_OPERATION_NAMES,
    });
    return new SqlBotData(location, { kind: "worker", remote }, worldFile, checkpointersOf(options));
  }

  /**
   * The world file's own connection, for trusted synchronous work on the host thread (tests, test fixtures). An inline
   * store only: a worker store's world file lives on the worker, and is written through `world-write` operations.
   */
  get world(): SqlWorldData {
    return this.inlineConnection().world;
  }

  /**
   * Runs a registered operation and resolves with its result after its commit. The args and the result are cloned,
   * so a caller never shares an object with the store.
   */
  run<A, R>(operation: BotDataOperation<A, R>, args: A): Promise<R> {
    try {
      this.assertOpen();
      const input = structuredClone(args);
      if (this.backing.kind === "worker") {
        // The worker's reply is already a copy made by the message: cloning it again would only cost this thread.
        return this.backing.remote.call(operation.name, input) as Promise<R>;
      }
      const value = this.backing.connection.execute(operation.name, input) as R;
      return Promise.resolve(structuredClone(value));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * Runs an operation without waiting for it. It runs in call order with the store's other calls. Never throws: a
   * failure is written to stderr once per operation and message, and a success lets the same failure be written again.
   */
  post<A, R>(operation: BotDataOperation<A, R>, args: A): void {
    void this.run(operation, args).then(
      () => {
        this.postFailures.delete(operation.name);
      },
      (error: unknown) => {
        this.reportPostFailure(operation.name, error);
      },
    );
  }

  /** A plain SQL read, in call order with the store's other calls. */
  query(sql: string, ...parameters: SQLInputValue[]): Promise<SqlBotDataRow[]> {
    return this.run(sqlRead, { sql, parameters });
  }

  /** Runs a trusted, synchronous read on the host thread. An inline store only. */
  read(sql: string, ...parameters: SQLInputValue[]): SqlBotDataRow[] {
    return this.inlineConnection().readOnly({ name: "read-bot-data" }, (database) => rows(database, sql, parameters));
  }

  /** Give trusted setup code synchronous writable access without imposing a transaction. An inline store only. */
  withWritableDatabase<T>(
    operation: (database: DatabaseSync) => T,
    context: StorageOperation = { name: "writable-setup" },
  ): T {
    return this.inlineConnection().withWritableDatabase(context, operation);
  }

  /** Gives trusted package code temporary read-only access to the underlying connection. An inline store only. */
  withReadOnlyDatabase<T>(
    operation: (database: DatabaseSync) => T,
    context: StorageOperation = { name: "read-bot-data" },
  ): T {
    return this.inlineConnection().readOnly(context, operation);
  }

  /** Runs one trusted host write atomically. Nested and asynchronous work is rejected. An inline store only. */
  transaction<T>(
    operation: (database: DatabaseSync) => T,
    context: StorageOperation = { name: "transaction" },
  ): T {
    return this.inlineConnection().transaction(context, operation);
  }

  /** Lifecycle events of a worker store: `restarted` after one replacement, `stopped` with its cause when it stops for good. */
  on(event: "stopped", listener: (cause: string) => void): void;
  on(event: "restarted" | "stopped", listener: () => void): void;
  on(event: "restarted" | "stopped", listener: (cause: string) => void): void {
    if (this.backing.kind === "worker") this.backing.remote.on(event, listener);
  }

  /**
   * Closes the store. A worker store posts its close, waits for the worker's answer for a bounded time, then stops the
   * thread without waiting for it. The inline store's effects are immediate; its promise is already resolved. The
   * connection closes the bot file, then the world file it had attached.
   */
  close(): Promise<void> {
    // A later close returns the first one's promise: it resolves only when the worker is gone, never while it still closes.
    if (this.closing !== null) return this.closing;
    this.closed = true;
    this.walCheckpointer?.[Symbol.dispose]();
    this.walCheckpointer = null;
    this.worldWalCheckpointer?.[Symbol.dispose]();
    this.worldWalCheckpointer = null;
    if (this.backing.kind === "worker") {
      this.closing = this.backing.remote.close().then(() => this.writeLifecycleLine("closed"));
      return this.closing;
    }
    this.backing.connection.close();
    this.writeLifecycleLine("closed");
    this.closing = Promise.resolve();
    return this.closing;
  }

  [Symbol.dispose](): void {
    void this.close();
  }

  /** The runtime's disposal waits for a worker store's close (bounded by `closeWaitMs`), so the thread ends before its owner does. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /** No SQLite reads: health stays available during contention, and retains evidence after recovery. */
  diagnostics() {
    if (this.backing.kind === "worker") return this.backing.remote.diagnostics();
    return {
      ...this.backing.connection.lockDiagnostics(),
      executor: "inline" as const,
      queue: { pending: 0, oldestAgeMs: 0 },
    };
  }

  private inlineConnection(): BotDataConnection {
    this.assertOpen();
    if (this.backing.kind === "worker") throw new Error("SqlBotData sync access is inline-only");
    return this.backing.connection;
  }

  private connectionInfo() {
    return this.backing.kind === "worker" ? this.backing.remote.connectionInfo : this.backing.connection.info;
  }

  /**
   * Cross-process contention cannot be attributed from the victim's SQLite error alone: lifecycle records let operators
   * correlate other runtime connections to this exact file.
   */
  private writeLifecycleLine(event: "opened" | "closed"): void {
    if (this.location.kind === "persistent")
      process.stderr.write(
        `[minecraft-bot-data] ${JSON.stringify({ event, ...this.connectionInfo(), observedAt: new Date().toISOString() })}\n`,
      );
  }

  /** The checkpoint worker died: automatic checkpoints come back once, and only while the store is open. */
  private restoreAutomaticCheckpoints(cause: string): void {
    if (this.closed || this.walCheckpointer === null) return;
    this.walCheckpointer = null;
    if (this.backing.kind === "worker") this.backing.remote.restoreAutomaticCheckpoints(cause);
    else this.backing.connection.restoreAutomaticCheckpoints(cause);
  }

  /** The same for the world file's checkpoint worker: the world's own connection checkpoints inside its commits again. */
  private restoreWorldAutomaticCheckpoints(cause: string): void {
    if (this.closed || this.worldWalCheckpointer === null) return;
    this.worldWalCheckpointer = null;
    if (this.backing.kind === "worker") this.backing.remote.restoreAutomaticCheckpoints(cause, "world");
    else this.backing.connection.restoreAutomaticCheckpoints(cause, "world");
  }

  private reportPostFailure(operationName: string, error: unknown): void {
    const message = failureText(error);
    if (this.postFailures.get(operationName) !== message)
      process.stderr.write(`[minecraft-bot-data] ${operationName} failed: ${message}\n`);
    this.postFailures.set(operationName, message);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("SqlBotData is closed.");
    }
  }
}

/** The name and message of a failure as one line; a plain `Error` is its message alone. */
function failureText(error: unknown): string {
  if (typeof error !== "object" || error === null) return String(error);
  const { name, message } = error as { name?: unknown; message?: unknown };
  return name === undefined || name === "Error" ? String(message) : `${String(name)}: ${String(message)}`;
}

function checkpointersOf(options: SqlBotDataOptions): Checkpointers {
  return {
    bot: options.startWalCheckpointer ?? startWalCheckpointer,
    world: options.startWorldWalCheckpointer ?? startWalCheckpointer,
  };
}

/**
 * Where a store's files are and what its connection is opened with. `worldFile` is the persistent world file's path
 * (the one `SqlWorldData.open` resolves from the same storage and world), null for temporary storage.
 */
function resolveStore(options: SqlBotDataOptions) {
  const identity = resolveBotDataIdentity(options.identity);
  const world: BotDataWorldSource = { storage: options.storage, worldId: identity.worldId };
  return {
    metadata: metadataFor(identity.worldId, identity.scope),
    location: resolveSqlBotDataLocation(options.storage, identity),
    world,
    worldFile: options.storage.kind === "persistent" ? worldDataFileFor(options.storage.root, identity.worldId) : null,
  };
}

function resolveSqlBotDataLocation(storage: BotDataStorage, identity: BotDataIdentity): SqlBotDataLocation {
  if (storage.kind === "temporary") return Object.freeze({ kind: "temporary" });

  const directory = botDataDirectoryFor(storage.root, identity.worldId, identity.scope);
  mkdirSync(directory, { recursive: true });
  return Object.freeze({ kind: "persistent", file: path.join(directory, "bot-data.sqlite") });
}

function metadataFor(worldId: string, scope: BotDataScope): ReadonlyMap<string, string> {
  return new Map([
    ["world_id", worldId],
    ["scope_kind", scope.kind],
    ["bot_id", scope.kind === "bot" ? scope.botId : ""],
  ]);
}
