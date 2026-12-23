import { executionCheckpointSchema } from "../checkpoint-schemas.js";
import { deleteNoteOp } from "../../bot-data/operations/notes.js";
import { StoreWriteCut, waitForStore } from "../../bot-data/store-wait.js";
import type { SqlBotData } from "../../bot-data/sql-bot-data.js";
import { defineAction } from "../action.js";
import {
  NOTE_DELETE,
  NOTE_DELETE_DESCRIPTION,
  noteDeleteInputSchema,
  noteDeleteOutcomes,
  noteDeleteResultSchema,
  parseNoteDeleteRequest,
  type NoteDeleteResult,
} from "./contract.js";

/** Deletes this bot's own notes by id; another bot's notes are never touched. */
export function createNoteDeleteAction(data: SqlBotData, botId: string) {
  return defineAction({
    checkpointSchema: executionCheckpointSchema,
    name: NOTE_DELETE,
    description: NOTE_DELETE_DESCRIPTION,
    inputSchema: noteDeleteInputSchema,
    resultSchema: noteDeleteResultSchema,
    parse: parseNoteDeleteRequest,
    execution: { kind: "task" },
    annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
    formatResult: (result) =>
      result.status === "cancelled"
        ? result.error
        : `Deleted ${result.deleted.length} notes${result.notDeleted.length === 0 ? "" : `; not this bot's or gone: ${result.notDeleted.join(", ")}`}.`,
    execute: async (request, context): Promise<NoteDeleteResult> => {
      context.signal?.throwIfAborted();
      const ids = [...new Set(request.note_ids)];
      try {
        const deleted = await waitForStore(data.run(deleteNoteOp, { botId, ids }), context.signal, "write");
        return { status: "succeeded", deleted, notDeleted: ids.filter((id) => !deleted.includes(id)) };
      } catch (cause) {
        // The store keeps the queued delete and drops its answer: the notes may be gone, so no id is claimed either way.
        if (cause instanceof StoreWriteCut) return { status: "cancelled", deleted: [], notDeleted: [], error: noteDeleteOutcomes.maybeDeleted };
        throw cause;
      }
    },
  });
}
