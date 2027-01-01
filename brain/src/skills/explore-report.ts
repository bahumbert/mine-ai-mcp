// What an explore says after its walk: where she ended, the water crossed, what she looked for, and the way to what she knows of it.
import { TEMPT_RANGE } from "#src/actions/lead-animals/lead-constants.js";
import { placeText } from "#src/world/place-text.js";
import type { Step } from "../actions.ts";
import { PEN_READ_RANGE } from "../agent/pen-census.ts";
import { animalMobs } from "../animals-nearby.ts";
import { deathTail, describeWay, isWet, notOpen, skyWords, wetPlaceWords } from "../gathering/fetch-farther.ts";
import { lostToolDetail, type lostTools } from "../gathering/gather-action.ts";
import { killsWords, obtainedBy } from "../gathering/how-to-get.ts";
import { describeLastSeen, describeWhereabouts } from "../gathering/hunt-drops.ts";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { NearbyMob } from "../status-snapshot.ts";
import type { ExploreOutcome, SkillContext, SkillResult } from "../skills.ts";
import { type BiomePlace, boatNoteTo, type FreeBlocks, inReach, nearestBiomeAt, nearestFree, openSeaWays, unseenWays, waterFirstWays } from "./explore-ways.ts";

export type ExploreStep = Extract<Step, { skill: "explore" }>;

/** Where a walk ended, why it stopped early (null: it went its whole way), and the block or creature it found. */
export interface Walked {
  readonly here: Position;
  readonly stop: string | null;
  readonly toolsLost: ReturnType<typeof lostTools>;
  readonly found?: FreeBlocks;
  readonly sighted?: { readonly mob: BotSnapshot["mobs"][number]; readonly from: Position };
  /** The chunk of the biome walked for, when the walk stopped within reach of it. */
  readonly biomeIn?: BiomePlace;
}

/** The pen's bring for a living animal in sight with a ready pen, when its kind has food (one `mobWhereabouts` read); "" otherwise. */
async function penBringText(context: SkillContext, mob: NearbyMob): Promise<string> {
  if (animalMobs([mob]).length !== 1 || context.pen?.()?.state !== "ready") return "";
  const eats = (await readWhereabouts(context, new Set([mob.name])))[mob.name]?.eats;
  if (!eats || eats.length === 0) return "";
  return `pen do:"bring" leads a living one into your pen (it within ${TEMPT_RANGE} blocks of you, you within ${PEN_READ_RANGE} of the gate); `;
}

/**
 * What explore says after a creature it found: the way to what it drops. For the `drop` she explored for, `get_items` is
 * offered only when it would take it from this mob (it hunts no hostile or unlikely source, and may craft or smelt it
 * instead); else the `hunt` step is named. With no drop, a hostile mob is named for a hunt step: `get_items` does not
 * hunt it (spec D5). A living animal with a ready pen is first named for the pen's bring (`pen do:"bring"`, R7), when its
 * kind has food (`eats`, the food tag `lead_animals` reads); a failed read names none.
 */
export async function creatureTail(context: SkillContext, mob: NearbyMob, drop: string | undefined): Promise<string> {
  const bring = await penBringText(context, mob);
  if (drop === undefined) {
    return mob.hostile
      ? `hunt ${mob.name} with a hunt step if it drops what you want (get_items does not hunt a hostile mob; a hunt step needs a carried shield)`
      : `${bring}get_items what you want from it hunts it there`;
  }
  const how = await obtainedBy(context.runtime, drop).catch(() => null);
  return how?.way === "hunt" && how.mob === mob.name
    ? `${bring}get_items ${drop} hunts it there`
    : `a hunt step takes ${drop} from it${await oneDropKills(context, mob.name, drop)}: hunt ${mob.name} for ${drop}`;
}

/** The kills one `drop` takes from this mob, in words; "" for a sure drop, and when its chance cannot be read. */
async function oneDropKills(context: SkillContext, mob: string, drop: string): Promise<string> {
  const sources = await context.runtime.mobSources([drop]).catch(() => null);
  const source = sources?.[drop]?.find((candidate) => candidate.mob === mob);
  return source === undefined ? "" : killsWords(1, source.chance);
}

