// What an explore tells instead of walking on: a kept sighting of the creatures it looks for, told before the walk (spec 2026-12-16-l6-explore-enough D5), and animals in sight that give what the bot lacks, told at a leg's end (D6).
import { describePlaces, surfaceFirst, type SightingPlace } from "#src/world/sighting-words.js";
import { animalMobs, freeAnimals } from "../animals-nearby.ts";
import { lostToolDetail, type lostTools } from "../gathering/gather-action.ts";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import type { BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { creatureWhere } from "./explore-report.ts";
import { boatNoteTo } from "./explore-ways.ts";

/** The kept places of the species not loaded in the world, each with its mob: surface places first, then the nearest (`surfaceFirst`). A species loaded in the world has no place to go to. */
function keptPlaces(read: Readonly<Record<string, MobWhereabouts>>): { mob: string; place: SightingPlace }[] {
  return Object.values(read)
    .filter((source) => (source.loaded ?? 0) === 0)
    .flatMap((source) => (source.sightings ?? []).map((place) => ({ mob: source.mob, place })))
    .sort((a, b) => surfaceFirst(a.place, b.place));
}

/**
 * The answer of an explore that tells the kept places of the creatures it looks for instead of walking (spec D5, D2): one
 * place in its own wording, `go_to` there, and that the same explore sent again walks; several, `go_to` the first and every
 * place after `known places:`, each with the boat note its way needs (`boatNoteTo`) right after it. All the creatures are
 * marked in `told`, so the same explore sent again walks, and a herd seen later does not refuse it again. Null when the
 * context keeps no told set, every creature is told already, or no place is kept: the explore walks.
 */
export async function toldPlaceAnswer(runtime: BotRuntime, from: Position, read: Readonly<Record<string, MobWhereabouts>>, told: Set<string> | undefined, creatures: ReadonlySet<string>): Promise<SkillResult | null> {
  if (told === undefined || [...creatures].every((name) => told.has(name))) return null;
  const places = keptPlaces(read);
  if (places.length === 0) return null;
  for (const name of creatures) told.add(name);
  const named = await Promise.all(places.map(async ({ mob, place }) => ({ mob, place, boat: await boatNoteTo(runtime, from, place) })));
  const [first] = named;
  if (first === undefined) return null;
  if (named.length === 1) {
    const { mob, place, boat } = first;
    return { status: "done", told: true, detail: `not walked: ${describePlaces(mob, [place], { lead: false })}: go_to ${place.x} ${place.z}${boat} first; this explore sent again walks its own way` };
  }
  const known = named.map(({ mob, place, boat }) => `${describePlaces(mob, [place], { lead: false })}${boat}`).join("; ");
  return { status: "done", told: true, detail: `not walked: go_to ${first.place.x} ${first.place.z} first, or this explore sent again walks its own way; known places: ${known}` };
}

/** The animal species of these mobs, as an explore of this objective offers them: the game's animal category and not hostile (`animalMobs`). */
const animalSpecies = (mobs: BotSnapshot["mobs"]): string[] => [...new Set(animalMobs(mobs).map((mob) => mob.name))];

/** The key a species' pen offer is kept under in `animalsOffered` (its uses keep the bare species name). */
const penKey = (name: string): string => `pen:${name}`;

/** The animals in sight where an explore starts are offered with no stop: the model just saw them in its prompt, uses and pen alike. */
export function offerSeenAnimals(context: Pick<SkillContext, "animalsOffered">, mobs: BotSnapshot["mobs"]): void {
  for (const name of animalSpecies(mobs)) {
    context.animalsOffered?.add(name);
    context.animalsOffered?.add(penKey(name));
  }
}

const noAnswer = (): Readonly<Record<string, string>> => ({});

/**
 * The answer of an explore stopped at a leg's end for animals in sight that give what the bot lacks, or that its home's pen
 * would take (plan 2026-12-20-ranching-sooner Task 5), and were not offered yet in this objective (D6): each with its count, place
 * and what it gives and the pen clause (nearest first). `get_items` hunts it there is told when a species has a use, the pen's bill
 * when a pen clause is named and a kind in sight has no pen (`penBill`, its `forAnimal` names that kind), and the same explore sent again walks on. A species with a use is
 * offered under its name, a species with a pen clause under `pen:<species>`, so each is offered once per objective and kind. Null (the
 * walk goes on) for a context with no uses or no offered set (an order, a situation), no new animal, none with a use or a pen clause,
 * or a read that fails. The tools the walk lost (`toolsLost`) are told after it, as a report tells them. Only animals outside
 * protected areas are in it (`freeAnimals`): their count and the nearest one's place; a species with none free is left out.
 */
export async function animalStop(context: Pick<SkillContext, "animalUses" | "animalPen" | "penBill" | "animalsOffered">, snapshot: BotSnapshot, here: Position, toolsLost: ReturnType<typeof lostTools> = []): Promise<SkillResult | null> {
  const { animalUses, animalPen, penBill, animalsOffered } = context;
  if (animalUses === undefined || animalsOffered === undefined) return null;
  const mobs = animalMobs(snapshot.mobs).flatMap((mob) => freeAnimals(mob) ?? []);
  const fresh = mobs.filter((mob) => !animalsOffered.has(mob.name));
  if (fresh.length === 0) return null;
  const penFresh = fresh.filter((mob) => !animalsOffered.has(penKey(mob.name)));
  const uses = await animalUses({ ...snapshot, mobs: fresh }).catch(noAnswer);
  const pens = animalPen === undefined || penFresh.length === 0 ? {} : await animalPen({ ...snapshot, mobs: penFresh }).catch(noAnswer);
  const useful = mobs.flatMap((mob) => {
    const use = uses[mob.name] ?? "";
    const pen = pens[mob.name] ?? "";
    return use === "" && pen === "" ? [] : [{ mob, use, pen }];
  }).sort((a, b) => a.mob.distance - b.mob.distance);
  if (useful.length === 0) return null;
  for (const { mob, use, pen } of useful) {
    if (use !== "") animalsOffered.add(mob.name);
    if (pen !== "") animalsOffered.add(penKey(mob.name));
  }
  const named = useful.map(({ mob, use, pen }) => `${mob.count} ${mob.name} ${creatureWhere(here, mob)} (${[use, pen].filter((part) => part !== "").join("; ")})`).join("; ");
  const hunt = useful.some(({ use }) => use !== "") ? ": get_items what you want from it hunts it there" : "";
  // `penBill` is null when every kind in sight has a pen (`penBillFor`); a bill with `forAnimal` names the kind that has none. A kind
  // with a pen made for it has its own pen clause (`penClause`, in its line) instead, so the bill is asked only when one names a pen.
  const bill = penBill !== undefined && useful.some(({ pen }) => pen !== "") ? await penBill(snapshot).catch(() => null) : null;
  const pensBill = bill === null ? "" : `: a pen${bill.forAnimal === undefined ? "" : ` for ${bill.forAnimal}`} by your home takes ${bill.fences} fences and ${bill.gates} fence gates, you carry ${bill.carriedFences} and ${bill.carriedGates}`;
  const lost = toolsLost.map((loss) => `; ${lostToolDetail(loss)}`).join("");
  return { status: "done", told: true, detail: `stopped for ${named}${hunt}${pensBill}; this explore sent again walks on${lost}` };
}
