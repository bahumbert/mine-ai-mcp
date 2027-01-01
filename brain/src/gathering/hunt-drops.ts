// Hunts one source per item and tells the model where the alternatives can be met and fought.
import { describePlaces, exploredLead } from "#src/world/sighting-words.js";
import { listBiomes } from "#src/world/spawn-biome-words.js";
import { freeAnimals, waterClause } from "../animals-nearby.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { KnownHerd } from "../memory.ts";
import { minutesAgo } from "../minutes-ago.ts";
import { errorCode, type MobSource } from "../runtime-client.ts";
import { act, keptWalk, stalledRequest } from "./gather-action.ts";
import { huntFarther, isNotLoaded, knowledgeScope, type HuntAttempt, type HuntFarther, type HuntScope, type HuntWalkContext } from "./hunt-walk.ts";
import type { MobWhereabouts } from "./mob-source.ts";
import type { FailedGather, GatherContext, GatherResult } from "./gather-materials.ts";
import type { SkillContext } from "../skills.ts";
import { penWords } from "../skills/pen-note.ts";
import { foodSources } from "./food-source.ts";
import { huntSources, type Knowledge } from "./how-to-get.ts";

/**
 * Hunts each item from its mob (`collect_mob_drop`: it finds, fights and picks up), one after the other. A source refusal does not end
 * the round: the other items are hunted, and the answer names what was got and every refused item (`refused`, plan 2026-12-21-meat-asks Task 1).
 */
export async function huntAll(context: GatherContext, hunts: ReadonlyMap<string, { readonly mob: string; readonly count: number }>, purpose: string, knowledge: Knowledge, walks: (item: string) => boolean = () => false): Promise<GatherResult> {
  const done: Hunted[] = [];
  const refusals: Refused[] = [];
  // A mob that refused its source in this call is not hunted again for the next item: the same game fact (`isMobRefusal`).
  const refusedMobs = new Map<string, FailedGather>();
  // A refusal a walk may answer (`walks`, and no food loop's `foodNearText: false`) waits for the second pass; the same mob's later items wait with it.
  const held: Held[] = [];
  const heldMobs = new Set<string>();
  const assessedByMob = new Map<string, Assessed>();
  const holdable = (item: string): boolean => context.foodNearText !== false && walks(item);
  // No hostile mob spawns on a peaceful server (run 12: rotten_flesh and bone hunts ended in HUNT_TARGET_NOT_LOADED): refuse before walking.
  const hostile = [...hunts].find(([item]) => knowledge.mob.get(item)?.hostile === true);
  if (hostile !== undefined && (await context.runtime.status()).difficulty === "peaceful") {
    return { status: "failed", detail: `no ${hostile[1].mob} spawns on this peaceful server: ${hostile[0]} cannot be hunted here` };
  }
  let index = 0;
  for (const [item, { mob, count }] of hunts) {
    const at = index++;
    if (context.signal.aborted) return { status: "stopped" };
    const sameMobRefusal = refusedMobs.get(mob);
    if (sameMobRefusal !== undefined) {
      if (heldMobs.has(mob) && holdable(item)) {
        held.push({ index: at, item, mob, count, refusal: sameMobRefusal });
        continue;
      }
      // A held mob's refusal is still the raw one here (it waits for the second pass): this item is answered with the assessed text.
      const failure = heldMobs.has(mob) ? await assessHuntFailure(context, item, mob, sameMobRefusal) : sameMobRefusal;
      if (failure.status !== "failed") return failure;
      if (heldMobs.has(mob)) assessedByMob.set(mob, { code: errorCode(sameMobRefusal.detail), failure });
      refusals.push({ index: at, item, failure });
      continue;
    }
    const previous = knowledge.huntFailed.get(item);
    if (previous !== undefined) {
      if (previous.status !== "failed") return previous;
      refusals.push({ index: at, item, failure: previous });
      continue;
    }
    const attempt = await huntAttempt(context, item, mob, count, purpose);
    const raw = attempt.result;
    if (raw === null) {
      await recordSource(context, knowledge, item, mob);
      done.push({ index: at, count, item, mob });
      // A hunt that succeeded answers with its stop when it was the last one; a stop before the last hunt is stopped (plan 2026-12-20-goal-met-reads-done Task 6b).
      if (context.signal.aborted) return done.length === hunts.size ? { status: "done", detail: gotAnswer(inOrder(done)) } : { status: "stopped" };
      continue;
    }
    if (raw.status === "failed" && !attempt.part && isNotLoaded(raw) && holdable(item)) {
      held.push({ index: at, item, mob, count, refusal: raw });
      refusedMobs.set(mob, raw);
      heldMobs.add(mob);
      continue;
    }
    const failure = raw.status === "failed" ? await assessHuntFailure(context, item, mob, raw) : raw;
    if (failure.status !== "failed" || !isHuntSourceFailure(failure.detail)) return failure;
    knowledge.huntFailed.set(item, failure);
    if (isMobRefusal(failure)) refusedMobs.set(mob, failure);
    refusals.push({ index: at, item, failure });
  }
  const ended = await walkHeld(context, { held, total: hunts.size, purpose, knowledge, done, refusals, assessedByMob });
  if (ended !== null) return ended;
  return refusals.length === 0 ? { status: "done", detail: gotAnswer(inOrder(done)) } : refusedAnswer(inOrder(done), inOrder(refusals));
}

