// The village places note (collaboration S3, spec D2; kind `village_places`): the warehouse and the free houses this bot
// built, was told, or was passed on by a member. The newest note is the state (recall keeps the last). The builder's own word
// wins over a relayed one at the same door; a warehouse or free house that ends leaves its door to pass the end on. It keeps
// the claims already scored as their builder's gift too (`gifts.ts`), so a restart scores none twice.
import { z } from "zod";
import { materialsSchema, plainRolesSchema, shapesSchema } from "../building/material-schemas.ts";
import type { Facing } from "../building/blueprint.ts";
import { CLASSIC_SIZES, templateOfHouse } from "../building/templates.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import { isVillageWarehouse } from "../../../src/world/protected-regions.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { sameCentre, sameDimension as isInDimension } from "../land/plots.ts";
import type { KnownPlace } from "../mind-places.ts";
import type { ItemCount, Position, ProtectedArea } from "../runtime-client.ts";
import type { UnfinishedHouse } from "../skills.ts";
import type { HouseTold, WarehouseTold } from "./card.ts";
import { facing, position } from "./memory-note.ts";

/** Where a warehouse note came from: this bot built it, the builder told it, or a member passed it on. */
export type WarehouseSource = "built" | "told" | "relayed";

export interface WarehouseNote {
  readonly builder: string;
  readonly door: Position;
  readonly min: Position;
  readonly max: Position;
  readonly facing?: Facing;
  readonly ready?: boolean;
  readonly template?: string;
  readonly stock?: readonly ItemCount[];
  /** When that stock was seen in its chests (wall time). */
  readonly stockAt?: number;
  /** When its builder first reserved its plot (wall time); absent for a row's own note and one kept before it was noted. */
  readonly begun?: number;
  /** The dimension it stands in; a note kept before notes had one has none (its warehouse's row says it). */
  readonly dimension?: string;
  readonly source: WarehouseSource;
}

/** A warehouse or free house that ended: its door and the member that built it, so its end touches no other member's at that door. */
export interface EndedPlace {
  readonly ended: Position;
  readonly builder: string;
  /** For a free house another claimed (S3 D6): who holds it now. */
  readonly claimedBy?: string;
}

/**
 * A warehouse's end, with `begun` the time of its release (of one dropped, when it was begun): it covers every warehouse
 * of its builder begun at the door no later than that, never one begun there since. One saved without it covers any.
 */
export type EndedWarehouse = EndedPlace & { readonly begun?: number };

/**
 * A free house the bot knows: as told, with the dimension it stands in, and whether its builder's own card told it (a
 * member's passed-on end then drops it no more).
 */
export type FreeHouseNote = HouseTold & { readonly dimension?: string; readonly toldByBuilder?: true };

/** The free houses the bot knows, those that ended (kept to be passed on), and the claims it has scored. */
export interface FreeHouses {
  readonly houses: readonly FreeHouseNote[];
  readonly ended: readonly EndedPlace[];
  /** One key per claimed house whose builder it has scored (`gifts.ts`). */
  readonly scored?: readonly string[];
}

export const NO_FREE_HOUSES: FreeHouses = { houses: [], ended: [] };

/** The places note: the warehouse the bot knows, or none; the warehouses that ended; and the free houses. */
export interface PlacesNote {
  readonly warehouse: WarehouseNote | null;
  /** The one end a note kept before they were a list holds; read only ({@link warehouseEndsOf}). */
  readonly ended?: EndedWarehouse;
  readonly warehouseEnded?: readonly EndedWarehouse[];
  readonly free?: readonly FreeHouseNote[];
  readonly freeEnded?: readonly EndedPlace[];
  readonly scored?: readonly string[];
}

const warehouseSchema = z.object({
  builder: z.string().min(1),
  door: position,
  min: position,
  max: position,
  facing: facing.optional(),
  ready: z.boolean().optional(),
  template: z.string().optional(),
  stock: z.array(z.object({ item: z.string().min(1), count: z.number().int().min(0) })).optional(),
  stockAt: z.number().optional(),
  begun: z.number().optional(),
  dimension: z.string().optional(),
  source: z.enum(["built", "told", "relayed"]),
});

