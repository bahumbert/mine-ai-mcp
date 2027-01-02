import { z } from "zod";
import { ACTIVITIES } from "./activities.ts";
import { sameHerdSpot, type KnownHerd } from "./herd-spot.ts";
import { materialsSchema, plainRolesSchema, shapesSchema } from "./building/material-schemas.ts";
import { STRUCTURE_IDS, STRUCTURE_WORDS, stageWords } from "./building/structures.ts";
import { BUILD_AS, CLASSIC_SIZES, templateOfHouse, TEMPLATES, type Template } from "./building/templates.ts";
import type { EndReason } from "./conversation/state.ts";
import { describeStage } from "./farming/growth.ts";
import { KEPT_PLACE_SQL, keptPlaces, noteSelects, placeNoteKey } from "./memory-places.ts";
import type { HomeRecord, KnownPlace } from "./mind.ts";
import type { Body } from "./body.ts";
import type { Position } from "./runtime-client.ts";
import type { ActivityTime } from "./time-spent.ts";
import { describePen, penSchema } from "./pen-memory.ts";
import { facing, position, villageMemorySchema, villageNoteOf, villageSentence, type VillageMemory, type VillageNote } from "./village/memory-note.ts";
import { describeVillageNote, haulNoteSchema, helpNoteSchema, storedWallBuilt, unlitNoteSchema, wallNoteSchema, type HaulNote, type HelpNote, type UnlitNote, type WallBuiltNote, type WallNote } from "./village/notes.ts";
import { claimNoteSchema, describeClaimNote, describePlacesNote, freeHousesOf, placesNoteSchema, type ClaimNote, type EndedWarehouse, type FreeHouseNote, type FreeHouses, type PlacesNote, type WarehouseNote, warehouseEndsOf } from "./village/places-note.ts";
import { describeRelation, relationNote, relationSchema, versioned } from "./relations/record.ts";
import type { Relation, Scoring } from "./relations/types.ts";
import type { UnfinishedHouse } from "./skills.ts";

/**
 * What a character remembers across brain restarts: the places it made, how its own last objectives ended, and the
 * house it left unfinished. Each change is appended as a runtime note (`note_save`) in the world's bot data, so the
 * memory belongs to that world and bot, and the monitor shows it with the other notes. The note is a sentence for
 * people; the context carries the same memory as data, after a fixed prefix the brain reads back with one query.
 */
/**
 * Cells of a farm at its last tend: crops growing, ripe crops left, farmland left empty; then, when the runtime
 * reported them, the mean growth stage of its crop, that crop's ripe age and the dry farmland (src/farming/growth.ts).
 */
export interface FarmState {
  readonly planted: number;
  readonly ripe: number;
  readonly empty: number;
  readonly stage?: number;
  readonly ripeAge?: number;
  readonly dry?: number;
  /** Farmland one row under the water's row at the last tend (`after.lower`, a2 D2); absent from an older runtime's tend. */
  readonly lower?: number;
  /** Soil a known farm lost to dirt since its previous tend (`before.untilled`); absent on a new farm's first tend. */
  readonly lost?: number;
}

/** A farm the character made, as it was when she last tended it. */
export interface KnownFarm {
  /** The item planted on it (wheat_seeds, carrot...). */
  readonly crop: string;
  readonly size: number;
  /** The middle cell at soil level, where the water is. */
  readonly centre: { readonly x: number; readonly y: number; readonly z: number };
  readonly madeAt: string;
  readonly tendedAt: string;
  /** Cells at the last tend (see {@link FarmState}). */
  readonly state: FarmState;
  /** The dimension it was tended in (the status's name for it); a note from before has none. */
  readonly dimension?: string;
  /** Near-minutes from the last tend until its first cell may be ripe. */
  readonly firstRipeIn?: number;
  /** False after a tend stopped mid-way: its growth estimate is stale. */
  readonly paceFresh?: boolean;
}

/**
 * The hole the character last dug in (`dig_shelter`): `x y z` its surface cell, `at` the wall-clock time (display
 * only). Kept for the monitor's map, and read back by the brain after a restart (`recallShelter`); no prompt reads it.
 */
export interface ShelterHole {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly depth: number;
  readonly roofed: boolean;
  /** The dimension it was dug in; a note saved before it was kept has none. */
  readonly dimension?: string;
  readonly at: string;
}

