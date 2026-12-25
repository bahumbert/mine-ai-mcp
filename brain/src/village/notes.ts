// The village's journal lines and the two notes the needs and the hauling keep in memory (collaboration S2b, spec D6, D8).
// memory.ts reads the two note schemas beside its other kinds; the journal line goes to the Mind tab.
import { z } from "zod";
import { ACTIVITIES, type Activity } from "../activities.ts";
import type { ItemCount } from "../runtime-client.ts";
import type { NeedEnd } from "./need.ts";
import { position } from "./memory-note.ts";
import type { VoteKind, VoteResult } from "./vote.ts";

/** A need's journal line (kind `village`): posted, taken, declined, or over (with `why`). Each is written once. */
export interface NeedJournalEvent {
  readonly kind: "village";
  readonly event: "need" | "need_taken" | "need_declined" | "need_over";
  readonly id: string;
  readonly poster: string;
  readonly activity: Activity;
  /** What the need asks for (`need` only). */
  readonly items?: readonly ItemCount[];
  /** The members the need is asked of (`need` only). */
  readonly to?: readonly string[];
  /** The member that took or declined the need (`need_taken`, `need_declined`). */
  readonly by?: string;
  /** How the need ended (`need_over`). */
  readonly why?: NeedEnd;
}

/**
 * A vote's journal line (kind `village`, collaboration S4 D9), written by the asker: opened, each answer, closed. The
 * monitor folds them by `id` (`.agent/monitor/src/votes.ts`, `VoteRow`).
 */
export type VoteJournalEvent = { readonly kind: "village"; readonly id: string } & (
  | { readonly event: "vote_opened"; readonly voteKind: VoteKind; readonly candidate: string; readonly voters: readonly string[]; readonly size: number }
  | { readonly event: "vote_answered"; readonly voter: string; readonly answer: "yes" | "no" }
  | { readonly event: "vote_closed"; readonly result: VoteResult; readonly yes: number; readonly no: number; readonly silent: number }
);

/** The "help" note (spec D6): per activity, the name of the taker that covered the poster's work of it; the newest note wins. */
export const helpNoteSchema = z.object({
  kind: z.literal("help"),
  covered: z.partialRecord(z.enum(ACTIVITIES), z.string().min(1)),
});

/** The "haul" note (spec D8): the old base's door, what the bot carries, and the doors and centres it released. */
export const haulNoteSchema = z.object({
  kind: z.literal("haul"),
  oldDoor: position.nullable(),
  carried: z.array(z.object({ item: z.string().min(1), count: z.number().int().min(0) })),
  released: z.object({ doors: z.array(position), centres: z.array(position) }),
});

/** A run of the village wall as the bot last read it (spec D7): a line stretch, a gate or an inner run, and its state. */
const wallRunSchema = z.object({
  id: z.string().min(1),
  from: z.object({ x: z.number().int(), z: z.number().int() }),
  to: z.object({ x: z.number().int(), z: z.number().int() }),
  state: z.enum(["standing", "to_build", "gap", "unread", "old"]),
  // The survey's reason (`GapWhy` of wall-survey.ts), a string here: this file lists no game name (Rule #0).
  why: z.string().min(1).max(16).optional(),
});

/** The most runs one "village_wall" note holds (spec D7); the wall's gate and old runs come last, so the cut drops them first. */
export const WALL_NOTE_MAX_RUNS = 128;

/** The "village_wall" note (spec D7, Task 10): the wall's runs as the bot read them; written only when they change. */
export const wallNoteSchema = z.object({
  kind: z.literal("village_wall"),
  runs: z.array(wallRunSchema).max(WALL_NOTE_MAX_RUNS),
  at: z.string().min(1),
});

/**
 * The "village_unlit" note (plan 2026-12-23-collab-s5-walls Task 2): the unlit spots of a member's area read and the grid
 * points with no place for a torch, written when either list changes. Monitor only: recall never reads it (not in `KINDS`).
 */
export const unlitNoteSchema = z.object({
  kind: z.literal("village_unlit"),
  spots: z.array(position),
  noPlace: z.array(position),
  at: z.string(),
});

export type HelpNote = z.infer<typeof helpNoteSchema>;
export type HaulNote = z.infer<typeof haulNoteSchema>;
export type WallNote = z.infer<typeof wallNoteSchema>;
export type UnlitNote = z.infer<typeof unlitNoteSchema>;

/** One sentence of a village note, as memory's recall reads it. */
export function describeVillageNote(note: HelpNote | HaulNote | WallNote | UnlitNote): string {
  if (note.kind === "village_wall") {
    const open = note.runs.filter((run) => run.state === "gap" || run.state === "to_build" || run.state === "unread").length;
    return `My village wall: ${note.runs.length} runs, ${open} to look at or to build (${note.at}).`;
  }
  if (note.kind === "village_unlit") return `Unlit ground in my village: ${note.spots.length} spots for a torch, ${note.noPlace.length} points with no place for one.`;
  if (note.kind === "help") {
    const entries = Object.entries(note.covered).map(([activity, by]) => `${activity} by ${by}`);
    return entries.length === 0 ? "No help covered my work yet." : `Help covered my work: ${entries.join(", ")}.`;
  }
  const door = note.oldDoor === null ? "none" : `${note.oldDoor.x} ${note.oldDoor.y} ${note.oldDoor.z}`;
  const carried = note.carried.map(({ count, item }) => `${count} ${item}`).join(", ") || "nothing";
  return `My haul: old door ${door}, carrying ${carried}, released ${note.released.doors.length} doors and ${note.released.centres.length} centres.`;
}