const endedSchema = z.object({ ended: position, builder: z.string().min(1) });

const endedWarehouseSchema = endedSchema.extend({ begun: z.number().optional() });

const freeHouseSchema = z.object({
  builder: z.string().min(1),
  door: position,
  facing,
  min: position,
  max: position,
  template: z.string().optional(),
  size: z.enum(CLASSIC_SIZES).optional(),
  style: z.string().optional(),
  materials: materialsSchema,
  shapes: shapesSchema.optional(),
  plainRoles: plainRolesSchema.optional(),
  dimension: z.string().optional(),
  toldByBuilder: z.literal(true).optional(),
});

const endedFreeSchema = endedSchema.extend({ claimedBy: z.string().min(1).optional() });

export const placesNoteSchema = z.object({ kind: z.literal("village_places"), warehouse: warehouseSchema.nullable(), ended: endedSchema.optional(), warehouseEnded: z.array(endedWarehouseSchema).optional(), free: z.array(freeHouseSchema).optional(), freeEnded: z.array(endedFreeSchema).optional(), scored: z.array(z.string().min(1)).optional() });

/**
 * The claim of a free house begun and not finished (S3 D6, kind `claim`): the house as it was told, null once finished. The
 * newest note is the state; a claim cut anywhere after it is offered again from it.
 */
export interface ClaimNote {
  readonly claim: FreeHouseNote | null;
}

export const claimNoteSchema = z.object({ kind: z.literal("claim"), claim: freeHouseSchema.nullable() });

/** The claim note in words for the model. */
export function describeClaimNote({ claim }: ClaimNote): string {
  if (claim === null) return "I have no claim of a house begun.";
  // No template: a player's house whose sign names the bot, of which no builder was told.
  const house = claim.template === undefined ? "the house with its door" : `the free house ${claim.builder} built, its door`;
  return `I am claiming ${house} at ${placeText(claim.door)}.`;
}

/** The free houses of a note as recall reads it; none for no note, or one kept before notes had them. */
export function freeHousesOf(note: PlacesNote | undefined): FreeHouses {
  return { houses: note?.free ?? [], ended: note?.freeEnded ?? [], ...(note?.scored !== undefined && { scored: note.scored }) };
}

/** The note of a warehouse as its card tells it, from `source`, in the card's dimension. */
export function warehouseNoteOf(told: WarehouseTold, source: WarehouseSource, dimension?: string): WarehouseNote {
  return { builder: told.builder, door: told.door, min: told.min, max: told.max, facing: told.facing, ready: told.ready, stock: told.stock, ...(told.stockAt !== undefined && { stockAt: told.stockAt }), ...(told.begun !== undefined && { begun: told.begun }), source, ...(dimension !== undefined && { dimension }), ...(told.template !== undefined && { template: told.template }) };
}

/** The warehouses that ended, of a note as recall reads it; none for no note. */
export function warehouseEndsOf(note: PlacesNote | undefined): readonly EndedWarehouse[] {
  return note?.warehouseEnded ?? (note?.ended === undefined ? [] : [note.ended]);
}

/** Whether `place`, a warehouse of its builder at its door, is one of those that ended. */
export function hasEnded(ends: readonly EndedWarehouse[], place: WarehouseName): boolean {
  return ends.some((ended) => isEndedPlace(place, ended));
}

/** `ends` with `ended` in place of the earlier one of its builder at that door; the same list when one there covers it. */
export function withEnd(ends: readonly EndedWarehouse[], ended: EndedWarehouse): readonly EndedWarehouse[] {
  const place = { door: ended.ended, builder: ended.builder };
  if (hasEnded(ends, { ...place, begun: ended.begun })) return ends;
  return [...ends.filter((kept) => !isSamePlace(place, { door: kept.ended, builder: kept.builder })), ended];
}

/**
 * `ends` without the one at the door of the warehouse at `place`, which stands there: an earlier one's end kept there
 * would hide its row, which says no `begun`. Another builder's at that door stays.
 */
export function withoutEndOf(ends: readonly EndedWarehouse[], place: WarehouseName): readonly EndedWarehouse[] {
  return ends.filter((ended) => !isSamePlace(place, { door: ended.ended, builder: ended.builder }));
}

