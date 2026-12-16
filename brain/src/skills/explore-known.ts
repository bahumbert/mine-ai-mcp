// What an explore tells instead of walking on: a kept sighting of the creatures it looks for, told before the walk (spec 2026-12-16-l6-explore-enough D5), and animals in sight that give what the bot lacks, told at a leg's end (D6).
import { describePlaces } from "#src/world/sighting-words.js";
import { animalMobs } from "../animals-nearby.ts";
import { lostToolDetail, type lostTools } from "../gathering/gather-action.ts";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { creatureWhere } from "./explore-report.ts";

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

/** The animal species of these mobs, as an explore of this objective offers them: the game's animal category and not hostile (`animalMobs`). */
const animalSpecies = (mobs: BotSnapshot["mobs"]): string[] => [...new Set(animalMobs(mobs).map((mob) => mob.name))];

/** The animals in sight where an explore starts are offered with no stop: the model just saw them in its prompt. */
export function offerSeenAnimals(context: Pick<SkillContext, "animalsOffered">, mobs: BotSnapshot["mobs"]): void {
  for (const name of animalSpecies(mobs)) context.animalsOffered?.add(name);
}

/**
 * The answer of an explore stopped at a leg's end for animals in sight that give what the bot lacks and were not offered yet in
 * this objective (D6): each with its count, place and uses (nearest first), and that `get_items` hunts it there and the same explore
 * sent again walks on. Their species join `animalsOffered`, so each is offered once per objective. Null (the walk goes on) for
 * a context with no uses or no offered set (an order, a situation), no new animal, none with a use, or a read that fails. The tools
 * the walk lost (`toolsLost`) are told after it, as a report tells them.
 */
export async function animalStop(context: Pick<SkillContext, "animalUses" | "animalsOffered">, snapshot: BotSnapshot, here: Position, toolsLost: ReturnType<typeof lostTools> = []): Promise<SkillResult | null> {
  const { animalUses, animalsOffered } = context;
  if (animalUses === undefined || animalsOffered === undefined) return null;
  const fresh = animalMobs(snapshot.mobs).filter((mob) => !animalsOffered.has(mob.name));
  if (fresh.length === 0) return null;
  const uses = await animalUses({ ...snapshot, mobs: fresh }).catch((): Readonly<Record<string, string>> => ({}));
  const useful = fresh.filter((mob) => (uses[mob.name] ?? "") !== "").sort((a, b) => a.distance - b.distance);
  if (useful.length === 0) return null;
  for (const mob of useful) animalsOffered.add(mob.name);
  const named = useful.map((mob) => `${mob.count} ${mob.name} ${creatureWhere(here, mob)} (${uses[mob.name]})`).join("; ");
  const lost = toolsLost.map((loss) => `; ${lostToolDetail(loss)}`).join("");
  return { status: "done", told: true, detail: `stopped for ${named}: get_items what you want from it hunts it there; this explore sent again walks on${lost}` };
}
