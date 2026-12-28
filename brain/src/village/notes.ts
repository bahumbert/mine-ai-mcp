// The village's journal lines and the two notes the needs and the hauling keep in memory (collaboration S2b, spec D6, D8).
// memory.ts reads the two note schemas beside its other kinds; the journal line goes to the Mind tab.
import { z } from "zod";
import { ACTIVITIES, type Activity } from "../activities.ts";
import type { Spot } from "../give-result.ts";
import type { ItemCount } from "../runtime-client.ts";
import type { NeedEnd } from "./need.ts";
import { position } from "./memory-note.ts";
import type { VoteKind, VoteResult } from "./vote.ts";

/**
 * A need's journal line (kind `village`): posted, taken, declined, or over (with `why`), each written once; and what
 * happened to the taker's goods: left at the poster's feet (`need_left`, one per toss left, with what of it the need
 * still asked for: a surplus is not written) or put in the poster's own chest (`need_stored`), or in a deposit there that
 * nobody counted (`need_uncounted`: what may lie in it).
 */
export interface NeedJournalEvent {
  readonly kind: "village";
  readonly event: "need" | "need_taken" | "need_declined" | "need_left" | "need_stored" | "need_uncounted" | "need_over";
  readonly id: string;
  readonly poster: string;
  readonly activity: Activity;
  /** What the need asks for (`need`); the goods left or put in the chest (`need_left`, `need_stored`, `need_uncounted`). */
  readonly items?: readonly ItemCount[];
  /** The members the need is asked of (`need` only). */
  readonly to?: readonly string[];
  /** Where the goods lie, or the chest that holds or may hold them (the goods lines); not `at`, the line's own time. */
  readonly spot?: Spot;
  /** The member that took or declined the need (`need_taken`, `need_declined`), or whose goods these are. */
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

/**
 * The "haul" note (spec D8): the old base's door, what the bot carries, the doors and centres it released, and whether it was
 * told of the animals in its old pens (said once per noted door, before the first release).
 */
export const haulNoteSchema = z.object({
  kind: z.literal("haul"),
  oldDoor: position.nullable(),
  carried: z.array(z.object({ item: z.string().min(1), count: z.number().int().min(0) })),
  released: z.object({ doors: z.array(position), centres: z.array(position) }),
  animalsTold: z.literal(true).optional(),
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

/** A cell of the village wall this bot placed, and the block it put there: only these are ever taken down (spec D4, D9). */
export type BuiltCell = { readonly x: number; readonly y: number; readonly z: number; readonly block: string };

/** The "village_built" note (spec D4, Task 14): every wall cell the bot placed; the newest note holds the whole list. */
export type WallBuiltNote = { readonly kind: "village_built"; readonly cells: readonly BuiltCell[] };

/** The most cells one "village_built" note holds; past it the oldest are forgotten, so they are never taken down. */
export const WALL_BUILT_MAX_CELLS = 2048;

/**
 * The note as it is saved: the cells grouped by block, each "x,y,z". One object per cell would put 2048 cells over the
 * 64 KiB a `query_bot_data` answer holds, and the note would not be read back (2026-12-25).
 */
export function storedWallBuilt(note: WallBuiltNote): { kind: "village_built"; blocks: Record<string, string> } {
  const blocks = new Map<string, string[]>();
  for (const { x, y, z, block } of note.cells) blocks.set(block, [...(blocks.get(block) ?? []), `${x},${y},${z}`]);
  return { kind: note.kind, blocks: Object.fromEntries([...blocks].map(([block, cells]) => [block, cells.join(" ")])) };
}

const cellText = z.string().regex(/^-?\d+,-?\d+,-?\d+$/u);

/** {@link storedWallBuilt} read back as the cells. */
export const wallBuiltSchema = z
  .object({ kind: z.literal("village_built"), blocks: z.record(z.string().min(1), z.string().transform((cells) => cells.split(" ")).pipe(z.array(cellText))) })
  .transform(({ kind, blocks }): WallBuiltNote => ({
    kind,
    cells: Object.entries(blocks).flatMap(([block, cells]) => cells.map((cell) => {
      const [x, y, z] = cell.split(",").map(Number) as [number, number, number];
      return { x, y, z, block };
    })),
  }));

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
export function describeVillageNote(note: HelpNote | HaulNote | WallNote | WallBuiltNote | UnlitNote): string {
  if (note.kind === "village_built") return `I placed ${note.cells.length} blocks of my village wall.`;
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
