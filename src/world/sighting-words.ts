/** A kept place where mobs went out of sight: its wire shape and its one wording, for the runtime and the brain (zod only). */
import { z } from "zod";

/** A kept place as readers see it: where, how far from the bot now, how old, how many were in the herd. */
export type SightingPlace = { readonly x: number; readonly y: number; readonly z: number; readonly distance: number; readonly minutesAgo: number; readonly count: number };
/** The wire shape of a kept place (the tool answers carry it); its fields are those of `SightingPlace`. */
export const sightingPlaceSchema = z.strictObject({ x: z.number(), y: z.number(), z: z.number(), distance: z.number(), minutesAgo: z.number(), count: z.number().int().nonnegative() });

/** The one wording of a kept place (owner 2026-12-07): "a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you". */
function describePlace(species: string, place: SightingPlace): string {
  const article = /^[aeiou]/u.test(species) ? "an" : "a";
  const who = place.count === 1 ? `${article} ${species}` : `${place.count} ${species}`;
  return `${who} went out of sight ${place.minutesAgo} ${place.minutesAgo === 1 ? "minute" : "minutes"} ago at ${place.x} ${place.z}, ${place.distance} blocks from you`;
}

/** Every kept place of `species`, newest first, in the one wording; "" when there is none. */
export function describePlaces(species: string, places: readonly SightingPlace[]): string {
  return places.map((place) => describePlace(species, place)).join("; ");
}
