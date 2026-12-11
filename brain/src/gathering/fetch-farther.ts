// Collecting a block, and going to the nearest place she saw it when none is near; the words for a collect that found none.
import type { ActOutcome } from "../body.ts";
import { collectBlockResultSchema } from "#src/actions/collect-block/contract.ts";
import { MOSTLY_WATER, sameDimension } from "../bot-data-sql.ts";
import { carriesFamily } from "../inventory-room.ts";
import { errorCode, type BotRuntime, type BotSnapshot, type KnowledgeRead, type Position, type SeenBlock } from "../runtime-client.ts";
import { boatToMake } from "./boat-wood.ts";
import { act, blocksBroken } from "./gather-action.ts";
import type { FailedGather, GatherContext, GatherResult } from "./gather-materials.ts";
import { nearbyWoods, RARE_DROP_BREAKS, type Knowledge } from "./how-to-get.ts";
import { FAR_TRIES, FETCH_RANGE } from "./limits.ts";
import { needsTable, TABLE, type CollectEntry } from "./plan-round.ts";

/** The runtime's `collect_block` limit per call (src/actions/collect-block/contract.ts `MAX_COLLECT_BLOCKS`). */
const MAX_COLLECT = 32;

/** Send only the selected policy; gear-dependent weights belong to each runtime invocation. */
function caveInput(policy: GatherContext["cavePolicy"]): Record<string, unknown> {
  if (policy === undefined) return {};
  return policy.caveBoldness === undefined ? { cave_caution: policy.caveCaution } : { cave_boldness: policy.caveBoldness };
}

export async function collectAll(context: GatherContext, targets: readonly (readonly [string, CollectEntry | number])[], purpose: string, knowledge: Knowledge, forItems: ReadonlyMap<string, string> = new Map()): Promise<GatherResult> {
  const done: string[] = [];
  for (const [key, target] of targets) {
    const { block, drop, count: total } = typeof target === "number" ? { block: key, drop: null, count: target } : target;
    const forItem = drop === null ? forItems.get(block) : undefined;
    const recipeInput = drop !== null ? { drop, allow_same_need: false } : forItem === undefined ? { allow_same_need: false } : { for_item: forItem, allow_same_need: true };
    const gained = new Map<string, number>();
    const source = drop === null ? block : `${drop} from ${block}`;
    context.progress?.(`gathering ${total} ${source} for ${purpose}`);
    const rare = knowledge.rare.get(key);
    for (let left = total; left > 0; left -= MAX_COLLECT) {
      // A rare drop is asked for only as many blocks as its bound still allows.
      const count = Math.max(1, Math.min(left, MAX_COLLECT, rare === undefined ? MAX_COLLECT : RARE_DROP_BREAKS - rare.broken));
      let broken = 0;
      const countBroken = (outcome: ActOutcome) => {
        broken += blocksBroken(outcome.result);
        const receipt = collectBlockResultSchema.safeParse(outcome.result).data;
        for (const [item, count] of Object.entries(receipt?.collected?.gainedByItem ?? {})) gained.set(item, (gained.get(item) ?? 0) + count);
      };
      // A rare drop is also told the breaks it has left, so one call cannot spend the budget of its chance (hundreds of leaves).
      const breaksLeft = (): number | null => rare === undefined ? null : Math.max(1, RARE_DROP_BREAKS - rare.broken - broken);
      const collection = { observe: countBroken, breaksLeft, recipeInput, knowledge };
      let step = await act(context, "collect_block", { block_name: block, count, max_distance: FETCH_RANGE, ...recipeInput, ...caveInput(context.cavePolicy), ...(breaksLeft() !== null && { max_breaks: breaksLeft() }) }, `Gather ${count} ${source} for ${purpose}.`, knowledge, countBroken);
      if (step?.status === "failed") step = await checkToolReach(context, block, step, collection);
      const nearOutOfReach = step?.status === "failed" && step.toolOutOfReach === true;
      if (step?.status === "failed" && noneUsableNear(step)) step = await fetchFarther(context, block, count, purpose, step, collection);
      // The blocks broken, as the runtime counts them, not the drops that came (a rare drop comes from few of them).
      if (rare !== undefined) rare.broken += broken;
      // After a near tool out of reach, a plain far miss is worded too; any other far failure keeps its own words.
      if (step !== null) return step.status === "failed" ? { ...step, detail: await notNear(context, block, step.detail, step.toolOutOfReach === true || (nearOutOfReach && noneUsableNear(step))) } : step;
    }
    done.push(...(gained.size === 0 ? [`collected ${total} ${drop ?? block}`] : [...gained].filter(([, count]) => count > 0).map(([item, count]) => `collected ${count} ${item}`)));
  }
  return { status: "done", detail: done.join(", ") };
}

