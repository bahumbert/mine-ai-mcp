// Hunts one source per item and tells the model where the alternatives can be met and fought.
import { describePlaces, exploredLead, type SightingPlace } from "#src/world/sighting-words.js";
import { listBiomes } from "#src/world/spawn-biome-words.js";
import { freeAnimals, waterClause } from "../animals-nearby.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { KnownHerd } from "../memory.ts";
import { minutesAgo } from "../minutes-ago.ts";
import { type BotSnapshot, errorCode, type MobSource } from "../runtime-client.ts";
import { act } from "./gather-action.ts";
import type { MobWhereabouts } from "./mob-source.ts";
import type { FailedGather, GatherContext, GatherResult } from "./gather-materials.ts";
import type { SkillContext } from "../skills.ts";
import { penWords } from "../skills/pen-note.ts";
import { type FoodSource, foodSources } from "./food-source.ts";
import { huntSources, type Knowledge } from "./how-to-get.ts";

/**
 * Hunts each item from its mob (`collect_mob_drop`: it finds, fights and picks up), one after the other. A source refusal does not end
 * the round: the other items are hunted, and the answer names what was got and every refused item (`refused`, plan 2026-12-21-meat-asks Task 1).
 */
export async function huntAll(context: GatherContext, hunts: ReadonlyMap<string, { readonly mob: string; readonly count: number }>, purpose: string, knowledge: Knowledge): Promise<GatherResult> {
  const done: Hunted[] = [];
  const refusals: { readonly item: string; readonly failure: FailedGather }[] = [];
  // A mob that refused its source in this call is not hunted again for the next item: the same game fact (`isMobRefusal`).
  const refusedMobs = new Map<string, FailedGather>();
  // No hostile mob spawns on a peaceful server (run 12: rotten_flesh and bone hunts ended in HUNT_TARGET_NOT_LOADED): refuse before walking.
  const hostile = [...hunts].find(([item]) => knowledge.mob.get(item)?.hostile === true);
  if (hostile !== undefined && (await context.runtime.status()).difficulty === "peaceful") {
    return { status: "failed", detail: `no ${hostile[1].mob} spawns on this peaceful server: ${hostile[0]} cannot be hunted here` };
  }
  for (const [item, { mob, count }] of hunts) {
    if (context.signal.aborted) return { status: "stopped" };
    const sameMobRefusal = refusedMobs.get(mob);
    if (sameMobRefusal !== undefined) {
      refusals.push({ item, failure: sameMobRefusal });
      continue;
    }
    const previous = knowledge.huntFailed.get(item);
    if (previous !== undefined) {
      if (previous.status !== "failed") return previous;
      refusals.push({ item, failure: previous });
      continue;
    }
    const failure = await huntOnce(context, item, mob, count, purpose);
    if (failure !== null) {
      if (failure.status !== "failed" || !isHuntSourceFailure(failure.detail)) return failure;
      knowledge.huntFailed.set(item, failure);
      if (isMobRefusal(failure.detail)) refusedMobs.set(mob, failure);
      refusals.push({ item, failure });
      continue;
    }
    const source = (await huntSources(context.runtime, item)).find((source) => source.mob === mob);
    if (source !== undefined) knowledge.mob.set(item, source);
    done.push({ count, item, mob });
    // A hunt that succeeded answers with its stop when it was the last one; a stop before the last hunt is stopped (plan 2026-12-20-goal-met-reads-done Task 6b).
    if (context.signal.aborted) return done.length === hunts.size ? { status: "done", detail: gotAnswer(done) } : { status: "stopped" };
  }
  return refusals.length === 0 ? { status: "done", detail: gotAnswer(done) } : refusedAnswer(done, refusals);
}

/** One item hunted in a round: its count, item and the mob it was hunted from. */
interface Hunted {
  readonly count: number;
  readonly item: string;
  readonly mob: string;
}

/** The done answer of a round: `got <n> <item> from <mob>` for each hunt, in order (read by the farm metrics: its words stay). */
function gotAnswer(done: readonly Hunted[]): string {
  return done.map(({ count, item, mob }) => `got ${count} ${item} from ${mob}`).join(", ");
}

/**
 * The answer of a round with source refusals: `refused` names the items in order, and the detail leads with what was hunted (the prompt
 * cuts a failure's detail to a few hundred characters), then each distinct refusal in order. One refusal and nothing got is that
 * refusal alone, unchanged (a single-item answer keeps its old object: `refused` is only for a round that hunted several).
 */
