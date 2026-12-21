// The bot-data SQLite connection: opens and migrates the file, runs transactions and reads, and dispatches named operations.
import { DatabaseSync } from "node:sqlite";
import { inSection } from "../diagnostics/freeze-watch.js";
import { BOT_DATA_SCHEMA } from "./bot-data-schema.js";
import { findBotDataOperation } from "./bot-data-operations.js";
import {
  BotDataLockError,
  sqliteLock,
  storageConnection,
  type StorageConnection,
  type StorageLockFailure,
  type StorageOperation,
  type StoragePhase,
} from "./storage-diagnostics.js";
import type { SqlBotDataLocation } from "./sql-bot-data.js";
import { WAL_JOURNAL_SIZE_LIMIT_BYTES } from "./wal-checkpointer.js";
import "./operations/index.js";

export interface BotDataCommitHold {
  readonly flag: Int32Array;
  readonly maxMs: number;
}

export interface BotDataConnectionOptions {
  /** Test seam, see `SqlBotDataOptions.commitHold`. */
  readonly commitHold?: BotDataCommitHold;
}

/**
 * One SQLite connection to a bot-data file (or to `:memory:`), with its pragmas, migrations, lock diagnostics and the
 * synchronous write, read and setup boundaries. The store façade (`SqlBotData`) decides which thread holds it.
 */
export class BotDataConnection {
  /** Identity of this connection in lifecycle lines and lock reports: plain data, safe to spread. */
  readonly info: StorageConnection;

  private readonly database: DatabaseSync;
  private closed = false;
  private lockFailures = 0;
  private lastLockFailure: StorageLockFailure | null = null;

  private constructor(database: DatabaseSync, info: StorageConnection, private readonly commitHold: BotDataCommitHold | undefined) {
    this.database = database;
    this.info = info;
  }