/**
 * `ends` without those of a warehouse begun before one `known` to stand at that door: a village row says no `begun`, so
 * such an end would release the later one's.
 */
export function withoutOutdatedEnds(ends: readonly EndedWarehouse[], known: readonly WarehouseName[]): readonly EndedWarehouse[] {
  return ends.filter((ended) => !known.some((place) => isSamePlace(place, { door: ended.ended, builder: ended.builder }) && !isEndedPlace(place, ended)));
}

/**
 * The time a new word of this bot's own warehouse is told with (wall time): `now`, or just past the latest `begun` it knows
 * it told where the clock was set back, so its release and what it builds next are not read as earlier than what they follow.
 */
export function ownWordTime(self: string, noted: WarehouseNote | null, ends: readonly EndedWarehouse[], now: number): number {
  const told = [...(noted === null ? [] : [noted]), ...ends].flatMap((word) => (sameOwner(word.builder, self) ? (word.begun ?? []) : []));
  const latest = Math.max(0, ...told);
  return now < latest ? latest + 1 : now;
}

/** The houses among `places` that this bot finished as the village's warehouse. */
function finishedWarehouses(places: readonly KnownPlace[]): NonNullable<KnownPlace["house"]>[] {
  return places.flatMap(({ house }) => (house?.as === "warehouse" ? [house] : []));
}

/** What a bot knows its own warehouse by: the houses it remembers, its land rows and the house it left unfinished. */
export interface OwnBuilds {
  readonly places: readonly KnownPlace[];
  readonly areas: readonly ProtectedArea[];
  readonly building?: { readonly unfinished: UnfinishedHouse | null };
}

/**
 * The note of a warehouse `self` finished whose plot it still holds in `dimension`, with no new one begun on that door:
 * what it knows of a standing one of its own that no card tells it. Null with none. When it was begun is not kept, so it
 * is named from `now`: an end told before covers none of it.
 */
export function ownStandingWarehouse(self: string, { places, areas, building }: OwnBuilds, dimension: string, now: number): WarehouseNote | null {
  const begun = [building?.unfinished, building?.unfinished?.previous].flatMap((house) => (house?.as === "warehouse" ? [house.site.door] : []));
  for (const house of finishedWarehouses(places)) {
    const plot = areas.find((area) => area.plot?.kind === "warehouse" && sameOwner(area.owner, self) && sameCentre(area.plot.centre, house.door) && isInDimension(area, dimension));
    if (plot === undefined || begun.some((door) => sameCentre(door, house.door))) continue;
    // A classic house is remembered by its size and style, not by its template.
    const template = templateOfHouse(house)?.id;
    return { builder: self, door: house.door, min: plot.min, max: plot.max, facing: house.facing, ready: true, begun: now, dimension: house.dimension ?? dimension, source: "built", ...(template !== undefined && { template }) };
  }
  return null;
}

/** The warehouse a card tells of this note; null when the note has no facing (a row's own note tells none). */
export function warehouseTold(note: WarehouseNote): WarehouseTold | null {
  if (note.facing === undefined) return null;
  return { builder: note.builder, door: note.door, facing: note.facing, min: note.min, max: note.max, ready: note.ready ?? false, stock: note.stock ?? [], ...(note.stockAt !== undefined && { stockAt: note.stockAt }), ...(note.begun !== undefined && { begun: note.begun }), ...(note.template !== undefined && { template: note.template }) };
}

/**
 * The warehouse a member holds with no card: its door is the row's centre, its builder the row's owner. Null when the row is
 * no village warehouse.
 */
export function warehouseNoteOfRow(area: ProtectedArea): WarehouseNote | null {
  if (!isVillageWarehouse(area) || area.plot === undefined) return null;
  return { builder: area.owner, door: area.plot.centre, min: area.min, max: area.max, ready: false, source: "relayed", ...(area.dimension !== undefined && { dimension: area.dimension }) };
}

/** What a warehouse is named by: its builder, its door and when it was begun (absent: not known, so any). */
export type WarehouseName = Pick<WarehouseNote, "door" | "builder" | "begun">;

