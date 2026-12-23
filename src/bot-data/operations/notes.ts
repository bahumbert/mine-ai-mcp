// Bot-data operations for the notes group (notes and typed memories); registered by ./index.ts.
import { defineBotDataOperation } from "../bot-data-operations.js";
import { parseBotNote, type BotNote } from "../notes.js";
import type { SqlBotDataRow } from "../sql-bot-data.js";

/** One note as the caller observed it: the time, place and world age are read before the write is queued. */
export interface NoteSaveArgs {
  readonly botId: string;
  readonly note: string;
  readonly context: string;
  readonly rememberedAt: string;
  readonly dimension: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly worldAgeTicks: number | null;
}

export interface NoteDeleteArgs {
  readonly botId: string;
  readonly ids: readonly number[];
}

/** Store one bot note; resolves with the stored row, parsed here (`parseBotNote`). */
export const saveNoteOp = defineBotDataOperation<NoteSaveArgs, BotNote>("note-save", (database, args) => {
  const row = database.prepare(`
      INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z, world_age_ticks)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `).get(args.botId, args.note, args.context, args.rememberedAt, args.dimension, args.x, args.y, args.z, args.worldAgeTicks);
  if (!row) throw new Error("Note insert returned no stored row.");
  return parseBotNote(row);
});

/** One typed memory as the caller observed it: the time, place and world age are read before the write is queued. */
export interface MemorySaveArgs {
  readonly botId: string;
  readonly kind: string;
  readonly subject: string;
  readonly version: number;
  readonly dataJson: string;
  readonly note: string;
  /** True: this bot's older memories of the kind and subject are removed in the same transaction. */
  readonly replace: boolean;
  readonly savedAt: string;
  readonly dimension: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly worldAgeTicks: number | null;
}

export interface MemoryForgetArgs {
  readonly botId: string;
  readonly ids: readonly number[];
}

/** Store one typed memory; resolves with the stored row (the caller parses it, `parseMemoryRow`) and how many older rows it replaced. */
export const saveMemoryOp = defineBotDataOperation<MemorySaveArgs, { row: SqlBotDataRow; replaced: number }>("memory-save", (database, args) => {
  // The older rows go before the insert, so the new row is never among them.
  const replaced = args.replace
    ? Number(database.prepare("DELETE FROM memories WHERE bot_id = ? AND kind = ? AND subject = ?").run(args.botId, args.kind, args.subject).changes)
    : 0;
  const row = database.prepare(`
      INSERT INTO memories (bot_id, kind, subject, version, data_json, note, saved_at, dimension, x, y, z, world_age_ticks)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING *
    `).get(args.botId, args.kind, args.subject, args.version, args.dataJson, args.note, args.savedAt, args.dimension, args.x, args.y, args.z, args.worldAgeTicks);
  if (!row) throw new Error("Memory insert returned no stored row.");
  return { row, replaced };
});

/** Delete one bot's memories by id; resolves with the ids that were deleted. */
export const forgetMemoriesOp = defineBotDataOperation<MemoryForgetArgs, number[]>("memory-forget", (database, args) => {
  const remove = database.prepare("DELETE FROM memories WHERE bot_id = ? AND memory_id = ? RETURNING memory_id");
  return args.ids.filter((id) => (remove.get(args.botId, id) ?? null) !== null);
});

/** Delete one bot's notes by id; resolves with the ids that were deleted. */
export const deleteNoteOp = defineBotDataOperation<NoteDeleteArgs, number[]>("note-delete", (database, args) => {
  const remove = database.prepare("DELETE FROM notes WHERE bot_id = ? AND note_id = ? RETURNING note_id");
  return args.ids.filter((id) => (remove.get(args.botId, id) ?? null) !== null);
});
