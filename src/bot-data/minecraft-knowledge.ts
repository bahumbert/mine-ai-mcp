import type { DatabaseSync } from "node:sqlite";
import type { Bot } from "mineflayer";
import { defineBotDataOperation } from "./bot-data-operations.js";
import type { SqlBotData } from "./sql-bot-data.js";

type KnowledgeCell = string | number | null;
type KnowledgeColumnType = "INTEGER" | "REAL" | "TEXT";

interface KnowledgeColumn {
  readonly name: string;
  readonly type: KnowledgeColumnType;
}

/** One derived table, built on the caller's thread: plain data, so a store worker takes it as an operation's args. */
export interface KnowledgeTable {
  readonly name: string;
  readonly columns: readonly KnowledgeColumn[];
  readonly rows: readonly (readonly KnowledgeCell[])[];
}

/** Writes the tables into the disposable `knowledge` database and publishes the dictionary; a replacement worker replays it. */
export const installMinecraftKnowledgeOp = defineBotDataOperation<readonly KnowledgeTable[], void>(
  "install-minecraft-knowledge",
  (database, tables) => {
    attachKnowledgeTables(database, tables);
    installDataDictionary(database);
  },
  { kind: "setup", replayOnReopen: true },
);

/** Install this Minecraft version's disposable knowledge beside stored bot data; the tables are built on this thread. */
export async function installMinecraftKnowledge(data: SqlBotData, source: Bot["registry"]): Promise<void> {
  await data.run(installMinecraftKnowledgeOp, buildMinecraftKnowledge(source));
}

/** Attach and atomically write built tables: one transaction, and the attachment is detached again when it fails. */
export function attachKnowledgeTables(database: DatabaseSync, tables: readonly KnowledgeTable[]): void {
  if (database.isTransaction) throw new Error("Minecraft knowledge cannot be attached inside a transaction.");

  database.exec("ATTACH DATABASE ':memory:' AS knowledge");
  try {
    database.exec("BEGIN IMMEDIATE");
    writeKnowledgeTables(database, tables);
    database.exec("COMMIT");
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    try {
      database.exec("DETACH DATABASE knowledge");
    } catch {
      // Preserve the population error; closing the owner still disposes the attachment.
    }
    throw error;
  }
}

/** Publish runtime-derived knowledge tables and columns to the data dictionary. */
export function installDataDictionary(database: DatabaseSync): void {
  database.exec(`
    DELETE FROM data_dictionary WHERE database_name = 'knowledge';

    INSERT INTO data_dictionary (database_name, table_name, column_name, description)
    SELECT
      'knowledge',
      object.name,
      NULL,
      'Runtime-derived table copied from the connected Minecraft registry.'
    FROM knowledge.sqlite_schema AS object
    WHERE object.type = 'table' AND object.name NOT LIKE 'sqlite_%';

    INSERT INTO data_dictionary (database_name, table_name, column_name, description)
    SELECT
      'knowledge',
      object.name,
      column.name,
      'Runtime-derived ' || column.type || ' column; nested registry values are JSON text.'
    FROM knowledge.sqlite_schema AS object
    JOIN pragma_table_info(object.name, 'knowledge') AS column
    WHERE object.type = 'table' AND object.name NOT LIKE 'sqlite_%';
  `);
}

/** Derive every knowledge table from the connected registry, on the caller's thread: a bad registry throws here, before any write. */
export function buildMinecraftKnowledge(source: Bot["registry"]): KnowledgeTable[] {
  const registry = (source || {}) as unknown as Record<string, unknown>;
  const seenTableNames = new Set<string>();
  const tables: KnowledgeTable[] = [];

  if (isRecord(registry.version)) {
    tables.push(buildKnowledgeTable("source", [registry.version], seenTableNames));
  }

  for (const [property, value] of Object.entries(registry)) {
    if (property === "version" || property === "recipes" || !Array.isArray(value) || value.length === 0) continue;
    // Mineflayer may expose both `biomes` and its canonical `biomesArray`.
    // Prefer the conventional registry array instead of publishing two copies.
    if (!property.endsWith("Array") && Array.isArray(registry[`${property}Array`])) continue;

    const records = value.every(isRecord) ? value : value.map((entry) => ({ value: entry }));
    tables.push(buildKnowledgeTable(tableName(property), records, seenTableNames));
  }

  const recipes = recipeRows(registry.recipes);
  if (recipes.length > 0) {
    tables.push(buildKnowledgeTable("recipes", recipes, seenTableNames));
  }
  return tables;
}