function refusedAnswer(done: readonly Hunted[], refusals: readonly { readonly item: string; readonly failure: FailedGather }[]): FailedGather {
  const first = refusals[0]!.failure;
  if (refusals.length === 1 && done.length === 0) return first;
  const refused = refusals.map(({ item }) => item);
  const got = done.length === 0 ? "" : `${done.map(({ count, item, mob }) => `hunted ${count} ${item} from ${mob}`).join(", ")}; `;
  const details = [...new Set(refusals.map(({ failure }) => failure.detail))];
  return { ...first, refused, detail: `${got}${details.join("; ")}` };
}

/** Hunts only the chosen mob, preserving unrelated failures without another world read. */
async function huntOnce(context: GatherContext, item: string, mob: string, count: number, purpose: string): Promise<GatherResult | null> {
  context.progress?.(`hunting ${mob} for ${count} ${item}, for ${purpose}`);
  const failure = await act(context, "collect_mob_drop", { mob_name: mob, drop_name: item, count }, `Hunt ${mob} for ${count} ${item}, for ${purpose}.`);
  return failure?.status === "failed" ? await assessHuntFailure(context, item, mob, failure) : failure;
}

/** Source refusals can be answered by the model choosing another mob or exploring. */
export function isHuntSourceFailure(detail: string): boolean {
  const code = errorCode(detail);
  return code === "HUNT_TARGET_NOT_LOADED" || code === "HUNT_NO_SHIELD" || code === "HUNT_OUTMATCHED"
    || code === "HUNT_DROP_NOT_GIVEN" || code === "HUNT_APPROACH_STOPPED";
}

/** A source refusal that is a fact of the mob, so it stands for the mob's other items too: every one but `HUNT_DROP_NOT_GIVEN`, which is about the one drop its kills did not give (plan 2026-12-21-level6-c-review-fixes Task 9). */
function isMobRefusal(detail: string): boolean {
  return isHuntSourceFailure(detail) && errorCode(detail) !== "HUNT_DROP_NOT_GIVEN";
}

/**
 * Re-reads alternatives after a source refusal (flagged `sourceFailure`: the next source may do), allowing cancellation during the read.
 * A refused hunt for a food also names the other food animals near, in place of the spawn biome lists (spec 2026-12-16-l6-food-first D4);
 * the food loop (`foodNearText: false`) reads the sources itself for its next source and asks for none here.
 */
export async function assessHuntFailure(context: Pick<GatherContext, "runtime" | "signal" | "foodNearText"> & Pick<SkillContext, "pen" | "herds">, item: string, mob: string, refusal: Extract<GatherResult, { status: "failed" }>): Promise<GatherResult> {
  if (!isHuntSourceFailure(refusal.detail)) return refusal;
  const failure = { ...refusal, sourceFailure: true as const };
  const assessment = await context.runtime.mobSources([item]).catch(() => null);
  const hunted = assessment?.[item]?.find((source) => source.mob === mob);
  const keptPlace = hunted === undefined ? "" : describeNearestKept(hunted);
  const near = context.foodNearText === false || context.signal.aborted ? null : await otherFoodNear(context.runtime, context.signal, item, mob, keptPlace !== "");
  // The herd's read comes before the abort check below, so a cancel during it stops the step.
  const herd = context.signal.aborted ? null : await herdLead(context, mob);
  const holds = context.signal.aborted ? null : await penHolds(context, mob);
  if (context.signal.aborted) return { status: "stopped" };
  if (assessment === null) {
    const leads = [herd, holds, near].filter((lead): lead is string => lead !== null);
    return leads.length === 0 ? failure : { ...failure, detail: `${failure.detail} (${leads.join("; ")})` };
  }
  const sources = assessment[item] ?? [];
  const spawns = hunted === undefined || keptPlace !== "" ? "" : describeHuntedPlaces(hunted, near === null);
  const places = keptPlace !== "" ? keptPlace : spawns === "" ? "" : `${mob}: ${spawns}`;
  const leads = [herd, holds, places, near].filter((lead): lead is string => lead !== null && lead !== "");
  const nearClause = leads.map((lead) => `${lead}; `).join("");
  const others = describeSources(sources, mob, near === null);
  return { ...failure, detail: `${failure.detail} (${nearClause}hunted ${mob} for ${item}; ${others === "" ? "no other mob drops it" : `other sources: ${others}`})` };
}

