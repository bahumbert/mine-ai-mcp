import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { actionResultSchema, type ActionOutput } from "../action.js";
import { botDataQueryResultSchema } from "../../bot-data/query-result.js";

export {
  QUERY_BOT_DATA_MAX_RESULT_BYTES,
  QUERY_BOT_DATA_MAX_ROWS,
  botDataQueryResultSchema,
  queryBotDataCellSchema,
  type BotDataQueryResult,
  type QueryBotDataCell,
} from "../../bot-data/query-result.js";

export const QUERY_BOT_DATA = "query_bot_data" as const;

export const QUERY_BOT_DATA_MAX_SQL_BYTES = 16 * 1024;
export const QUERY_BOT_DATA_DESCRIPTION =
  "Query the bot's read-only SQLite data for its current status, remembered Minecraft world, durable event history, and connected game version. " +
  "Use it for position and vitals; observed chunks, container contents and locations, biomes, materials, water coverage, and frontier navigation; recorded player messages; or version-correct registry facts such as blocks, items, recipes, and entity types. " +
  "Query data_dictionary first when the schema is unknown; inspect knowledge.action_queries when another action references query IDs. " +
  "Keep queries focused and refine any truncated result.";

const sqlSchema = z
  .string()
  .min(1, "sql must not be empty")
  .max(QUERY_BOT_DATA_MAX_SQL_BYTES, `sql must be at most ${QUERY_BOT_DATA_MAX_SQL_BYTES} characters`)
  .refine((sql) => sql.trim().length > 0, "sql must not be blank")
  .refine(
    (sql) => Buffer.byteLength(sql, "utf8") <= QUERY_BOT_DATA_MAX_SQL_BYTES,
    `sql must be at most ${QUERY_BOT_DATA_MAX_SQL_BYTES} UTF-8 bytes`,
  );

export const queryBotDataInputSchema = z.strictObject({
  sql: sqlSchema.describe(
    "Exactly one SQLite SELECT or read-only WITH statement. When the schema is unknown, start with: SELECT database_name, table_name, column_name, description FROM data_dictionary ORDER BY database_name, table_name, column_name;",
  ),
});

export type QueryBotDataInput = z.output<typeof queryBotDataInputSchema>;

export const queryBotDataResultSchema = actionResultSchema({
  query: botDataQueryResultSchema,
});
export type QueryBotDataResult = z.output<typeof queryBotDataResultSchema>;
export type QueryBotDataOutput = ActionOutput<typeof QUERY_BOT_DATA, QueryBotDataResult>;

export const queryBotDataAnnotations = {
  openWorldHint: false,
} satisfies ToolAnnotations;

export function parseQueryBotDataInput(input: unknown): QueryBotDataInput {
  return queryBotDataInputSchema.parse(input);
}
