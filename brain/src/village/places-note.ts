// The village places note (collaboration S3, spec D2; kind `village_places`): the warehouse this bot built, was told, or was
// passed on by a member. The newest note is the state (recall keeps the last). The builder's own word wins over a relayed
// one at the same door; a warehouse that ends clears the note, which keeps its door to pass the end on. Only the warehouse
// is kept here (the free houses and the scored ones come with L2 and L3).
import { z } from "zod";
import type { Facing } from "../building/blueprint.ts";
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
  readonly source: WarehouseSource;
}

/** The places note: the warehouse the bot knows, or none; with none, the door of one that ended, to be passed on. */
export interface PlacesNote {
  readonly warehouse: WarehouseNote | null;
  readonly ended?: Position;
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
  source: z.enum(["built", "told", "relayed"]),
});

export const placesNoteSchema = z.object({ kind: z.literal("village_places"), warehouse: warehouseSchema.nullable(), ended: position.optional() });

/** The note of a warehouse as its card tells it, from `source`. */
export function warehouseNoteOf(told: WarehouseTold, source: WarehouseSource): WarehouseNote {
  return { builder: told.builder, door: told.door, min: told.min, max: told.max, facing: told.facing, ready: told.ready, stock: told.stock, source, ...(told.template !== undefined && { template: told.template }) };
}

/** The warehouse a card tells of this note; null when the note has no facing (a row's own note tells none). */
export function warehouseTold(note: WarehouseNote): WarehouseTold | null {
  if (note.facing === undefined) return null;
  return { builder: note.builder, door: note.door, facing: note.facing, min: note.min, max: note.max, ready: note.ready ?? false, stock: note.stock ?? [], ...(note.template !== undefined && { template: note.template }) };
}

/**
 * The warehouse a member holds with no card: its door is the row's centre, its builder the row's owner. Null when the row is
 * no village warehouse.
 */
export function warehouseNoteOfRow(area: ProtectedArea): WarehouseNote | null {
  if (!isVillageWarehouse(area) || area.plot === undefined) return null;
  return { builder: area.owner, door: area.plot.centre, min: area.min, max: area.max, source: "relayed" };
}

/**
 * The warehouse kept after `incoming` is told: a relayed word never replaces the builder's own (`built` or `told`), whatever
 * its door (the note keeps one warehouse); any other word replaces the one kept.
 */
export function mergeWarehouse(current: WarehouseNote | null, incoming: WarehouseNote): WarehouseNote {
  if (current !== null && current.source !== "relayed" && incoming.source === "relayed") return current;
  return incoming;
}

/** The note after the warehouse at `door` has ended: cleared when it is the one kept, else unchanged. */
export function endWarehouse(current: WarehouseNote | null, door: Position): WarehouseNote | null {
  return current !== null && sameCentre(current.door, door) ? null : current;
}

/** The note in words for the model: whose warehouse it is, where its door is, and how the bot came to know it. */
export function describePlacesNote(note: PlacesNote): string {
  const warehouse = note.warehouse;
  if (warehouse === null) return note.ended === undefined ? "I know of no village warehouse." : `The village warehouse at ${note.ended.x} ${note.ended.y} ${note.ended.z} is gone.`;
  // A note read from a row alone (no card told it, so no facing) says only what the land shows.
  const how = warehouse.source === "built" ? "I built it" : warehouse.source === "told" ? "its builder told me" : warehouse.facing === undefined ? "the village land shows it" : "a member told me";
  return `The village warehouse of ${warehouse.builder} has its door at ${warehouse.door.x} ${warehouse.door.y} ${warehouse.door.z}; ${how}.`;
}