/**
 * `you bred cow at 12 -16, 20 blocks away, 14 min ago` when the bot kept a herd of the hunted mob in its dimension: the nearest one,
 * its spot, the distance from the bot and the age of the breed (plan 2026-12-14-animal-breeding-a2 Task 11b). A fact only, no advice.
 * Null with no herd of that mob (no status read then), another dimension, or a status that cannot be read or has no position.
 */
async function herdLead(context: Pick<GatherContext, "runtime"> & Pick<SkillContext, "herds">, mob: string): Promise<string | null> {
  const herds = (context.herds?.() ?? []).filter((herd) => herd.animal === mob);
  if (herds.length === 0) return null;
  const snapshot = await context.runtime.status().catch(() => null);
  const from = snapshot?.position;
  if (snapshot === null || from === null || from === undefined) return null;
  const away = (herd: KnownHerd): number => Math.hypot(herd.x - from.x, herd.z - from.z);
  const nearest = herds.filter((herd) => sameDimension(snapshot.dimension, herd.dimension)).sort((a, b) => away(a) - away(b))[0];
  return nearest === undefined ? null : `you bred ${mob} at ${nearest.x} ${nearest.z}, ${Math.round(away(nearest))} blocks away, ${minutesAgo(nearest.bredAt)}`;
}

/**
 * `your cow pen holds 3 grown cow` (`your pen` for a pen of any kind) when the hunted mob is a kind of the own pen's last census with adults in it and the pen is in the
 * bot's dimension: a fact only, no advice (plan 2026-12-14-animal-farm-herd e6, review 2026-12-14). Null with no pen, no census, no
 * such kind, only young, another dimension, or a status that cannot be read.
 */
async function penHolds(context: Pick<GatherContext, "runtime"> & Pick<SkillContext, "pen">, mob: string): Promise<string | null> {
  const pen = context.pen?.() ?? null;
  const grown = pen?.census?.animals.find((kind) => kind.name === mob)?.adults ?? 0;
  if (pen === null || grown <= 0) return null;
  const snapshot = await context.runtime.status().catch(() => null);
  return snapshot !== null && sameDimension(snapshot.dimension, pen.dimension) ? `${penWords(pen)} holds ${grown} grown ${mob}` : null;
}

/** How many other food animals a refused hunt names. */
const FOOD_NEAR_NAMED = 2;

/** A loaded food animal's clause: its count, its distance, its item and how many of its group are in water. */
function loadedFoodClause(source: FoodSource, snapshot: BotSnapshot): string {
  const distance = Math.round(source.distance);
  const group = snapshot.mobs.find(({ name }) => name === source.mob);
  const free = group === undefined ? null : freeAnimals(group);
  const parentheses = [source.item, free === null ? "" : waterClause(free)].filter((part) => part !== "").join("; ");
  return `${free === null ? "" : `${free.count} `}${source.mob} ${distance} blocks away (${parentheses})`;
}

/** The place nearest the bot among these (the first of equal distance); null with none. */
function nearest<T extends { readonly distance: number }>(places: readonly T[]): T | null {
  return [...places].sort((a, b) => a.distance - b.distance)[0] ?? null;
}

/** The nearest kept place of a species in the snapshot (the one `foodSources` names for it); null with none. */
function nearestKeptOf(snapshot: BotSnapshot, species: string): SightingPlace | null {
  return nearest(snapshot.sightings?.find((entry) => entry.species === species)?.places ?? []);
}

/**
 * The hunted mob's nearest kept place while none is loaded, in the one wording: no `<mob>: ` prefix, no explored lead, no biome list.
 * "" with none (a loaded one, or no kept place). Plan 2026-12-26-l7-find-words Task 4.
 */
function describeNearestKept(source: MobSource): string {
  const place = (source.loaded ?? 0) > 0 ? null : nearest(source.sightings ?? []);
  return place === null ? "" : describePlaces(source.mob, [place]);
}

/** The hunted mob's spawn places while none is loaded and it has no kept place (`describeNearestKept` names that): its spawn biomes or dimensions when listed (the nearest explored biome first), else nothing. Without the biome list, only what is more than "none loaded". */
function describeHuntedPlaces(source: MobSource, spawnsListed: boolean): string {
  if ((source.loaded ?? 0) > 0) return "";
  const hasBiomes = (source.biomes?.length ?? 0) > 0;
  const spawnsKnown = hasBiomes || (source.elsewhere?.length ?? 0) > 0;
  if (!spawnsKnown) return "";
  const places = describeWhereabouts(source, spawnsListed);
  // Without the biome list, a lead is all there is to say: none of it leaves nothing worth the words.
  return spawnsListed || !hasBiomes || source.explored != null ? places : "";
}

