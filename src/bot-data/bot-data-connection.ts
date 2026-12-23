// The bot-data SQLite connection: opens and migrates the file, runs transactions and reads, and dispatches named operations.
import { DatabaseSync } from "node:sqlite";
import { inSection } from "../diagnostics/freeze-watch.js";
import { BOT_DATA_SCHEMA } from "./bot-data-schema.js";
import { findBotDataOperation } from "./bot-data-operations.js";
import { installAndValidateMetadata, validateExistingMetadata } from "./file-metadata.js";
import { BOT_DATA_STEPS, migrationContextFor, runMigrations } from "./migrations.js";
import { SqlWorldData, type WorldWrite } from "./sql-world-data.js";
import { FRONTIER_VIEWS } from "./world-data-schema.js";
import {
  BotDataLockError,
  sqliteLock,
  storageConnection,
  type StorageConnection,
  type StorageLockFailure,
  type StorageOperation,
  type StoragePhase,
} from "./storage-diagnostics.js";
import type { BotDataStorage, SqlBotDataLocation } from "./sql-bot-data.js";
import { restoreAutomaticCheckpoints, WAL_JOURNAL_SIZE_LIMIT_BYTES, type startWalCheckpointer } from "./wal-checkpointer.js";
import "./operations/index.js";

export interface BotDataCommitHold {
  readonly flag: Int32Array;
  readonly maxMs: number;
}

/** Which world file a connection opens beside its bot file: the storage and the world of the store's identity. */
export interface BotDataWorldSource {
  readonly storage: BotDataStorage;
  readonly worldId: string;
}

export interface BotDataConnectionOptions {
  /** The world file of the store's world: opened before the bot file, attached to it read-only, closed after it. */
  readonly world: BotDataWorldSource;
  /**
   * Starts the world file's checkpoint worker, which the world then owns and stops at its close (an inline store: the
   * connection is on the façade's thread). Left out on the store worker: the façade starts that worker itself.
   */
  readonly startWorldWalCheckpointer?: typeof startWalCheckpointer;
  /** Test seam, see `SqlBotDataOptions.commitHold`. */
  readonly commitHold?: BotDataCommitHold;
}

/** Which of a store's two files a checkpoint worker serves. */
export type CheckpointedFile = "bot" | "world";

/**
 * On the store worker, the world file's checkpoint worker is started by the store's façade on the main thread, beside
 * the bot file's (`SqlBotData`), and the façade tells the connection when a checkpoint worker died.
 */
const CHECKPOINTED_BY_THE_STORE: Disposable = Object.freeze({ [Symbol.dispose]() {} });

/**
 * One SQLite connection to a bot-data file (or to `:memory:`), with its pragmas, migrations, lock diagnostics and the
 * synchronous write, read and setup boundaries, and the world file of its world: opened on the same thread with its own
 * writing connection, attached read-only to the bot connection. The store façade (`SqlBotData`) decides which thread
 * holds it.
 */
export class BotDataConnection {
  /** Identity of this connection in lifecycle lines and lock reports: plain data, safe to spread. */
  readonly info: StorageConnection;
  /** The world file of this connection's world (the chunk scans every bot of the world shares); opened and closed with it. */
  readonly world: SqlWorldData;

  private readonly database: DatabaseSync;
  private closed = false;
  private lockFailures = 0;
  private lastLockFailure: StorageLockFailure | null = null;

  private constructor(
    database: DatabaseSync,
    info: StorageConnection,
    world: SqlWorldData,
    private readonly lifetime: DatabaseLifetime,
    private readonly commitHold: BotDataCommitHold | undefined,
  ) {
    this.database = database;
    this.info = info;
    this.world = world;
  }

  /**
   * Opens the world file, then the bot file (or memory): configures it, validates its identity, migrates it and attaches
   * the world. Closes both again on failure.
   */
  static open(
    location: SqlBotDataLocation,
    metadata: ReadonlyMap<string, string>,
    options: BotDataConnectionOptions,
  ): BotDataConnection {
    const file = location.kind === "persistent" ? location.file : ":memory:";
    const info = storageConnection(file);
    const world = SqlWorldData.open({
      ...options.world,
      startWalCheckpointer: options.startWorldWalCheckpointer ?? (() => CHECKPOINTED_BY_THE_STORE),
    });
    let database: DatabaseSync;
    try {
      database = new DatabaseSync(file, {
        allowExtension: false,
        defensive: true,
        enableDoubleQuotedStringLiterals: false,
      });
    } catch (error) {
      world.close();
      throw error;
    }
    const connection = new BotDataConnection(database, info, world, location.kind, options.commitHold);

    try {
      connection.at({ name: "open-bot-data" }, "configure", () => {
        configureDatabase(database, location.kind);
        validateExistingMetadata(database, metadata);
        runMigrations(database, BOT_DATA_STEPS, migrationContextFor(location.kind), info.file);
        // Views and the data dictionary are rebuilt on every open; the steps own every table's shape.
        database.exec(BOT_DATA_SCHEMA);
        installAndValidateMetadata(database, metadata);
        // Read-only: a plain attach would make this connection's write transactions lock the world file too (probe 2026-11-18).
        database.prepare("ATTACH DATABASE ? AS world").run(world.readOnlyAttachUri());
        database.exec(FRONTIER_VIEWS);
        // Startup may wait for a transient migration/journal lock. Once attached
        // to the bot, a synchronous five-second wait would starve physics and
        // trip the runtime watchdog. Report contention to the caller immediately.
        database.exec("PRAGMA busy_timeout = 0");
        database.exec("PRAGMA query_only = ON");
      });
    } catch (error) {
      closeSqlDatabase(database, location.kind);
      // After the bot connection: it may have the world file attached.
      world.close();
      throw error;
    }
    return connection;
  }

