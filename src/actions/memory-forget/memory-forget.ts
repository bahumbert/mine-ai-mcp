// The memory_forget action: deletes this bot's own typed memories by id.
import { forgetMemoriesOp } from "../../bot-data/operations/notes.js";
import type { SqlBotData } from "../../bot-data/sql-bot-data.js";
import { defineAction } from "../action.js";
import {
  MEMORY_FORGET,
  MEMORY_FORGET_DESCRIPTION,
  memoryForgetInputSchema,
  memoryForgetResultSchema,
  parseMemoryForgetRequest,
} from "./contract.js";

/** Deletes this bot's own memories by id; another bot's memories are never touched. Needs no body. */
export function createMemoryForgetAction(data: SqlBotData, botId: string) {
  return defineAction({
    name: MEMORY_FORGET,
    description: MEMORY_FORGET_DESCRIPTION,
    inputSchema: memoryForgetInputSchema,
    resultSchema: memoryForgetResultSchema,
    parse: parseMemoryForgetRequest,
    execution: { kind: "concurrent" },
    annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
    formatResult: (result) =>
      `Forgot ${result.forgotten.length} ${result.forgotten.length === 1 ? "memory" : "memories"}${result.notForgotten.length === 0 ? "" : `; not this bot's or gone: ${result.notForgotten.join(", ")}`}.`,
    execute: async (request, context) => {
      context.signal?.throwIfAborted();
      const ids = [...new Set(request.memory_ids)];
      // An awaited operation of the store (`forgetMemoriesOp`): a worker store has no synchronous transaction.
      const forgotten = await data.run(forgetMemoriesOp, { botId, ids });
      return { status: "succeeded", forgotten, notForgotten: ids.filter((id) => !forgotten.includes(id)) };
    },
  });
}