/**
 * The second pass of a round: each held hunt walks to where its animal was last seen (`huntFarther`), in the items' order. Fills `done` and
 * `refusals` in place; returns the answer that ends the round (a stop, or a failure that is not a source refusal), else null.
 */
async function walkHeld(context: GatherContext, round: { readonly held: readonly Held[]; readonly total: number; readonly purpose: string; readonly knowledge: Knowledge; readonly done: Hunted[]; readonly refusals: Refused[]; readonly assessedByMob: Map<string, Assessed> }): Promise<GatherResult | null> {
  const { held, total, purpose, knowledge, done, refusals, assessedByMob } = round;
  const scope = knowledgeScope(knowledge);
  let moved = false;
  for (const entry of held) {
    const farther = await huntHeld(context, entry, moved, purpose, scope);
    if (farther.moved) moved = true;
    if (farther.result === null) {
      await recordSource(context, knowledge, entry.item, entry.mob);
      done.push({ index: entry.index, count: entry.count, item: entry.item, mob: entry.mob });
      if (context.signal.aborted) return done.length === total ? { status: "done", detail: gotAnswer(inOrder(done)) } : { status: "stopped" };
      continue;
    }
    if (context.signal.aborted) return { status: "stopped" };
    const raw = farther.result;
    if (raw.status !== "failed" || !isHuntSourceFailure(raw.detail)) return raw;
    // A refusal that moved the bot nowhere is the mob's own answer: the mob's other items reuse its assessed text (and its walk), as one answer does.
    const code = errorCode(raw.detail);
    const known = farther.moved ? undefined : assessedByMob.get(entry.mob);
    let failure = known?.code === code ? known?.failure : undefined;
    if (failure === undefined) {
      const assessed = await assessHuntFailure(context, entry.item, entry.mob, raw);
      if (assessed.status !== "failed") return assessed;
      failure = { ...assessed, detail: `${farther.walked}${assessed.detail}` };
      assessedByMob.set(entry.mob, { code, failure });
    }
    knowledge.huntFailed.set(entry.item, failure);
    refusals.push({ index: entry.index, item: entry.item, failure });
  }
  return null;
}

/** A mob's assessed refusal, and the code of the raw one it was assessed from. */
interface Assessed {
  readonly code: string | null;
  readonly failure: FailedGather;
}

/** The items of a round in their order, by `index`. */
function inOrder<T extends { readonly index: number }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => a.index - b.index);
}

/** A refusal a walk may answer, held to the second pass: its item's place in the round, its mob, count and refusal. */
interface Held {
  readonly index: number;
  readonly item: string;
  readonly mob: string;
  readonly count: number;
  readonly refusal: FailedGather;
}

/** A refused item of a round, in the items' order. */
interface Refused {
  readonly index: number;
  readonly item: string;
  readonly failure: FailedGather;
}

