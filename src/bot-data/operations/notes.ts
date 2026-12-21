// Bot-data operations for the notes group; registered by ./index.ts. Operations move here in Tasks B2-B9.
import { defineBotDataOperation } from "../bot-data-operations.js";
import { parseBotNote, type BotNote } from "../notes.js";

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

/** Delete one bot's notes by id; resolves with the ids that were deleted. */
export const deleteNoteOp = defineBotDataOperation<NoteDeleteArgs, number[]>("note-delete", (database, args) => {
  const remove = database.prepare("DELETE FROM notes WHERE bot_id = ? AND note_id = ? RETURNING note_id");
  return args.ids.filter((id) => (remove.get(args.botId, id) ?? null) !== null);
});
