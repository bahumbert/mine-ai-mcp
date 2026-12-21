import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { defineBotDataOperation } from "./bot-data-operations.js";
import { installDataDictionary } from "./minecraft-knowledge.js";
import type { SqlBotData, SqlBotDataRow } from "./sql-bot-data.js";

export interface SqlQueryCatalogEntry {
  readonly id: string;
  readonly produces: string;
  readonly sql: string;
  readonly parameterNames: readonly string[];
}

interface SqlQueryRowParser<Row> {
  readonly parseRow: (row: SqlBotDataRow) => Row;
}

export interface BoundSqlQuery<Row> {
  readonly definition: SqlQueryCatalogEntry & SqlQueryRowParser<Row>;
  readonly values: readonly SQLInputValue[];
}

type SqlQueryBindings<Names extends readonly string[]> = {
  readonly [Name in Names[number]]: SQLInputValue;
};

export interface SqlQueryDefinition<Names extends readonly string[], Row>
  extends SqlQueryCatalogEntry,
    SqlQueryRowParser<Row> {
  readonly parameterNames: Names;
  bind(parameters: SqlQueryBindings<Names>): BoundSqlQuery<Row>;
}

export interface ActionSqlQueries {
  readonly actionName: string;
  readonly queries: readonly SqlQueryCatalogEntry[];
}

/** Define one reusable read recipe, including the parameters needed to adapt it. */
export function defineSqlQuery<const Names extends readonly string[], Row>(definition: {
  readonly id: string;
  readonly produces: string;
  readonly sql: string;
  readonly parameterNames: Names;
  readonly parseRow: (row: SqlBotDataRow) => Row;
}): SqlQueryDefinition<Names, Row> {
  assertQueryDefinition(definition);
  const query: SqlQueryDefinition<Names, Row> = {
    ...definition,
    bind(parameters: SqlQueryBindings<Names>): BoundSqlQuery<Row> {
      return {
        definition: query,
        values: query.parameterNames.map((name) => parameters[name]),
      };
    },
  };
  return Object.freeze(query);
}

/** Execute one bound recipe through the bot-data read-only boundary. */
export function readSqlQuery<Row>(data: SqlBotData, query: BoundSqlQuery<Row>): Row[] {
  return data.read(query.definition.sql, ...query.values).map(query.definition.parseRow);
}

/** Execute one bound recipe through the store's read operation; the rows are parsed on the caller's side. */
export async function querySqlQuery<Row>(data: SqlBotData, query: BoundSqlQuery<Row>): Promise<Row[]> {
  const rows = await data.query(query.definition.sql, ...query.values);
  return rows.map(query.definition.parseRow);
}

/** Execute one bound recipe on a connection already owned by a transaction. */
export function allSqlQuery<Row>(database: DatabaseSync, query: BoundSqlQuery<Row>): Row[] {
  return database.prepare(query.definition.sql).all(...query.values).map(query.definition.parseRow);
}

/** Execute one bound recipe for its first row on a connection already owned by a transaction. */
export function getSqlQuery<Row>(database: DatabaseSync, query: BoundSqlQuery<Row>): Row | undefined {
  const row = database.prepare(query.definition.sql).get(...query.values);
  return row && query.definition.parseRow(row);
}

/** One catalog row as plain data: it crosses to a store worker as an operation's args, so no functions. */
export interface ActionCatalogRow {
  readonly actionName: string;
  readonly queryId: string;
  readonly produces: string;
  readonly parameterNames: readonly string[];
  readonly sql: string;
}

/** Publishes every SQL action's canonical read recipes; a replacement worker publishes them again. */
export const installActionQueryCatalogOp = defineBotDataOperation<readonly ActionCatalogRow[], void>(
  "install-action-query-catalog",
  (database, rows) => {
    database.exec(`
      CREATE TABLE knowledge.action_queries (
        action_name TEXT NOT NULL,
        query_id TEXT NOT NULL,
        produces TEXT NOT NULL,
        parameter_names TEXT NOT NULL,
        sql TEXT NOT NULL,
        PRIMARY KEY (action_name, query_id)
      ) STRICT;
    `);

    const insert = database.prepare(
      "INSERT INTO knowledge.action_queries (action_name, query_id, produces, parameter_names, sql) VALUES (?, ?, ?, ?, ?)",
    );
    for (const row of rows) {
      insert.run(row.actionName, row.queryId, row.produces, JSON.stringify(row.parameterNames), row.sql);
    }

    installDataDictionary(database);
    describeActionQueryCatalog(database);
  },
  { kind: "setup", replayOnReopen: true },
);

/** The catalog rows of the actions, with a query id defined twice only when both definitions are the same. */
export function actionCatalogRows(actions: readonly ActionSqlQueries[]): ActionCatalogRow[] {
  const definitions = new Map<string, SqlQueryCatalogEntry>();
  const rows: ActionCatalogRow[] = [];
  for (const action of actions) {
    for (const query of action.queries) {
      const existing = definitions.get(query.id);
      if (existing && querySignature(existing) !== querySignature(query)) {
        throw new TypeError(`SQL query id ${query.id} has conflicting definitions.`);
      }
      definitions.set(query.id, query);
      rows.push({
        actionName: action.actionName,
        queryId: query.id,
        produces: query.produces,
        parameterNames: [...query.parameterNames],
        sql: query.sql.trim(),
      });
    }
  }
  return rows;
}

function querySignature(query: SqlQueryCatalogEntry): string {
  return JSON.stringify([query.produces, query.parameterNames, query.sql.trim()]);
}

function assertQueryDefinition(definition: SqlQueryCatalogEntry): void {
  if (definition.id.trim().length === 0) throw new TypeError("SQL query id must not be empty.");
  if (definition.produces.trim().length === 0) throw new TypeError(`SQL query ${definition.id} must describe its result.`);
  if (!/^(SELECT|WITH)\b/i.test(definition.sql.trimStart())) {
    throw new TypeError(`SQL query ${definition.id} must be a SELECT or WITH read.`);
  }
  const uniqueNames = new Set(definition.parameterNames);
  if (uniqueNames.size !== definition.parameterNames.length) {
    throw new TypeError(`SQL query ${definition.id} has duplicate parameter names.`);
  }
}

function describeActionQueryCatalog(database: DatabaseSync): void {
  const descriptions = new Map<string | null, string>([
    [null, "Canonical read queries used by model-runnable actions, available for inspection and adaptation."],
    ["action_name", "MCP action whose implementation uses this query recipe."],
    ["query_id", "Stable identifier returned in that action's source evidence."],
    ["produces", "Meaning of the rows produced by the query."],
    ["parameter_names", "JSON array naming positional question-mark parameters in binding order."],
    ["sql", "Canonical parameterized SQLite SELECT or WITH statement used by the action."],
  ]);
  const update = database.prepare(
    "UPDATE data_dictionary SET description = ? WHERE database_name = 'knowledge' AND table_name = 'action_queries' AND column_name IS ?",
  );
  for (const [column, description] of descriptions) update.run(description, column);
}
