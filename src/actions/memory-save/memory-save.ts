// The memory_save action: stores one typed memory of this bot, optionally replacing its older ones.
import type { Bot } from "mineflayer";
import { parseMemoryRow } from "../../bot-data/memories.js";
import { saveMemoryOp } from "../../bot-data/operations/notes.js";
import type { SqlBotData } from "../../bot-data/sql-bot-data.js";
import { defineAction } from "../action.js";
import { markdownCodeBlock } from "../markdown.js";
import {
  MEMORY_SAVE,
  MEMORY_SAVE_DESCRIPTION,
  memorySaveInputSchema,
  memorySaveResultSchema,
  parseMemorySaveRequest,
  type MemorySaveRequest,
  type MemorySaveResult,
} from "./contract.js";

/** Stores one typed memory (and, with replace, removes this bot's older ones of its kind and subject): a disk write that needs no body. */
export function createMemorySaveAction(bot: Bot, data: SqlBotData) {
  return defineAction({
    name: MEMORY_SAVE,
    description: MEMORY_SAVE_DESCRIPTION,
    inputSchema: memorySaveInputSchema,
    resultSchema: memorySaveResultSchema,
    parse: parseMemorySaveRequest,
    execution: { kind: "concurrent" },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    formatResult: (result) =>
      `Saved memory #${result.memory.memoryId} (${result.memory.kind}${result.memory.subject === "" ? "" : ` ${result.memory.subject}`})` +
      `${result.replaced === 0 ? "" : `, replacing ${result.replaced}`}.\n\n${markdownCodeBlock(JSON.stringify(result.memory, null, 2))}`,
    execute: async (request, context): Promise<MemorySaveResult> => {
      context.signal?.throwIfAborted();
      return storeMemory(bot, data, request);
    },
  });
}

/** One awaited operation of the store (`saveMemoryOp`): a worker store has no synchronous transaction. */
async function storeMemory(bot: Bot, data: SqlBotData, request: MemorySaveRequest): Promise<MemorySaveResult> {
  const { x, y, z } = bot.entity.position;
  const { row, replaced } = await data.run(saveMemoryOp, {
    botId: bot.username,
    kind: request.kind,
    subject: request.subject,
    version: request.version,
    dataJson: JSON.stringify(request.data),
    note: request.note,
    replace: request.replace,
    savedAt: new Date().toISOString(),
    dimension: bot.game.dimension,
    x,
    y,
    z,
    worldAgeTicks: bot.time.age ?? null,
  });
  return { status: "succeeded", memory: parseMemoryRow(row), replaced };
}