  /** Opens the file (or memory), configures it, validates its identity and migrates it. Closes it again on failure. */
  static open(
    location: SqlBotDataLocation,
    metadata: ReadonlyMap<string, string>,
    options: BotDataConnectionOptions = {},
  ): BotDataConnection {
    const file = location.kind === "persistent" ? location.file : ":memory:";
    const info = storageConnection(file);
    const database = new DatabaseSync(file, {
      allowExtension: false,
      defensive: true,
      enableDoubleQuotedStringLiterals: false,
    });
    const connection = new BotDataConnection(database, info, options.commitHold);

    try {
      connection.at({ name: "open-bot-data" }, "configure", () => {
        configureDatabase(database, location.kind);
        validateExistingMetadata(database, metadata);
        migrateEventReadState(database);
        migrateBotStatus(database);
        addColumnWhenMissing(database, "frontier_chunk_materials", "sky", "TEXT CHECK (sky IS NULL OR sky IN ('open', 'under_water', 'roofed'))");
        addColumnWhenMissing(database, "protected_regions", "plot_kind", "TEXT CHECK (plot_kind IS NULL OR plot_kind IN ('home', 'farm', 'pen'))");
        addColumnWhenMissing(database, "protected_regions", "centre_x", "INTEGER");
        addColumnWhenMissing(database, "protected_regions", "centre_y", "INTEGER");
        addColumnWhenMissing(database, "protected_regions", "centre_z", "INTEGER");
        addColumnWhenMissing(database, "protected_regions", "land_id", "INTEGER");
        migrateActionResponses(database);
        database.exec(BOT_DATA_SCHEMA);
        installAndValidateMetadata(database, metadata);
        // Startup may wait for a transient migration/journal lock. Once attached
        // to the bot, a synchronous five-second wait would starve physics and
        // trip the runtime watchdog. Report contention to the caller immediately.
        database.exec("PRAGMA busy_timeout = 0");
        database.exec("PRAGMA query_only = ON");
      });
    } catch (error) {
      closeSqlDatabase(database);
      throw error;
    }
    return connection;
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
   * in `withWritableDatabase` (no transaction, so it may ATTACH).
   */
  execute(name: string, args: unknown): unknown {
    const operation = findBotDataOperation(name);
    if (operation === undefined) throw new TypeError(`unknown bot-data operation ${name}`);
    const context = { name };
    if (operation.kind === "read") return this.readOnly(context, (database) => operation.body(database, args));
    if (operation.kind === "setup") return this.withWritableDatabase(context, (database) => operation.body(database, args));
    return this.transaction(context, (database) => operation.body(database, args));
  }

  /** The checkpoint worker died: SQLite checkpoints inside commits again (stalls are back, the WAL stays bounded). */
  restoreAutomaticCheckpoints(cause: string): void {
    if (this.closed) return;
    this.database.exec("PRAGMA wal_autocheckpoint = 1000");
    process.stderr.write(`[minecraft-bot-data] WAL checkpointer stopped (${cause}); automatic checkpoints restored
`);
  }

  /** No SQLite reads: health stays available during contention, and retains evidence after recovery. */
  lockDiagnostics() {
    return { ...this.info, lockFailures: this.lockFailures, lastLockFailure: this.lastLockFailure };
  }

  close(): void {
    this.closed = true;
    closeSqlDatabase(this.database);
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

/**
 * Closes a connection and collects what would still hold the underlying file.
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
export function closeSqlDatabase(database: DatabaseSync): void {
  database.close();
  collectOrphanedStatements?.(true);
}

const collectOrphanedStatements = (globalThis as { Bun?: { gc: (synchronous: boolean) => void } }).Bun?.gc;

/** Extend call statuses without rewriting any historical response payload. */
function migrateActionResponses(database: DatabaseSync): void {
  const row = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'action_responses'").get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'accepted'")) return;
  database.exec(`BEGIN IMMEDIATE;
    CREATE TABLE action_responses_async (
      request_id INTEGER PRIMARY KEY, responded_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL CHECK(duration_ms >= 0),
      status TEXT NOT NULL CHECK(status IN ('succeeded','partial','failed','cancelled','accepted','refused','pending','storage_failed','cancellation_requested')),
      response_json TEXT NOT NULL CHECK(json_valid(response_json)),
      FOREIGN KEY(request_id) REFERENCES action_requests(request_id) ON DELETE CASCADE
    ) STRICT;
    INSERT INTO action_responses_async SELECT * FROM action_responses;
    DROP TABLE action_responses;
    ALTER TABLE action_responses_async RENAME TO action_responses;
    COMMIT;`);
}

/** Preserve the cursor created before event reading was separated from notification policy. */
function migrateEventReadState(database: DatabaseSync): void {
  const oldTable = database
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'notification_state'")
    .get();
  const currentTable = database
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'event_read_state'")
    .get();
  if (oldTable !== undefined && currentTable === undefined) {
    database.exec("ALTER TABLE notification_state RENAME TO event_read_state");
  }
}

/**
 * The live-status and inventory rows are rewritten on every refresh, so an outdated shape is dropped rather than
 * altered: bot_status without `time_of_day` or `item_families_json`, bot_inventory without `families`, bot_tools without
 * `rank` (it had `tier`, a material label read from the item name). The schema script
 * that follows re-creates them; the runtime rewrites them within a second (status heartbeat), so nothing is lost.
 */
function migrateBotStatus(database: DatabaseSync): void {
  dropWhenMissingColumn(database, "bot_status", "time_of_day");
  dropWhenMissingColumn(database, "bot_status", "item_families_json");
  dropWhenMissingColumn(database, "bot_inventory", "families");
  dropWhenMissingColumn(database, "bot_tools", "rank");
}

function dropWhenMissingColumn(database: DatabaseSync, table: string, column: string): void {
  if (tableMissingColumn(database, table, column)) database.exec(`DROP TABLE ${table}`);
}

/**
 * Adds a column an older database lacks, keeping every row: the column is nullable with no default, so the rows read NULL
 * ("not known") until the runtime writes them again. A fresh database has no such table yet: the schema script creates it.
 */
function addColumnWhenMissing(database: DatabaseSync, table: string, column: string, definition: string): void {
  if (tableMissingColumn(database, table, column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/** Whether the table exists and lacks the column. */
function tableMissingColumn(database: DatabaseSync, table: string, column: string): boolean {
  const columns = database.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[];
  return columns.length > 0 && !columns.some((existing) => existing.name === column);
}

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

/** Reject incompatible files before schema installation can modify them. */
function validateExistingMetadata(database: DatabaseSync, expected: ReadonlyMap<string, string>): void {
  const metadataTable = database
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sql_bot_data_metadata'")
    .get();
  if (metadataTable === undefined) return;

  const find = database.prepare("SELECT value FROM sql_bot_data_metadata WHERE key = ?");
  for (const [key, expectedValue] of expected) {
    const existing = find.get(key) as { value: string } | undefined;
    if (existing !== undefined && existing.value !== expectedValue) {
      throw metadataMismatch(key, expectedValue, existing.value);
    }
  }
}

function installAndValidateMetadata(database: DatabaseSync, expected: ReadonlyMap<string, string>): void {
  const find = database.prepare("SELECT value FROM sql_bot_data_metadata WHERE key = ?");
  const insert = database.prepare("INSERT INTO sql_bot_data_metadata (key, value) VALUES (?, ?)");

  database.exec("BEGIN IMMEDIATE");
  try {
    for (const [key, expectedValue] of expected) {
      const existing = find.get(key) as { value: string } | undefined;
      if (existing === undefined) {
        insert.run(key, expectedValue);
      } else if (existing.value !== expectedValue) {
        throw metadataMismatch(key, expectedValue, existing.value);
      }
    }
    database.exec("COMMIT");
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  }
}

function metadataMismatch(key: string, expected: string, actual: string): Error {
  return new Error(
    `SQL bot data identity mismatch for ${key}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(actual)}.`,
  );
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return ((typeof value === "object" && value !== null) || typeof value === "function") && "then" in value;
}
