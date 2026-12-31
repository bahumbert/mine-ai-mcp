import { z } from "zod";
import { botNoteSchema } from "../../bot-data/notes.js";
import { afterGoalField } from "../action.js";

export const NOTE_SAVE = "note_save" as const;
export const NOTE_SAVE_DESCRIPTION =
  "Save one free-form note for this bot in this world. Records the note, its context, UTC time, " +
  "current dimension and position, and latest server-reported world age in ticks (not personal playtime). " +
  "Each call appends a new note; notes persist with bot data across restarts.";

export const noteSaveInputSchema = z.strictObject({
  note: z
    .string()
    .trim()
    .min(1)
    .max(4000, "note holds at most 4000 characters: save it as shorter notes")
    .describe("The fact, lesson, reminder, or other note to remember."),
  context: z
    .string()
    .trim()
    .min(1)
    .max(20000, "context holds at most 20000 characters: shorten it")
    .describe(
      "Details of the motivation and context for storing this note: why it matters, " +
        "what was happening, and what prompted you to remember it.",
    ),
});

/**
 * A save that is cut has no note to show: its answer carries `note: null` and says the note may have been saved. Only
 * `succeeded` and `cancelled` occur, so the union is written out rather than built by `actionResultSchema`, which would
 * make a succeeded note nullable too.
 */
export const noteSaveResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("succeeded"), note: botNoteSchema, afterGoal: afterGoalField.afterGoal }),
  z.strictObject({ status: z.literal("cancelled"), note: z.null(), error: z.string() }),
]);
export type NoteSaveResult = z.output<typeof noteSaveResultSchema>;

export const noteSaveOutcomes = {
  maybeSaved: "The note may have been saved: check before you save it again.",
} as const;

export function parseNoteSaveRequest(input: unknown) {
  return noteSaveInputSchema.parse(input);
}