/** What using a carried item on the grown animals of a kind gave: only the items the runtime confirmed (plan 2026-12-14-animal-farm-shearing f4). */
export interface AnimalUse {
  readonly animal: string;
  readonly item: string;
  readonly gained: readonly { readonly item: string; readonly count: number }[];
}

/** The herd of a breed spot: the shape and the spot rule live in herd-spot.ts; both are re-exported here. */
export { sameHerdSpot, type KnownHerd };

/**
 * What a whole read of the pen saw (plan 2026-12-14-animal-farm-herd e3): the animals inside it per kind (adults and
 * young; an unknown age counts in neither), the gate's `open` (null when one gate is unknown), the gate cells holding no
 * fence gate (`gateMissing`) and the ring cells holding no fence (`gone`). `seenAt` is the wall-clock time of the last
 * whole read; `changedAt` the time a count last changed (the note is saved then).
 */
export interface PenCensus {
  readonly seenAt: string;
  readonly changedAt: string;
  readonly animals: readonly { readonly name: string; readonly adults: number; readonly young: number }[];
  readonly gateOpen: boolean | null;
  readonly gateMissing: number;
  readonly gone: number;
}

/**
 * The fenced pen the character builds by its home (plan 2026-12-14-animal-farm-pen a6). The note is written `building`
 * before anything is protected or placed and `ready` once a re-read shows the whole ring with its gate, so a crash or a
 * cancel in between leaves a note the next `pen` step resumes. `regionId` is the pen's protected region (absent until
 * known); `homeDoor` the door of the home it was built for. `census` is the last census (absent until one is read);
 * `previous` the census before the last change, what {@link fewerSince} compares with.
 */
export interface KnownPen {
  readonly state: "building" | "ready";
  readonly box: { readonly min: Position; readonly max: Position };
  readonly gate: Position;
  readonly facing: "north" | "south" | "east" | "west";
  readonly size: number;
  readonly dimension: string;
  readonly madeAt: string;
  readonly homeDoor: Position;
  readonly regionId?: number;
  /** The kind of animal the pen keeps (game name); absent for a pen made before a pen was told its kind. */
  readonly animal?: string;
  /** The gates of the pen: 2 for a pen built since the two-gate change, absent for an older note (one gate). */
  readonly gates?: 1 | 2;
  readonly census?: PenCensus;
  readonly previous?: PenCensus;
  /** What the last `bring` ended with (plan 2026-12-14-animal-farm-capture b6): the kind, the followers inside, the ones lost, the wall-clock time. */
  readonly lastBrought?: { readonly animal: string; readonly inside: number; readonly lost: number; readonly at: string };
}

/**
 * Per kind, how many fewer animals the pen's census holds than the one before it (adults and young together; positive
 * only, a kind that grew is not listed). Empty with no previous census: nothing is known to be lost.
 */
export function fewerSince(pen: KnownPen): { readonly name: string; readonly fewer: number }[] {
  const previous = pen.previous;
  if (previous === undefined) return [];
  const now = pen.census?.animals ?? [];
  const total = (kind: { readonly adults: number; readonly young: number }) => kind.adults + kind.young;
  return previous.animals
    .map((kind) => ({ name: kind.name, fewer: total(kind) - total(now.find((seen) => seen.name === kind.name) ?? { adults: 0, young: 0 }) }))
    .filter((kind) => kind.fewer > 0);
}