function buildKnowledgeTable(
  name: string,
  records: readonly Record<string, unknown>[],
  seenTableNames: Set<string>,
): KnowledgeTable {
  if (seenTableNames.has(name)) {
    throw new TypeError(`Duplicate knowledge table ${name}.`);
  }
  seenTableNames.add(name);

  const sourceKeys = [...new Set(records.flatMap((row) => Object.keys(row)))].filter((key) =>
    queryable(records.map((row) => row[key])),
  );
  if (sourceKeys.length === 0) {
    throw new TypeError(`knowledge.${name} must have at least one column.`);
  }

  const columnNames = sourceKeys.map(snakeCase);
  assertUnique(columnNames, `column in knowledge.${name}`);

  const columns: KnowledgeColumn[] = sourceKeys.map((key, index) => ({
    name: columnNames[index],
    type: columnType(records.map((row) => row[key])),
  }));

  const rows = records.map((record) => sourceKeys.map((key, index) => cell(record[key], columns[index].type)));
  return { name, columns, rows };
}

/** Create and fill each built table inside the caller's transaction; the SQL is the one the tables were always written with. */
function writeKnowledgeTables(database: DatabaseSync, tables: readonly KnowledgeTable[]): void {
  for (const table of tables) {
    const tableIdentifier = quote(table.name);
    const definitions = table.columns.map((column) => `${quote(column.name)} ${column.type}`).join(", ");
    database.exec(`CREATE TABLE knowledge.${tableIdentifier} (${definitions}) STRICT`);

    if (table.rows.length === 0) continue;
    const placeholders = table.columns.map(() => "?").join(", ");
    const insert = database.prepare(`INSERT INTO knowledge.${tableIdentifier} VALUES (${placeholders})`);
    for (const row of table.rows) {
      insert.run(...row);
    }
  }
}

function recipeRows(value: unknown): Record<string, unknown>[] {
  if (!isRecord(value)) return [];

  const rows: Record<string, unknown>[] = [];
  for (const [resultItemId, alternatives] of Object.entries(value)) {
    if (!Array.isArray(alternatives)) continue;
    alternatives.forEach((alternative, alternativeIndex) => {
      rows.push({
        resultItemId: numericKey(resultItemId),
        alternativeIndex,
        ...(isRecord(alternative) ? alternative : { value: alternative }),
      });
    });
  }
  return rows;
}

function columnType(values: readonly unknown[]): KnowledgeColumnType {
  const present = values.filter((value) => value !== null && value !== undefined);
  if (present.length > 0 && present.every((value) => typeof value === "boolean" || Number.isInteger(value))) {
    return "INTEGER";
  }
  if (present.length > 0 && present.every((value) => typeof value === "number" && Number.isFinite(value))) {
    return "REAL";
  }
  return "TEXT";
}

function cell(value: unknown, type: KnowledgeColumnType): KnowledgeCell {
  if (value === null || value === undefined) return null;
  if (type === "INTEGER") return typeof value === "boolean" ? Number(value) : (value as number);
  if (type === "REAL") return value as number;
  if (typeof value === "string") return value;
  if (typeof value === "bigint") return value.toString();

  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError(`Minecraft registry value ${String(value)} cannot be stored as JSON.`);
  return encoded;
}

function queryable(values: readonly unknown[]): boolean {
  const present = values.filter((value) => value !== null && value !== undefined);
  return present.length > 0 && present.every((value) => typeof value !== "function" && typeof value !== "symbol");
}

function tableName(property: string): string {
  return snakeCase(property.replace(/Array$/, ""));
}

function snakeCase(value: string): string {
  const normalized = value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  if (normalized.length === 0) throw new TypeError(`Minecraft registry name ${JSON.stringify(value)} is empty.`);
  return normalized;
}

function numericKey(value: string): string | number {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : value;
}

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function assertUnique(values: readonly string[], context: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new TypeError(`Duplicate ${context} ${value}.`);
    seen.add(value);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
