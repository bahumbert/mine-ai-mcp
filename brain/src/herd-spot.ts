// The herd of one breed spot (plan 2026-12-14-animal-breeding T11): the herd note's shape, and when two herds are one spot.
// memory.ts keeps the note's kind and re-exports both names, so its importers keep their imports.
import { sameDimension } from "./bot-data-sql.ts";

/**
 * Where the bot bred a kind of farm animal and how many stood near then (plan 2026-12-14-animal-breeding T11): a note per
 * breed, one kept per spot ({@link sameHerdSpot}). `bredAt` is the wall-clock ISO time of the breed.
 */
export interface KnownHerd {
  readonly animal: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly dimension: string;
  readonly bredAt: string;
  readonly adultsNear: number;
  readonly youngNear: number;
}

/** Two breeds of one animal in one dimension within this many blocks are one spot (the value of `HERD_RADIUS` in `src/world/sighting-words.ts`). */
const HERD_SPOT_BLOCKS = 16;

/** Whether two herds are one spot: the same animal, the same dimension (`minecraft:overworld` = `overworld`), within {@link HERD_SPOT_BLOCKS}. */
export function sameHerdSpot(a: KnownHerd, b: KnownHerd): boolean {
  return a.animal === b.animal && sameDimension(a.dimension, b.dimension) && Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) <= HERD_SPOT_BLOCKS;
}