export type Memory =
  | { readonly kind: "place"; readonly place: KnownPlace }
  /** The pen it keeps, or null once released: the newest note wins. */
  | { readonly kind: "pen"; readonly pen: KnownPen | null }
  /** Every pen the bot keeps, saved whole: the newest `pens` or `pen` note is the list (plan 2026-12-21-several-pens D1). Only `pens` is written now. */
  | { readonly kind: "pens"; readonly pens: readonly KnownPen[] }
  /** What a `use_on` step gave, as observed: the newest note per (animal, item) is what the bot knows of that use. */
  | ({ readonly kind: "animal_use" } & AnimalUse)
  /** Where it bred a kind: the newest note per spot is what the bot knows of that herd. */
  | ({ readonly kind: "herd" } & KnownHerd)
  | { readonly kind: "own_objective"; readonly outcome: string }
  | { readonly kind: "unfinished_house"; readonly house: UnfinishedHouse | null }
  | { readonly kind: "farm"; readonly farm: KnownFarm }
  /** Monitor only: {@link recall} and {@link recallQuery} leave it out, so no prompt carries it. */
  | { readonly kind: "shelter"; readonly hole: ShelterHole }
  /** One finished step's activity and time (spec 2026-10-03-specialisations-preferences): the time per activity. */
  | { readonly kind: "activity_time"; readonly time: ActivityTime }
  /** A finished conversation (spec 2026-10-18-conversations-design): `members` are the others, not the character. */
  | { readonly kind: "conversation"; readonly talk: PastConversation }
  /** What this character knows of one partner (spec 2026-10-19-relations-trading-design): one note per partner, replaced on change. */
  | { readonly kind: "relation"; readonly relation: Relation }
  /** The combat stance last chosen with `StanceKeeper.choose`; the latest one is the start stance of the next brain. */
  | { readonly kind: "combat_stance"; readonly name: string }
  /** The house it calls home: the latest note wins (see {@link HomeRecord}). */
  | { readonly kind: "home"; readonly home: HomeRecord }
  /** A village move: the offer, the pending move and the refusal kept for the next talk (see memory-note.ts). */
  | VillageMemory
  /** Per activity, who covered the bot's work of it: the newest note wins (see notes.ts). */
  | HelpNote
  /** What the bot hauls from its old base, and what it released there (see notes.ts). */
  | HaulNote
  /** The village wall as the bot last read it; written only when the runs change. Not in KINDS: the monitor reads it (see notes.ts). */
  | WallNote
  /** The wall cells the bot placed; read back on its own ({@link wallCellsQuery}), not in KINDS (see notes.ts). */
  | WallBuiltNote
  /** Monitor only: the unlit ground of a member's village area, written when a list changes (see notes.ts). */
  | UnlitNote
  /** The village warehouse and free houses the bot knows; the newest note wins (see places-note.ts). */
  | ({ readonly kind: "village_places" } & PlacesNote)
  /** The claim of a free house begun and not finished; the newest note wins (see places-note.ts). */
  | ({ readonly kind: "claim" } & ClaimNote);

export interface PastConversation {
  readonly id: string;
  readonly members: readonly string[];
  readonly topic: string;
  readonly gist: string;
  readonly endedAt: string;
  readonly reason: EndReason;
}

/** The latest conversation notes read back (all kinds together). */
const CONVERSATIONS_RECALLED = 5;

export interface Recalled {
  /** Newest first, at most {@link CONVERSATIONS_RECALLED}. */
  readonly conversations: readonly { readonly members: readonly string[]; readonly topic: string; readonly gist: string; readonly endedAt: string }[];
  /** Oldest first, one per name (the latest wins). */
  readonly places: readonly KnownPlace[];
  /** The latest home note's house, or null when none was ever noted. */
  readonly home: HomeRecord | null;
  /** The latest village note's move state, or null when none was ever noted (see memory-note.ts). */
  readonly village: VillageNote | null;
  readonly villagePlaces: WarehouseNote | null;
  /** The warehouses that ended, kept to be passed on (the same note). */
  readonly villageWarehouseEnded: readonly EndedWarehouse[];
  /** The free houses it knows and those that ended (the same note). */
  readonly villageFree: FreeHouses;
  /** The house of the claim begun and not finished, null with none. */
  readonly villageClaim: FreeHouseNote | null;
  /** The newest "help" and "haul" notes (`village/notes.ts`), or null when none was ever noted; the village keeps them. */
  readonly help: HelpNote | null;
  readonly haul: HaulNote | null;
  /** Oldest first. */
  readonly lately: readonly string[];
  readonly unfinished: UnfinishedHouse | null;
  /** What recall dropped because it can no longer be used, as lines to tell the model (an unfinished house of a template that is gone). */
  readonly gone: readonly string[];
  /** Oldest first, one per farm (by its centre; the latest note wins). */
  readonly farms: readonly KnownFarm[];
  /** Oldest first. */
  readonly times: readonly ActivityTime[];
  /** One per partner (the newest note wins), most recently dealt first, at most {@link RELATIONS_RECALLED}. */
  readonly relations: readonly Relation[];
  /** Relation notes that did not parse (the agent logs them). */
  readonly skipped: number;
  /** The latest chosen combat stance's name, or null when none was ever noted. */
  readonly combatStance: string | null;
  /** Oldest first, one per (animal, item): the latest note wins. */
  readonly animalUses: readonly AnimalUse[];
  /** Oldest first, one per spot ({@link sameHerdSpot}): the latest note of a spot wins. */
  readonly herds: readonly KnownHerd[];
  /** The pens of the newest `pens` or `pen` note (a released `pen` note: none); empty when none was noted. */
  readonly pens: readonly KnownPen[];
}