/** The one wording of a biome place an explore names (spec D3): within reach, where to stand and what then; farther, the go_to. */
export function biomePlaceText(biome: string, way: string, place: { readonly x: number; readonly z: number }, within: boolean, note = ""): string {
  const gx = Math.floor(place.x);
  const gz = Math.floor(place.z);
  return within
    ? `${biome} is within reach, ${way}, around ${gx} ${gz}: go_to ${gx} ${gz} stands in it, then do there what you need ${biome} for; exploring for ${biome} again finds the same place`
    : `you have seen ${biome} ${way}, around ${gx} ${gz}: go_to ${gx} ${gz}${note}`;
}

/** The whereabouts of these creatures; empty when the read fails (a failed read is never an answer). */
export async function readWhereabouts(context: SkillContext, mobs: ReadonlySet<string>): Promise<Readonly<Record<string, MobWhereabouts>>> {
  return context.runtime.mobWhereabouts([...mobs]).catch((): Readonly<Record<string, MobWhereabouts>> => ({}));
}

/** Each creature's whereabouts as a refusal or a miss says them, every one named (a villager too), joined by `; `; "" when the read fails. */
export const whereaboutsNote = (read: Readonly<Record<string, MobWhereabouts>>): string =>
  Object.entries(read).map(([mob, source]) => `${mob}: ${describeWhereabouts(source)}`).join("; ");

/** Whether a kept sighting is told for some creature: the miss line names a place to go to (`describeLastSeen` says kept places only while none is loaded). */
const keepsSighting = (read: Readonly<Record<string, MobWhereabouts>>): boolean =>
  Object.values(read).some((source) => describeLastSeen(source) !== "");

/** What an explore looked for, as `ExploreOutcome.target` says it: the creatures sorted and joined with `|`, else the block, else the biome. */
export function exploreTarget(creatures: ReadonlySet<string>, block: string | undefined, biome: string | undefined): string | null {
  return creatures.size > 0 ? [...creatures].sort().join("|") : block ?? biome ?? null;
}

/** Where the nearest loaded creature of a kind is, from `from`: the way and distance when its position is known. */
export function creatureWhere(from: Position, mob: BotSnapshot["mobs"][number]): string {
  return mob.position === undefined
    ? `${Math.round(mob.distance)} blocks away`
    : `${describeWay(from, mob.position)}, around ${Math.floor(mob.position.x)} ${Math.floor(mob.position.z)}`;
}

/** The outcome of an explore that needed no walk because its target was already in sight or within reach: found, whole, and its place named. */
export function reachedOutcome(step: ExploreStep, target: string | null): ExploreOutcome {
  return { target, label: step.for ?? null, found: true, complete: true, known: true };
}

/**
 * A biome's part of an explore report: the chunk the walk stopped at, else the nearest one read from where it ended. It
 * says go_to stands in a chunk within reach, names the nearest one farther off, or says none was seen (spec D6).
 */
async function biomeLine(context: SkillContext, biome: string, here: Position, walkedIn: BiomePlace | undefined): Promise<{ readonly text: string; readonly reached: boolean; readonly known: boolean }> {
  const place = walkedIn ?? await nearestBiomeAt(context, biome, here);
  if (place === null) return { text: `no ${biome} seen on the way`, reached: false, known: false };
  const way = describeWay(here, place);
  if (inReach(place)) return { text: `found ${biome}: ${biomePlaceText(biome, way, place, true)}`, reached: true, known: true };
  return { text: `no ${biome} within reach; ${biomePlaceText(biome, way, place, false, await boatNoteTo(context.runtime, here, place))}`, reached: false, known: true };
}

/** The biomes the runtime has seen, by name; undefined when the read fails (a failed read names no biome as new). */
export const biomesSeenNow = (context: SkillContext): Promise<readonly string[] | undefined> =>
  context.runtime.biomesSeen().catch((): undefined => undefined);