/** The nearest places looked at, at most, in one gathering. */
const FAR_CANDIDATES = 256;
/**
 * Places that held nothing she may take, by bot (chunk middles, "x,z"), for this run: not tried again. The runtime
 * rescans a chunk loaded again after 10 minutes, so its record catches up with the world anyway.
 */
const triedPlaces = new WeakMap<BotRuntime, Set<string>>();

/** The codes of a collect that found no matching block within range or loaded. */
const NO_NEAR_CODES: readonly string[] = ["NO_TARGET_IN_RANGE", "NO_LOADED_MATCHING_TARGETS"];
/** The codes of a collect whose source is missing: the near ones, or every loaded one unreachable. */
const SOURCE_MISS_CODES: readonly string[] = [...NO_NEAR_CODES, "NO_REACHABLE_MATCHING_TARGETS"];
/** The codes whose near places are empty of anything she may take: a source miss, or only blocks under water. */
const EMPTY_NEAR_CODES: readonly string[] = [...SOURCE_MISS_CODES, "TARGETS_UNDER_WATER"];
/** The codes the gathering loop reads off a failed step (interruption, lost tool, slow walk): words never go before them. */
const LOOP_READ_CODES: readonly string[] = ["HOSTILE_CONTACT", "TOOL_TIER_LOST", "NAVIGATION_SLOW"];

/** Failed gathering step: the code its refusal text opens with. */
const failedCode = (step: Extract<GatherResult, { status: "failed" }>): string => errorCode(step.detail) ?? "";

/**
 * Nothing within range, or nothing there she can take (inside protected areas, under water, blocked). A refusal for
 * want of a carried tool is the receipt's `toolRefused` (R5b, 2026-12-06), never the words of its text; it counts here
 * only when that tool is out of reach (`toolOutOfReach`).
 */
export function noneUsableNear(step: FailedGather): boolean {
  const code = failedCode(step);
  return NO_NEAR_CODES.includes(code) || (EMPTY_NEAR_CODES.includes(code) && (step.toolRefused !== true || step.toolOutOfReach === true));
}

/**
 * Flags a tool refusal whose tool the next round could not make without the refused block, asked as that round asks it
 * (table when needed, wood order). Live 2026-12-11: in a cave with no pickaxe, the same refused log step three times.
 */
export async function markToolOutOfReach(runtime: BotRuntime, knowledge: Knowledge, block: string, drop: string | null, step: FailedGather): Promise<FailedGather> {
  const tool = step.sealTools?.[0];
  if (step.toolRefused !== true || tool === undefined || !EMPTY_NEAR_CODES.includes(failedCode(step))) return step;
  const name = drop ?? block;
  const sealed = [...knowledge.sealedBy.keys()];
  try {
    const table = await needsTable(runtime, (await runtime.status()).inventory) ? [TABLE] : [];
    if (await remakesLostTool(runtime, knowledge, block, table, step.sealTools!)) return step;
    const woods = await nearbyWoods(runtime, knowledge);
    // The round's own wood order and avoided names; the refused name goes last when the scan saw none.
    const prefer = woods.includes(name) ? woods : [...woods, name];
    const needs = await runtime.craftingNeeds([...table, { item: tool, count: 1 }], prefer, [...knowledge.avoid]);
    const lacksRefused = needs.status === "missing_materials" && needs.missing.some(({ item }) => item === name || sealed.includes(item));
    return lacksRefused ? { ...step, toolOutOfReach: true } : step;
  } catch {
    return step; // Unread, the refusal stays as it was: the next round asks the planner itself.
  }
}