/** The most relation notes read back. */
const RELATIONS_RECALLED = 30;
/** Relation notes read by the query: room for a stale duplicate of each partner. */
const RELATION_NOTES_READ = 2 * RELATIONS_RECALLED;

/** How many of each kind are read back; the agent keeps no more than this in its prompts anyway. */
export interface RecallLimits {
  readonly places: number;
  readonly lately: number;
  readonly farms: number;
  /** Activity records read back: enough to cover the last hour. */
  readonly times: number;
  /** Animal uses kept (each use is noted every time one gave something: read enough notes to find the newest of each); absent: none are read. */
  readonly animalUses?: number;
  /** Herd spots kept (each breed is noted: read enough notes to find the newest of each spot); absent: none are read. */
  readonly herds?: number;
}

export const PREFIX = "brain memory";
const KINDS = ["place", "own_objective", "unfinished_house", "farm", "activity_time", "conversation", "relation:", "combat_stance", "home", "village", "animal_use", "pen", "pens", "herd", "village_places", "claim", "help", "haul"] as const; // not "shelter": the monitor reads those notes

const claimFields = {
  owner: z.string().min(1).optional(),
  dimension: z.string().min(1).optional(),
  claim: z.strictObject({ position, facing, attach: z.enum(["ground", "wall"]), placed: z.boolean() }).optional(),
};
// The unfinished note's fields; its `previous` is one more such note without a `previous` (a note keeps one level).
const unfinishedFields = {
  kind: z.string().min(1),
  site: z.object({ door: position, facing }),
  part: z.number().int().min(0),
  prepared: z.boolean().optional(),
  materials: materialsSchema.optional(),
  shapes: shapesSchema.optional(),
  plainRoles: plainRolesSchema.optional(),
  namedDoor: z.string().min(1).optional(),
  refused: z.array(position).optional(),
  template: z.string().min(1).optional(),
  family: z.string().min(1).optional(),
  structure: z.enum(STRUCTURE_IDS).optional(),
  as: z.enum(BUILD_AS).optional(),
  stage: z.number().int().min(0).optional(),
  stages: z.number().int().positive().optional(),
  stageName: z.string().min(1).optional(),
  ...claimFields,
};
/** A house built: by its template, or (an older note) by its classic size and style; a classic one carries both. */
const houseSchema = z.object({ template: z.string().min(1).optional(), family: z.string().min(1).optional(), size: z.enum(CLASSIC_SIZES).optional(), style: z.string().min(1).optional(), door: position, facing, materials: materialsSchema, shapes: shapesSchema.optional(), plainRoles: plainRolesSchema.optional(), starter: z.boolean().optional(), hung: z.boolean().optional(), forMove: z.literal(true).optional(), as: z.enum(BUILD_AS).optional(), ...claimFields });
const memorySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("place"), place: z.object({ name: z.string().min(1), detail: z.string(), own: z.boolean().optional(), house: houseSchema.optional() }) }),
  z.object({ kind: z.literal("own_objective"), outcome: z.string().min(1) }),
  z.object({
    kind: z.literal("unfinished_house"),
    house: z.object({ ...unfinishedFields, previous: z.object(unfinishedFields).optional() }).nullable(),
  }),
  z.object({
    kind: z.literal("farm"),
    farm: z.object({
      crop: z.string().min(1),
      size: z.number().int().positive(),
      centre: position,
      madeAt: z.string(),
      tendedAt: z.string(),
      state: z.object({
        planted: z.number().int().min(0),
        ripe: z.number().int().min(0),
        empty: z.number().int().min(0),
        stage: z.number().min(0).optional(),
        ripeAge: z.number().int().min(0).optional(),
        dry: z.number().int().min(0).optional(),
        lower: z.number().int().min(0).optional(),
        lost: z.number().int().min(0).optional(),
      }),
      dimension: z.string().min(1).optional(),
      firstRipeIn: z.number().min(0).optional(),
      paceFresh: z.boolean().optional(),
    }),
  }),
  z.object({
    kind: z.literal("shelter"),
    hole: z.object({ x: z.number(), y: z.number(), z: z.number(), depth: z.number().int().min(0), roofed: z.boolean(), dimension: z.string().min(1).optional(), at: z.string() }),
  }),
  z.object({
    kind: z.literal("activity_time"),
    time: z.object({ activity: z.enum(ACTIVITIES), purpose: z.enum(ACTIVITIES).optional(), ended: z.string(), minutes: z.number().min(0) }),
  }),
  z.object({
    kind: z.literal("conversation"),
    talk: z.object({
      id: z.string().min(1),
      members: z.array(z.string().min(1)),
      topic: z.string(),
      gist: z.string(),
      endedAt: z.string(),
      reason: z.enum(["goodbye", "out_of_range", "silence", "cap", "taken_over"]),
    }),
  }),
  z.object({ kind: z.literal("relation"), relation: relationSchema }),
  z.object({ kind: z.literal("combat_stance"), name: z.string().min(1) }),
  z.object({
    kind: z.literal("animal_use"),
    animal: z.string().min(1),
    item: z.string().min(1),
    gained: z.array(z.object({ item: z.string().min(1), count: z.number().int().positive() })).min(1),
  }),
  z.object({
    kind: z.literal("herd"),
    animal: z.string().min(1),
    x: z.number(),
    y: z.number(),
    z: z.number(),
    dimension: z.string().min(1),
    bredAt: z.string().refine((at) => Number.isFinite(Date.parse(at))),
    adultsNear: z.number().int().min(0),
    youngNear: z.number().int().min(0),
  }),
  z.object({
    kind: z.literal("home"),
    home: z.object({ name: z.string().min(1), door: position, facing, dimension: z.string().min(1), min: position, max: position, house: houseSchema, moved: z.literal(true).optional() }),
  }),
  villageMemorySchema,
  helpNoteSchema,
  haulNoteSchema,
  wallNoteSchema,
  unlitNoteSchema,
  placesNoteSchema,
  claimNoteSchema,
  z.object({ kind: z.literal("pen"), pen: penSchema.nullable() }),
  z.object({ kind: z.literal("pens"), pens: z.array(penSchema) }),
]);

