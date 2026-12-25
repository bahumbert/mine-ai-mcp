// pen-plot: a pen's plot (plan 2026-12-21-land-plots-w2 Task 10): its place on the land, the reservation, the levelling, the give-back.
import { isAir } from "../../../src/world/block-classification.ts";
import { PEN_SIZES, type PenPlan } from "../building/pen.ts";
import { choosePenSite, isFlatSite, penPlanBeside, penSitesBox, penSpotsReadBox, supportsStay, type IsJudged } from "../building/pen-site.ts";
import { levelBox } from "../building/terrain.ts";
import { buildLevel } from "../land/build-level.ts";
import { findPlot, type PlotWish } from "../land/places.ts";
import type { Plot } from "../land/plots.ts";
import { protectBuilt, protectPlot, releasePlot } from "../land/reserve.ts";
import type { KnownPen } from "../memory.ts";
import { claimsOver, claimsToKeepOff, describeClaimBlocker, ignoreClaimsClause, type Box } from "../protected-areas.ts";
import { areaKey, type BlockArea, type BotRuntime, type Position, type SignClaimFact } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { levelZone, planLevelFor } from "./level-zone.ts";
import { PEN_LABEL, PEN_REASON, cellText, fail, penPlotOf, penStep, penWords, regionOf } from "./pen-note.ts";
import { releaseArea } from "./protect-area.ts";

/** The place of a new pen: its plan, the middle its plot is centred on, and whether the survey judged its ground. */
export interface PenSite {
  readonly plan: PenPlan;
  readonly middle: Position;
  readonly judged: boolean;
  readonly land: readonly Plot[];
}

/** The ground of the spots not judged yet, read once; nothing to read when the first spot is judged. */
async function readSpots(runtime: BotRuntime, spots: readonly Position[], land: readonly Plot[], size: number, isJudged: IsJudged): Promise<BlockArea> {
  const box = penSpotsReadBox(spots, land, size, isJudged);
  return box === null ? { blocks: new Map(), kinds: {} } : runtime.blocksIn(box.min, box.max);
}

/** The sizes a new pen fits at one of the spots, read once over the biggest pen: a refusal says which ones, not "try a smaller size". */
async function sizesThatFit(runtime: BotRuntime, spots: readonly Position[], land: readonly Plot[], isJudged: IsJudged): Promise<number[]> {
  const area = await readSpots(runtime, spots, land, PEN_SIZES.max, isJudged);
  // A new pen is odd: an even size has no middle block for its plot.
  const sizes = Array.from({ length: PEN_SIZES.max - PEN_SIZES.min + 1 }, (_, index) => PEN_SIZES.min + index).filter((size) => size % 2 === 1);
  return sizes.filter((size) => "plan" in choosePenSite(spots, land, size, area, isJudged));
}

/** The spots whose levelled ground meets no claim of another's sign, and the claims that met one (none when there are no claims). */
function spotsClearOf(spots: readonly Position[], claims: readonly SignClaimFact[], size: number): { readonly spots: readonly Position[]; readonly met: readonly SignClaimFact[] } {
  if (claims.length === 0) return { spots, met: [] };
  const clear: Position[] = [];
  const met = new Set<SignClaimFact>();
  for (const spot of spots) {
    const claimed = claimsOver(claims, levelledGround(spot, size));
    if (claimed.length === 0) clear.push(spot);
    for (const claim of claimed) met.add(claim);
  }
  return { spots: clear, met: [...met] };
}

/** The box a new pen's levelling works in at a spot: the ground a sign claim must not meet to keep the spot (spec 2026-12-24-small-homes D7a). */
function levelledGround(spot: Position, size: number): Box {
  const { zone, level } = buildLevel("pen", spot, size);
  return levelBox(zone, level);
}

/**
 * The place of a new pen among the land's pen places (the wished one, or the first that takes a pen), reserving no pen plot.
 * Others' sign claims are kept off unless `ignoreClaims` (the step's `ignore_claims`, spec 2026-11-25-sign-claims D6).
 */
export async function findPenSite(context: SkillContext, wish: PlotWish, size: number, ignoreClaims?: boolean): Promise<PenSite | { readonly refused: string }> {
  const { runtime } = context;
  const isJudged: IsJudged = (spot) => context.landSurvey?.judged("pen", spot) === true;
  const claims = claimsToKeepOff(context, ignoreClaims);
  const found = await findPlot(context, "pen", wish, async (allSpots, land) => {
    const { spots, met } = spotsClearOf(allSpots, claims, size);
    if (spots.length === 0 && met.length > 0) return { refused: `the pen places here overlap ${met.map(describeClaimBlocker).join("; ")}${ignoreClaimsClause("build the pen")}`, groundUnjudged: true as const };
    const site = choosePenSite(spots, land, size, await readSpots(runtime, spots, land, size, isJudged), isJudged);
    if ("plan" in site) return { centre: site.middle };
    const fits = await sizesThatFit(runtime, spots, land, isJudged);
    return { refused: `size ${size} does not fit here: ${site.refused}; sizes that fit: ${fits.length === 0 ? "none" : fits.join(", ")}` };
  });
  if ("refused" in found) return found;
  // Asked before the reservation: a new plot makes the survey's counts stale.
  return { plan: penPlanBeside(found.land, found.centre, size), middle: found.centre, judged: isJudged(found.centre), land: found.land };
}

