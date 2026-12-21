// The named bot-data operation registry: each operation is defined once, runs on the store's connection and is looked up by name.
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import type { SqlBotDataRow } from "./sql-bot-data.js";

/**
 * A named body of bot-data work. It runs on one connection inside a transaction (`write`), a read-only boundary
 * (`read`), or synchronous writable setup with no transaction around it (`setup`, for a body that must not be wrapped in
 * one: the knowledge install opens its own); its `args` and result are structured-clone data, so it can run on a store worker.
 */
export interface BotDataOperation<A, R> {
  readonly name: string;
  readonly kind: BotDataOperationKind;
  readonly replayOnReopen: boolean;
  readonly body: (database: DatabaseSync, args: A) => R;
}

export type BotDataOperationKind = "write" | "read" | "setup";

export interface BotDataOperationOptions {
  readonly kind?: BotDataOperationKind;
  /** A store worker that starts again runs this operation once more (the action catalog, for one). */
  readonly replayOnReopen?: boolean;
}

type AnyBotDataOperation = BotDataOperation<unknown, unknown>;

const operations = new Map<string, AnyBotDataOperation>();

/** Register one named operation; a second definition of a name is a programming error. */
export function defineBotDataOperation<A, R>(
  name: string,
  body: (database: DatabaseSync, args: A) => R,
  options: BotDataOperationOptions = {},
): BotDataOperation<A, R> {
  if (operations.has(name)) throw new TypeError(`bot-data operation ${name} is defined twice`);
  const operation: BotDataOperation<A, R> = Object.freeze({
    name,
    kind: options.kind ?? "write",
    replayOnReopen: options.replayOnReopen ?? false,
    body,
  });
  operations.set(name, operation as unknown as AnyBotDataOperation);
  return operation;
}

export function findBotDataOperation(name: string): AnyBotDataOperation | undefined {
  return operations.get(name);
}

export function botDataOperationNames(): string[] {
  return [...operations.keys()];
}

export interface SqlReadArgs {
  readonly sql: string;
  readonly parameters: SQLInputValue[];
}

/** Plain-SQL read, the built-in operation behind `SqlBotData.query`. */
export const sqlRead = defineBotDataOperation<SqlReadArgs, SqlBotDataRow[]>(
  "sql-read",
  (database, args) => rows(database, args.sql, args.parameters),
  { kind: "read" },
);

export interface SqlWriteArgs {
  readonly sql: string;
  readonly parameters: SQLInputValue[];
}

/**
 * Plain-SQL write in one transaction, the built-in operation behind `SqlBotData.post`'s tests and setup. Named
 * domain writes come with their own operations.
 */
export const sqlWrite = defineBotDataOperation<SqlWriteArgs, void>(
  "sql-write",
  (database, args) => {
    database.prepare(args.sql).run(...args.parameters);
  },
  { kind: "write" },
);

/** Every row as a plain object, so a caller never holds a live statement's row. */
export function rows(database: DatabaseSync, sql: string, parameters: SQLInputValue[]): SqlBotDataRow[] {
  return database
    .prepare(sql)
    .all(...parameters)
    .map((row) => ({ ...row }) as Record<string, SQLOutputValue>);
}