  /**
   * One write transaction on the world file, on the world's own connection. Another connection holding the file answers
   * `busy` at once (`SqlWorldData.write`): this thread never waits on it, and the caller decides when to try again.
   */
  worldWrite<T>(context: StorageOperation, body: (database: DatabaseSync) => T): WorldWrite<T> {
    return inSection(`sql ${context.name}`, () => this.world.write(body, context));
  }

  /** Runs one trusted host write atomically. Nested and asynchronous work is rejected. */
  transaction<T>(context: StorageOperation, body: (database: DatabaseSync) => T): T {
    return inSection(`sql ${context.name}`, () => {
      if (this.database.isTransaction) {
        throw new Error("SqlBotData transactions cannot be nested.");
      }

      using _cleanup = this.writeCleanup(context);
      this.at(context, "enable-write", () => this.database.exec("PRAGMA query_only = OFF"));
      this.at(context, "begin", () => this.database.exec("BEGIN IMMEDIATE"));
      const result = this.at(context, "operation", () => body(this.database));
      if (isThenable(result)) {
        throw new TypeError("SqlBotData transactions must be synchronous.");
      }
      this.holdBeforeCommit();
      this.at(context, "commit", () => this.database.exec("COMMIT"));
      return result;
    });
  }

  /** Gives trusted setup code synchronous writable access without imposing a transaction. */
  withWritableDatabase<T>(context: StorageOperation, body: (database: DatabaseSync) => T): T {
    return inSection(`sql ${context.name}`, () => {
      if (this.database.isTransaction) {
        throw new Error("SqlBotData cannot enter writable setup while a transaction is active.");
      }

      using _cleanup = this.writeCleanup(context);
      this.at(context, "enable-write", () => this.database.exec("PRAGMA query_only = OFF"));
      const result = this.at(context, "operation", () => body(this.database));
      if (isThenable(result)) {
        throw new TypeError("SqlBotData writable setup must be synchronous.");
      }
      if (this.database.isTransaction) {
        throw new Error("SqlBotData writable setup must settle its transaction before returning.");
      }
      return result;
    });
  }

  /** Read-only access: the write guard (`query_only`) is on for the whole body. */
  readOnly<T>(context: StorageOperation, body: (database: DatabaseSync) => T): T {
    return inSection(`sql ${context.name}`, () => {
      if (this.database.isTransaction) {
        throw new Error("SqlBotData cannot read while a transaction is active.");
      }

      this.database.exec("PRAGMA query_only = ON");
      try {
        return this.at(context, "operation", () => body(this.database));
      } finally {
        this.database.exec("PRAGMA query_only = ON");
      }
    });
  }

  /**
   * Runs a registered operation by name: a `read` operation in `readOnly`, a `write` one in `transaction`, a `setup` one
   * in `withWritableDatabase` (no transaction, so it may ATTACH), a `world-write` one in `worldWrite` (its result is the
   * `WorldWrite` of its body: `busy` when another connection held the world file).
   */
  execute(name: string, args: unknown): unknown {
    const operation = findBotDataOperation(name);
    if (operation === undefined) throw new TypeError(`unknown bot-data operation ${name}`);
    const context = { name };
    if (operation.kind === "read") return this.readOnly(context, (database) => operation.body(database, args));
    if (operation.kind === "setup") return this.withWritableDatabase(context, (database) => operation.body(database, args));
    if (operation.kind === "world-write") return this.worldWrite(context, (database) => operation.body(database, args));
    return this.transaction(context, (database) => operation.body(database, args));
  }

  /**
   * A checkpoint worker died: SQLite checkpoints inside that file's commits again (stalls are back, the WAL stays
   * bounded). `file` says whose worker it was: the bot file's, or the world file's.
   */
  restoreAutomaticCheckpoints(cause: string, file: CheckpointedFile = "bot"): void {
    if (this.closed) return;
    if (file === "world") this.world.restoreAutomaticCheckpoints(cause);
    else restoreAutomaticCheckpoints(this.database, "WAL checkpointer", cause);
  }

  /** No SQLite reads: health stays available during contention, and retains evidence after recovery. */
  lockDiagnostics() {
    return { ...this.info, lockFailures: this.lockFailures, lastLockFailure: this.lastLockFailure };
  }

  close(): void {
    this.closed = true;
    closeSqlDatabase(this.database, this.lifetime);
    // After the bot connection: it has the world file attached.
    this.world.close();
  }

