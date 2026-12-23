import type { SqlBotData } from "../../bot-data/sql-bot-data.js";
import { queryBotDataOp } from "../../bot-data/operations/queries.js";
import { defineAction } from "../action.js";
import {
  QUERY_BOT_DATA,
  QUERY_BOT_DATA_DESCRIPTION,
  parseQueryBotDataInput,
  queryBotDataAnnotations,
  queryBotDataInputSchema,
  queryBotDataResultSchema,
  type QueryBotDataCell,
  type QueryBotDataInput,
  type BotDataQueryResult,
  type QueryBotDataResult,
} from "./contract.js";

/** Execute one model-authored read as one store operation on the bot's existing SQLite connection. */
export async function queryBotData(
  botData: SqlBotData,
  request: QueryBotDataInput,
  signal?: AbortSignal,
): Promise<BotDataQueryResult> {
  signal?.throwIfAborted();
  return botData.run(queryBotDataOp, request);
}

function markdownCell(value: QueryBotDataCell): string {
  if (value === null) return "null";
  return String(value).replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r?\n/g, "<br>");
}

export function formatQueryBotDataResult(result: QueryBotDataResult): string {
  const { query } = result;
  const lines = [`Returned **${query.returnedRows}** row${query.returnedRows === 1 ? "" : "s"}.`];
  if (query.columns.length > 0) {
    lines.push(
      `| ${query.columns.map(markdownCell).join(" | ")} |`,
      `| ${query.columns.map(() => "---").join(" | ")} |`,
      ...query.rows.map((row) => `| ${row.map(markdownCell).join(" | ")} |`),
    );
  }
  if (query.truncated) lines.push("", "**Result truncated.** Refine the query to retrieve the remaining data.");
  if (result.status !== "succeeded") lines.push("", `**Observed stop:** ${result.error}`);
  return lines.join("\n");
}

/** Bind one bot-data connection into the generic model-runnable action contract. */
export function createQueryBotDataAction(botData: SqlBotData, syncStatus?: () => void) {
  return defineAction({
    name: QUERY_BOT_DATA,
    description: QUERY_BOT_DATA_DESCRIPTION,
    inputSchema: queryBotDataInputSchema,
    resultSchema: queryBotDataResultSchema,
    formatResult: formatQueryBotDataResult,
    execution: { kind: "information" },
    annotations: queryBotDataAnnotations,
    parse: parseQueryBotDataInput,
    execute: async (request, context) => {
      syncStatus?.();
      return {
        status: "succeeded",
        query: await queryBotData(botData, request, context.signal),
      };
    },
  });
}
