/**
 * The answer of the model's read-only SQL (`query_bot_data`): its limits and shape. It lives beside the store because the
 * operation that builds it runs on the store's worker, which must not load the action modules and the game data they read.
 */
import { z } from "zod";

export const QUERY_BOT_DATA_MAX_ROWS = 100;
export const QUERY_BOT_DATA_MAX_RESULT_BYTES = 64 * 1024;

export const queryBotDataCellSchema = z.union([z.string(), z.number(), z.null()]);
export type QueryBotDataCell = z.output<typeof queryBotDataCellSchema>;

export const botDataQueryResultSchema = z
  .strictObject({
    columns: z.array(z.string()),
    rows: z.array(z.array(queryBotDataCellSchema)).max(QUERY_BOT_DATA_MAX_ROWS),
    returnedRows: z.number().int().nonnegative().max(QUERY_BOT_DATA_MAX_ROWS),
    truncated: z.boolean(),
  })
  .superRefine((result, context) => {
    if (result.returnedRows !== result.rows.length) {
      context.addIssue({ code: "custom", path: ["returnedRows"], message: "must equal rows.length" });
    }

    for (const [index, row] of result.rows.entries()) {
      if (row.length !== result.columns.length) {
        context.addIssue({
          code: "custom",
          path: ["rows", index],
          message: "must contain one value for every column",
        });
      }
    }
  });

export type BotDataQueryResult = z.output<typeof botDataQueryResultSchema>;