/** Reserves the pen's plot on its middle, then its fence box in it; a refused box gives the plot back. */
export async function reservePen(context: SkillContext, site: PenSite): Promise<{ readonly plot: Plot; readonly regionId: number } | { readonly refused: string }> {
  const reserved = await protectPlot(context, "pen", site.middle, PEN_LABEL, PEN_REASON, context.self);
  if ("refused" in reserved) return reserved;
  const box = await protectBuilt(context, reserved.plot, site.plan.box, PEN_LABEL, PEN_REASON, context.self);
  if (box.status === "succeeded") return { plot: reserved.plot, regionId: box.area.regionId };
  await releasePlot(context, reserved.plot);
  return { refused: box.error };
}

/** Frees the plot and the fence box of the pen a note names, and no other; a pen with no plot (built before plots) frees its box. */
export async function freePen(context: SkillContext, pen: KnownPen): Promise<SkillResult> {
  // A plot only known here may be one a cut give-back removed: released again, it is forgotten.
  const plot = penPlotOf(await context.runtime.protectedRegions(), pen, context.self) ?? penPlotOf(context.areas ?? [], pen, context.self);
  if (plot !== undefined) {
    const given = await releasePlot(context, plot);
    if (given.status !== "done") return given;
  }
  const region = regionOf(await context.runtime.protectedRegions(), pen, context.self);
  return region === undefined ? { status: "done", detail: "" } : releaseArea(context, region.regionId);
}

/** Whether the ground under and around the pen reads flat, dry, clear and loaded. */
async function readsFlat(runtime: BotRuntime, plan: PenPlan): Promise<boolean> {
  const box = penSitesBox([plan])!;
  return isFlatSite(await runtime.blocksIn(box.min, box.max), plan);
}

/** Holds a place whose ground refused out of the room line for a while, and says so: the step that asks again is the pen's own build. */
function holdPlace(context: SkillContext, site: PenSite, why: string, pen: Pick<KnownPen, "animal" | "size">, ignoreClaims: boolean): SkillResult {
  context.landSurvey?.hold("pen", site.land, site.middle);
  return fail(`${why}: send ${penStep(pen, "build", ignoreClaims)} again for another place`);
}

/**
 * Makes the ground of a reserved new pen ready for its fences: a judged place is levelled where it is not flat, with the
 * survey's own call (`buildLevel`), inside the pen's plot and fence box. A place whose ground refuses is held; a levelling
 * that fails otherwise (a tool or a block not got) holds nothing. Null once the ground is flat. `ignoreClaims` is the step's own: the
 * build a refusal names keeps it.
 */
export async function prepareGround(context: SkillContext, site: PenSite, ownRegions: readonly number[], pen: Pick<KnownPen, "animal" | "size">, ignoreClaims = false): Promise<SkillResult | null> {
  if (await readsFlat(context.runtime, site.plan)) return null;
  if (context.signal.aborted) return { status: "stopped" };
  const gate = cellText(site.plan.gate);
  if (!site.judged) return holdPlace(context, site, `the ground at gate ${gate} is no longer flat, dry and clear`, pen, ignoreClaims);
  const size = site.plan.inside.max.x - site.plan.inside.min.x + 1;
  const { zone, level, options } = buildLevel("pen", site.middle, size);
  const { plan, area, floating } = await planLevelFor(context.runtime, zone, level, options);
  if (context.signal.aborted) return { status: "stopped" };
  // A ground the levelling leaves unable to hold the fence is refused before any digging (plan 2026-12-22 Task 5).
  const filled = new Set(plan.batches.flat().filter((cell) => !isAir({ name: cell.block })).map(({ x, y, z }) => areaKey(x, y, z)));
  if (!floating && !supportsStay(area, site.plan, filled)) {
    return holdPlace(context, site, `the ground at gate ${gate} cannot be made flat, dry and clear by leveling`, pen, ignoreClaims);
  }
  let groundRefused = false;
  const onGroundRefused = (): void => {
    groundRefused = true;
  };
  const levelled = await levelZone(context, zone, level, `${penWords(pen)}'s ground`, { ...options, onGroundRefused, progressName: `${penWords(pen, { whose: "my" })}'s ground` }, [], ownRegions);
  if (levelled.status === "stopped" || context.signal.aborted) return { status: "stopped" };
  if (levelled.status === "failed") {
    const why = `could not level the ground of ${penWords(pen, { size })}: ${levelled.detail}`;
    return groundRefused ? holdPlace(context, site, why, pen, ignoreClaims) : fail(`${why}: see to that, then send ${penStep(pen, "build", ignoreClaims)} again`);
  }
  return await readsFlat(context.runtime, site.plan) ? null : holdPlace(context, site, `the ground at gate ${gate} is still not flat, dry and clear after leveling`, pen, ignoreClaims);
}