/** A pen's key on the map: its dimension and gate cell (two pens with one gate are one pen). */
export function penKey(pen: KnownPen): string {
  return `${pen.dimension} ${pen.gate.x} ${pen.gate.y} ${pen.gate.z}`;
}

/**
 * Saves every pen the bot keeps (the `pens` note) on the step's own body and waits for the answer: the `pen` skill runs
 * on that body, so a note it was told about is a note on disk. True only when `note_save` succeeded; a failure is logged.
 */
export async function savePensNote(body: Body, log: (line: string) => void, pens: readonly KnownPen[]): Promise<boolean> {
  try {
    const outcome = await body.act("note_save", memoryNote({ kind: "pens", pens }), "Remember my pens across restarts.");
    if (outcome.status === "succeeded") return true;
    log(`could not save the note of your pen (${outcome.status}): ${outcome.error ?? ""}`);
  } catch (error) {
    log(`could not save the note of your pen: ${String(error)}`);
  }
  return false;
}

/**
 * Queues the pens note on the body without waiting for the answer (plan 2026-12-21-ranching-r4-prep Task 3, C4): a read
 * of a changed census answers at once, and the note follows when the running action ends. A failed save is logged as a pen note's.
 */
export function queuePensNote(body: Body, log: (line: string) => void, pens: readonly KnownPen[]): void {
  void savePensNote(body, log, pens);
}