  /** The test seam `commitHold`: the commit waits until another thread releases the hold (or `maxMs` passes). */
  private holdBeforeCommit(): void {
    if (this.commitHold === undefined) return;
    const { flag, maxMs } = this.commitHold;
    Atomics.store(flag, 1, 1);
    Atomics.notify(flag, 1);
    Atomics.wait(flag, 0, 1, maxMs);
  }

  private at<T>(operation: StorageOperation, phase: StoragePhase, work: () => T): T {
    const started = performance.now();
    try {
      return inSection(`sql ${phase}`, work);
    } catch (cause) {
      const native = sqliteLock(cause);
      if (!native) throw cause;
      const details: StorageLockFailure = Object.freeze({
        ...this.info,
        ...native,
        operation: Object.freeze({ ...operation }),
        phase,
        observedAt: new Date().toISOString(),
        elapsedMs: performance.now() - started,
        transactionActive: this.database.isTransaction,
      });
      this.lockFailures += 1;
      this.lastLockFailure = details;
      // The database itself is unavailable. Do not try to persist this through events or receipts.
      process.stderr.write(`[minecraft-bot-data] ${JSON.stringify(details)}\n`);
      throw new BotDataLockError(details, cause);
    }
  }

  /** Dispose in reverse order; SuppressedError preserves both the original and any cleanup failure. */
  private writeCleanup(context: StorageOperation): DisposableStack {
    const cleanup = new DisposableStack();
    cleanup.defer(() => this.at(context, "restore-read-only", () => this.database.exec("PRAGMA query_only = ON")));
    cleanup.defer(() => {
      if (this.database.isTransaction) this.at(context, "rollback", () => this.database.exec("ROLLBACK"));
    });
    return cleanup;
  }
}

export type DatabaseLifetime = "persistent" | "temporary";

/** False only for a temporary database off Windows. */
export function mustReleaseAtClose(lifetime: DatabaseLifetime, platform: NodeJS.Platform): boolean {
  return lifetime === "persistent" || platform === "win32";
}

/**
 * Temporary closes between two collections: each leaves at most 3 descriptors; a collection costs about 110 ms in a
 * test process.
 */
const TEMPORARY_CLOSES_PER_COLLECTION = 100;

/**
 * Returns a counter: each call counts one close and answers whether to collect now: at a required release, and at the
 * `every`th close since the last collection.
 */
export function createCollectionSchedule(
  every: number,
): (lifetime: DatabaseLifetime, platform: NodeJS.Platform) => boolean {
  let uncollected = 0;
  return (lifetime, platform) => {
    uncollected += 1;
    if (!mustReleaseAtClose(lifetime, platform) && uncollected < every) return false;
    uncollected = 0;
    return true;
  };
}

const countCloseAndAskCollection = createCollectionSchedule(TEMPORARY_CLOSES_PER_COLLECTION);

/**
 * Closes a connection and collects what would still hold the underlying file. A collection is forced before the call
 * returns for a persistent database and for any database on Windows (its file is locked for other processes), and for
 * a temporary one at every 100th close off Windows (`countCloseAndAskCollection`): Bun's own collector may not run for
 * the whole life of a process with a large heap, and a collection per temporary store made the collector a third of
 * the unit suite's time (2026-12-22).
 *
 * Bun's `node:sqlite` leaves a closed database's outstanding statements unfinalised, so the
 * native connection — and, on Windows, the lock on the database file — survives until the
 * orphaned statement wrappers are collected. Node finalises them during `close`, so the
 * collection below only runs under Bun.
 *
 * Under Bun the file is not certain to be free on return: in a test process that had run many
 * files, a closed store's connection kept its shared lock until a later collection (measured
 * 2026-12-21, `knowledge/facts/bot-data-wal-and-commits.md`). Code that needs the file
 * exclusively right after a close cannot count on this.
 */
export function closeSqlDatabase(database: DatabaseSync, lifetime: DatabaseLifetime = "persistent"): void {
  database.close();
  if (countCloseAndAskCollection(lifetime, process.platform)) collectOrphanedStatements?.(true);
}

const collectOrphanedStatements = (globalThis as { Bun?: { gc: (synchronous: boolean) => void } }).Bun?.gc;

function configureDatabase(database: DatabaseSync, location: SqlBotDataLocation["kind"]): void {
  // Journal initialization can also meet a reader's transient lock during restart.
  database.exec("PRAGMA busy_timeout = 5000");
  if (location === "persistent") {
    database.exec("PRAGMA journal_mode = WAL");
    // A worker thread checkpoints (wal-checkpointer.ts): SQLite's own checkpoint would run inside this connection's COMMIT.
    database.exec("PRAGMA wal_autocheckpoint = 0");
    database.exec(`PRAGMA journal_size_limit = ${WAL_JOURNAL_SIZE_LIMIT_BYTES}`);
  }
  database.exec("PRAGMA synchronous = NORMAL");
  database.exec("PRAGMA foreign_keys = ON");
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return ((typeof value === "object" && value !== null) || typeof value === "function") && "then" in value;
}
