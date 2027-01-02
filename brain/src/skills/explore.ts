// Walking one compass way to see new land and find a block, a creature, a creature's drop or a biome (explore), in legs, with its refusals and report.
import minecraftData from "minecraft-data";
import { COMPASS_HEADINGS } from "../actions.ts";
import { freeAnimals } from "../animals-nearby.ts";
import { MOSTLY_WATER, sameDimension } from "../bot-data-sql.ts";
import { describeWay, isWet, knownPlaces, notOpen } from "../gathering/fetch-farther.ts";
import { FETCH_RANGE } from "../gathering/limits.ts";
import { lostTools } from "../gathering/gather-action.ts";
import { dropSourcesNote, obtainedBy } from "../gathering/how-to-get.ts";
import { describeWhereabouts } from "../gathering/hunt-drops.ts";
import type { MobSource, NameFacts } from "../gathering/mob-source.ts";
import { carriesFamily } from "../inventory-room.ts";
import { NEWEST_REGISTRY_VERSION as ENTITY_REGISTRY_VERSION } from "../newest-registry.ts";
import type { ActOutcome } from "../body.ts";
import type { BotSnapshot, NearbyMob, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { isNoPath, walkKeepInput, walkRelaxing, type WalkKeep } from "../walk-keep.ts";
import { afloatWords, houseReserve, leftOpenWords, openedClauses } from "../walks.ts";
import { biomePlaceText, biomesSeenNow, blockHint, creatureTail, creatureWhere, exploreReport, exploreTarget, type ExploreStep, readWhereabouts, reachedOutcome, type Walked, whereaboutsNote } from "./explore-report.ts";
import { animalStop, offerSeenAnimals, toldPlaceAnswer } from "./explore-known.ts";
import { EXPLORE_REACH, OPEN_SEA_NEAR, SHORE_LEG, type BiomePlace, boatNote, boatNoteTo, type FreeBlocks, inReach, landAhead, nearestBiomeAt, nearestFree, onWater, openSeaWays, overWater, unseenWayList, unseenWays } from "./explore-ways.ts";

export { biomePlaceText, fetchablePlace } from "./explore-report.ts";

/**
 * One leg of an exploring walk: within loaded ground, so `navigate` sees the surface (and the water) it goes to; a
 * leg of 32 blocks made the walk a stream of 2-chunk hops she could see past (owner, live 2026-10-07).
 */
const EXPLORE_LEG = 96;
/**
 * How far around her she sees, in blocks: chunks within it are already in her map from where she stands (the server's
 * view distance, 10 chunks, less a margin), so the walk to new land stops this short of it.
 */
const SIGHT = 128;
/** The longest walk one explore step makes. */
const EXPLORE_MAX_WALK = 384;
/** minecraft-data's entity types of the creatures that live in the world (the types `view_status` lists as mobs); read only without name facts, which say it themselves. */
const CREATURE_TYPES: ReadonlySet<string> = new Set(["animal", "passive", "water_creature", "ambient", "hostile", "mob"]);
/** What a refusal of a word says explore can look for. */
const LOOKS_FOR = "explore looks for a block, a creature, what a creature drops, or a biome by its Minecraft name";

/** A refusal led by the creatures' whereabouts: the note leads, so the prompt's cut keeps it (spec D10). */
function leadingNote(result: SkillResult, note: string): SkillResult {
  return note === "" || result.status !== "failed" ? result : { status: "failed", detail: `${note}; ${result.detail}` };
}

/** Whether `name` is a creature of the game (sheep, pig, zombie), by the newest entity registry: creature names stay the same across versions (new ones are only added). */
export function isCreature(name: string): boolean {
  const entities = (minecraftData(ENTITY_REGISTRY_VERSION) as unknown as { readonly entitiesByName?: Readonly<Record<string, { readonly type?: string } | undefined>> } | undefined)?.entitiesByName;
  const type = entities?.[name]?.type;
  return type !== undefined && CREATURE_TYPES.has(type);
}

/**
 * Walks one compass way, `chunks` x 16 blocks from where she stands, in legs of {@link EXPLORE_LEG} blocks (`navigate`
 * to the ground there, which moves a target on water to the nearest shore or refuses it), then says where she ended,
 * what water she crossed and, asked `for` a block, where the nearest one is; it stops early once that block is within
 * fetching range (spec 2026-10-03 explore-skill), or once a creature it is for (named, or dropping the item named) is loaded. It does not set off over ground she knows to be mostly water.
 * Live 2026-10-04: the runtime's `explore_frontier` walked to the edge of all she had ever explored that way first,
 * 400 blocks north over water for "3 chunks".
 */
export async function explore(context: SkillContext, step: ExploreStep, why: string): Promise<SkillResult> {
  const looking = await exploreRefusal(context, step);
  if ("status" in looking) return looking;
  const setOut = await context.runtime.status();
  const result = await exploreFrom(context, step, why, looking, setOut);
  // The creature sought is in sight only inside protected areas: whatever the explore then says, the prompt says why it is not hunted (analysis 2026-12-22, run 5: "already in sight" for a penned sheep in 15 of 15 such answers).
  const onlyProtected = protectedOnly(new Set(looking.creatures), setOut.mobs);
  if (onlyProtected === undefined || result.status === "stopped") return result;
  return { ...result, detail: `${result.detail}; the ${onlyProtected} in sight where you started are inside protected areas` };
}

/** The wanted creature loaded outside protected areas nearest the bot, as the explore words it; undefined when none is. */
function nearestWanted(creatures: ReadonlySet<string>, mobs: readonly NearbyMob[]): NearbyMob | undefined {
  return mobs.filter((mob) => creatures.has(mob.name)).flatMap((mob) => freeAnimals(mob) ?? []).sort((a, b) => a.distance - b.distance)[0];
}

/** The first wanted creature loaded, when every loaded one of the wanted kinds lies inside protected areas (the explore names it); else nothing. */
function protectedOnly(creatures: ReadonlySet<string>, mobs: readonly NearbyMob[]): string | undefined {
  const wanted = mobs.filter((mob) => creatures.has(mob.name));
  return wanted.length === 0 || wanted.some((mob) => freeAnimals(mob) !== null) ? undefined : wanted[0]!.name;
}

/** The explore after the loaded mobs are read: the walk, its refusals and its report, as the explore of the sought creatures says them. */
async function exploreFrom(context: SkillContext, step: ExploreStep, why: string, looking: Sought, setOut: BotSnapshot): Promise<SkillResult> {
  const { block, drop, biome } = looking;
  const creatures = new Set(looking.creatures);
  const [start, houseKeep] = [setOut.position, (await houseReserve(context)).keep]; // every leg keeps an unfinished house's blocks
  offerSeenAnimals(context, setOut.mobs);
  // A creature already loaded outside protected areas needs no walk: it is hunted where it stands.
  const loaded = nearestWanted(creatures, setOut.mobs);
  if (loaded !== undefined) {
    return { status: "done", detail: `${loaded.name} already in sight, ${creatureWhere(start, loaded)}: ${await creatureTail(context, loaded, drop)}`, explored: reachedOutcome(step, exploreTarget(creatures, block, biome)) };
  }
  // The creatures' whereabouts are read once: kept sightings of creatures not told yet are answered without a walk (spec D5, D2), else the read leads a refusal.
  const whereabouts = creatures.size === 0 ? {} : await readWhereabouts(context, creatures);
  const told = await toldPlaceAnswer(context.runtime, start, whereabouts, context.toldPlaces, creatures);
  if (told !== null) return told;
  // A biome within reach needs no walk; a farther one is named in a refusal made before any leg (spec D6).
  const biomeAhead = biome === undefined ? null : await nearestBiomeAt(context, biome, start);
  if (biome !== undefined && biomeAhead !== null && inReach(biomeAhead)) return { status: "done", detail: biomePlaceText(biome, describeWay(start, biomeAhead), biomeAhead, true), explored: reachedOutcome(step, biome) };
  const biomeNote = biome === undefined || biomeAhead === null ? "" : `; ${biomePlaceText(biome, describeWay(start, biomeAhead), biomeAhead, false, await boatNoteTo(context.runtime, start, biomeAhead))}`;
  // A creature's whereabouts lead a refusal made before any leg, and a miss's report (spec D7, D10).
  const creatureNote = whereaboutsNote(whereabouts);
  // A block she already knows of is named in the result, with get_items to fetch it (live 2026-10-07: Ayla explored
  // "for spruce_log" some forty times while she knew of spruce 169 blocks away). The walk still goes: stopping it there
  // made both bots ask for the same explore again and again, each one walking nowhere (live 2026-10-07, free time).
  const knownBefore = block === undefined
    ? undefined
    : await knownBlocks(context, block, start);
  // A refused walk names what she already knows of it (live 2026-10-07: Ayla tried explore for oak_log six ways in a
  // row, all seen or water, while she knew of oak 45 blocks off).
  const blockNote = knownBefore?.nearest === undefined || block === undefined
    ? ""
    : `; ${await blockHint(context, block, start, knownBefore, true)}`;
  const knownNote = biome === undefined ? blockNote : biomeNote;
  // With a boat, water ahead is no reason to stop: the leg goes on to the far side and `navigate` crosses by boat (live
  // 2026-10-04: Vex made a boat to explore south-east, then was refused "water as far as you have seen" again).
  const boat = carriesFamily(setOut.inventory, "boat");
  const radians = (COMPASS_HEADINGS[step.toward] * Math.PI) / 180;
  const [dx, dz] = [Math.sin(radians), -Math.cos(radians)];
  const way: ExploreWay = { start, dx, dz, knownNote };
  const refused = await refusedWay(context, step, way);
  if ("status" in refused) return leadingNote(refused, creatureNote);
  const known = Math.max(0, refused.unseen - SIGHT);
  const total = Math.min(EXPLORE_MAX_WALK, known + step.chunks * 16);
  context.progress?.(`exploring ${step.toward}${step.for === undefined ? "" : ` for ${step.for}`}`);
  // The biomes seen before the walk, so the report names the ones it saw for the first time (spec D7).
  const biomesBefore = await biomesSeenNow(context);
  const walked = await walkLegs(context, step, why, { ...way, total, boat, creatures, block, biome, houseKeep });
  if ("status" in walked) return leadingNote(walked, creatureNote);
  return withOpened(await exploreReport(context, step, { start, creatures, drop, block, biome, knownBefore, biomesBefore }, walked), walked.opened, walked.leftOpen, walked.afloat);
}

/** What an explore looks for: any of `creatures` (the mobs of `drop` when it is set), a block or a biome; all empty: nothing, it just explores. */
interface Sought {
  readonly creatures: readonly string[];
  readonly block: string | undefined;
  readonly biome: string | undefined;
  readonly drop: string | undefined;
}

const SOUGHT_NOTHING: Sought = { creatures: [], block: undefined, biome: undefined, drop: undefined };

const refuse = (detail: string): SkillResult => ({ status: "failed", detail });

/**
 * What explore looks for by the word `for`, as the server's registries know it, or the refusal when walking the surface
 * finds nothing of it. A word of several kinds is taken as a block, then a creature, a biome, an item (arrow and the
 * boats are entities too: they are the item), then another entity.
 */
async function exploreRefusal(context: SkillContext, step: ExploreStep): Promise<SkillResult | Sought> {
  const word = step.for;
  if (word === undefined) return SOUGHT_NOTHING;
  const facts = (await context.runtime.nameFacts([word]).catch(() => null))?.[word];
  if (facts === undefined) return soughtWithoutNameFacts(context, word);
  if (facts.block) return soughtBlock(context, word);
  if (facts.creature) return { ...SOUGHT_NOTHING, creatures: [word] };
  if (facts.mob && !facts.item) return refuse(`${word} is a game entity explore does not look for: ${LOOKS_FOR}`);
  if (facts.biome) return soughtBiome(context, facts);
  if (facts.item) return soughtDrop(context, word);
  // Live: "village", "grass", "berry_bush" (run 53); no structure can be detected, so that is said for every such word.
  const closest = facts.closest.length === 0 ? "" : ` (closest: ${facts.closest.join(", ")})`;
  return refuse(`${word} is not a Minecraft name${closest}: ${LOOKS_FOR}; it cannot detect structures such as villages or temples; leave "for" out to just explore, and the new land you reach shows what is there`);
}

/** A block to walk for, unless it is dug for or crafted rather than found. */
async function soughtBlock(context: SkillContext, block: string): Promise<SkillResult | Sought> {
  // Ores lie underground nearly everywhere and the map leaves the common ones out: walking the surface finds none
  // (live 2026-10-07: Vex explored for iron_ore with 256 of it loaded around him, only short of a stone pickaxe).
  if (/_ore$/u.test(block)) {
    const drops: Readonly<Record<string, readonly string[]>> = await context.runtime.blockDrops([block]).catch(() => ({}));
    const drop = drops[block]?.[0] ?? block;
    return refuse(`${block} lies underground nearly everywhere, and walking the surface does not find it: get_items ${drop} digs for it near where you are (making the pickaxe it needs)`);
  }
  // What is crafted is not found (live 2026-10-07: Ayla explored for a crafting_table, four ways in a row). A smelted
  // block may also lie about (stone: live, Vex explored for it and was wrongly told it is only smelted).
  const made = (await obtainedBy(context.runtime, block).catch(() => null))?.way;
  if (made === "craft") return refuse(`${block} is crafted, not found: get_items ${block} makes it`);
  return { ...SOUGHT_NOTHING, block };
}

/** A biome to walk for, when it is of the dimension she is in and above ground. */
async function soughtBiome(context: SkillContext, { name, biomeDimension, biomeCategory }: NameFacts): Promise<SkillResult | Sought> {
  const here = (await context.runtime.status().catch(() => null))?.dimension;
  // No dimension means the version data does not know the biome, not that it lies in another one.
  if (biomeDimension !== null && here !== undefined && !sameDimension(biomeDimension, here)) {
    return refuse(`${name} is a biome of ${biomeDimension.replace(/^minecraft:/u, "")}: explore walks only the dimension you are in`);
  }
  if (biomeCategory === "underground") return refuse(`${name} lies underground, and walking the surface does not find it: ${LOOKS_FOR}`);
  return { ...SOUGHT_NOTHING, biome: name };
}

/** An item is walked for when mobs that spawn in this dimension drop it: all of them, the first one met wins. */
async function soughtDrop(context: SkillContext, item: string): Promise<SkillResult | Sought> {
  const sources = await context.runtime.mobSources([item]).catch(() => null);
  // Unread sources are not "no sources": the refusal that claims nothing about where the item comes from.
  if (sources === null) return soughtWithoutNameFacts(context, item);
  const listed = sources[item] ?? [];
  const mobs = listed.filter((source) => source.spawnsInDimension !== false).map((source) => source.mob);
  if (mobs.length > 0) return { ...SOUGHT_NOTHING, creatures: mobs, drop: item };
  // Blocks that drop it are named first, as they always were: a mob of another dimension is no reason to leave them out.
  const from = await dropSourcesNote(context.runtime, item);
  const elsewhere = listed.filter((source) => source.spawnsInDimension === false);
  if (from === null && elsewhere.length > 0) return refuse(otherDimensionDetail(item, elsewhere));
  return refuse(from === null
    ? `${item} is an item, not something found in the world: get_items ${item} gets it`
    : `${item} is not a block (${from}: get_items ${item} breaks them): ${LOOKS_FOR}; get_items gets an item`);
}

/**
 * The refusal of an item that only mobs of other dimensions drop (spec D5). Each mob's whereabouts are said as a miss
 * says them; a dimension is named only where the spawn data lists one, since a mob with no biome spawner has none, and
 * the item is not said to be "dropped only by" them: crafted and smelted items are not mob drops alone.
 */
function otherDimensionDetail(item: string, mobs: readonly MobSource[]): string {
  const names = mobs.map((source) => source.mob).join(", ");
  const whereabouts = mobs.map((source) => `${source.mob}: ${describeWhereabouts(source)}`).join("; ");
  const dimensioned = mobs.some((source) => (source.elsewhere?.length ?? 0) > 0);
  return `${item}: ${names} drop${mobs.length === 1 ? "s" : ""} it; ${whereabouts}; ${dimensioned ? "explore walks only the dimension you are in" : `explore cannot detect structures; leave "for" out to just explore, and the new land you reach shows what is there`}`;
}

/** Without name facts (an older runtime, a failed read): a block by the runtime's block read, a creature by the newest entity registry. */
async function soughtWithoutNameFacts(context: SkillContext, word: string): Promise<SkillResult | Sought> {
  // A block or a creature is seen on the way (live 2026-10-07: explore for "water_source", "deep_water", "raw_iron";
  // live 2026-10-09, 10 bots: "sheep", "zombie", "pig" in four of them, so a creature is walked toward and looked for
  // among the loaded mobs after each leg).
  const kinds = await context.runtime.blockKinds([word]).catch(() => null);
  if (kinds === null || kinds[word] !== undefined) return soughtBlock(context, word);
  if (isCreature(word)) return { ...SOUGHT_NOTHING, creatures: [word] };
  const from = await dropSourcesNote(context.runtime, word);
  const breaks = from === null ? "" : ` (${from}: get_items ${word} breaks them)`;
  return refuse(`${word} is not a block${breaks}: ${LOOKS_FOR}; get_items gets an item; leave "for" out to just explore`);
}

/** Where an explore walk starts, which way it goes (a unit vector) and what she already knows of the block it looks for. */
interface ExploreWay {
  readonly start: Position;
  readonly dx: number;
  readonly dz: number;
  readonly knownNote: string;
}

/** The refusal of a way that is all land she has seen or a sea sailed from here; else how far off its unseen land lies. */
async function refusedWay(context: SkillContext, step: ExploreStep, { start, dx, dz, knownNote }: ExploreWay): Promise<SkillResult | { readonly unseen: number }> {
  // Land she has seen is not explored again (owner, 2026-10-04: "exploring already known areas has no point"; her
  // houses and protected areas are such land): the walk goes on to where unseen land comes into sight, then `chunks`
  // chunks beyond it.
  const unseen = await context.runtime.unseenAlong(start, { x: start.x + dx * EXPLORE_REACH, z: start.z + dz * EXPLORE_REACH, y: start.y }).catch(() => null);
  if (unseen === null) {
    // Said plainly that the walk itself crosses known land to the unseen (live 2026-10-07: the model tried seen ways
    // again and again, as if it had to be at the edge first).
    const { near } = await unseenWayList(context, start, true);
    const detail = near.length > 0
      ? `${step.toward} is land you have seen as far as ${EXPLORE_REACH} blocks. Unseen land lies ${near.join(", ")}: explore one of those ways; the walk crosses the land you know to get there (up to ${EXPLORE_MAX_WALK} blocks a step)`
      : `every way from here is land you have seen as far as ${EXPLORE_REACH} blocks: go_to a place farther than that first, then explore from there`;
    return { status: "failed", detail: `${detail}${knownNote}` };
  }
  // A way already sailed from near here without finding land is not sailed again (live 2026-10-04: Vex rode 450
  // blocks of sea out and back nine times, from the same base, north, north-west, north-east and north again).
  // Only from near where it was sailed, and only where the ride went past her by more than she sees: from the boat
  // where it ended at sea, the way on is unsailed (run 14 review SF5).
  const sailed = openSeaWays(context.runtime).find((sea) => sea.toward === step.toward && Math.hypot(sea.from.x - start.x, sea.from.z - start.z) <= OPEN_SEA_NEAR && (sea.to.x - start.x) * dx + (sea.to.z - start.z) * dz > SIGHT);
  if (sailed !== undefined) {
    return { status: "failed", detail: `${step.toward} from here is open sea: you sailed it and found no land within ${sailed.blocks} blocks: explore another way (${await unseenWays(context, start, true)})${knownNote}` };
  }
  return { unseen };
}

/** What a whole explore walk is: its way, its length and what it looks for. */
interface ExploreWalk extends ExploreWay {
  readonly total: number;
  readonly boat: boolean;
  readonly creatures: ReadonlySet<string>;
  readonly block: string | undefined;
  readonly biome: string | undefined;
  /** What every leg keeps (an unfinished house's blocks, `houseReserve`). */
  readonly houseKeep: WalkKeep;
}

/**
 * An explore leg's walk with the house's blocks kept (`keep`), walked once more by the one retry rule when that leaves no path.
 * Every walk sent adds the areas it opened to `opened` and the tools it lost to `toolsLost`, the first one too (the retry drops its result).
 */
function exploreWalk(context: SkillContext, input: Record<string, unknown>, why: string, keep: WalkKeep, opened: Set<string>, toolsLost: ReturnType<typeof lostTools>[number][]): Promise<ActOutcome> {
  return walkRelaxing(context, keep, [], async (kept) => {
    const outcome = await context.body.act("navigate", { ...input, ...walkKeepInput(kept) }, why, { signal: context.signal });
    for (const clause of openedClauses(outcome)) opened.add(clause);
    toolsLost.push(...lostTools(outcome.result));
    return outcome;
  }, isNoPath);
}

/**
 * A walk's end ({@link Walked}), and the "; opened <area> to leave it" clauses of its legs, in leg order, each area once, and the
 * doorway its last leg left open (`leftOpen`, spec D1: the last walk only).
 */
type WalkedLegs = Walked & { readonly opened: readonly string[]; readonly leftOpen: string; readonly afloat: string };

/** One leg's length and target from `here`, shortened toward the shore over water without a boat, run to the far side with one; with the water ahead. */
async function nextLeg(context: SkillContext, { dx, dz, boat }: ExploreWalk, here: Position, remaining: number) {
  let leg = Math.min(EXPLORE_LEG, remaining);
  let target = { x: Math.floor(here.x) + Math.round(dx * leg), y: here.y, z: Math.floor(here.z) + Math.round(dz * leg) };
  let water = await context.runtime.waterAlong(here, target).catch(() => null);
  while (!boat && water !== null && water.share > MOSTLY_WATER && leg > SHORE_LEG) {
    leg = SHORE_LEG;
    target = { x: Math.floor(here.x) + Math.round(dx * leg), y: here.y, z: Math.floor(here.z) + Math.round(dz * leg) };
    water = await context.runtime.waterAlong(here, target).catch(() => null);
  }
  if (water !== null && water.share > MOSTLY_WATER && boat) {
    leg = remaining;
    target = { x: Math.floor(here.x) + Math.round(dx * leg), y: here.y, z: Math.floor(here.z) + Math.round(dz * leg) };
  }
  return { leg, target, water };
}

/** The refusal of a walk that is water from the start: the way back to land when she is out at sea, else the way on by boat. */
async function waterAheadRefusal(context: SkillContext, start: Position, ahead: string, knownNote: string): Promise<SkillResult> {
  // Already out at sea, every way may be water: the way back to land is what helps (live 2026-10-04: Vex, 104
  // blocks out over water, was refused all eight ways, fifteen steps in a row). Her own chunk: a line ending where
  // she stands counts it (the start of a line never does).
  const atSea = await context.runtime.waterAlong({ x: start.x - 16, y: start.y, z: start.z }, start).catch(() => null);
  // On a bridge over the sea the water is under her, not at her feet: the same way back, said as "over the water".
  const inWater = atSea !== null && atSea.share > MOSTLY_WATER;
  const at = inWater && await onWater(context.runtime, start) ? "out on" : inWater && await overWater(context.runtime, start) ? "over" : null;
  if (at !== null) {
    const land = await context.runtime.nearestLand(start).catch(() => null);
    const back = land === null ? "you know of no land near" : `the nearest land you have seen is ${describeWay(start, land)}, around ${land.x} ${land.z}: go_to ${land.x} ${land.z} first`;
    return { status: "failed", detail: `you are ${at} the water, and ${ahead}; ${back}${knownNote}` };
  }
  // Unseen land may lie only across water (live 2026-10-07: every way from Ayla's coast was seen or water, and she
  // tried them all, twice, with no boat): a boat is the way on.
  return { status: "failed", detail: `${ahead}: explore another way, carry a boat to cross it, or say so${knownNote}` };
}

/** The next leg when the way ahead is water and there is no boat: a leg, a text that ends the walk, or a result. */
type WaterLeg =
  | { readonly kind: "walk"; readonly leg: number; readonly target: Position }
  | { readonly kind: "stop"; readonly text: string }
  | { readonly kind: "result"; readonly result: SkillResult };

/**
 * Land across the water is walked to when it lies within this walk's reach (the leg ends on it); farther land is named
 * with its go_to, so she walks there herself (live 2026-12-25: a strait 96 blocks wide, no boat, was refused). Unseen
 * land is the refusal, or the stop after a leg she already walked.
 */
async function waterLeg(context: SkillContext, step: ExploreStep, walk: ExploreWalk, here: Position, leg: number, walked: number, water: { readonly chunks: number; readonly share: number }): Promise<WaterLeg> {
  const percent = `${Math.round(water.share * 100)}% of the next ${water.chunks} chunk${water.chunks === 1 ? "" : "s"}`;
  const land = await landAhead(context.runtime, here, walk.dx, walk.dz, leg + 16);
  if (context.signal.aborted) return { kind: "result", result: { status: "stopped" } };
  if (land !== null && land.distance <= Math.min(EXPLORE_LEG, EXPLORE_MAX_WALK - walked)) {
    return { kind: "walk", leg: land.distance, target: { x: land.x, y: here.y, z: land.z } };
  }
  const ahead = land !== null
    ? `${step.toward} is water ahead (${percent}); land seen about ${land.distance} blocks ${step.toward}, around ${land.x} ${land.z}: go_to ${land.x} ${land.z}${await boatNote(context.runtime)}`
    : `${step.toward} is water as far as you have seen (${percent})`;
  // A stop with no land seen names the boat too: the next walk needs one to cross (the land-seen text has it already).
  if (walked > 0) return { kind: "stop", text: land === null ? `${ahead}${await boatNote(context.runtime)}` : ahead };
  if (land !== null) return { kind: "result", result: { status: "failed", detail: `${ahead}${walk.knownNote}` } };
  return { kind: "result", result: await waterAheadRefusal(context, walk.start, ahead, walk.knownNote) };
}

/** Walks the legs of an explore until the walk is done, a creature or the block is in reach, or a leg stops; a result when the walk itself is refused or stopped. */
async function walkLegs(context: SkillContext, step: ExploreStep, why: string, walk: ExploreWalk): Promise<WalkedLegs | SkillResult> {
  const { start, total, boat, creatures, block, biome, houseKeep } = walk;
  let here = start;
  let stop: string | null = null;
  const toolsLost: ReturnType<typeof lostTools>[number][] = [];
  let found: FreeBlocks | undefined;
  let sighted: { readonly mob: BotSnapshot["mobs"][number]; readonly from: Position } | undefined;
  const opened = new Set<string>();
  let leftOpen = "";
  let afloat = "";
  let biomeIn: BiomePlace | undefined;
  for (let walked = 0; walked < total;) {
    const next = await nextLeg(context, walk, here, total - walked);
    const { water } = next;
    let { leg, target } = next;
    if (!boat && water !== null && water.share > MOSTLY_WATER) {
      const across = await waterLeg(context, step, walk, here, leg, walked, water);
      if (across.kind === "result") return across.result;
      if (across.kind === "stop") {
        stop = across.text;
        break;
      }
      ({ leg, target } = across);
    }
    // Caves under the ground and trees over it make the column ambiguous (live 2026-10-04: "observed standable feet
    // heights: 70, -19, -47"; live 2026-10-07: the highest was a canopy): the walk is to the open floor of the column,
    // also from underground (owner 2026-12-12: exploring is on the overworld; `near_y` only picks among open floors).
    // `any_height` (plan 2026-12-26-l7-find-words-a2 Task 11): the walk is to the column, at whatever height it is reached,
    // so an explore leg ends on x and z and a sea column never means a cave.
    const outcome = await exploreWalk(context, { x: target.x, z: target.z, near_y: Math.floor(here.y), open_floor: true, any_height: true, range: 4 }, why, houseKeep, opened, toolsLost);
    if (context.signal.aborted) return { status: "stopped" };
    // The last leg's own words replace the earlier ones: a doorway an earlier leg left open is not said after a later leg.
    leftOpen = leftOpenWords(outcome);
    afloat = afloatWords(outcome);
    const before = here;
    const after = await context.runtime.status();
    here = after.position;
    // A creature loaded by this leg ends the walk, whatever else the leg did.
    const mob = nearestWanted(creatures, after.mobs);
    if (mob !== undefined) {
      sighted = { mob, from: here };
      break;
    }
    if (outcome.status !== "succeeded") {
      stop = outcome.error ?? `navigate ${outcome.status}`;
      break;
    }
    walked += leg;
    if (Math.hypot(here.x - before.x, here.z - before.z) < 4) {
      stop = "the way ahead did not take her any farther";
      break;
    }
    if (block !== undefined) {
      const nearest = await nearestFree(context, block, here);
      if (nearest.open !== undefined && Math.hypot(nearest.open.x - here.x, nearest.open.z - here.z) <= FETCH_RANGE) {
        found = nearest;
        break;
      }
    }
    // A biome walked for is found once a chunk of it is within reach: the walk stops there (spec D6).
    if (biome !== undefined) {
      const place = await nearestBiomeAt(context, biome, here);
      if (place !== null && inReach(place)) {
        biomeIn = place;
        break;
      }
    }
    // Animals met on the way that give what she lacks end the walk once per species (spec D6): the report is that answer, not a miss. A leg that failed or found its block or biome reports that first; the animals are in the next prompt's line.
    const stopped = await animalStop(context, after, here, toolsLost);
    if (stopped !== null) return withOpened(stopped, [...opened], leftOpen, afloat);
  }
  return { here, stop, found, sighted, toolsLost, biomeIn, opened: [...opened], leftOpen, afloat };
}

/** A walk's result with what its legs opened to leave protected areas, then the doorway its last leg left open, said after it (a stopped step has no words). */
function withOpened(result: SkillResult, opened: readonly string[], leftOpen: string, afloat: string): SkillResult {
  return result.status === "stopped" ? result : { ...result, detail: `${result.detail}${opened.join("")}${leftOpen}${afloat}` };
}

/**
 * Loaded observations first, otherwise the frontier places: the nearest, and the first one neither wet nor seen only
 * under ground, under water or under a roof (the only one offered as an automatic fetch).
 */
async function knownBlocks(context: SkillContext, block: string, from: Position): Promise<FreeBlocks> {
  const loaded = await nearestFree(context, block, from);
  if (loaded.nearest !== undefined) return loaded;
  // The place get_items would go to: others' claimed places are not offered (it keeps off them unless told to).
  const places = await knownPlaces(context.runtime, block, from, context.claims ?? []);
  return { nearest: places[0], open: places.find((place) => !notOpen(place) && !isWet(place)) };
}