/** The note and context `note_save` stores for one memory: the note is cut to 4,000 units (`note_save`'s limit), the context whole. */
export function memoryNote(memory: Memory, scoring?: Scoring): { readonly note: string; readonly context: string } {
  // A relation's context names its partner (`relation:Theo`), so the book finds the old note of that partner to replace.
  const kind = memory.kind === "relation" ? relationNote(memory.relation).context : memory.kind;
  const stored = memory.kind === "relation" ? { ...memory, relation: versioned(memory.relation) } : memory.kind === "village_built" ? storedWallBuilt(memory) : memory;
  const note = describe(memory, scoring).slice(0, 4000).replace(/[\uD800-\uDBFF]$/u, "");
  return { note, context: `${PREFIX}: ${kind} ${JSON.stringify(stored)}` };
}

/**
 * Where an unfinished house stopped: its stage from the record's own fields; a wall, a one-stage house and a record without them say the part.
 */
function unfinishedAt({ part, structure, stage, stages, stageName }: UnfinishedHouse): string {
  const namesStage = (structure ?? "house") === "house" && stages !== undefined && stages > 1 && stage !== undefined && stageName !== undefined;
  return namesStage ? stageWords(stage, stages, stageName) : `part ${part + 1}`;
}

function describe(memory: Memory, scoring: Scoring | undefined): string {
  switch (memory.kind) {
    case "place": return `I know a place: ${memory.place.name} (${memory.place.detail}).`;
    case "own_objective": return `One of my own objectives ended: ${memory.outcome}`;
    case "unfinished_house": {
      const { house } = memory;
      return house === null
        ? "I have no unfinished house any more."
        : `I left a ${house.kind} unfinished at ${unfinishedAt(house)}, ${STRUCTURE_WORDS[house.structure ?? "house"].entry} ${house.site.door.x} ${house.site.door.y} ${house.site.door.z} facing ${house.site.facing}.`;
    }
    case "farm": {
      const { farm } = memory;
      const growth = describeStage(farm.state);
      return `My ${farm.crop} farm, ${farm.size}x${farm.size} around ${farm.centre.x} ${farm.centre.y} ${farm.centre.z}: ${farm.state.planted} planted, ${farm.state.ripe} ripe, ${farm.state.empty} empty${growth === "" ? "" : `, ${growth}`} when I last tended it (${farm.tendedAt}).`;
    }
    case "conversation": return `I talked with ${memory.talk.members.join(", ")}${memory.talk.topic === "" ? "" : ` about ${memory.talk.topic}`}: ${memory.talk.gist} (${memory.talk.endedAt}).`;
    case "relation": return scoring === undefined ? `My relationship record with ${memory.relation.partner}.` : describeRelation(memory.relation, memory.relation.partner, memory.relation.lastDealt, scoring);
    case "shelter": return `I dug in at ${memory.hole.x} ${memory.hole.y} ${memory.hole.z}, ${memory.hole.depth} deep, ${memory.hole.roofed ? "roofed" : "open"} (${memory.hole.at}).`;
    case "activity_time": return `I spent ${memory.time.minutes.toFixed(1)} min ${memory.time.activity}${memory.time.purpose === undefined || memory.time.purpose === memory.time.activity ? "" : ` for ${memory.time.purpose}`} (until ${memory.time.ended}).`;
    case "combat_stance": return `I chose combat stance ${memory.name}.`;
    case "animal_use": return `I used ${memory.item} on ${memory.animal} and got ${memory.gained.map(({ count, item }) => `${count} ${item}`).join(", ")}.`;
    case "herd": return `I bred ${memory.animal} at ${memory.x} ${memory.y} ${memory.z}, ${memory.dimension} (${memory.bredAt}).`;
    case "village": return villageSentence(memory);
    case "home": {
      const { home } = memory;
      return `My home is ${home.name}, door ${home.door.x} ${home.door.y} ${home.door.z} facing ${home.facing} in ${home.dimension}.`;
    }
    case "pen": return memory.pen === null ? "I have no pen any more." : describePen(memory.pen);
    case "pens": return memory.pens.length === 0 ? "I have no pen any more." : memory.pens.map(describePen).join(" ");
    case "help": case "haul": case "village_wall": case "village_built": case "village_unlit": return describeVillageNote(memory);
    case "village_places": return describePlacesNote(memory);
    case "claim": return describeClaimNote(memory);
  }
}

