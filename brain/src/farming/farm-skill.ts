import { z } from "zod";
import { FARM_RANGE, type Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { describeMaterials } from "../building/blueprint.ts";
import type { FarmState, KnownFarm } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import type { BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import { describeWay } from "../gathering/fetch-farther.ts";
import { firstOfOwnSeed } from "../gathering/how-to-get.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { levelZone } from "../skills/level-zone.ts";
import { blockingRegions, HOME_AREA_REACH, isHomeOwnArea, isInHomeArea, MAX_ZONE_SIDE } from "../skills/light-plan.ts";
import { homeOutOfReach } from "../skills/light-zone.ts";
import { findPlayer, navigateInput } from "../skills/positions.ts";
import { cellText } from "../skills/pen-note.ts";
import { releaseArea } from "../skills/protect-area.ts";
import { answered } from "../skills/step-outcome.ts";
import { boxesOverlap, describeOverlaps, nearestClearSpot, noteArea, overlapsOf, SITE_SEARCH } from "../skills/protected-areas.ts";
import { cropStage, describeStage } from "./growth.ts";
import { firstRipeIn, isWatered } from "./growth-rule.ts";
import { farmBox, farmPlot, plotBehind, type FarmPlot, type FarmSize } from "./plot.ts";
import { chooseSite, farmStandsOnSoil, SITE_RADIUS, type HomeAreaRule, type TillFacts } from "./site.ts";

/** Farther than this from a new farm's middle, she walks there before leveling it. */
const WALK_RANGE = 8;
/** The one clause the far and refusal texts of a farm by the home say (spec D2-D3): what the farm skill does there. */
export const FARM_WORKS = "a farm is made close to your home, never elsewhere";
/** Seeds suggested when she carries none: enough to start, the farm grows from its own harvests. */
const STARTING_SEEDS = 16;

/** A cell a tend names (the runtime's `cellSchema`, src/actions/tend-crops/contract.ts). */
const tendedCellSchema = z.object({ x: z.number(), z: z.number() });

/** What `tend_crops` reports of the plot afterwards (src/actions/tend-crops/contract.ts). */
const tendedSchema = z.object({
  tended: z.object({
    // Each of these but `crops` and `emptyFarmland` is optional: an older runtime reports none of them.
    after: z.object({
      crops: z.record(z.string(), z.number()),
      emptyFarmland: z.number(),
      dryFarmland: z.number().optional(),
      water: z.number().optional(),
      /** Farmland one row under the water's row (a2 D2); an older runtime reports none. */
      lower: z.number().optional(),
      /** The age at which each crop block standing is ripe. */
      ripeAge: z.record(z.string(), z.number()).optional(),
    }),
    /** The plot as the tend found it (kept across a reflex's resumed attempts); an older runtime reports none. */
    before: z.object({ untilled: z.number().optional() }).optional(),
    harvested: z.number().optional(),
    /** Items the inventory gained during the tend, less what was planted (the contract's `gained`). */
    gained: z.record(z.string(), z.number()).optional(),
    /** Harvest drops still on the ground, by item name (the contract's `dropsLeft`). */
    dropsLeft: z.array(z.string()).optional(),
    planted: z.number().optional(),
    skipped: z.record(z.string(), z.array(tendedCellSchema)).optional(),
    tilledSoil: z.record(z.string(), z.number()).optional(),
    untillable: z.record(z.string(), z.array(z.unknown())).optional(),
  }),
});

/**
 * Cells `tend_crops` left as they were, counted by reason ("6 not tillable (cobblestone)"); null when none. Live
 * 2026-10-03: told only "11 cells could not be farmed; see skipped" (a list the model never sees), she guessed she
 * needed a hoe, fetched one, dropped both she carried and fetched them again.
 */
function skippedCells(skipped: Readonly<Record<string, readonly unknown[]>> | undefined): string | null {
  const reasons = Object.entries(skipped ?? {}).filter(([, cells]) => cells.length > 0);
  if (reasons.length === 0) return null;
  const total = reasons.reduce((sum, [, cells]) => sum + cells.length, 0);
  return `${total} cell${total === 1 ? "" : "s"} left as they were: ${reasons.map(([reason, cells]) => `${cells.length} ${reason}`).join(", ")}`;
}

function carried(snapshot: BotSnapshot, item: string): number {
  return snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
}

/**
 * The item a farm of `crop` is planted from, read from the runtime's drop data (no list): an item that is the seed of
 * one of its planted sources is planted as it is (wheat_seeds, carrot, potato); one that only grows on a planted
 * source (wheat) is the harvest, and its source's seed is planted instead (2026-10-03: "bring me bread" farmed `wheat`
 * and planted nothing that takes). An item with no planted source is no crop at all.
 */
export async function plantingItem(runtime: SkillContext["runtime"], crop: string): Promise<{ item: string; note: string } | { failure: string }> {
  const planted = ((await runtime.blockSources([crop]))[crop] ?? []).filter((source) => source.planted);
  if (planted.some((source) => source.seed === crop)) return { item: crop, note: "" };
  const seed = planted.find((source) => source.seed !== undefined)?.seed;
  if (seed !== undefined) return { item: seed, note: `${crop} is the harvest: planted ${seed}` };
  return { failure: `${crop} grows on no crop: a farm is planted with what a crop drops whatever its age (its seed)` };
}

/**
 * What a known farm's tend harvested, as its answer leads with it (plan 2026-12-20-ranching-r1-fixes Task R5): the
 * count, what the harvest gave (most first), what it left on the ground. Empty for a new farm or a runtime that reports
 * no harvest: the answer then reads as it did. A part-done tend that harvested nothing says so: "nothing was ripe" would
 * claim the whole plot was checked (plan 2026-12-21-level6-c-review-fixes-part2 Task 19).
 */
function harvestedText(tended: z.infer<typeof tendedSchema>["tended"] | undefined, known: boolean, partial: boolean): string {
  if (!known || tended?.harvested === undefined) return "";
  if (tended.harvested === 0) return partial ? "nothing harvested; now " : "nothing was ripe; now ";
  const got = Object.entries(tended.gained ?? {})
    .filter(([, count]) => count > 0)
    .sort(([nameA, countA], [nameB, countB]) => countB - countA || nameA.localeCompare(nameB))
    .map(([item, count]) => `${count} ${item}`);
  const left = [...new Set(tended.dropsLeft ?? [])];
  const parts = [
    ...(got.length > 0 ? [`got ${got.join(", ")}`] : []),
    ...(left.length > 0 ? [`left on the ground: ${left.join(", ")}`] : []),
  ];
  const count = tended.harvested === 1 ? "1 ripe crop" : `${tended.harvested} ripe crops`;
  return `harvested ${count}${parts.length > 0 ? ` (${parts.join("; ")})` : ""}; now `;
}

/** A done result with a note appended to its detail; other results as they are. */
function withNote(result: SkillResult, note: string): SkillResult {
  return result.status === "done" && note !== "" ? { ...result, detail: `${result.detail}; ${note}` } : result;
}

/**
 * The first of these remembered farms whose ground is still soil. One whose ground is no soil any more (a plot made
 * on stone) is skipped: it is not tended again and does not shadow a farm made since (run 13 review).
 */
async function farmOnSoil(context: SkillContext, candidates: readonly KnownFarm[]): Promise<KnownFarm | undefined> {
  for (const candidate of candidates) {
    if (await farmStandsOnSoil(context.runtime, farmPlot(candidate.centre, candidate.size as FarmSize), context.soil)) return candidate;
  }
  return undefined;
}

function horizontal(a: Position, b: Position): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/**
 * Makes a crop farm the way a player starts one, or tends one she made (ADR-014): near a farm she knows (within
 * {@link FARM_RANGE} of its middle) the plot is tended, so ripe crops are harvested and replanted; elsewhere a new
 * square of soil is protected, leveled, watered in its middle from a bucket, tilled and planted. When to farm, where
 * and what to plant are the model's choices (Rule #0).
 */
export async function farm(context: SkillContext, step: Extract<Step, { skill: "farm" }>): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  const centre = snapshot.position;
  const known = await farmOnSoil(context, (context.farms ?? []).filter((candidate) =>
    (candidate.dimension === undefined || sameDimension(candidate.dimension, snapshot.dimension)) && horizontal(candidate.centre, centre) <= FARM_RANGE));
  if (known !== undefined) return tendKnown(context, snapshot, known, step.crop);
  if (context.ownHouses?.().length === 0) return { status: "failed", detail: "a new farm needs a house of your own first: build one (a temporary one counts), then farm again" };
  // By the home (spec D2): a farm asked for far from the home's door is refused here, and the site is kept by the home's rule.
  const home = context.home?.();
  if (home !== undefined) {
    const far = homeOutOfReach(home, snapshot, FARM_WORKS);
    if (far !== null) return { status: "failed", detail: far };
  }
  const rule: HomeRecord | undefined = home ?? undefined;
  const crop = step.crop;
  if (crop === undefined) return { status: "failed", detail: "a new farm needs a crop to plant: say which item (wheat_seeds, carrot, potato, beetroot_seeds)" };
  const toward = context.requester === undefined ? null : findPlayer(snapshot, context.requester)?.position ?? null;
  const plot = plotBehind(snapshot.position, toward, step.size);
  // The ground there must be tillable under the open sky; if not, the nearest plot that is, else a refusal that says why.
  // By the home, the home's own region does not block (owner 2026-12-20): every other one does.
  const regions = await context.runtime.protectedRegions();
  const areas = rule === undefined ? regions : blockingRegions(rule, regions, context.self);
  const homeArea: HomeAreaRule | undefined = rule === undefined ? undefined : { holds: byHome(rule), refusal: homeRefusal(rule, plot.water) };
  const site = await chooseSite(context.runtime, plot, context.soil, areas, homeArea);
  if ("refusal" in site) {
    if (site.overlaps === undefined) return { status: "failed", detail: site.refusal };
    return { status: "failed", detail: overlapRefusal(context, snapshot, plot, `a ${plot.size}x${plot.size} ${crop} farm`, areas, site.overlaps, rule) };
  }
  return makeFarm(context, snapshot, site.plot, crop, rule);
}

/**
 * The home's rule for a farm's site (spec D3-D4): a plot whose box is in the home's area and clear of the house box
 * (the pen's two clauses, `pen-site.ts`). The house box stays clear even when its region was released (review S2).
 */
function byHome(home: HomeRecord): (box: { readonly min: Position; readonly max: Position }) => boolean {
  return (box) => isInHomeArea(home, box) && !boxesOverlap(home, box);
}

/** The refusal when no plot the home holds is within {@link SITE_RADIUS} of the asked middle `water` (both limits named, review S4). */
function homeRefusal(home: HomeRecord, water: Position): string {
  return `${FARM_WORKS}: no plot within ${SITE_RADIUS} blocks of ${water.x} ${water.y + 1} ${water.z} is on ground to farm, within ${HOME_AREA_REACH} blocks of your house and ${MAX_ZONE_SIDE / 2} of its door (door ${cellText(home.door)}); walk nearer your house with go_to and farm again (the plot is laid out a few blocks behind where you stand)`;
}

/**
 * Why a farm's site is refused over protected areas, and where the nearest plot clear of them lies (live 2026-10-10:
 * a farm protected over her own house, then leveling failed, and the house was undone).
 */
function overlapRefusal(context: SkillContext, snapshot: BotSnapshot, plot: FarmPlot, what: string, areas: readonly ProtectedArea[], blocked: readonly ProtectedArea[], rule: HomeRecord | undefined): string {
  const { water } = plot;
  // By the home the nearest clear plot is one the home holds too (spec D2): the rule's clause, not the whole search.
  const fits = rule === undefined ? undefined : (spot: Position) => byHome(rule)(farmBox(farmPlot(spot, plot.size)));
  const clear = nearestClearSpot(areas, water, (spot) => farmBox(farmPlot(spot, plot.size)), fits);
  const where = clear === null
    ? rule === undefined
      ? `no plot clear of protected areas within ${SITE_SEARCH} blocks: ask whoever asked you, or farm somewhere else`
      : `no plot clear of protected areas within ${SITE_SEARCH} blocks close to your home: ask whoever asked you`
    : `the nearest plot clear of them lies ${describeWay(snapshot.position, clear)} (clear of protected areas; its ground is checked when you farm there): walk elsewhere with go_to and farm again (the plot is laid out a few blocks behind where you stand), or ask whoever asked you`;
  return `the site of ${what} (middle at ${water.x} ${water.y + 1} ${water.z}) ${describeOverlaps(context, blocked)}; ${where}`;
}

async function makeFarm(context: SkillContext, snapshot: BotSnapshot, plot: FarmPlot, asked: string, rule: HomeRecord | undefined): Promise<SkillResult> {
  const planting = await plantingItem(context.runtime, asked);
  if ("failure" in planting) return { status: "failed", detail: planting.failure };
  const crop = planting.item;
  const what = `a ${plot.size}x${plot.size} ${crop} farm`;
  const { water } = plot;
  const waterKey = `${water.x},${water.y},${water.z}`;
  const middleBefore = (await context.runtime.blocksIn(water, water)).blocks.get(waterKey);
  const hasHoe = snapshot.inventory.some((stack) => stack.name.endsWith("_hoe"));
  const needsBucket = middleBefore !== "water" && carried(snapshot, "water_bucket") === 0 && carried(snapshot, "bucket") === 0;
  const missing = [
    ...(hasHoe ? [] : [{ item: "wooden_hoe", count: 1 }]),
    ...(needsBucket ? [{ item: "bucket", count: 1 }] : []),
    ...(carried(snapshot, crop) === 0 ? [{ item: crop, count: STARTING_SEEDS }] : []),
  ];
  // A crop that is its own seed cannot be fetched by get_items (no block drops it, and it says "farm it"): say where a first one comes from.
  if (carried(snapshot, crop) === 0) {
    const first = await firstOfOwnSeed(context.runtime, crop);
    if (first !== null) return { status: "failed", detail: `${what} needs one ${crop} to plant, and ${first}` };
  }
  // Named as the step that fetches them, as a build does: get_items adds to what she carries.
  if (missing.length > 0) return { status: "failed", detail: `${what} needs ${describeMaterials(missing)} (not carried): fetch exactly those with get_items, then farm again` };

  if (horizontal(snapshot.position, water) > WALK_RANGE) {
    context.progress?.(`walking to the site of ${what} at ${water.x} ${water.y} ${water.z}`);
    const there = await context.body.act("navigate", navigateInput({ x: water.x, y: water.y + 1, z: water.z }, 3), `Walk to the site of ${what}.`, { signal: context.signal });
    if (context.signal.aborted) return { status: "stopped" };
    if (there.status !== "succeeded") return { status: "failed", detail: `could not reach the site of ${what}: ${there.error ?? there.status}` };
  }
  // A plot clear of every protected area before anything is protected or dug, and if not, where the nearest clear one
  // is (live 2026-10-10: a farm protected over her own house, then leveling failed, and the house was undone).
  // One read after the walk: a region made during it counts (test q). By the home, the home's own region is not blocking.
  const regions = await context.runtime.protectedRegions();
  const areas = rule === undefined ? regions : blockingRegions(rule, regions, context.self);
  const box = farmBox(plot);
  const blocked = overlapsOf(areas, box);
  if (blocked.length > 0) return { status: "failed", detail: overlapRefusal(context, snapshot, plot, what, areas, blocked, rule) };
  // The home's own region is left out of the protection; levelZone is told it may dig there (the house's cube, spec D1).
  const homeRegionIds = rule === undefined ? [] : regions.filter((region) => isHomeOwnArea(rule, region, context.self)).map((region) => region.regionId);
  // Protected before the first change, ring included: her own gathering never digs or tramples into it (ADR-012).
  const protection = await context.runtime.protectRegion({
    ...box,
    label: `farm ${crop}`,
    reason: `Keep my own digging out of the ${crop} farm I am making.`,
  });
  if (protection.status === "failed") return { status: "failed", detail: `could not protect the site of ${what}: ${protection.error}` };
  noteArea(context, protection.area);
  // A farm that cannot be finished gives its plot back (live 2026-10-03: a worn-out shovel stopped the leveling, the
  // plot stayed protected, and every new try from a step aside was refused over it).
  let result: SkillResult = { status: "stopped" };
  try {
    result = await prepareAndPlant(context, plot, crop, what, protection.area.regionId, homeRegionIds);
    return withNote(result, planting.note);
  } finally {
    if (result.status !== "done") await releaseArea(context, protection.area.regionId);
  }
}

/** A protected new plot leveled, watered in its middle, tilled and planted. */
async function prepareAndPlant(context: SkillContext, plot: FarmPlot, crop: string, what: string, regionId: number, homeRegionIds: readonly number[]): Promise<SkillResult> {
  const { water } = plot;
  const waterKey = `${water.x},${water.y},${water.z}`;
  context.progress?.(`making ${what}: leveling its ground`);
  // The middle cell is left as it is: water already there stays, the hole for the water is dug next.
  const leveled = await levelZone(context, { minX: plot.min.x, maxX: plot.max.x, minZ: plot.min.z, maxZ: plot.max.z }, water.y + 1, `the site of ${what}`, {
    below: 1,
    placedLater: new Set([waterKey]),
    // Soil a hoe can till (live 2026-10-03: hollows filled with spare cobblestone were "not tillable").
    fillWith: "dirt",
  }, [], [regionId, ...homeRegionIds]);
  if (leveled.status !== "done") return leveled.status === "stopped" ? leveled : { status: "failed", detail: `could not level the site of ${what}: ${leveled.detail}` };

  const middle = (await context.runtime.blocksIn(water, water)).blocks.get(waterKey);
  if (middle !== "water") {
    if (middle !== undefined && middle !== "air") {
      // An air cell of build_structure, which works inside her own farm region (live 2026-10-03: collect_block refused
      // the hole there, the farm being protected before it is dug).
      const hole = { blocks: [{ x: water.x, y: water.y, z: water.z, block_name: "air" }], remove_wrong_blocks: true };
      const dug = await context.body.act("build_structure", hole, `Dig the hole for the water of ${what}.`, { signal: context.signal });
      if (context.signal.aborted) return { status: "stopped" };
      if (dug.status !== "succeeded") return { status: "failed", detail: `could not dig the water hole of ${what}: ${dug.error ?? dug.status}` };
    }
    if (carried(await context.runtime.status(), "water_bucket") === 0) {
      context.progress?.(`making ${what}: fetching water in a bucket`);
      const filled = await context.body.act("use_bucket", { action: "fill", liquid: "water" }, `Fill a bucket with water for ${what}.`, { signal: context.signal });
      if (context.signal.aborted) return { status: "stopped" };
      if (filled.status !== "succeeded") return { status: "failed", detail: `could not fill a bucket with water for ${what}: ${filled.error ?? filled.status}` };
    }
    const poured = await context.body.act("use_bucket", { action: "pour", liquid: "water", x: water.x, y: water.y, z: water.z }, `Pour the water in the middle of ${what}.`, { signal: context.signal });
    if (context.signal.aborted) return { status: "stopped" };
    if (poured.status !== "succeeded") return { status: "failed", detail: `could not pour the water of ${what}: ${poured.error ?? poured.status}` };
  }

  context.progress?.(`making ${what}: tilling and planting it`);
  const now = new Date().toISOString();
  return tend(context, plot, crop, crop, { madeAt: now }, `made ${what} around ${water.x} ${water.y} ${water.z}`);
}

async function tendKnown(context: SkillContext, snapshot: BotSnapshot, known: KnownFarm, asked: string | undefined): Promise<SkillResult> {
  const plot = farmPlot(known.centre, known.size as FarmPlot["size"]);
  const planting = asked === undefined ? { item: known.crop, note: "" } : await plantingItem(context.runtime, asked);
  if ("failure" in planting) return { status: "failed", detail: planting.failure };
  const wanted = planting.item;
  // Planting is asked only with the item carried: without it the harvest still replants its own cells from the drops.
  const plant = carried(snapshot, wanted) > 0 ? wanted : null;
  const pourNote = await pourBackWater(context, snapshot, plot, known.crop);
  if (pourNote === "stopped") return { status: "stopped" };
  context.progress?.(`tending your ${known.crop} farm: harvesting what is ripe and replanting`);
  const tended = await tend(context, plot, known.crop, plant, { madeAt: known.madeAt, previous: known }, `tended your ${known.crop} farm around ${known.centre.x} ${known.centre.y} ${known.centre.z}`);
  return withNote(withPourNote(tended, pourNote), planting.note);
}

/**
 * The water of a known farm's middle poured back from a carried water bucket, when the middle is air (its water is
 * gone). Only a pour, never a fill: a fill takes the nearest source, which may be another farm's water (plan
 * 2026-12-20-farm-by-home-a2 C2). Resolves to "stopped", to the note of a failed pour, or to "" when nothing was
 * poured or the pour worked.
 */
async function pourBackWater(context: SkillContext, snapshot: BotSnapshot, plot: FarmPlot, crop: string): Promise<"stopped" | string> {
  const { water } = plot;
  if ((await context.runtime.blocksIn(water, water)).blocks.get(`${water.x},${water.y},${water.z}`) !== "air" || carried(snapshot, "water_bucket") === 0) return "";
  context.progress?.(`tending your ${crop} farm: pouring the water back in its middle`);
  const poured = await context.body.act("use_bucket", { action: "pour", liquid: "water", x: water.x, y: water.y, z: water.z }, `Pour the water back in the middle of your ${crop} farm.`, { signal: context.signal });
  if (context.signal.aborted) return "stopped";
  return poured.status === "succeeded" ? "" : `could not pour the water back: ${poured.error ?? poured.status}`;
}

/** A failed pour back is named in the tend's result; the tend itself went on, so its status stands. */
function withPourNote(result: SkillResult, note: string): SkillResult {
  return note === "" || result.status === "stopped" ? result : { ...result, detail: `${result.detail}; ${note}` };
}

/**
 * A tend the runtime answered incomplete (`[TEND_INCOMPLETE]`) whose every cell left as it was, other than a growing
 * or watered one, is at the plot's middle: the middle's water is gone, and the rest of the farm was tended.
 */
function onlyMiddleLeft(error: string | null | undefined, skipped: Readonly<Record<string, readonly { x: number; z: number }[]>> | undefined, middle: Position): boolean {
  if (!error?.startsWith("[TEND_INCOMPLETE]")) return false;
  const left = Object.entries(skipped ?? {}).filter(([reason]) => reason !== "growing" && reason !== "water").flatMap(([, cells]) => cells);
  return left.length > 0 && left.every((cell) => cell.x === middle.x && cell.z === middle.z);
}

/**
 * What a tend says of the ground (SF2): each block name a hoe was used on without the block changing (`untillable`)
 * counts once against it, at this plot (all its cells of one call are one place), then each soil a till worked on
 * clears its name, so one call with both leaves the name usable. Skip reasons teach nothing: a hoe that broke or a use
 * that timed out says nothing of the block (run 14b). The facts refuse a name only on failures at different places
 * and for a while (see {@link TillFacts}).
 */
function learnSoil(soil: TillFacts | undefined, plot: FarmPlot, tended: { readonly untillable?: Readonly<Record<string, readonly unknown[]>> | undefined; readonly tilledSoil?: Readonly<Record<string, number>> | undefined } | undefined): void {
  if (soil === undefined) return;
  for (const [block, cells] of Object.entries(tended?.untillable ?? {})) {
    if (cells.length > 0) soil.failed(block, plot.water);
  }
  for (const block of Object.keys(tended?.tilledSoil ?? {})) soil.tilled(block);
}

/**
 * The block a farm's crop item is planted as (`wheat_seeds` -> `wheat`), from the runtime's drop data; null when the
 * item has no planted source or the lookup fails (the tend goes on without a stage).
 */
async function plantedBlock(runtime: SkillContext["runtime"], crop: string): Promise<string | null> {
  try {
    return ((await runtime.blockSources([crop]))[crop] ?? []).find((source) => source.planted)?.block ?? null;
  } catch {
    return null;
  }
}

/** One `tend_crops` over the plot, then the farm remembered as it stands. */
async function tend(context: SkillContext, plot: FarmPlot, crop: string, plant: string | null, made: { madeAt: string; previous?: KnownFarm }, doneDetail: string): Promise<SkillResult> {
  const input = { x1: plot.min.x, z1: plot.min.z, x2: plot.max.x, z2: plot.max.z, y: plot.water.y, water: { x: plot.water.x, z: plot.water.z }, ...(plant !== null && { plant }) };
  // Resolved before the tend: the farm's own crop block is what its stage is the mean age of.
  const cropBlock = await plantedBlock(context.runtime, crop);
  const outcome = await context.body.act("tend_crops", input, `Farm my ${crop} plot.`, { signal: context.signal });
  // A tend that answered (done or part done) is the step's result even when a stop came after it (plan 2026-12-20-goal-met-reads-done Task 6c).
  if ((context.signal.aborted || outcome.status === "cancelled") && !answered(outcome)) {
    if (made.previous !== undefined) context.rememberFarm?.({ ...made.previous, paceFresh: false });
    return { status: "stopped" };
  }
  const tended = tendedSchema.safeParse(outcome.result).data?.tended;
  learnSoil(context.soil, plot, tended);
  const after = tended?.after;
  const left = skippedCells(tended?.skipped);
  const crops = Object.entries(after?.crops ?? {});
  const growth = after === undefined || cropBlock === null ? null : cropStage(after.crops, after.ripeAge?.[cropBlock], cropBlock);
  const state: FarmState = {
    planted: crops.reduce((sum, [, count]) => sum + count, 0),
    ripe: crops.filter(([key]) => key.endsWith(" ripe")).reduce((sum, [, count]) => sum + count, 0),
    empty: after?.emptyFarmland ?? 0,
    ...(growth !== null && growth),
    ...(after?.dryFarmland !== undefined && { dry: after.dryFarmland }),
    ...(after?.lower !== undefined && { lower: after.lower }),
    // Farmland lost since the last tend: only a known farm has a last tend to lose it since (a new farm's first tend has none).
    ...(made.previous !== undefined && tended?.before?.untilled !== undefined && { lost: tended.before.untilled }),
  };
  const snapshot = await context.runtime.status();
  if (after !== undefined) {
    const ripe = growth === null ? undefined : firstRipeIn(plot.size, isWatered(after), growth.stage, growth.ripeAge);
    context.rememberFarm?.({ crop, size: plot.size, centre: plot.water, madeAt: made.madeAt, tendedAt: new Date().toISOString(), state, dimension: snapshot.dimension, firstRipeIn: ripe, paceFresh: true });
  }
  // Why farmland stays empty, as the step that fixes it (live 2026-10-03: told only "4 farmland empty", the model
  // tended the farm three more times).
  const seeds = carried(snapshot, crop);
  const empty = state.empty > 0 && seeds === 0
    ? `${state.empty} farmland empty because you carry no ${crop}: get_items ${crop} ${state.empty}, then farm again to plant them`
    : `${state.empty} farmland empty`;
  const growing = describeStage(state);
  const summary = `${state.planted} planted, ${state.ripe} ripe, ${empty}${growing === "" ? "" : `, ${growing}`}`;
  const known = made.previous !== undefined;
  if (outcome.status === "succeeded") return { status: "done", detail: `${doneDetail}: ${harvestedText(tended, known, false)}${summary}` };
  if (outcome.status === "partial") return { status: "done", partly: true, detail: `${doneDetail}, partly: ${harvestedText(tended, known, true)}${summary}; ${left ?? outcome.error ?? ""}` };
  // The rest of the farm was tended and only its middle is dry: part done, the fix named (plan 2026-12-20-farm-by-home-a2 T4).
  if (onlyMiddleLeft(outcome.error, tended?.skipped, plot.water)) return { status: "done", partly: true, detail: `${doneDetail}, partly: ${harvestedText(tended, known, true)}${summary}; its middle at ${plot.water.x} ${plot.water.y} ${plot.water.z} has no water (it is gone): farm it again carrying a water_bucket to pour it back` };
  // Ground of air: the plot hangs in a cave or over a pit (live 2026-10-09: Ayla, in a cave at y 10, farmed "near my
  // current position" 20 times, each "25 not tillable (air)").
  const noGround = (tended?.skipped?.["not tillable (air)"]?.length ?? 0) >= plot.size * plot.size
    ? `; there is no ground at y ${plot.water.y} here (a cave or a pit): farm on grass or dirt under the open sky, at its height`
    : "";
  return { status: "failed", detail: `farming the ${crop} plot around ${plot.water.x} ${plot.water.y} ${plot.water.z} stopped: ${left === null ? (outcome.error ?? outcome.status) : `${summary}; ${left}`}${noGround}` };
}