/** A tool lost on the way is made again by the next round from carried stock, with any tool that opens the seal. */
async function remakesLostTool(runtime: BotRuntime, knowledge: Knowledge, block: string, table: readonly (typeof TABLE)[], tools: readonly string[]): Promise<boolean> {
  const kind = knowledge.sealedBy.get(block)?.toolClass;
  if (kind === undefined || !knowledge.lost.has(kind)) return false;
  for (const item of tools) if ((await runtime.craftingNeeds([...table, { item, count: 1 }])).status === "ready") return true;
  return false;
}

/** Only a collect's source miss, without a missing-tool refusal, can prove exhaustion. */
export function isSourceMiss(step: Extract<GatherResult, { status: "failed" }>): boolean {
  return SOURCE_MISS_CODES.includes(failedCode(step)) && step.toolRefused !== true;
}

/**
 * The places beyond the near search where she saw `block` (the bot data's record of what each explored chunk holds),
 * nearest first, at any distance, never one she found empty already nor one holding a protected area: gathering is
 * mining, and the blocks of a protected area are its walls (owner, 2026-10-07: "skip entirely protected things"; live
 * 2026-10-04: the nearest oak logs Ayla had seen were her own houses'). The near search still takes the free blocks
 * around them.
 */
export async function knownPlaces(runtime: BotRuntime, block: string, from: Position): Promise<readonly SeenBlock[]> {
  return (await readKnownPlaces(runtime, block, from)).values;
}

/** Filtering keeps public candidates unchanged, but never turns a hidden raw candidate into absence proof. */
async function readKnownPlaces(runtime: BotRuntime, block: string, from: Position, dimension?: string): Promise<KnowledgeRead<SeenBlock>> {
  const tried = triedSet(runtime);
  const areas = await runtime.readProtectedRegions().catch(() => ({ values: [], complete: false }));
  const guarded = (x: number, z: number) => areas.values.some((area) => area.min.x <= x + 8 && area.max.x >= x - 8 && area.min.z <= z + 8 && area.max.z >= z - 8);
  // Read once (live 2026-10-04: one query per place, through thousands of chunks, held Ayla still for minutes).
  const read = await runtime.readSeenPlaces(block, from, FETCH_RANGE, FAR_CANDIDATES, dimension).catch(() => ({ values: [], complete: false }));
  return {
    values: read.values.filter((place) => !tried.has(`${place.x},${place.z}`) && !guarded(place.x, place.z)),
    complete: read.complete === true && areas.complete === true && read.values.length < FAR_CANDIDATES && !read.values.some((place) => tried.has(`${place.x},${place.z}`)),
  };
}

function triedSet(runtime: BotRuntime): Set<string> {
  const tried = triedPlaces.get(runtime) ?? new Set<string>();
  triedPlaces.set(runtime, tried);
  return tried;
}

/**
 * A near search that found none has looked at every place within its range: the record's places there are stale
 * (cut since, or never what the record says) and are not offered again this run (live 2026-10-07: spruce "seen" 6
 * blocks from Ayla, none loaded; `explore` kept sending her back to it, `get_items` found none, for 15 minutes).
 */
async function forgetEmptyNear(runtime: BotRuntime, block: string, here: Position): Promise<void> {
  const tried = triedSet(runtime);
  for (const place of await runtime.seenPlaces(block, here, 0, FAR_CANDIDATES).catch(() => [])) {
    if (Math.hypot(place.x - here.x, place.z - here.z) > FETCH_RANGE) break;
    tried.add(`${place.x},${place.z}`);
  }
}

/** Observers and recipe inputs shared by a gathering's near and far collections. */
interface FarCollection {
  readonly observe: (outcome: ActOutcome) => void;
  readonly breaksLeft: () => number | null;
  readonly recipeInput: Readonly<Record<string, unknown>>;
  readonly knowledge: Knowledge;
}

