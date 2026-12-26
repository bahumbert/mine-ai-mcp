// The fake runtime's seen-places reads: which places a block is known at, and which names have a place near a spot.
import { bareDimension } from "./land/plots.ts";
import type { Position, SeenBlock } from "./runtime-client.ts";

/** The places the fake knows for a block: its first one (`seen`), then the further ones (`alsoSeen`), in that order. */
export function placesOf(seen: SeenBlock | undefined, alsoSeen: readonly SeenBlock[]): readonly SeenBlock[] {
  return [...(seen === undefined ? [] : [seen]), ...alsoSeen];
}

/** Mirrors `seenMaterialsSql`: the names among `blocks` with a place in `dimension` (bare name compared) within `within` of `from`, sorted. */
export function namesSeenWithin(blocks: readonly string[], placesFor: (block: string) => readonly SeenBlock[], dimension: string, from: Position, within: number): readonly string[] {
  const here = bareDimension(dimension);
  return blocks.filter((block) => placesFor(block).some((place) => bareDimension(place.dimension) === here && Math.hypot(place.x - from.x, place.z - from.z) <= within)).sort();
}
