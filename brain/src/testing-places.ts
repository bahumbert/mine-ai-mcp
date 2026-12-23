// The fake runtime's reads of water and seen places, as pure functions of the fake's tables; moved out of testing.ts to keep it within its line budget.
import { chunksAlong, MOSTLY_WATER, sameDimension } from "./bot-data-sql.ts";
import type { Position, SeenBlock, WaterShare } from "./runtime-client.ts";

/** Surface water share of explored chunks, by "chunkX,chunkZ". */
type WaterTable = Readonly<Record<string, number>>;

/** The mean water share of the known chunks along the line from `from` to `to`, or null when none is known. */
export function waterShareAlong(water: WaterTable, from: Position, to: Position): WaterShare | null {
  const known = chunksAlong(from, to).map(([x, z]) => water[`${x},${z}`]).filter((share) => share !== undefined);
  return known.length === 0 ? null : { chunks: known.length, share: known.reduce((sum, share) => sum + share, 0) / known.length };
}

/** The middle of the explored chunk nearest to `from` that is mostly land, or null when none is known. */
export function nearestLandOf(water: WaterTable, from: Position): { readonly x: number; readonly z: number } | null {
  const land = Object.entries(water).filter(([, share]) => share < MOSTLY_WATER)
    .map(([key]) => { const [x, z] = key.split(",").map(Number) as [number, number]; return { x: x * 16 + 8, z: z * 16 + 8 }; })
    .sort((a, b) => Math.hypot(a.x - from.x, a.z - from.z) - Math.hypot(b.x - from.x, b.z - from.z));
  return land[0] ?? null;
}

/** The kept places of a block in `dimension` farther than `beyond` from `from`, at most `limit`, each with the water share of its chunk when known. */
export function seenPlacesBeyond(places: readonly SeenBlock[], water: WaterTable, dimension: string, from: Position, beyond: number, limit: number): readonly SeenBlock[] {
  return places.filter((place) => sameDimension(place.dimension, dimension) && Math.hypot(place.x - from.x, place.z - from.z) > beyond).slice(0, limit)
    .map((place) => {
      const share = water[`${Math.floor(place.x / 16)},${Math.floor(place.z / 16)}`];
      return { ...place, ...(share !== undefined && { waterShare: share }) };
    });
}

/** The place when it is in another dimension or farther than `beyond` from `from`; else null. */
export function seenBeyond(seen: SeenBlock | undefined, dimension: string, from: Position, beyond: number): SeenBlock | null {
  if (seen === undefined) return null;
  return !sameDimension(seen.dimension, dimension) || Math.hypot(seen.x - from.x, seen.z - from.z) > beyond ? seen : null;
}