/**
 * `other food animals: 9 pig 19 blocks away (porkchop)` for a hunt of a food (on the game's foods list, or smelting into one): the nearest
 * food animals loaded or seen lately, other than the hunted mob. A seen one is its kept place (`describePlaces`, then its item); the
 * lead of the places comes only on the first kept place of the answer (`keptBefore`: one already stood before it). Null when the item
 * is no food, none is near, or a read fails.
 */
async function otherFoodNear(runtime: GatherContext["runtime"], signal: AbortSignal, item: string, mob: string, keptBefore: boolean): Promise<string | null> {
  try {
    const foods = await runtime.foods();
    if (signal.aborted) return null;
    const names = foods.map(({ name }) => name);
    const smelting = names.includes(item) ? null : await runtime.smeltingRecipes(names);
    if (smelting !== null && !Object.values(smelting.recipes).some((made) => made.some((recipe) => recipe.inputs.includes(item)))) return null;
    const snapshot = await runtime.status();
    const sources = (await foodSources(runtime, snapshot, signal)).filter((source): source is FoodSource & { readonly mob: string } => (source.kind === "animal" || source.kind === "sighting") && source.mob !== null && source.mob !== mob).slice(0, FOOD_NEAR_NAMED);
    if (sources.length === 0) return null;
    let kept = keptBefore;
    const clauses = sources.flatMap((source) => {
      if (source.kind === "animal") return [loadedFoodClause(source, snapshot)];
      const place = nearestKeptOf(snapshot, source.mob);
      if (place === null) return [];
      const lead = !kept;
      kept = true;
      return [`${describePlaces(source.mob, [place], { lead })} (${source.item})`];
    });
    return clauses.length === 0 ? null : `other food animals: ${clauses.join("; ")}`;
  } catch {
    return null;
  }
}

/** Each alternative in the runtime's order, with its current whereabouts and species margin. */
export function describeSources(sources: readonly MobSource[], except: string, spawnsListed = true): string {
  return sources.filter((source) => source.mob !== except).map((source) => `${source.mob}: ${describeWhereabouts(source, spawnsListed)}${describeFight(source)}${source.hostile ? ", hostile" : ""}`).join("; ");
}

/** Where the bot can meet this source, distinguishing absent spawn data from absent spawners. The nearest explored biome leads. `spawnsListed` false leaves the list of spawn biomes out. */
export function describeWhereabouts(source: MobWhereabouts, spawnsListed = true): string {
  if ((source.loaded ?? 0) > 0) return `${source.loaded} loaded`;
  const sighting = describeLastSeen(source);
  const prefix = sighting === "" ? "" : `${sighting}, `;
  if (source.biomes !== undefined && source.biomes.length > 0) {
    const explored = source.explored;
    const lead = explored == null ? "" : exploredLead(explored);
    if (!spawnsListed) return `${lead}${prefix}none loaded`;
    return `${lead}${prefix}none loaded, spawns in ${listBiomes(source.biomes)}${explored == null ? ", none explored" : ""}`;
  }
  if (source.elsewhere !== undefined && source.elsewhere.length > 0) return `${prefix}none loaded, spawns only in ${source.elsewhere.join(", ")}`;
  return `${prefix}${source.spawnData === true ? "none loaded, no biome spawner lists it: it may spawn only in structures" : "none loaded, no spawn data for this version"}`;
}

/** The kept places are useful only while this species is absent from the loaded world; worded as the runtime words them. */
export function describeLastSeen(source: MobWhereabouts): string {
  return (source.loaded ?? 0) > 0 ? "" : describePlaces(source.mob, source.sightings ?? []);
}

/** Species estimates are advisory; a live target is still judged by the runtime gate. */
function describeFight(source: MobSource): string {
  if (source.fight === undefined) return source.hostile ? ", melee margin not priced" : "";
  const { margin, fightMargin } = source.fight;
  return margin === null ? ", margin unknown" : `, margin ${margin.toFixed(2)} (fight_margin ${fightMargin})`;
}
