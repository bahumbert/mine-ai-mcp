import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { BotDataConnection, type BotDataCommitHold } from "./bot-data-connection.js";
import { resolveBotDataIdentity, type BotDataIdentity, type BotDataScope } from "./bot-data-identity.js";
import { type BotDataOperation, rows, sqlRead } from "./bot-data-operations.js";
import { BOT_DATA_SCHEMA } from "./bot-data-schema.js";
import type { StorageOperation } from "./storage-diagnostics.js";
import { startWalCheckpointer } from "./wal-checkpointer.js";

export { BOT_DATA_SCHEMA };
export { closeSqlDatabase } from "./bot-data-connection.js";
export const SQL_BOT_DATA_SCHEMA_VERSION = 1;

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
  /**
   * Test seam: before each COMMIT, stores 1 in `flag[1]` and notifies it, then waits while `flag[0]` is 1, at most
   * `maxMs` (wall clock). A releaser stores 0 in `flag[0]`, then `Atomics.notify(flag, 0)`.
   */
  readonly commitHold?: BotDataCommitHold;
}

/** Owns the SQLite representation and connection for one bot-data identity. */
export class SqlBotData {
  readonly location: SqlBotDataLocation;

  private closed = false;
  private readonly connection: BotDataConnection;
  private walCheckpointer: Disposable | null = null;
  /** The last failure message each `post`ed operation wrote, so one failure is written once until a success. */
  private readonly postFailures = new Map<string, string>();

  private constructor(
    location: SqlBotDataLocation,
    metadata: ReadonlyMap<string, string>,
    startCheckpointer: typeof startWalCheckpointer,
    commitHold: BotDataCommitHold | undefined,
  ) {
    this.location = location;
    this.connection = BotDataConnection.open(location, metadata, { commitHold });

    if (location.kind === "persistent") {
      this.walCheckpointer = startCheckpointer(location.file, { fellBack: (cause) => this.restoreAutomaticCheckpoints(cause) });
    }
    // Cross-process contention cannot be attributed from the victim's SQLite error alone.
    // Lifecycle records let operators correlate other runtime connections to this exact file.
    if (location.kind === "persistent")
      process.stderr.write(
        `[minecraft-bot-data] ${JSON.stringify({ event: "opened", ...this.connection.info, observedAt: new Date().toISOString() })}\n`,
      );
  }

  /** Creates the selected durable or session-only representation of one bot-data identity. */
  static create(options: SqlBotDataOptions): SqlBotData {
    const identity = resolveBotDataIdentity(options.identity);
    const metadata = metadataFor(identity.worldId, identity.scope);
    const location = resolveSqlBotDataLocation(options.storage, identity);
    return new SqlBotData(location, metadata, options.startWalCheckpointer ?? startWalCheckpointer, options.commitHold);
  }

  /**
   * Runs a registered operation and resolves with its result after its commit. The args and the result are cloned,
   * so a caller never shares an object with the store.
   */
  run<A, R>(operation: BotDataOperation<A, R>, args: A): Promise<R> {
    try {
      this.assertOpen();
      const input = structuredClone(args);
      const value = this.connection.execute(operation.name, input) as R;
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

  /** Runs a trusted, synchronous read on the host thread. */
  read(sql: string, ...parameters: SQLInputValue[]): SqlBotDataRow[] {
    this.assertOpen();
    return this.connection.readOnly({ name: "read-bot-data" }, (database) => rows(database, sql, parameters));
  }

  /** Give trusted setup code synchronous writable access without imposing a transaction. */
  withWritableDatabase<T>(
    operation: (database: DatabaseSync) => T,
    context: StorageOperation = { name: "writable-setup" },
  ): T {
    this.assertOpen();
    return this.connection.withWritableDatabase(context, operation);
  }

  /** Gives trusted package code temporary read-only access to the underlying connection. */
  withReadOnlyDatabase<T>(
    operation: (database: DatabaseSync) => T,
    context: StorageOperation = { name: "read-bot-data" },
  ): T {
    this.assertOpen();
    return this.connection.readOnly(context, operation);
  }

  /** Runs one trusted host write atomically. Nested and asynchronous work is rejected. */
  transaction<T>(
    operation: (database: DatabaseSync) => T,
    context: StorageOperation = { name: "transaction" },
  ): T {
    this.assertOpen();
    return this.connection.transaction(context, operation);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.walCheckpointer?.[Symbol.dispose]();
    this.walCheckpointer = null;
    this.connection.close();
    if (this.location.kind === "persistent")
      process.stderr.write(
        `[minecraft-bot-data] ${JSON.stringify({ event: "closed", ...this.connection.info, observedAt: new Date().toISOString() })}\n`,
      );
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /** No SQLite reads: health stays available during contention, and retains evidence after recovery. */
  diagnostics() {
    return this.connection.lockDiagnostics();
  }

  /** The checkpoint worker died: automatic checkpoints come back once, and only while the store is open. */
  private restoreAutomaticCheckpoints(cause: string): void {
    if (this.closed || this.walCheckpointer === null) return;
    this.walCheckpointer = null;
    this.connection.restoreAutomaticCheckpoints(cause);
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

function resolveSqlBotDataLocation(storage: BotDataStorage, identity: BotDataIdentity): SqlBotDataLocation {
  if (storage.kind === "temporary") return Object.freeze({ kind: "temporary" });

  const directory = dataDirectoryFor(path.resolve(storage.root), identity.worldId, identity.scope);
  mkdirSync(directory, { recursive: true });
  return Object.freeze({ kind: "persistent", file: path.join(directory, "bot-data.sqlite") });
}

function dataDirectoryFor(root: string, worldId: string, scope: BotDataScope): string {
  const worldDirectory = path.join(root, identitySegment("world", worldId));
  if (scope.kind === "shared") return path.join(worldDirectory, "shared");
  return path.join(worldDirectory, "bots", identitySegment("bot", scope.botId));
}

function identitySegment(fallback: string, identity: string): string {
  const readable = identity
    .normalize("NFKC")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const digest = createHash("sha256").update(identity).digest("hex").slice(0, 12);
  return `${readable || fallback}-${digest}`;
}

function metadataFor(worldId: string, scope: BotDataScope): ReadonlyMap<string, string> {
  return new Map([
    ["schema_version", String(SQL_BOT_DATA_SCHEMA_VERSION)],
    ["world_id", worldId],
    ["scope_kind", scope.kind],
    ["bot_id", scope.kind === "bot" ? scope.botId : ""],
  ]);
}