/** Whether two words tell of one builder's door: the warehouse there now, or an earlier one. */
function isSamePlace(a: WarehouseName, b: WarehouseName): boolean {
  return sameCentre(a.door, b.door) && sameOwner(a.builder, b.builder);
}

/** Whether two words tell one warehouse: the same door and builder, and begun at one time where both say when. */
export function isSameWarehouse(a: WarehouseName, b: WarehouseName): boolean {
  return isSamePlace(a, b) && (a.begun === undefined || b.begun === undefined || a.begun === b.begun);
}

/**
 * Whether the word `incoming` is taken over the warehouse noted, `current`: the one rule for two warehouses (a village
 * keeps one), so members that read the same two in either order keep the same one. Another builder's: the ready one; of two
 * ready (two villages that meet) the older; of two unfinished the one begun later, as the village began it once the older
 * was given up; with nothing to tell them apart the one noted stays. The same builder's other door: its own newest word,
 * never a relayed one over its own. At one door, its own word is always taken, and a member's unless it tells of one
 * begun before the one noted.
 */
export function takesPlaceOf(incoming: WarehouseNote, current: WarehouseNote): boolean {
  if (isSamePlace(incoming, current)) return incoming.source !== "relayed" || (incoming.begun ?? Infinity) >= (current.begun ?? 0);
  const overRelayed = incoming.source !== "relayed" || current.source === "relayed";
  if (incoming.dimension !== undefined && current.dimension !== undefined && !sameDimension(incoming.dimension, current.dimension)) return overRelayed;
  const [begun, since] = [incoming.begun ?? 0, current.begun ?? 0];
  if (sameOwner(incoming.builder, current.builder)) return overRelayed && (incoming.source !== "relayed" || begun > since);
  if ((incoming.ready === true) !== (current.ready === true)) return incoming.ready === true;
  return incoming.ready === true ? begun < since : begun > since;
}

/**
 * The warehouse kept after `incoming` is told ({@link takesPlaceOf}); another one, even at the same door, replaces the
 * note whole. Of one warehouse the builder's own word (`built` or `told`) is kept over a relayed one, but its stock is
 * apart: the one seen later is kept, whoever says it, so an older word never undoes it.
 */
export function mergeWarehouse(current: WarehouseNote | null, incoming: WarehouseNote): WarehouseNote {
  if (current === null) return incoming;
  if (!takesPlaceOf(incoming, current)) return current;
  if (!isSameWarehouse(current, incoming)) return incoming;
  const kept = current.source !== "relayed" && incoming.source === "relayed" ? current : incoming;
  const { stock, stockAt } = (incoming.stockAt ?? 0) > (current.stockAt ?? 0) ? incoming : current;
  // A warehouse once ready stays so, whoever said it: the builder gone for good has only an unfinished one dropped. But
  // "ready" counts only when said of the one begun then, and no other's word makes this bot's own ready.
  const other = kept === current ? incoming : current;
  const ready = other.ready === true && other.begun === kept.begun && kept.source !== "built" ? true : kept.ready;
  const begun = kept.begun ?? current.begun ?? incoming.begun;
  if (stock === kept.stock && stockAt === kept.stockAt && ready === kept.ready && begun === kept.begun) return kept;
  return { ...kept, ...(ready !== undefined && { ready }), ...(stock !== undefined && { stock }), ...(stockAt !== undefined && { stockAt }), ...(begun !== undefined && { begun }) };
}

/**
 * Whether `ended` is of this place: the same door and the same builder (another may have built at that door since), and,
 * where both say when, a place begun no later than the warehouse that ended.
 */
export function isEndedPlace(place: WarehouseName, ended: EndedWarehouse): boolean {
  return isSamePlace(place, { door: ended.ended, builder: ended.builder }) && (place.begun === undefined || ended.begun === undefined || place.begun <= ended.begun);
}

/** The note after `ended`: cleared when it is of the warehouse kept, else unchanged. */
export function endWarehouse(current: WarehouseNote | null, ended: EndedWarehouse): WarehouseNote | null {
  return current !== null && isEndedPlace(current, ended) ? null : current;
}