/** Walk and collect once, preserving the existing post-action snapshot reads. */
async function collectAtPlace(context: GatherContext, block: string, count: number, purpose: string, seen: SeenBlock, snapshot: BotSnapshot, collection: FarCollection) {
  const here = snapshot.position;
  const why = `Go to the ${block} I saw ${describeWay(here, seen)}, for ${purpose}.`;
  context.progress?.(`going ${describeWay(here, seen)} to the ${block} seen there, for ${purpose}`);
  context.heading?.({ x: seen.x, z: seen.z });
  const there = await act(context, "navigate", { x: seen.x, z: seen.z, near_y: Math.floor(here.y), range: 12 }, why);
  context.heading?.(null);
  if (there !== null) return { snapshot: await context.runtime.status(), result: there, navigationFailed: true };
  const { observe, breaksLeft, recipeInput } = collection;
  const source = recipeInput.drop === undefined ? block : `${String(recipeInput.drop)} from ${block}`;
  let result = await act(context, "collect_block", { block_name: block, count, max_distance: FETCH_RANGE, ...recipeInput, ...caveInput(context.cavePolicy), ...(breaksLeft() !== null && { max_breaks: breaksLeft() }) }, `Gather ${count} ${source} for ${purpose}.`, undefined, observe);
  if (result?.status === "failed") result = await checkToolReach(context, block, result, collection);
  return { snapshot: await context.runtime.status(), result, navigationFailed: false };
}

/** `markToolOutOfReach` for a gathering's own collect, near or far; "stopped" when an abort arrived while it asked. */
async function checkToolReach(context: GatherContext, block: string, step: FailedGather, { knowledge, recipeInput }: FarCollection): Promise<GatherResult> {
  const drop = typeof recipeInput.drop === "string" ? recipeInput.drop : null;
  const marked = await markToolOutOfReach(context.runtime, knowledge, block, drop, step);
  return context.signal.aborted ? { status: "stopped" } : marked;
}

/** Durable death evidence can arrive after respawn has already restored health (T6b1 review, 2026-12-04). */
function sameLife(snapshot: BotSnapshot, start: BotSnapshot): boolean {
  return snapshot.health > 0 && (snapshot.lastDeath == null || snapshot.lastDeath.observedAt === start.lastDeath?.observedAt);
}

/** A marker is permission to replan, so check the final live state as well as the query evidence. */
function exhaustedSource(context: GatherContext, block: string, failed: GatherResult, complete: boolean, snapshot: BotSnapshot, start: BotSnapshot): { readonly sourceExhausted?: string } {
  return complete && failed.status === "failed" && isSourceMiss(failed) && !context.signal.aborted && sameLife(snapshot, start) && sameDimension(snapshot.dimension, start.dimension)
    ? { sourceExhausted: block } : {};
}

