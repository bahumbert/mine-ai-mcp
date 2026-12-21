import { executionCheckpointSchema } from "../checkpoint-schemas.js";
import type { Bot } from "mineflayer";
import type { BotNote } from "../../bot-data/notes.js";
import { saveNoteOp, type NoteSaveArgs } from "../../bot-data/operations/notes.js";
import type { SqlBotData } from "../../bot-data/sql-bot-data.js";
import { defineAction } from "../action.js";
import { markdownCodeBlock } from "../markdown.js";
import {
  NOTE_SAVE,
  NOTE_SAVE_DESCRIPTION,
  noteSaveInputSchema,
  noteSaveResultSchema,
  parseNoteSaveRequest,
} from "./contract.js";

/** Store one bot note with the same observed location and clock as note_save; resolves after its commit. */
export function saveBotNote(data: SqlBotData, bot: Bot, note: string, context: string): Promise<BotNote> {
  return data.run(saveNoteOp, noteSaveArgs(bot, note, context));
}

/** Queue one bot note without waiting for it (a reflex never awaits the store); a failed write is reported by `post`. */
export function postBotNote(data: SqlBotData, bot: Bot, note: string, context: string): void {
  data.post(saveNoteOp, noteSaveArgs(bot, note, context));
}

/** The note as the bot observes it now, so a queued write keeps the time and place of the note. */
function noteSaveArgs(bot: Bot, note: string, context: string): NoteSaveArgs {
  const { x, y, z } = bot.entity.position;
  return {
    botId: bot.username,
    note,
    context,
    rememberedAt: new Date().toISOString(),
    dimension: bot.game.dimension,
    x,
    y,
    z,
    worldAgeTicks: bot.time.age ?? null,
  };
}

export function createNoteSaveAction(bot: Bot, data: SqlBotData) {
  return defineAction({
    checkpointSchema: executionCheckpointSchema,
    name: NOTE_SAVE,
    description: NOTE_SAVE_DESCRIPTION,
    inputSchema: noteSaveInputSchema,
    resultSchema: noteSaveResultSchema,
    parse: parseNoteSaveRequest,
    execution: { kind: "task" },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    formatResult: (result) =>
      `Saved note #${result.note.noteId}.\n\n${markdownCodeBlock(JSON.stringify(result.note, null, 2))}`,
    execute: async (request, context) => {
      context.signal?.throwIfAborted();
      const note = await saveBotNote(data, bot, request.note, request.context);
      return { status: "succeeded", note };
    },
  });
}