/**
 * One `query_bot_data` statement returning the `context` of this bot's latest memories of each kind (`newestFirst` puts
 * them in order). Its home, the notes of its move, claim and village, the house it left unfinished, and each house kept
 * (its own, and the warehouse it built) are read past newer places, and are the last a cut answer leaves out.
 * `username` is a validated Minecraft username (letters, digits, underscore), so it is safe inside the literal.
 */
export function recallQuery(username: string, limits: RecallLimits): string {
  const { starts, latest, ownHouses } = noteSelects<(typeof KINDS)[number]>(username, PREFIX);
  // A farm is noted at every tend: read enough notes to find the latest of each of the farms kept.
  const kinds = [latest("place", limits.places), ownHouses, latest("own_objective", limits.lately), latest("unfinished_house", 1), latest("farm", limits.farms * 8), latest("activity_time", limits.times), latest("conversation", CONVERSATIONS_RECALLED), latest("relation:", RELATION_NOTES_READ), latest("combat_stance", 1), latest("home", 1), latest("village", 1), latest("village_places", 1), latest("claim", 1), latest("help", 1), latest("haul", 1), latest("pen", 1), latest("pens", 2), ...(limits.animalUses === undefined ? [] : [latest("animal_use", limits.animalUses * 8)]), ...(limits.herds === undefined ? [] : [latest("herd", limits.herds * 8)])];
  // The order is what a cut answer keeps (rows and bytes): the single notes a move, a claim and a village hang on, with the
  // home and the house left unfinished; then its own houses, then the newest (`newestFirst`).
  const singles = (["home", "village", "haul", "claim", "village_places", "unfinished_house"] as const).map(starts).join(" OR ");
  return `SELECT note_id, context FROM (${kinds.join(" UNION ")}) ORDER BY (${singles}) DESC, ${starts("place")} AND ${KEPT_PLACE_SQL} DESC, note_id DESC`;
}

/**
 * Rebuilds the memory from note contexts, newest first; anything that does not parse is skipped. The unfinished house
 * of a template `templates` no longer has (a file removed or renamed) is dropped, and `gone` says so: its protected
 * area stays (release_area frees it).
 */
export function recall(contexts: readonly string[], limits: RecallLimits, templates: ReadonlyMap<string, Template> = TEMPLATES): Recalled {
  const places = new Map<string, KnownPlace>();
  const lately: string[] = [];
  const gone: string[] = [];
  let unfinished: UnfinishedHouse | null | undefined;
  const farms = new Map<string, KnownFarm>();
  const times: ActivityTime[] = [];
  const conversations: Recalled["conversations"][number][] = [];
  const relations = new Map<string, Relation>();
  let skipped = 0;
  let combatStance: string | undefined;
  let home: HomeRecord | undefined, village: VillageNote | undefined, placesNote: PlacesNote | undefined;
  let help: HelpNote | undefined, haul: HaulNote | undefined, claim: ClaimNote | undefined;
  const animalUses = new Map<string, AnimalUse>();
  const herds: KnownHerd[] = [];
  let pens: readonly KnownPen[] | undefined;
  for (const context of contexts) {
    const memory = parseMemory(context);
    if (memory === null) {
      if (context.startsWith(`${PREFIX}: relation:`)) skipped += 1;
      continue;
    }
    if (memory.kind === "relation" && !relations.has(memory.relation.partner.toLowerCase())) relations.set(memory.relation.partner.toLowerCase(), memory.relation);
    if (memory.kind === "pens" && pens === undefined) pens = memory.pens;
    if (memory.kind === "pen" && pens === undefined) pens = memory.pen === null ? [] : [memory.pen];
    if (memory.kind === "combat_stance" && combatStance === undefined) combatStance = memory.name;
    if (memory.kind === "home" && home === undefined) home = memory.home;
    if (memory.kind === "village" && village === undefined) village = villageNoteOf(memory);
    if (memory.kind === "village_places") placesNote ??= memory;
    if (memory.kind === "claim") claim ??= memory;
    if (memory.kind === "help") help ??= memory;
    if (memory.kind === "haul") haul ??= memory;
    if (memory.kind === "place" && !places.has(placeNoteKey(memory.place))) places.set(placeNoteKey(memory.place), memory.place);
    if (memory.kind === "own_objective" && lately.length < limits.lately) lately.push(memory.outcome);
    if (memory.kind === "unfinished_house" && unfinished === undefined) {
      const { house } = memory;
      if (house !== null && templateOfHouse(house, templates) === undefined) {
        gone.push(`your unfinished ${house.kind} is no longer a ${STRUCTURE_WORDS[house.structure ?? "house"].noun} you know how to build; its protected area stays until you release_area it`);
        unfinished = null;
      } else unfinished = house;
    }
    if (memory.kind === "farm") {
      const key = `${memory.farm.centre.x},${memory.farm.centre.y},${memory.farm.centre.z}`;
      if (!farms.has(key) && farms.size < limits.farms) farms.set(key, memory.farm);
    }
    if (memory.kind === "activity_time" && times.length < limits.times) times.push(memory.time);
    if (memory.kind === "herd") {
      const { kind: _kind, ...herd } = memory;
      if (herds.length < (limits.herds ?? 0) && !herds.some((kept) => sameHerdSpot(kept, herd))) herds.push(herd);
    }
    if (memory.kind === "animal_use") {
      const key = `${memory.animal} ${memory.item}`;
      if (!animalUses.has(key) && animalUses.size < (limits.animalUses ?? 0)) animalUses.set(key, { animal: memory.animal, item: memory.item, gained: memory.gained });
    }
    if (memory.kind === "conversation" && conversations.length < CONVERSATIONS_RECALLED) {
      const { members, topic, gist, endedAt } = memory.talk;
      conversations.push({ members, topic, gist, endedAt });
    }
  }
  const recent = [...relations.values()].sort((a, b) => b.lastDealt - a.lastDealt).slice(0, RELATIONS_RECALLED);
  return { conversations, places: keptPlaces([...places.values()].reverse(), limits.places), home: home ?? null, village: village ?? null, villagePlaces: placesNote?.warehouse ?? null, villageWarehouseEnded: warehouseEndsOf(placesNote), villageFree: freeHousesOf(placesNote), villageClaim: claim?.claim ?? null, help: help ?? null, haul: haul ?? null, lately: lately.reverse(), unfinished: unfinished ?? null, gone, farms: [...farms.values()].reverse(), times: times.reverse(), relations: recent, skipped, combatStance: combatStance ?? null, animalUses: [...animalUses.values()].reverse(), herds: herds.reverse(), pens: pens ?? [] };
}

