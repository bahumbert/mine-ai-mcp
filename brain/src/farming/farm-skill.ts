import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import { askerWay } from "../asker-words.ts";
import { z } from "zod";
import { blocksPlot, insideColumns, sameOwner } from "../../../src/world/plots.ts";
import { FARM_RANGE, type Step } from "../actions.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { tookGround } from "../chat-place.ts";
import { levelBox, LIQUIDS } from "../building/terrain.ts";
import { buildLevel, farmSoilTest } from "../land/build-level.ts";
import { findPlot, noRoomWhy, plotName, type PlotWish } from "../land/places.ts";
import { horizontal, ownPlots, ruleRow, sameCentre, sameDimension as inDimension, spotKey, type Plot } from "../land/plots.ts";
import { protectBuilt, protectPlot, releasePlot } from "../land/reserve.ts";
import { carriesFamily } from "../inventory-room.ts";
import type { FarmState, KnownFarm } from "../memory.ts";
import type { BotSnapshot, Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { BodyStopped } from "../runtime-stopped.ts";
import { firstOfOwnSeed } from "../gathering/how-to-get.ts";
import { claimsOver, claimsToKeepOff, describeClaimBlocker, ignoreClaimsClause, withPeerAreas } from "../protected-areas.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { levelZone, planLevelFor } from "../skills/level-zone.ts";
import { answered } from "../skills/step-outcome.ts";
import { overlapsOf } from "../skills/protected-areas.ts";
import { houseReserve, walkKeeping } from "../walks.ts";
import { growFarm, growthNote, whenFull } from "./farm-growth.ts";
import { farmsIn, isPosition, keptFarmsText, NEEDS_CROP, newFarmRefusal, positionClause, takeUpFarm, tendHow, tendNamed, WALK_RANGE, type MadePlot } from "./farm-take-up.ts";
import { cropStage, describeStage } from "./growth.ts";
import { firstRipeIn, isWatered } from "./growth-rule.ts";
import { FARM_SIZES, farmBox, farmPlot, type FarmPlot, type FarmSize } from "./plot.ts";
import { chooseSite, farmStandsOnSoil, SITE_RADIUS, type TillFacts } from "./site.ts";

/** Seeds suggested when she carries none: enough to start, the farm grows from its own harvests. */
const STARTING_SEEDS = 16;
/** The clause a made farm's detail adds: where a farm goes (plan 2026-12-22-one-farm-per-order Task 1, step 5). */
export const OWN_LAND = "on your own land, the only ground a farm goes on";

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

/** How many of `item` the bot carries. */
export function carried(snapshot: BotSnapshot, item: string): number {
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

/** The result without its `whole` mark: the step has work of its own beyond the tend that set it. */
const notWhole = ({ whole: _covered, ...rest }: SkillResult & { readonly whole?: true }): SkillResult => rest as SkillResult;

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

/** The farms a farm step with no place named may tend from `position`, nearest first: of this dimension, their middle within {@link FARM_RANGE}. */
export function farmsInReach(farms: readonly KnownFarm[], position: Position, dimension: string): KnownFarm[] {
  return farmsIn(farms, dimension)
    .filter((farm) => horizontal(farm.centre, position) <= FARM_RANGE)
    .sort((a, b) => horizontal(a.centre, position) - horizontal(b.centre, position));
}

/**
 * Makes a crop farm the way a player starts one, or tends one she made (ADR-014): near a farm she knows (within
 * {@link FARM_RANGE} of its middle), and with no place named, that farm is tended, so ripe crops are harvested and
 * replanted; else a farm plot of hers with no note is taken up, or a new plot beside her land is reserved, leveled,
 * watered in its middle from a bucket, tilled and planted. A `beside` that names a farm (its plot's name, or a position in
 * its field) tends that farm, or is refused as it, and never makes a new one (plan 2026-12-22-one-farm-per-order Task 1).
 * When to farm, where and what to plant are the model's choices (Rule #0).
 */
export async function farm(context: SkillContext, step: Extract<Step, { skill: "farm" }>): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  // A step naming a farm by its plot's name or a position in it tends that farm, or is refused as it (never made again).
  if (step.beside !== undefined) {
    const named = await tendNamed(context, snapshot, step);
    if (named !== null) return named;
  }
  // A step that names a place asks for a new farm there: the farm it stands by is not tended for it.
  if (step.beside === undefined && step.side === undefined) {
    const known = await farmOnSoil(context, farmsInReach(context.farms ?? [], snapshot.position, snapshot.dimension));
    if (known !== undefined) return tendKnown(context, snapshot, known, step);
  }
  const wish: PlotWish = { ...(step.beside !== undefined && { beside: step.beside }), ...(step.side !== undefined && { side: step.side }) };
  return newFarm(context, snapshot, step.crop, wish, step.size, false, step.ignore_claims);
}

/**
 * A new farm of `crop` on a new plot beside the land, at `wish` (empty: a farm plot with no note is taken up first, else the place of least work): reserved, then made.
 * The farm step makes one when it knows no farm here, and a full farm with seeds left does (`whenFull`), except under an order.
 * Others' sign claims are kept off unless `ignoreClaims` (the step's `ignore_claims`, spec 2026-11-25-sign-claims D6).
 */
export async function newFarm(context: SkillContext, snapshot: BotSnapshot, crop: string | undefined, wish: PlotWish, asked: FarmSize | undefined, short = false, ignoreClaims?: boolean): Promise<SkillResult> {
  // A position named as "beside" is no plot's name: a failed answer says what a new farm's place takes, and the farms of this
  // dimension, except when the farms kept are the refusal, which names them already (plan 2026-12-22-one-farm-per-order Task 1).
  const clause = wish.beside !== undefined && isPosition(wish.beside) ? positionClause(farmsIn(context.farms ?? [], snapshot.dimension)) : "";
  const refused = await newFarmRefusal(context, snapshot);
  if (refused !== null) return { status: "failed", detail: refused.farmsKept ? refused.detail : clause + refused.detail };
  const made = await placeFarm(context, snapshot, crop, wish, asked, short, ignoreClaims);
  return made.status === "failed" ? { ...made, detail: clause + made.detail } : made;
}

/** The new farm once it is not refused: its crop checked, its plot found and reserved, then made (or its own plot taken up). */
async function placeFarm(context: SkillContext, snapshot: BotSnapshot, crop: string | undefined, wish: PlotWish, asked: FarmSize | undefined, short: boolean, ignoreClaims: boolean | undefined): Promise<SkillResult> {
  if (crop === undefined) return { status: "failed", detail: NEEDS_CROP };
  // A new farm starts at the smallest size unless the step gives one (spec D2; growing it is a later step).
  const size = asked ?? FARM_SIZES[0];
  const claims = claimsToKeepOff(context, ignoreClaims);
  const found = await findPlot(context, "farm", wish, (spots, land) => chooseSpot(context, spots, size, snapshot.dimension, land, claims), short, (inTheWay) => noRoomWhy(context.self, inTheWay, claims), (context.farms ?? []).length === 0 ? `or send ${JSON.stringify({ skill: "farm", crop })} alone, with no "beside" and no "side": the step finds the place itself` : undefined);
  if (context.signal.aborted) return { status: "stopped" };
  if ("refused" in found) return { status: "failed", detail: found.refused };
  // An own farm plot chosen here has no note (`findPlot` offers it first): its farm is taken up, never made over.
  const own = found.land.find((plot) => plot.kind === "farm" && sameCentre(plot.centre, found.centre));
  return own === undefined ? makeFarm(context, snapshot, farmPlot(found.centre, size), crop, found.land, ignoreClaims) : takeUpFarm(context, own, crop, found.land, size);
}

/**
 * The row of a spot's soil: a place takes the row of the plot it lies beside, which is that plot's soil (a farm) or the
 * feet row over it (a home). The spot's own block tells them apart: solid or water is the ground itself.
 */
async function soilRowAt(runtime: SkillContext["runtime"], spot: Position): Promise<number> {
  const area = await runtime.blocksIn(spot, spot);
  const block = area.blocks.get(`${spot.x},${spot.y},${spot.z}`);
  const ground = block !== undefined && (LIQUIDS.has(block) || area.kinds[block]?.solid === true);
  return ground ? spot.y : spot.y - 1;
}

/**
 * The ground of a new farm among the spots `findPlot` offers, best first. A farm plot of the bot's own with no note is
 * chosen on its own middle (`newFarm` then takes it up), and a spot the survey counted is taken as it is (the count checked the soil after its digs).
 * Any other spot gets the ground check of `chooseSite`, from its soil row, which moves the farm only to another spot of
 * the list.
 */
async function chooseSpot(context: SkillContext, spots: readonly Position[], size: FarmSize, dimension: string, land: readonly Plot[], claims: readonly SignClaimFact[]): Promise<{ readonly centre: Position } | { readonly refused: string; readonly byOthers?: true }> {
  // `findPlot` offers at least one spot.
  const first = spots[0]!;
  const self = context.self ?? "";
  const areas = await context.runtime.protectedRegions();
  const ownPlot = ownPlots(areas, self, dimension).some((plot) => plot.kind === "farm" && sameCentre(plot.centre, first));
  // The other bots' areas near the spot are kept clear of as her own store's rows are (plan 2026-11-25-sign-claims-a3
  // T14); none is read while the runtime's setting for sibling files is off, and a failed read leaves the check to her own.
  const peers = await withPeerAreas([], context.runtime, first);
  // A counted spot another's sign claims, or another bot's area holds, is judged again, by the ground check below.
  const firstBox = farmBox(farmPlot(first, size));
  const counted = context.landSurvey?.judged("farm", first) === true && claimsOver(claims, firstBox).length === 0 && overlapsOf(peers, firstBox).length === 0;
  if (ownPlot || counted) return { centre: first };
  // A held spot is not moved to: the offered ones are the spots not held, unless the first is held (then all, as before).
  const survey = context.landSurvey;
  const firstHeld = survey !== undefined && survey.heldSpot("farm", land, first);
  const offered = new Set(spots.filter((spot) => firstHeld || survey === undefined || !survey.heldSpot("farm", land, spot)).map(spotKey));
  const blocking = [...areas.filter((area) => inDimension(area, dimension) && blocksPlot(ruleRow(area, dimension), self)), ...peers];
  const asked = farmPlot({ ...first, y: await soilRowAt(context.runtime, first) }, size);
  const site = await chooseSite(context.runtime, asked, context.soil, blocking, {
    // A farm box is as wide on each side of its water: its middle is the farm's.
    holds: (box) => offered.has(spotKey({ x: (box.min.x + box.max.x) / 2, y: box.min.y, z: (box.min.z + box.max.z) / 2 })),
    refusal: `no ground to farm on a place touching your land within ${SITE_RADIUS} blocks of ${first.x} ${asked.water.y + 1} ${first.z}: name another place with "beside" and "side"`,
    advice: (learned) => `name another place with "beside" and "side", on ${learned ? "ground a hoe tills" : "grass or dirt"} under the open sky`,
  }, claims);
  if (!("refusal" in site)) return { centre: site.plot.water };
  // Claims alone in the way are a default the step may override; with no clear plot, an order's asker hears why (T5a).
  const claimsOnly = site.claimed !== undefined && site.overlaps === undefined;
  const asker = context.requester && (site.claimed ?? site.overlaps) !== undefined ? `; ${askerWay(context.requester)}` : "";
  return { refused: `${site.refusal}${claimsOnly ? ignoreClaimsClause("farm here") : ""}${asker}`, ...((site.claimed ?? site.overlaps) !== undefined && { byOthers: true as const }) };
}

/** The farm of `plot`: its items checked, the walk there, then its plot reserved and the farm made (`plot.keep`: a dry one again). */
export async function makeFarm(context: SkillContext, snapshot: BotSnapshot, plot: MadePlot, asked: string, land: readonly Plot[], ignoreClaims?: boolean): Promise<SkillResult> {
  const planting = await plantingItem(context.runtime, asked);
  if ("failure" in planting) return { status: "failed", detail: planting.failure };
  const crop = planting.item;
  const what = `a ${plot.size}x${plot.size} ${crop} farm`;
  const { water } = plot;
  const waterKey = `${water.x},${water.y},${water.z}`;
  const middleBefore = (await context.runtime.blocksIn(water, water)).blocks.get(waterKey);
  const hasHoe = carriesFamily(snapshot.inventory, "hoe");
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
  // Water already in its middle, or farmland kept from a dry one: a farm stood here before this step.
  const standing = middleBefore === "water" || plot.keep !== undefined;

  if (horizontal(snapshot.position, water) > WALK_RANGE) {
    context.progress?.(`walking to the site of ${what} at ${water.x} ${water.y} ${water.z}`);
    // An unfinished house's blocks are kept on the way: the walk may lay a spare, never what its walls and roof still take.
    const { keep, bill } = await houseReserve(context);
    const there = await walkKeeping(context, { x: water.x, y: water.y + 1, z: water.z }, `Walk to the site of ${what}.`, keep, bill, 3);
    if (context.signal.aborted) return { status: "stopped" };
    if (there.status !== "succeeded") return { status: "failed", detail: `could not reach the site of ${what}: ${there.error ?? there.status}` };
  }
  // A new farm keeps off others' claims before anything is protected or dug; one that stood before is made again.
  const claimed = standing ? [] : claimsOver(claimsToKeepOff(context, ignoreClaims), farmBox(plot));
  if (claimed.length > 0) return { status: "failed", detail: `the site of ${what} (middle at ${water.x} ${water.y + 1} ${water.z}) overlaps ${claimed.map(describeClaimBlocker).join("; ")}; name another place with "beside" and "side"${ignoreClaimsClause("farm here")}` };
  return withNote(await reserveAndMake(context, plot, crop, what, land, standing), planting.note);
}

/**
 * The farm's plot and the box in it reserved before the first change (her own gathering never digs or tramples into
 * them, ADR-012), then the farm made there. A farm that is not done gives both back (live 2026-10-03: a worn-out shovel
 * stopped the leveling, the plot stayed protected, and every new try from a step aside was refused over it), but never
 * those of a farm that stood before the step.
 */
async function reserveAndMake(context: SkillContext, plot: MadePlot, crop: string, what: string, land: readonly Plot[], standing: boolean): Promise<SkillResult> {
  const reason = `Keep my own digging out of the ${crop} farm I am making.`;
  let giveBack: Plot | undefined;
  let result: SkillResult = { status: "stopped" };
  try {
    const reserved = await protectPlot(context, "farm", plot.water, `farm ${crop} plot`, reason, context.self);
    if ("refused" in reserved) return { status: "failed", detail: `could not protect the site of ${what}: ${reserved.refused}` };
    if (reserved.created || !standing) giveBack = reserved.plot;
    const box = await protectBuilt(context, reserved.plot, farmBox(plot), `farm ${crop}`, reason, context.self);
    if (box.status === "failed") return { status: "failed", detail: `could not protect the site of ${what}: ${box.error}` };
    result = await prepareAndPlant(context, plot, crop, what, reserved.plot, land);
    return result;
  } finally {
    if (giveBack !== undefined && result.status !== "done") await releasePlot(context, giveBack);
  }
}

/** The bot's own rows the farm's leveling may dig in: its plot, the boxes on it, and an own box around the whole plot (the plot rule lets one hold a plot). */
export function ownRegionsOf(areas: readonly ProtectedArea[], self: string, plot: Plot): number[] {
  return areas
    .filter((area) => area.regionId === plot.regionId || (area.plot === undefined && sameOwner(area.owner, self) && (insideColumns(area, plot) || insideColumns(plot, area))))
    .map((area) => area.regionId);
}

/**
 * The farm's ground leveled with the survey's own call (`buildLevel`); null once it is level. A ground that refuses it
 * (a protected area over it, or a platform in the air) holds the place out of the room line for a while.
 */
async function levelFarm(context: SkillContext, plot: MadePlot, what: string, held: Plot, land: readonly Plot[]): Promise<SkillResult | null> {
  const { zone, level, options } = buildLevel("farm", plot.water, plot.size, farmSoilTest(context.soil));
  const ownRegions = ownRegionsOf(await context.runtime.protectedRegions(), context.self ?? "", held);
  const leveled = await levelZone(context, zone, level, `the site of ${what}`, { ...options, ...(plot.keep && { keep: plot.keep }) }, [], ownRegions);
  if (leveled.status === "done") return null;
  if (leveled.status === "stopped" || context.signal.aborted) return { status: "stopped" };
  // Read again rather than told from the text: a missing tool or fill is no refusal of the ground.
  const covered = overlapsOf(await context.runtime.protectedRegions(), levelBox(zone, level), ownRegions).length > 0;
  const refused = covered || (await planLevelFor(context.runtime, zone, level, options)).floating;
  if (refused) context.landSurvey?.hold("farm", land, plot.water, true);
  // The leveling's own advice names a height or a zone, which a farm step does not take.
  const next = refused ? `; a farm takes no height or zone: name another place with "beside" and "side"` : "";
  return { status: "failed", detail: `could not level the site of ${what}: ${leveled.detail}${next}` };
}

/** A reserved new plot leveled, watered in its middle, tilled and planted. */
async function prepareAndPlant(context: SkillContext, plot: MadePlot, crop: string, what: string, held: Plot, land: readonly Plot[]): Promise<SkillResult> {
  const { water } = plot;
  const waterKey = `${water.x},${water.y},${water.z}`;
  context.progress?.(`making ${what}: leveling its ground`);
  // The middle cell is left as it is: water already there stays, the hole for the water is dug next. The fill is dirt,
  // soil a hoe can till (live 2026-10-03: hollows filled with spare cobblestone were "not tillable").
  const unlevel = await levelFarm(context, plot, what, held, land);
  if (unlevel !== null) return unlevel;
  // Standing: its place is held no more.
  context.landSurvey?.clearHold("farm", land, water);

  const middle = (await context.runtime.blocksIn(water, water)).blocks.get(waterKey);
  if (middle !== "water") {
    if (middle !== undefined && middle !== "air") {
      // An air cell of build_structure, which works inside her own farm region (live 2026-10-03: collect_block refused
      // the hole there, the farm being protected before it is dug).
      const hole = { blocks: [{ x: water.x, y: water.y, z: water.z, block_name: DIG_CLEAR_BLOCK }], remove_wrong_blocks: true };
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
  const place = `${water.x} ${water.y} ${water.z}`;
  // The new farm is told by the name its plot has among the bot's farm plots, the one a later "beside" takes.
  const farms = land.some((other) => other.regionId === held.regionId) ? land : [...land, held];
  const told = plot.keep === undefined ? `made ${what} around ${place}, your ${plotName(held, farms)}, ${OWN_LAND}` : `found your ${crop} farm again around ${place}`;
  return tookGround(await tend(context, plot, crop, crop, { madeAt: now, standing: plot.keep !== undefined }, told));
}

/**
 * A known farm's tend, then its growth when the tend left it whole and no `"grow": false` (plan 2026-12-21-farm-grows Task
 * G1b): the growth takes the seeds the tend left, and its note joins the tend's. For the seeds left on a farm that is full
 * or cannot grow, another farm with room is named, or a new one made (Task G2), except under an order: then the seeds stay
 * with the bot (plan 2026-12-22-live-test-faults Task 3). The step's status stays the tend's.
 */
export async function tendKnown(context: SkillContext, snapshot: BotSnapshot, known: KnownFarm, step: Extract<Step, { skill: "farm" }>): Promise<SkillResult> {
  const plot = farmPlot(known.centre, known.size as FarmPlot["size"]);
  const planting = step.crop === undefined ? { item: known.crop, note: "" } : await plantingItem(context.runtime, step.crop);
  if ("failure" in planting) return { status: "failed", detail: planting.failure };
  const wanted = planting.item;
  // Planting is asked only with the item carried: without it the harvest still replants its own cells from the drops.
  const plant = carried(snapshot, wanted) > 0 ? wanted : null;
  const pourNote = await pourBackWater(context, snapshot, plot, known.crop);
  if (pourNote === "stopped") return { status: "stopped" };
  context.progress?.(`tending my ${known.crop} farm: harvesting what is ripe and replanting`);
  const first = await tendPlot(context, plot, known.crop, plant, { madeAt: known.madeAt, previous: known }, `tended your ${known.crop} farm around ${known.centre.x} ${known.centre.y} ${known.centre.z}`);
  const tended = withNote(withPourNote(first.result, pourNote), planting.note);
  const grows = !context.signal.aborted && first.result.status === "done" && first.result.partly !== true && first.state?.empty === 0 && step.grow !== false && wanted === known.crop;
  if (!grows) return noNewFarm(context, snapshot, tended);
  // Read after the tend: the seeds the harvest gave count.
  const after = await context.runtime.status();
  const grown = await growFarm(context, after, known, step.size, first.state?.lost);
  // A ring grown, failed or left for a hoe is more work of the step than the tend's `whole` covers; so is the seeds' rest.
  const noted = withNote(grown.kind === "none" || grown.kind === "full" || grown.kind === "blocked" ? tended : notWhole(tended), growthNote(grown));
  if ((grown.kind !== "full" && grown.kind !== "blocked") || carried(after, known.crop) === 0 || context.signal.aborted) return noNewFarm(context, after, noted);
  const full = await whenFull(context, after, known, grown.plot, grown.kind === "full" ? "largest" : "blocked");
  // The note names a farm made or refused, or the step for the seeds left: not whole.
  const told = withNote(notWhole(noted), full.note);
  if (full.built === true) return tookGround(told);
  return full.made === true ? told : noNewFarm(context, after, told);
}

/**
 * A done tend that made no farm says so: asked for a second farm, the model tended the first and took it as made (bench `two`, plan a2 Task a2-6).
 * A failed protected-regions read keeps the tend's own answer: the note is extra, the tend already happened. A body stopped
 * during the read still ends the action (`BodyStopped` is rethrown).
 */
async function noNewFarm(context: SkillContext, snapshot: BotSnapshot, result: SkillResult): Promise<SkillResult> {
  if (result.status !== "done" || result.partly === true || context.signal.aborted) return result;
  let kept: string | null;
  try {
    kept = await keptFarmsText(context, await context.runtime.protectedRegions(), snapshot);
  } catch (error) {
    if (error instanceof BodyStopped) throw error;
    return result;
  }
  return withNote(result, kept === null ? 'no new farm was made (a new one takes "beside" and "side" of a place of the room line)' : "no new farm was made");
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
  context.progress?.(`tending my ${crop} farm: pouring the water back in its middle`);
  const poured = await context.body.act("use_bucket", { action: "pour", liquid: "water", x: water.x, y: water.y, z: water.z }, `Pour the water back in the middle of your ${crop} farm.`, { signal: context.signal });
  if (context.signal.aborted) return "stopped";
  return poured.status === "succeeded" ? "" : `could not pour the water back: ${poured.error ?? poured.status}`;
}

/** A failed pour back is named in the tend's result; the tend itself went on, so its status stands. */
function withPourNote(result: SkillResult, note: string): SkillResult {
  return note === "" || result.status === "stopped" ? result : notWhole({ ...result, detail: `${result.detail}; ${note}` });
}

/** The skipped cells of a tend by reason, without the `growing` and `water` ones: the cells a tend left and could have tilled. */
function leftCells(skipped: Readonly<Record<string, readonly { x: number; z: number }[]>> | undefined): [string, readonly { x: number; z: number }[]][] {
  return Object.entries(skipped ?? {}).filter(([reason]) => reason !== "growing" && reason !== "water");
}

/**
 * A tend the runtime answered incomplete (`[TEND_INCOMPLETE]`) whose every cell left as it was, other than a growing
 * or watered one, is at the plot's middle: the middle's water is gone, and the rest of the farm was tended.
 */
function onlyMiddleLeft(error: string | null | undefined, skipped: Readonly<Record<string, readonly { x: number; z: number }[]>> | undefined, middle: Position): boolean {
  if (!error?.startsWith("[TEND_INCOMPLETE]")) return false;
  const left = leftCells(skipped).flatMap(([, cells]) => cells);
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

/** What a tend of the plot says: its step result, whether it grew the ring, and the farm as it stands (null when the runtime gave no farm). */
export interface TendOutcome {
  readonly result: SkillResult;
  readonly grown: boolean;
  readonly state: FarmState | null;
}

/** One `tend_crops` over the plot, then the farm remembered as it stands; its step result only. */
async function tend(context: SkillContext, plot: FarmPlot, crop: string, plant: string | null, made: TendMade, doneDetail: string): Promise<SkillResult> {
  return (await tendPlot(context, plot, crop, plant, made, doneDetail)).result;
}

/** What a tend is asked to remember: the farm's made time and last state, and whether a partial tend remembers it (`"if-grown"`: only a grown ring). */
export interface TendMade {
  readonly madeAt: string;
  readonly previous?: KnownFarm;
  readonly lost?: number;
  /** A farm that stood before this step, with no note: its harvest is told, as a known farm's is. */
  readonly standing?: boolean;
  readonly remember?: "always" | "if-grown";
}

/**
 * A partial tend grew its ring when it left out only seeds: every skipped reason but `growing` and `water` says
 * `no <crop> left` (spec D2). A tend that left a cell it could not till did not. A stalled tend (`[TEND_STALLED]`) with
 * no skipped reason left is not grown: the caller checks that the tend answered incomplete.
 */
export function leftOnlySeeds(skipped: Readonly<Record<string, readonly { x: number; z: number }[]>> | undefined, crop: string): boolean {
  return leftCells(skipped).every(([reason]) => reason === `no ${crop} left`);
}

/** One `tend_crops` over the plot: the step result, whether the ring grew, and the farm remembered as it stands. */
export async function tendPlot(context: SkillContext, plot: FarmPlot, crop: string, plant: string | null, made: TendMade, doneDetail: string): Promise<TendOutcome> {
  const input = { x1: plot.min.x, z1: plot.min.z, x2: plot.max.x, z2: plot.max.z, y: plot.water.y, water: { x: plot.water.x, z: plot.water.z }, ...(plant !== null && { plant }) };
  // Resolved before the tend: the farm's own crop block is what its stage is the mean age of.
  const cropBlock = await plantedBlock(context.runtime, crop);
  const outcome = await context.body.act("tend_crops", input, `Farm my ${crop} plot.`, { signal: context.signal });
  // A tend that answered (done or part done) is the step's result even when a stop came after it (plan 2026-12-20-goal-met-reads-done Task 6c).
  if ((context.signal.aborted || outcome.status === "cancelled") && !answered(outcome)) {
    if (made.previous !== undefined) context.rememberFarm?.({ ...made.previous, paceFresh: false });
    return { result: { status: "stopped" }, grown: false, state: null };
  }
  const tended = tendedSchema.safeParse(outcome.result).data?.tended;
  learnSoil(context.soil, plot, tended);
  // Farmland lost since the last tend: only a known farm has one (a new farm's first tend has none); a grown ring's note takes its first tend's.
  const lost = made.lost ?? (made.previous === undefined ? undefined : tended?.before?.untilled);
  const after = tended?.after;
  const crops = Object.entries(after?.crops ?? {});
  const growth = after === undefined || cropBlock === null ? null : cropStage(after.crops, after.ripeAge?.[cropBlock], cropBlock);
  const state: FarmState = {
    planted: crops.reduce((sum, [, count]) => sum + count, 0),
    ripe: crops.filter(([key]) => key.endsWith(" ripe")).reduce((sum, [, count]) => sum + count, 0),
    empty: after?.emptyFarmland ?? 0,
    ...(growth !== null && growth),
    // Farmland a tend that saw water finds is hydrated by it, not dry (a runtime that sends no water keeps its count).
    ...(after?.dryFarmland !== undefined && { dry: after.water !== undefined && isWatered(after) ? 0 : after.dryFarmland }),
    ...(after?.lower !== undefined && { lower: after.lower }),
    ...(lost !== undefined && { lost }),
  };
  const snapshot = await context.runtime.status();
  // Grown: the tend planted the whole ring, or an incomplete tend (not a stall) left out only seeds (spec D2). A partial tend that did not grow it is not remembered under "if-grown".
  const grown = outcome.status === "succeeded" || (outcome.status === "partial" && outcome.error?.startsWith("[TEND_INCOMPLETE]") === true && leftOnlySeeds(tended?.skipped, crop));
  if (after !== undefined && (made.remember !== "if-grown" || grown)) {
    const ripe = growth === null ? undefined : firstRipeIn(plot.size, isWatered(after), growth.stage, growth.ripeAge);
    context.rememberFarm?.({ crop, size: plot.size, centre: plot.water, madeAt: made.madeAt, tendedAt: new Date().toISOString(), state, dimension: snapshot.dimension, firstRipeIn: ripe, paceFresh: true });
  }
  // Why farmland stays empty, as the step that fixes it (live 2026-10-03: told only "4 farmland empty", the model
  // tended the farm three more times).
  const seeds = carried(snapshot, crop);
  // The farm is only part planted: the same step plants the rest once the seeds are carried.
  const more = state.empty > 0 && seeds === 0;
  const empty = more
    ? `${state.empty} farmland empty because you carry no ${crop}: get_items ${crop} ${state.empty}, then ${tendHow(plot.water)} to plant them`
    : `${state.empty} farmland empty`;
  const growing = describeStage(state);
  const summary = `${state.planted} planted, ${state.ripe} ripe, ${empty}${growing === "" ? "" : `, ${growing}`}`;
  const known = made.previous !== undefined || made.standing === true;
  const told = stepResult({ outcome, tended, plot, crop, doneDetail, summary, known });
  // Nothing of the tend is left only when the farm, read after it, is planted in every cell (spec 2026-12-26-l7-goal-end D1).
  const left = more ? { goesOn: `empty ${state.empty}` } : outcome.status === "succeeded" && after !== undefined && state.empty === 0 ? { whole: true as const } : {};
  const result = told.status === "done" ? { ...told, ...left } : told;
  return { result, grown, state: after === undefined ? null : state };
}

/** What the step result of a tend that answered is made of. */
interface StepResultInput {
  readonly outcome: { status: string; error?: string | null };
  readonly tended: z.infer<typeof tendedSchema>["tended"] | undefined;
  readonly plot: FarmPlot;
  readonly crop: string;
  readonly doneDetail: string;
  readonly summary: string;
  readonly known: boolean;
}

/** The step result of a tend that answered: done, part done with its fix named, or failed with its cause. */
function stepResult({ outcome, tended, plot, crop, doneDetail, summary, known }: StepResultInput): SkillResult {
  const left = skippedCells(tended?.skipped);
  if (outcome.status === "succeeded") return { status: "done", detail: `${doneDetail}: ${harvestedText(tended, known, false)}${summary}` };
  if (outcome.status === "partial") return { status: "done", partly: true, detail: `${doneDetail}, partly: ${harvestedText(tended, known, true)}${summary}; ${left ?? outcome.error ?? ""}` };
  // The rest of the farm was tended and only its middle is dry: part done, the fix named (plan 2026-12-20-farm-by-home-a2 T4).
  if (onlyMiddleLeft(outcome.error, tended?.skipped, plot.water)) return { status: "done", partly: true, detail: `${doneDetail}, partly: ${harvestedText(tended, known, true)}${summary}; its middle at ${plot.water.x} ${plot.water.y} ${plot.water.z} has no water (it is gone): ${tendHow(plot.water)} carrying a water_bucket to pour it back` };
  // Ground of air: the plot hangs in a cave or over a pit (live 2026-10-09: Ayla, in a cave at y 10, farmed "near my
  // current position" 20 times, each "25 not tillable (air)").
  const noGround = (tended?.skipped?.["not tillable (air)"]?.length ?? 0) >= plot.size * plot.size
    ? `; there is no ground at y ${plot.water.y} here (a cave or a pit): farm on grass or dirt under the open sky, at its height`
    : "";
  return { status: "failed", detail: `farming the ${crop} plot around ${plot.water.x} ${plot.water.y} ${plot.water.z} stopped: ${left === null ? (outcome.error ?? outcome.status) : `${summary}; ${left}`}${noGround}` };
}
