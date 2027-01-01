// The village note in the bot's memory (spec D4, D6): the move it agreed and has not ended, and its last refusal.
// memory.ts keeps the note's kind in its union; this module holds the note's shape, its schema and its sentences.

import { z } from "zod";
import type { Position } from "../runtime-client.ts";
import type { PlayerWord } from "./player-words.ts";

/** A village move the bot agreed to: the partner, its role, the door of the home (null until known), wall time (ISO). */
export interface VillageMove {
  readonly partner: string;
  readonly role: "mover" | "host";
  readonly door: Position | null;
  readonly at: string;
  /** The mover's home door when the move was agreed (null: it had none): the home it leaves, not its reserved plot. */
  readonly from?: Position | null;
  /** The members voted it (collaboration S4): the host cannot cancel it. */
  readonly voted?: true;
}

/** A refused offer: the partner that refused, wall time (ISO); `yes` and `no` when its village refused it by a vote. */
export interface VillageRefusal {
  readonly partner: string;
  readonly at: string;
  readonly yes?: number;
  readonly no?: number;
}

/** The latest village note, as recall reads it. */
export interface VillageNote {
  readonly pending: VillageMove | null;
  readonly refusedBy: VillageRefusal | null;
  /** The bots waited on that are in no list of the bots playing, by name (lower case): since when, wall time (ISO). */
  readonly away?: Readonly<Record<string, string>>;
  /** The partners this bot stopped waiting for, gone for good: one added back reads it and drops its side of the move. */
  readonly gaveUp?: readonly string[];
  /** The words said of players (spec players-in-villages D2); absent: none was ever kept, so an older world's members are read first. */
  readonly players?: readonly PlayerWord[];
  /** The names seen in the game while they were no agent: what makes one a player (D1). */
  readonly seenPlayers?: readonly string[];
  /** The names that were agents: never players, also after they leave the roster. */
  readonly knownAgents?: readonly string[];
}

/** A stored note as the state recall gives back: without the memory's kind, an absent field left out. */
export function villageNoteOf({ pending, refusedBy, away, gaveUp, players, seenPlayers, knownAgents }: VillageNote): VillageNote {
  return { pending, refusedBy, ...(away !== undefined && { away }), ...(gaveUp !== undefined && { gaveUp }), ...(players !== undefined && { players }), ...(seenPlayers !== undefined && { seenPlayers }), ...(knownAgents !== undefined && { knownAgents }) };
}

/** The note as a memory of kind "village" (the latest note wins). */
export type VillageMemory = { readonly kind: "village" } & VillageNote;

/** A block position, as memory.ts stores it (the one schema of a position in the memory). */
export const position = z.object({ x: z.number(), y: z.number(), z: z.number() });
/** A horizontal side a door, a gate or a sign faces, as the memory stores it. */
export const facing = z.enum(["north", "south", "east", "west"]);

/** The schema of a stored note (memory.ts reads it with the other kinds). */
export const villageMemorySchema = z.object({
  kind: z.literal("village"),
  pending: z.object({ partner: z.string().min(1), role: z.enum(["mover", "host"]), door: position.nullable(), at: z.string().min(1), from: position.nullable().optional(), voted: z.literal(true).optional() }).nullable(),
  refusedBy: z.object({ partner: z.string().min(1), at: z.string().min(1), yes: z.number().int().min(0).optional(), no: z.number().int().min(0).optional() }).nullable(),
  away: z.record(z.string(), z.string().min(1)).optional(),
  gaveUp: z.array(z.string().min(1)).optional(),
  players: z.array(z.object({ name: z.string().min(1), answer: z.enum(["yes", "no", "declined", "unanswered"]), at: z.string().min(1), built: z.literal(true).optional() })).optional(),
  seenPlayers: z.array(z.string().min(1)).optional(),
  knownAgents: z.array(z.string().min(1)).optional(),
});

/** The village note as the sentences the model reads (spec D4): the move agreed, and the last refusal. */
export function villageSentence(note: VillageNote): string {
  const parts: string[] = [];
  if (note.pending !== null) {
    parts.push(note.pending.role === "mover"
      ? `I agreed with ${note.pending.partner} to move beside them: I build my home beside their land.`
      : `I agreed with ${note.pending.partner} that they move beside my land.`);
  }
  if (note.refusedBy !== null) parts.push(`My offer to live together with ${note.refusedBy.partner} was refused.`);
  return parts.length === 0 ? "No village move is open." : parts.join(" ");
}