/** How many biomes the report names as new at most (spec D7). */
const NEW_BIOMES_MAX = 5;

/**
 * The clause of the biomes a walk saw for the first time (spec D7): `new here: a, b`, the first five in name order; "" when
 * either read failed or none is new.
 */
export function newBiomesText(before: readonly string[] | undefined, after: readonly string[] | undefined): string {
  if (before === undefined || after === undefined) return "";
  const known = new Set(before);
  const fresh = after.filter((biome) => !known.has(biome)).slice(0, NEW_BIOMES_MAX);
  return fresh.length === 0 ? "" : `new here: ${fresh.join(", ")}`;
}

/** What explore tells after its walk: where she ended, the water crossed, what she looked for, the biomes new here, and the unseen land left. */
export async function exploreReport(context: SkillContext, step: ExploreStep, looked: { readonly start: Position; readonly creatures: ReadonlySet<string>; readonly drop: string | undefined; readonly block: string | undefined; readonly biome: string | undefined; readonly knownBefore: FreeBlocks | undefined; readonly biomesBefore: readonly string[] | undefined }, { here, stop, found, sighted, toolsLost, biomeIn }: Walked): Promise<SkillResult> {
  const { start, creatures, drop, block, biome, knownBefore, biomesBefore } = looked;
  const crossed = await context.runtime.waterAlong(start, here).catch(() => null);
  // A creature missed names where its species lives, read from where the walk ended (spec D7). With that note the miss
  // leads the report, so the prompt's cut keeps the note (spec D10); without one the miss stays after the walk's place.
  const missed = creatures.size > 0 && sighted === undefined;
  const read = missed ? await readWhereabouts(context, creatures) : {};
  const missNote = whereaboutsNote(read);
  const missLine = `no ${[...creatures].join(" or ")} seen on the way`;
  const leads = missed && missNote !== "" ? [missLine, missNote] : [];
  const parts = [
    ...leads,
    `now ${describeWay(start, here)} from where you started, at ${Math.floor(here.x)} ${Math.floor(here.y)} ${Math.floor(here.z)}`,
    ...(crossed === null || crossed.share === 0 ? [] : [`${Math.round(crossed.share * 100)}% of the ground crossed was water`]),
  ];
  if (sighted !== undefined) parts.push(`found ${sighted.mob.name} ${creatureWhere(sighted.from, sighted.mob)}: ${await creatureTail(context, sighted.mob, drop)}`);
  if (missed && leads.length === 0) parts.push(missLine);
  // `known`: the report names a place for the target (ExploreOutcome.known): the creature found or a kept sighting, a block place get_items is offered, a biome place.
  let known = sighted !== undefined || keepsSighting(read);
  if (creatures.size === 0 && block !== undefined) {
    const nearest = found ?? await nearestFree(context, block, here);
    const place = nearest.nearest === undefined ? knownBefore : nearest;
    const hint = place?.nearest === undefined
      ? { text: `no ${block} seen on the way`, offered: false }
      : await blockHintOffering(context, block, here, place);
    parts.push(hint.text);
    known = hint.offered;
  }
  let reached = false;
  if (biome !== undefined) {
    const line = await biomeLine(context, biome, here, biomeIn);
    parts.push(line.text);
    reached = line.reached;
    known = line.known;
  }
  parts.push(...toolsLost.map(lostToolDetail));
  const newHere = newBiomesText(biomesBefore, await biomesSeenNow(context));
  if (newHere !== "") parts.push(newHere);
  parts.push(`unseen land: ${await unseenWays(context, here)}`);
  // The ways that begin on water, named after the unseen land: a walk into the sea is the first thing to avoid (live 2026-12-25).
  const water = await waterFirstWays(context, here);
  if (water.length > 0) parts.push(`water first: ${water.join(", ")}`);
  const noLand = /no land within (\d+) blocks/u.exec(stop ?? "");
  if (noLand !== null) openSeaWays(context.runtime).push({ toward: step.toward, from: { x: start.x, z: start.z }, to: { x: here.x, z: here.z }, blocks: Number(noLand[1]) });
  // Done only when the walk went its whole way or found what it was for within reach: a walk that stopped says why,
  // even when the block is in sight farther off (live 2026-10-07: "done" after 0 blocks, forty times).
  const hit = found !== undefined || sighted !== undefined || reached;
  const explored: ExploreOutcome = { target: exploreTarget(creatures, block, biome), label: step.for ?? null, found: hit, complete: stop === null, known };
  if (stop === null || hit) return { status: "done", detail: `explored ${step.toward}: ${parts.join("; ")}`, explored };
  return { status: "failed", detail: `exploring ${step.toward} stopped (${stop}): ${parts.join("; ")}`, explored };
}