/** The memory a note's context carries; null when it is not one of the brain's or does not parse. */
export function parseMemory(context: string): Memory | null {
  if (!context.startsWith(`${PREFIX}: `)) return null;
  const json = context.slice(context.indexOf("{"));
  try {
    const parsed = memorySchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** What the context of every relation note of this partner starts with. */
export function relationContextPrefix(partner: string): string {
  return `${PREFIX}: relation:${partner} `;
}

/** This bot's relation notes of one partner, newest first, as `note_id` and `context` (a name is letters, digits and underscores). */
export function relationNotesQuery(username: string, partner: string): string {
  const prefix = relationContextPrefix(partner);
  return `SELECT note_id, context FROM main.notes WHERE bot_id = '${username.replaceAll("'", "''")}' ` +
    `AND substr(context, 1, ${prefix.length}) = '${prefix.replaceAll("'", "''")}' ORDER BY note_id DESC`;
}

/** This bot's activity-time notes, newest first, as `note_id` and `context` (for {@link staleActivityNotes}). */
export function activityNotesQuery(username: string): string {
  const prefix = `${PREFIX}: activity_time `;
  return `SELECT note_id, context FROM main.notes WHERE bot_id = '${username.replaceAll("'", "''")}' ` +
    `AND substr(context, 1, ${prefix.length}) = '${prefix}' ORDER BY note_id DESC`;
}

/**
 * The ids of activity-time notes older than the last `minutes` of play (spec 2026-10-04-activity-time-travel-
 * terraforming: the hour rotates), from rows of `note_id` and `context`, newest first. The note that crosses the hour
 * is kept.
 */
export function staleActivityNotes(rows: readonly (readonly unknown[])[], minutes: number): number[] {
  const stale: number[] = [];
  let played = 0;
  for (const [id, context] of rows) {
    const memory = parseMemory(String(context ?? ""));
    if (memory?.kind !== "activity_time" || typeof id !== "number") continue;
    if (played >= minutes) stale.push(id);
    else played += memory.time.minutes;
  }
  return stale;
}