/** Try known far sources after a near miss; only complete, safe searches may prove exhaustion. */
async function fetchFarther(context: GatherContext, block: string, count: number, purpose: string, failed: GatherResult, collection: FarCollection): Promise<GatherResult | null> {
  const tried = triedSet(context.runtime);
  let snapshot = await context.runtime.status();
  const initial = snapshot;
  const { position: start, dimension } = snapshot;
  const code = failed.status === "failed" ? errorCode(failed.detail) : null;
  // Trees near that none could be reached are as good as none (live 2026-10-10: the same unreachable trees, round after round).
  if (code !== null && EMPTY_NEAR_CODES.includes(code)) await forgetEmptyNear(context.runtime, block, start);
  const read = await readKnownPlaces(context.runtime, block, start, dimension);
  let complete = read.complete && snapshot.health > 0;
  const places = read.values;
  if (places.length === 0) {
    const why = failed.status === "failed" ? ` (${failed.detail})` : "";
    snapshot = await context.runtime.status();
    return { status: "failed", unavailable: block, ...exhaustedSource(context, block, failed, complete, snapshot, initial), detail: `no ${block} within ${FETCH_RANGE} blocks that you may take, and you know of none farther away outside protected areas: explore for it (toward land you have not seen), use another material, or say so${why}` };
  }
  let last = failed;
  // The nearest place skipped across the water (places come nearest first): the hint names it.
  let nearestAcross: SeenBlock | undefined;
  let wet = 0;
  let nearestWet: SeenBlock | undefined;
  let tries = 0;
  let unresolved = places.length;
  for (const seen of places) {
    if (context.signal.aborted || tries >= FAR_TRIES) break;
    if (seen.waterShare !== undefined && seen.waterShare > MOSTLY_WATER) {
      wet += 1;
      nearestWet ??= seen;
      continue;
    }
    const { position: here, inventory } = snapshot;
    // Across deep water with no boat the walk fails: not tried, and not marked either (a boat may come).
    if (!carriesFamily(inventory, "boat")) {
      const water = await context.runtime.waterAlong(here, { x: seen.x, y: here.y, z: seen.z }, dimension).catch(() => null);
      if (water !== null && water.share > MOSTLY_WATER) {
        nearestAcross ??= seen;
        continue;
      }
    }
    tries += 1;
    const attempt = await collectAtPlace(context, block, count, purpose, seen, snapshot, collection);
    snapshot = attempt.snapshot;
    complete &&= sameLife(snapshot, initial);
    const step = attempt.result;
    if (attempt.navigationFailed && step !== null) {
      // A slow walk is about her tools or depth, not the place (spec P4-02c D4, 2026-11-07).
      if (step.status === "failed" && errorCode(step.detail) === "NAVIGATION_SLOW") return { ...step, unavailable: block };
      // A failed walk after a tool out of reach is still that miss: the words name the places left.
      last = failed.status === "failed" && failed.toolOutOfReach === true && step.status === "failed" ? { ...step, toolOutOfReach: true } : step;
      // The same water lies between her and the next far place: not walked to (live 2026-10-10 run 10: ~1500 blocks swum).
      // The place is not marked tried, as the skip above: a boat may come (live T6 re-run 2026-11-16: the fetch with the boat went elsewhere).
      if (step.status === "failed" && errorCode(step.detail) === "NAVIGATION_DEEP_WATER") return { status: "failed", unavailable: block, detail: await acrossWaterHint(context.runtime, block, nearestAcross ?? seen, failed) };
      // A place that could not be reached is not offered again by the next round.
      tried.add(`${seen.x},${seen.z}`);
      if (!sameDimension(snapshot.dimension, dimension)) break;
      continue;
    }
    if (step === null) return null;
    last = step;
    if (step.status !== "failed" || !noneUsableNear(step)) return step.status === "failed" ? { ...step, unavailable: block } : step;
    if (isSourceMiss(step)) unresolved -= 1;
    tried.add(`${seen.x},${seen.z}`);
    if (!sameDimension(snapshot.dimension, dimension)) break;
  }
  if (tries === 0) snapshot = await context.runtime.status();
  if (tries === 0 && wet > 0 && nearestWet !== undefined) return { status: "failed", unavailable: block, detail: wetPlacesHint(block, wet, nearestWet, failed) };
  if (tries === 0 && nearestAcross !== undefined) return { status: "failed", unavailable: block, detail: await acrossWaterHint(context.runtime, block, nearestAcross, failed) };
  return last.status === "failed" ? { ...last, unavailable: block, ...exhaustedSource(context, block, failed, complete && unresolved === 0, snapshot, initial) } : last;
}

/** Name wet sightings without offering a trip to a possibly submerged source. */
export function wetPlaceWords(block: string, count: number, nearest: Pick<SeenBlock, "x" | "z">): string {
  return `the ${block} you know of farther away was seen only in chunks that are mostly water (${count} place${count === 1 ? "" : "s"}, nearest around ${nearest.x} ${nearest.z}): it may lie under water, and get_items does not go there; explore toward land you have not seen, use another material, or say so`;
}

/** Keep the collect's refusal alongside the known wet places. */
function wetPlacesHint(block: string, wet: number, nearest: SeenBlock, failed: GatherResult): string {
  return `${wetPlaceWords(block, wet, nearest)} (${failed.status === "failed" ? failed.detail : "none near"})`;
}

/**
 * What a fetch tells when the places it knows lie across deep water and no boat is carried: the nearest such place, with
 * its way from where she stands now (live T6 re-run 2026-11-16: "go_to there" named no place, and the model had none to go to).
 */
async function acrossWaterHint(runtime: BotRuntime, block: string, place: SeenBlock, failed: GatherResult): Promise<string> {
  const [{ position: from }, boat] = await Promise.all([runtime.status(), boatToMake(runtime)]);
  return acrossWaterWords(block, boat, from, place, failed.status === "failed" ? failed.detail : "none near");
}

