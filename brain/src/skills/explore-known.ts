// A kept sighting of the creatures an explore looks for, told before the walk: the nearest place not told yet in this objective (spec 2026-12-16-l6-explore-enough D5).
import { describePlaces } from "#src/world/sighting-words.js";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import type { SkillResult } from "../skills.ts";

/** The nearest kept place of these creatures not in `told`, with the key that marks it told (`<mob>:<x>:<z>`); null when there is none. A species loaded in the world has no place to go to. */
function nearestUntold(read: Readonly<Record<string, MobWhereabouts>>, told: ReadonlySet<string>) {
  const places = Object.values(read)
    .filter((source) => (source.loaded ?? 0) === 0)
    .flatMap((source) => (source.sightings ?? []).map((place) => ({ mob: source.mob, place, key: `${source.mob}:${place.x}:${place.z}` })));
  return places.filter(({ key }) => !told.has(key)).sort((a, b) => a.place.distance - b.place.distance)[0] ?? null;
}

/**
 * The answer of an explore that tells a kept place instead of walking: where, how long ago and how far, `go_to` there, and
 * that the same explore sent again walks (D5). The place is marked in `told`, so it is told once per objective. Null when the
 * context keeps no told places, no place is kept, or every one was told: the explore walks.
 */
export function toldPlaceAnswer(read: Readonly<Record<string, MobWhereabouts>>, told: Set<string> | undefined): SkillResult | null {
  if (told === undefined) return null;
  const next = nearestUntold(read, told);
  if (next === null) return null;
  told.add(next.key);
  const { mob, place } = next;
  return { status: "done", told: true, detail: `not walked: ${describePlaces(mob, [place], { lead: false })}: go_to ${place.x} ${place.z} first; this explore sent again walks its own way` };
}
