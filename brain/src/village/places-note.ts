// The village places note (collaboration S3, spec D2; kind `village_places`): the warehouse this bot built, was told, or was
// passed on by a member. The newest note is the state (recall keeps the last). The builder's own word wins over a relayed
// one at the same door; a warehouse that ends clears the note, which keeps its door to pass the end on. Only the warehouse
// is kept here (the free houses and the scored ones come with L2 and L3).
import { z } from "zod";
import type { Facing } from "../building/blueprint.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import { isVillageWarehouse } from "../../../src/world/protected-regions.ts";
import { sameCentre } from "../land/plots.ts";
import type { ItemCount, Position, ProtectedArea } from "../runtime-client.ts";
import type { WarehouseTold } from "./card.ts";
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
  /** The dimension it stands in; a note kept before notes had one has none (its warehouse's row says it). */
  readonly dimension?: string;
  readonly source: WarehouseSource;
}

/** A warehouse that ended: its door and the member that built it, so its end touches no other member's at that door. */
export interface EndedWarehouse {
  readonly ended: Position;
  readonly builder: string;
}

/** The places note: the warehouse the bot knows, or none; with none, the one that ended, to be passed on. */
export interface PlacesNote {
  readonly warehouse: WarehouseNote | null;
  readonly ended?: EndedWarehouse;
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
  dimension: z.string().optional(),
  source: z.enum(["built", "told", "relayed"]),
});

const endedSchema = z.object({ ended: position, builder: z.string().min(1) });

export const placesNoteSchema = z.object({ kind: z.literal("village_places"), warehouse: warehouseSchema.nullable(), ended: endedSchema.optional() });

/** The note of a warehouse as its card tells it, from `source`, in the card's dimension. */
export function warehouseNoteOf(told: WarehouseTold, source: WarehouseSource, dimension?: string): WarehouseNote {
  return { builder: told.builder, door: told.door, min: told.min, max: told.max, facing: told.facing, ready: told.ready, stock: told.stock, ...(told.stockAt !== undefined && { stockAt: told.stockAt }), source,...(dimension !== undefined && { dimension }), ...(told.template !== undefined && { template: told.template }) };
}

/** The warehouse a card tells of this note; null when the note has no facing (a row's own note tells none). */
export function warehouseTold(note: WarehouseNote): WarehouseTold | null {
  if (note.facing === undefined) return null;
  return { builder: note.builder, door: note.door, facing: note.facing, min: note.min, max: note.max, ready: note.ready ?? false, stock: note.stock ?? [], ...(note.stockAt !== undefined && { stockAt: note.stockAt }),...(note.template !== undefined && { template: note.template }) };
}

/**
 * The warehouse a member holds with no card: its door is the row's centre, its builder the row's owner. Null when the row is
 * no village warehouse.
 */
export function warehouseNoteOfRow(area: ProtectedArea): WarehouseNote | null {
  if (!isVillageWarehouse(area) || area.plot === undefined) return null;
  return { builder: area.owner, door: area.plot.centre, min: area.min, max: area.max, ready: false, source: "relayed", ...(area.dimension !== undefined && { dimension: area.dimension }) };
}

/**
 * The warehouse kept after `incoming` is told: a relayed word never replaces the builder's own (`built` or `told`), whatever
 * its door (the note keeps one warehouse); any other word replaces the one kept. The stock of one warehouse is apart: the
 * one seen later is kept, whoever says it, so an older word never undoes it.
 */
export function mergeWarehouse(current: WarehouseNote | null, incoming: WarehouseNote): WarehouseNote {
  const kept = current !== null && current.source !== "relayed" && incoming.source === "relayed" ? current : incoming;
  if (current === null || !sameCentre(current.door, incoming.door) || !sameOwner(current.builder, incoming.builder)) return kept;
  const { stock, stockAt } = (incoming.stockAt ?? 0) > (current.stockAt ?? 0) ? incoming : current;
  if (stock === kept.stock && stockAt === kept.stockAt) return kept;
  return { ...kept, ...(stock !== undefined && { stock }), ...(stockAt !== undefined && { stockAt }) };
}

/** Whether `ended` is of this warehouse: the same door and the same builder (another may have built at that door since). */
export function isEndedWarehouse(warehouse: { readonly door: Position; readonly builder: string }, ended: EndedWarehouse): boolean {
  return sameCentre(warehouse.door, ended.ended) && sameOwner(warehouse.builder, ended.builder);
}

/** The note after `ended`: cleared when it is of the warehouse kept, else unchanged. */
export function endWarehouse(current: WarehouseNote | null, ended: EndedWarehouse): WarehouseNote | null {
  return current !== null && isEndedWarehouse(current, ended) ? null : current;
}

/** The note in words for the model: whose warehouse it is, where its door is, and how the bot came to know it. */
export function describePlacesNote(note: PlacesNote): string {
  const warehouse = note.warehouse;
  if (warehouse === null) return note.ended === undefined ? "I know of no village warehouse." : `The village warehouse at ${note.ended.ended.x} ${note.ended.ended.y} ${note.ended.ended.z} is gone.`;
  // A note read from a row alone (no card told it, so no facing) says only what the land shows.
  const how = warehouse.source === "built" ? "I built it" : warehouse.source === "told" ? "its builder told me" : warehouse.facing === undefined ? "the village land shows it" : "a member told me";
  return `The village warehouse of ${warehouse.builder} has its door at ${warehouse.door.x} ${warehouse.door.y} ${warehouse.door.z}; ${how}.`;
}