/** The words for a known place across deep water: where, which way, how to cross, and that a fetch with a boat goes there itself. */
export function acrossWaterWords(block: string, boat: string, from: { readonly x: number; readonly z: number }, place: { readonly x: number; readonly z: number }, failed: string): string {
  return `the nearest ${block} you know of is across the water, ${describeWay(from, place)}, around ${place.x} ${place.z}: take a boat (get_items ${boat}); with a boat carried, get_items ${block} again also goes to the places across the water, nearest first, or go_to ${place.x} ${place.z} yourself. Or use another material, or say so (${failed})`;
}

/** The eight compass directions, by the angle from east going south (Minecraft's +z is south). */
const COMPASS = ["east", "south-east", "south", "south-west", "west", "north-west", "north", "north-east"] as const;

/**
 * A collect that found nothing in range, told with what the bot knows: where it saw that block before beyond that range
 * (the bot data's explored chunks), how far and which way, or that it knows of none; the model decides what to do (go there, use another
 * material, tell whoever asked). Other failures are passed on as they are.
 */
export async function notNear(context: Pick<GatherContext, "runtime">, block: string, detail: string, outOfReach = false): Promise<string> {
  const code = errorCode(detail);
  // No code: already worded. `outOfReach` (a tool out of reach): a refusal or a failed walk is worded too.
  if (code === null || (!NO_NEAR_CODES.includes(code) && (!outOfReach || LOOP_READ_CODES.includes(code)))) return detail;
  const { position: here, dimension } = await context.runtime.status();
  // Only a search that found none within range proves the record near her stale (a walk may stop beside unsearched places).
  if (NO_NEAR_CODES.includes(code)) await forgetEmptyNear(context.runtime, block, here);
  // A place she may still take from in this world, else one seen in another dimension.
  const elsewhere = await context.runtime.seenAt(block, here, FETCH_RANGE).catch(() => null);
  const seen = (await knownPlaces(context.runtime, block, here))[0] ?? (elsewhere !== null && sameDimension(elsewhere.dimension, dimension) ? null : elsewhere);
  const near = `no ${block} within ${FETCH_RANGE} blocks`;
  if (seen === null) return `${near}, and you know of none farther away: explore for it (toward land you have not seen), use another material, or say so (${detail})`;
  if (!sameDimension(seen.dimension, dimension)) return `${near}; you saw some in ${seen.dimension.replaceAll("_", " ")} around ${seen.x} ${seen.z} (${detail})`;
  if (seen.waterShare !== undefined && seen.waterShare > MOSTLY_WATER) return `${near}; ${wetPlaceWords(block, 1, seen)} (${detail})`;
  // Across water she knows (the explored chunks on the straight way are mostly water): a trip by boat (spec 2026-10-04).
  const water = await context.runtime.waterAlong(here, { x: seen.x, y: here.y, z: seen.z }, dimension).catch(() => null);
  if (water !== null && water.share > MOSTLY_WATER) {
    const boat = carriesFamily((await context.runtime.status()).inventory, "boat");
    const trip = boat ? `go_to ${seen.x} ${seen.z} crosses by boat (you carry one)` : `take a boat (get_items ${await boatToMake(context.runtime)}) and go_to ${seen.x} ${seen.z}`;
    return `${near}; you saw some ${describeWay(here, seen)}, across the water, around ${seen.x} ${seen.z}: ${trip} if it is worth the trip, use another material, or say so (${detail})`;
  }
  return `${near}; you saw some ${describeWay(here, seen)}, around ${seen.x} ${seen.z}: go_to ${seen.x} ${seen.z} yourself if it is worth the trip, use another material, or say so (${detail})`;
}

/** "18 blocks south-west": how far `to` is from `from` across the ground, and which way. */
export function describeWay(from: { readonly x: number; readonly z: number }, to: { readonly x: number; readonly z: number }): string {
  const [dx, dz] = [to.x - from.x, to.z - from.z];
  return `${Math.round(Math.hypot(dx, dz))} blocks ${COMPASS[(Math.round(Math.atan2(dz, dx) / (Math.PI / 4)) + 8) % 8]}`;
}