/** One item hunted in a round: its place, count, item and the mob it was hunted from. */
interface Hunted {
  readonly index: number;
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

/** Sends one `collect_mob_drop` for the chosen mob: its raw result (null: the drop was got) and whether some of the drop was got (`part`). */
async function huntAttempt(context: GatherContext, item: string, mob: string, count: number, purpose: string): Promise<HuntAttempt> {
  context.progress?.(`hunting ${mob} for ${count} ${item}, for ${purpose}`);
  let part = false;
  const result = await act(context, "collect_mob_drop", { mob_name: mob, drop_name: item, count }, `Hunt ${mob} for ${count} ${item}, for ${purpose}.`, undefined, (outcome) => {
    part = outcome.status === "partial";
  });
  return { result, part };
}

/** Records the mob the item was got from, so the next read of its sources knows it (`knowledge.mob`). */
async function recordSource(context: GatherContext, knowledge: Knowledge, item: string, mob: string): Promise<void> {
  const source = (await huntSources(context.runtime, item)).find((source) => source.mob === mob);
  if (source !== undefined) knowledge.mob.set(item, source);
}

/**
 * The second pass of one held hunt: it walks to the places its animal was last seen at (`keptWalk` to each). The first hunt sent is from
 * the refused place, unless an earlier walk of this round moved the bot: then from where it stands.
 */
function huntHeld(context: GatherContext, entry: Held, moved: boolean, purpose: string, scope: HuntScope): Promise<HuntFarther> {
  const walk: HuntWalkContext = {
    runtime: context.runtime,
    signal: context.signal,
    progress: context.progress,
    heading: context.heading,
    walk: (place, rationale) => keptWalk(context, { x: place.x, z: place.z, near_y: Math.floor(place.y), range: 12 }, rationale),
  };
  return huntFarther(walk, { mob: entry.mob, drop: entry.item, purpose, scope, refusal: entry.refusal, resend: moved }, () => huntAttempt(context, entry.item, entry.mob, entry.count, purpose));
}

/** Source refusals can be answered by the model choosing another mob or exploring; a stalled hunt (`stalledRequest`) is about the fights around it. */
export function isHuntSourceFailure(detail: string): boolean {
  if (stalledRequest(detail)) return false;
  const code = errorCode(detail);
  return code === "HUNT_TARGET_NOT_LOADED" || code === "HUNT_NO_SHIELD" || code === "HUNT_OUTMATCHED"
    || code === "HUNT_DROP_NOT_GIVEN" || code === "HUNT_APPROACH_STOPPED";
}

/** A source refusal that is a fact of the mob, so it stands for the mob's other items too: every one but `HUNT_DROP_NOT_GIVEN`, which is about the one drop its kills did not give (plan 2026-12-21-level6-c-review-fixes Task 9). */
function isMobRefusal(failure: FailedGather): boolean {
  return failure.sourceFailure === true && errorCode(failure.detail) !== "HUNT_DROP_NOT_GIVEN";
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
  const near = context.foodNearText === false || context.signal.aborted ? null : await otherFoodNear(context.runtime, context.signal, item, mob);
  // The herd's read comes before the abort check below, so a cancel during it stops the step.
  const herd = context.signal.aborted ? null : await herdLead(context, mob);
  const holds = context.signal.aborted ? null : await penHolds(context, mob);
  if (context.signal.aborted) return { status: "stopped" };
  const leads = [herd, holds, near].filter((lead) => lead !== null);
  const nearClause = leads.map((lead) => `${lead}; `).join("");
  if (assessment === null) return leads.length === 0 ? failure : { ...failure, detail: `${failure.detail} (${leads.join("; ")})` };
  const sources = assessment[item] ?? [];
  const hunted = sources.find((source) => source.mob === mob);
  const places = hunted === undefined ? "" : describeHuntedPlaces(hunted, near === null);
  const others = describeSources(sources, mob, near === null);
  return { ...failure, detail: `${failure.detail} (${nearClause}${places === "" ? "" : `${mob}: ${places}; `}hunted ${mob} for ${item}; ${others === "" ? "no other mob drops it" : `other sources: ${others}`})` };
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

/**
 * `other food near: 9 pig 19 blocks away (porkchop)` for a hunt of a food (on the game's foods list, or smelting into one): the nearest
 * food animals loaded or seen lately, other than the hunted mob. Null when the item is no food, none is near, or a read fails.
 */
async function otherFoodNear(runtime: GatherContext["runtime"], signal: AbortSignal, item: string, mob: string): Promise<string | null> {
  try {
    const foods = await runtime.foods();
    if (signal.aborted) return null;
    const names = foods.map(({ name }) => name);
    const smelting = names.includes(item) ? null : await runtime.smeltingRecipes(names);
    if (smelting !== null && !Object.values(smelting.recipes).some((made) => made.some((recipe) => recipe.inputs.includes(item)))) return null;
    const snapshot = await runtime.status();
    const sources = (await foodSources(runtime, null, snapshot, signal)).filter((source) => (source.kind === "animal" || source.kind === "sighting") && source.mob !== mob).slice(0, FOOD_NEAR_NAMED);
    if (sources.length === 0) return null;
    return `other food near: ${sources.map((source) => {
      const distance = Math.round(source.distance);
      if (source.kind !== "animal") return `${source.mob} seen ${distance} blocks away (${source.item})`;
      const group = snapshot.mobs.find(({ name }) => name === source.mob);
      const free = group === undefined ? null : freeAnimals(group);
      const parentheses = [source.item, free === null ? "" : waterClause(free)].filter((part) => part !== "").join("; ");
      return `${free === null ? "" : `${free.count} `}${source.mob} ${distance} blocks away (${parentheses})`;
    }).join("; ")}`;
  } catch {
    return null;
  }
}

/** The hunted mob's places while none is loaded: its spawn biomes or dimensions when listed (the nearest explored biome first, then the kept sightings), else its kept sightings alone. Without the biome list, only what is more than "none loaded". */
function describeHuntedPlaces(source: MobSource, spawnsListed: boolean): string {
  if ((source.loaded ?? 0) > 0) return "";
  const spawnsKnown = (source.biomes?.length ?? 0) > 0 || (source.elsewhere?.length ?? 0) > 0;
  if (!spawnsKnown) return describeLastSeen(source);
  const places = describeWhereabouts(source, spawnsListed);
  const hasBiomes = (source.biomes?.length ?? 0) > 0;
  // Without the biome list, a lead or a kept place is all there is to say: none of them leaves nothing worth the words.
  return spawnsListed || !hasBiomes || source.explored != null || describeLastSeen(source) !== "" ? places : "";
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