const GOES_AND_GATHERS_IT = "goes there and gathers it";
const FETCHES_IT = "fetches it";
/** What a crop planted from a seed is named as, in place of a get_items trip (get_items never gathers it). */
const PLANTED_CROP = "a planted crop, which get_items never gathers";

/**
 * The place `get_items` goes to for `block` in an explore result ("20 blocks east, around 30 4"), or null: the trip clause
 * `blockHint` writes, the only text that offers a fetch (set 55 F3: a result with no such clause was quoted whole).
 */
export function fetchablePlace(detail: string, block: string): string | null {
  return new RegExp(`(\\d+ blocks [a-z-]+, around -?\\d+ -?\\d+): get_items ${block} (?:${GOES_AND_GATHERS_IT}|${FETCHES_IT})`, "u").exec(detail)?.[1] ?? null;
}

/**
 * A non-open nearest is named as such, with the place in the open when there is one; only an open entry is offered as an
 * automatic fetch.
 */
export async function blockHint(context: SkillContext, block: string, from: Position, known: FreeBlocks, before = false): Promise<string> {
  return (await blockHintOffering(context, block, from, known, before)).text;
}

/** {@link blockHint} with whether its text offers a `get_items` trip to a place in the open (the data `ExploreOutcome.known` reads, never the text). */
export async function blockHintOffering(context: SkillContext, block: string, from: Position, known: FreeBlocks, before = false): Promise<{ readonly text: string; readonly offered: boolean }> {
  const { nearest, open } = known;
  if (nearest === undefined) return { text: `no ${block} seen on the way`, offered: false };
  // A wet nearest is worded as wet, unless it is not open and the place in the open is offered (spec D6).
  const sealed = "sky" in nearest && notOpen(nearest);
  if ("waterShare" in nearest && isWet(nearest) && !(sealed && open !== undefined)) return { text: wetPlaceWords(block, 1, nearest), offered: false };
  // A crop planted from a seed is no place get_items fetches: its open place is named as a planted crop, never offered (plan 2026-12-20-farm-by-home-a2 T2).
  const planted = (await obtainedBy(context.runtime, block).catch(() => null))?.way === "farm";
  const trip = open === undefined ? "" : `${describeWay(from, open)}, around ${open.x} ${open.z}: ${planted ? PLANTED_CROP : `get_items ${block} ${before ? FETCHES_IT : GOES_AND_GATHERS_IT}`}`;
  const offered = open !== undefined && !planted;
  if ("situation" in nearest && nearest.situation !== undefined) {
    const situation = nearest.situation === "under_water" ? "under water" : "roofed over";
    return { text: `the nearest ${block} you know of lies ${situation} at ${placeText(nearest)}${open === undefined ? "" : `; the nearest in the open is ${trip}`}`, offered };
  }
  if ("sky" in nearest && notOpen(nearest)) {
    const tail = deathTail(await context.runtime.status(), nearest);
    const ahead = open !== undefined ? `; the nearest in the open is ${trip}` : planted ? `; ${PLANTED_CROP}` : `; get_items ${block} goes there only after any place in the open`;
    return { text: `the nearest ${block} you know of, around ${nearest.x} ${nearest.z}, was ${skyWords(nearest.sky)}${tail}${ahead}`, offered };
  }
  return { text: before ? `you already know of ${block} ${trip}` : `the nearest ${block} you know of is ${trip}`, offered };
}
