// The brain's wording of kept sighting places: the runtime's own sentence (src/world/mob-sightings.ts describePlaces), word for word.
import { z } from "zod";

/** A kept place as the runtime sends it (`view_block_drops` sightings, `view_status` situation.sightings). */
export type SightingPlace = { readonly x: number; readonly y: number; readonly z: number; readonly distance: number; readonly minutesAgo: number; readonly count: number };

/** The wire shape of a kept place. */
export const sightingPlaceSchema = z.object({ x: z.number(), y: z.number(), z: z.number(), distance: z.number(), minutesAgo: z.number(), count: z.number() });

/** One clause per place, newest first, joined by "; " (owner 2026-12-07); "" when there is none. */
export function describeSightings(mob: string, places: readonly SightingPlace[]): string {
  return places.map((place) => describePlace(mob, place)).join("; ");
}

/** "a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you"; a count above 1 names the count. */
function describePlace(mob: string, place: SightingPlace): string {
  const article = /^[aeiou]/u.test(mob) ? "an" : "a";
  const who = place.count === 1 ? `${article} ${mob}` : `${place.count} ${mob}`;
  return `${who} went out of sight ${place.minutesAgo} ${place.minutesAgo === 1 ? "minute" : "minutes"} ago at ${place.x} ${place.z}, ${place.distance} blocks from you`;
}