/** `free` with `house` kept in place of the one at its door of its builder, whose end it undoes. */
export function addFreeHouse(free: FreeHouses, house: FreeHouseNote): FreeHouses {
  const houses = free.houses.filter((kept) => !(sameCentre(kept.door, house.door) && sameOwner(kept.builder, house.builder)));
  return { ...free, houses: [...houses, house], ended: free.ended.filter((ended) => !isEndedPlace(house, ended)) };
}

/**
 * `free` without the house `ended` is of, its end kept to be passed on (with who claimed it, once that is known); the same
 * object when it changes nothing.
 */
export function endFreeHouse(free: FreeHouses, ended: EndedPlace): FreeHouses {
  const houses = free.houses.filter((house) => !isEndedPlace(house, ended));
  const isSame = (kept: EndedPlace) => sameCentre(kept.ended, ended.ended) && sameOwner(kept.builder, ended.builder);
  const known = free.ended.find(isSame);
  const learned = known !== undefined && known.claimedBy === undefined && ended.claimedBy !== undefined;
  if (known !== undefined && !learned && houses.length === free.houses.length) return free;
  if (known === undefined) return { ...free, houses, ended: [...free.ended, ended] };
  return { ...free, houses, ended: learned ? free.ended.map((kept) => (isSame(kept) ? ended : kept)) : free.ended };
}

/** What one member's card tells of free houses, and who reads it. */
export interface FreeWord {
  readonly teller: string;
  readonly self: string;
  readonly dimension: string;
  readonly houses: readonly HouseTold[];
  readonly ended: readonly EndedPlace[];
}

/**
 * The free houses kept after a card is told. The bot's own are its own word only. A relayed word neither replaces a house
 * already kept nor brings back one that ended; the builder's own does both. The same object when nothing changes.
 */
export function mergeFree(current: FreeHouses, word: FreeWord): FreeHouses {
  let free = current;
  for (const ended of word.ended) if (!sameOwner(ended.builder, word.self)) free = endFreeHouse(free, ended);
  for (const house of word.houses) {
    if (sameOwner(house.builder, word.self)) continue;
    const kept = free.houses.find((other) => sameCentre(other.door, house.door) && sameOwner(other.builder, house.builder));
    const isBuildersWord = sameOwner(word.teller, house.builder);
    if (!isBuildersWord && (kept !== undefined || free.ended.some((ended) => isEndedPlace(house, ended)))) continue;
    const next: FreeHouseNote = { ...house, dimension: word.dimension, ...(isBuildersWord && { toldByBuilder: true as const }) };
    if (kept !== undefined && JSON.stringify(kept) === JSON.stringify(next)) continue;
    free = addFreeHouse(free, next);
  }
  return free;
}

/** The free houses of `dimension` as a card tells them. */
export function freeTold(free: FreeHouses, dimension: string): HouseTold[] {
  return free.houses.filter((house) => house.dimension === undefined || sameDimension(house.dimension, dimension)).map(({ dimension: _, toldByBuilder: __, ...told }) => told);
}

/** The note in words for the model: whose warehouse it is, where its door is, how the bot came to know it, and the free houses. */
export function describePlacesNote(note: PlacesNote): string {
  const free = (note.free ?? []).map((house) => `${house.builder}'s at ${placeText(house.door)}`);
  const houses = free.length === 0 ? "" : ` I know of ${free.length} free house${free.length === 1 ? "" : "s"}: ${free.join(", ")}.`;
  return `${describeWarehouse(note)}${houses}`;
}

/** The warehouse sentence of {@link describePlacesNote}. */
function describeWarehouse(note: PlacesNote): string {
  const warehouse = note.warehouse;
  const gone = warehouseEndsOf(note).at(-1)?.ended;
  if (warehouse === null) return gone === undefined ? "I know of no village warehouse." : `The village warehouse at ${gone.x} ${gone.y} ${gone.z} is gone.`;
  // A note read from a row alone (no card told it, so no facing) says only what the land shows.
  const how = warehouse.source === "built" ? "I built it" : warehouse.source === "told" ? "its builder told me" : warehouse.facing === undefined ? "the village land shows it" : "a member told me";
  return `The village warehouse of ${warehouse.builder} has its door at ${warehouse.door.x} ${warehouse.door.y} ${warehouse.door.z}; ${how}.`;
}
