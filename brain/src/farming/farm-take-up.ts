/**
 * A farm of the bot's own is taken up, never made again (plan 2026-12-22-level6-d-fixes-brain Task B7): the farms it keeps
 * in mind, why no new one may be made, an own farm plot with no note read back from what stands on it, and the farm a step
 * names by `beside`, tended or refused (plan 2026-12-22-one-farm-per-order Task 1).
 */
import { KNOWN_FARMS } from "../agent/agent-memory.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { tookGround } from "../chat-place.ts";
import { HOME_LIGHT_RANGE } from "../land/light-range.ts";
import { farmLand, farmMember, homeUnplotted, leftByMove, ownerWords, workedFarmPlots, type LandPlot } from "../land/farm-land.ts";
import { plotName, plotsNamed } from "../land/places.ts";
import { protectBuilt } from "../land/reserve.ts";
import { insideColumns } from "../../../src/world/plots.ts";
import { horizontal, landOutOfReach, sameCentre } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import type { KnownFarm } from "../memory.ts";
import type { BotRuntime, BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import { areaKey } from "../runtime-types.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { homeOutOfReach } from "../skills/light-zone.ts";
import { navigateInput } from "../skills/positions.ts";
import type { Step } from "../actions.ts";
import { plotField } from "./field.ts";
import { builtBoxesOf, keptCells } from "./farm-growth.ts";
import { carried, makeFarm, plantingItem, tendKnown } from "./farm-skill.ts";
import { tendHow, tendPlot } from "./farm-tend.ts";
import { farmBox, farmPlot, FARM_SIZES, type FarmPlot, type FarmSize } from "./plot.ts";
import { farmStandsOnSoil } from "./site.ts";

/** Farther than this from a farm's middle, she walks there before working it. */
export const WALK_RANGE = 8;
/** The clause the home's far texts say (spec D2): what the farm skill does there. */
export const FARM_WORKS = "a farm is made close to your home, never elsewhere";
/** The same clause when the far text is about the land: a farm goes beside the land, which a home-only bot has as its home plot. */
export const FARM_LAND_WORKS = "a farm is made beside your land, never elsewhere";
/** A `beside` that is a position: "x z" or "x y z"; the last number read is z. */
const POSITION = /^(-?\d+)[ ,]+(?:-?\d+[ ,]+)?(-?\d+)$/u;

/** What a step that would make a farm, or take a plot up, is answered with no crop. */
export const NEEDS_CROP = "a new farm needs a crop to plant: say which item (wheat_seeds, carrot, potato, beetroot_seeds)";

/** A farm to make; `keep`: the farmland of a dry farm taken up, which the leveling leaves, its plot never given back. */
export type MadePlot = FarmPlot & { readonly keep?: ReadonlySet<string> };

/** The farms noted in `dimension`; a note with none is of the bot's own. */
export function farmsIn(farms: readonly KnownFarm[], dimension: string): KnownFarm[] {
  return farms.filter((farm) => farm.dimension === undefined || sameDimension(farm.dimension, dimension));
}

/**
 * The farms of `dimension` the bot works from its home: a note of the land a moved home left (`leftByMove`) is no farm of
 * its here, so it is never tended, and no hint names it.
 */
export function farmsOnWorked(farms: readonly KnownFarm[], areas: readonly ProtectedArea[], self: string, dimension: string, home: Pick<HomeRecord, "door" | "dimension" | "moved"> | null): KnownFarm[] {
  return farmsIn(farms, dimension).filter((farm) => !leftByMove(farm, areas, self, home));
}

/**
 * The answer in place of a new farm once {@link KNOWN_FARMS} farms are kept, naming them; null while fewer are. A farm
 * counts when it is on the land a new one would go on (the nearest) and its ground is still soil: one of another land or
 * dimension, or on dead ground, cannot be tended from here and does not count.
 */
export async function keptFarmsText(
  context: Pick<SkillContext, "runtime" | "soil" | "self" | "farms" | "home">,
  areas: readonly ProtectedArea[],
  at: Pick<BotSnapshot, "position" | "dimension">,
): Promise<string | null> {
  const farms = context.farms ?? [];
  // Fewer notes than the limit: nothing to read.
  if (farms.length < KNOWN_FARMS) return null;
  const land = farmLand(areas, context.self ?? "", at.dimension, context.home?.() ?? null, at.position).filter((plot) => plot.member === undefined);
  const kept: KnownFarm[] = [];
  for (const farm of farmsIn(farms, at.dimension)) {
    if (!land.some((plot) => insideColumns({ min: farm.centre, max: farm.centre }, plot))) continue;
    if (await farmStandsOnSoil(context.runtime, farmPlot(farm.centre, farm.size as FarmSize), context.soil)) kept.push(farm);
  }
  if (kept.length < KNOWN_FARMS) return null;
  const named = farmList(kept);
  return `you keep ${KNOWN_FARMS} farms in mind: tend those: ${named}; farm with "beside" one's position and no "side" to tend it`;
}

/** Whether a `beside` is a position ("x z" or "x y z", as a farm's detail gives it) rather than a plot's name. */
export function isPosition(beside: string): boolean {
  return POSITION.test(beside);
}

/** The farms as the texts list them: `<crop> farm around x y z`, joined by commas. */
function farmList(farms: readonly KnownFarm[]): string {
  return farms.map((farm) => `${farm.crop} farm around ${farm.centre.x} ${farm.centre.y} ${farm.centre.z}`).join(", ");
}

/** The bot's own farms in mind on its worked land, of `dimension`: a member's farm, and one a move left, are not told as its own. */
export async function ownWorkedFarms(context: Pick<SkillContext, "runtime" | "self" | "farms" | "home">, dimension: string): Promise<KnownFarm[]> {
  const areas = await context.runtime.protectedRegions();
  const self = context.self ?? "";
  return farmsOnWorked(context.farms ?? [], areas, self, dimension, context.home?.() ?? null).filter((farm) => farmMember(areas, self, farm) === undefined);
}

/** What a position `beside` is answered with when it names no farm, and the farms the bot has (none: nothing said). */
export function positionClause(farms: readonly KnownFarm[]): string {
  if (farms.length === 0) return "";
  const list = farmList(farms);
  return `a new farm takes a plot's name as "beside", not a position, and only goes beside your land; you have: ${list}; `;
}

/**
 * Why a farm step may not work from where the bot stands: its nearest land out of reach (with no plot yet, its home; a home
 * not wired, as in a bare test context, is not checked). Null when in reach.
 */
function reachRefusal(context: SkillContext, areas: readonly ProtectedArea[], snapshot: BotSnapshot): string | null {
  const home = context.home?.();
  // A moved home on no plot has no land by it: a new farm is judged from its door, never from the land it left.
  const land = homeUnplotted(areas, context.self ?? "", snapshot.dimension, home ?? null) ? [] : farmLand(areas, context.self ?? "", snapshot.dimension, home ?? null, snapshot.position);
  return land.length > 0 ? landOutOfReach(land, snapshot, FARM_LAND_WORKS) : home === undefined ? null : homeOutOfReach(home, snapshot, FARM_WORKS);
}

/**
 * Why no new farm may be made from where the bot stands: no house of its own, its reach refused (see {@link reachRefusal}),
 * or {@link KNOWN_FARMS} farms kept (one more would push the oldest out of mind while its plot stays reserved). Asked before
 * anything is reserved. `farmsKept`: the refusal is the farms kept, whose text already names them.
 */
export async function newFarmRefusal(context: SkillContext, snapshot: BotSnapshot): Promise<{ readonly detail: string; readonly farmsKept: boolean } | null> {
  if (context.ownHouses?.().length === 0) return { detail: "a new farm needs a house of your own first: build one (a temporary one counts), then farm again", farmsKept: false };
  const areas = await context.runtime.protectedRegions();
  const reach = reachRefusal(context, areas, snapshot);
  if (reach !== null) return { detail: reach, farmsKept: false };
  const kept = await keptFarmsText(context, areas, snapshot);
  return kept === null ? null : { detail: kept, farmsKept: true };
}

/**
 * The item the most frequent crop over the farmland is planted from, read from the runtime's drop data: the seed of the
 * planted source that is that block. Null when nothing there is a crop.
 */
async function standingCrop(runtime: BotRuntime, over: ReadonlyMap<string, number>): Promise<string | null> {
  const blocks = [...over].sort(([nameA, countA], [nameB, countB]) => countB - countA || nameA.localeCompare(nameB)).map(([name]) => name);
  if (blocks.length === 0) return null;
  const drops = await runtime.blockDrops(blocks);
  const items = [...new Set(blocks.flatMap((block) => drops[block] ?? []))];
  const sources = items.length === 0 ? {} : await runtime.blockSources(items);
  for (const block of blocks) {
    const planted = (drops[block] ?? []).flatMap((item) => sources[item] ?? []).find((source) => source.planted && source.block === block && source.seed !== undefined);
    if (planted?.seed !== undefined) return planted.seed;
  }
  return null;
}

/**
 * Walks within {@link WALK_RANGE} of the farm's middle when farther: null once there, else what the step answers. `told` is
 * the progress and action wording ("my farm"); `where` is the answer's ("your farm", read by the model).
 */
async function walkToFarm(context: SkillContext, snapshot: BotSnapshot, centre: Position, where: string, told: string): Promise<SkillResult | null> {
  if (Math.hypot(snapshot.position.x - centre.x, snapshot.position.z - centre.z) <= WALK_RANGE) return null;
  context.progress?.(`walking to ${told}`);
  const there = await context.body.act("navigate", navigateInput({ x: centre.x, y: centre.y + 1, z: centre.z }, 3), `Walk to ${told}.`, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  return there.status === "succeeded" ? null : { status: "failed", detail: `could not reach ${where}: ${there.error ?? there.status}` };
}

/**
 * A watered farm tended as it stands: its box protected unless one that large is held, then one tend and its note. Another
 * member's farm (`mine` false) is tended only: no box is protected for it.
 */
async function tendTakenUp(context: SkillContext, held: LandPlot, farm: FarmPlot, crop: string): Promise<SkillResult> {
  const mine = held.member === undefined;
  const { water } = farm;
  const self = context.self ?? "";
  if (mine && !builtBoxesOf(await context.runtime.protectedRegions(), self, held, water).some((box) => box.size >= farm.size)) {
    const box = await protectBuilt(context, held, farmBox(farm), `farm ${crop}`, `Keep my own digging out of my ${crop} farm.`, context.self);
    if (box.status === "failed") return { status: "failed", detail: `could not protect your ${crop} farm: ${box.error}` };
  }
  const plant = carried(await context.runtime.status(), crop) > 0 ? crop : null;
  if (context.signal.aborted) return { status: "stopped" };
  context.progress?.(`tending ${mine ? "my" : "a member's"} ${crop} farm: harvesting what is ripe and replanting`);
  const made = { madeAt: new Date().toISOString(), standing: true, member: held.member };
  const place = `${water.x} ${water.y} ${water.z}`;
  const told = mine ? `found your ${crop} farm again around ${place}` : `tended ${crop} farm around ${place}, another member's: its farm is not yours to make`;
  return tookGround((await tendPlot(context, farm, crop, plant, made, told)).result);
}

/**
 * A farm plot with no note, read after the walk there. Watered, its field is tended as it stands, with no leveling
 * and none of a new farm's items. Dry, it is made again at its size with its farmland kept. Its crop is the one standing,
 * else the step's. With no farmland standing there, a new farm of `size` is made on it. Another member's plot is never
 * made or watered by the bot: it is tended as it stands, or refused.
 */
export async function takeUpFarm(context: SkillContext, held: LandPlot, crop: string, land: readonly LandPlot[], size: FarmSize): Promise<SkillResult> {
  const { centre } = held;
  const mine = held.member === undefined;
  const at = `farm plot around ${centre.x} ${centre.y} ${centre.z}`;
  const where = `${ownerWords(held.member)} ${at}`;
  const walked = await walkToFarm(context, await context.runtime.status(), centre, where, `${mine ? "my" : ownerWords(held.member)} ${at}`);
  if (walked !== null) return walked;
  const { area, field } = await plotField(context.runtime, centre);
  // Before "no farmland": a stopped step must not go on to a new farm, which would reserve and then release this plot.
  if (context.signal.aborted) return { status: "stopped" };
  if (field === "unloaded") return { status: "failed", detail: `${where} is not all loaded: go_to it, then farm` };
  if (field === null) {
    if (!mine) return { status: "failed", detail: `${where} is another member's and has no farmland: not yours to make; say farm with no "beside" to make your own` };
    // The walk there moved the bot: it is read again.
    const there = await context.runtime.status();
    if (context.signal.aborted) return { status: "stopped" };
    return makeFarm(context, there, farmPlot(centre, size), crop, land);
  }
  const standing = await standingCrop(context.runtime, field.over);
  // A stop that came while the field and its crop were read: nothing is protected, made or tended after it.
  if (context.signal.aborted) return { status: "stopped" };
  const plot = farmPlot(centre, field.size);
  if (area.blocks.get(areaKey(centre.x, centre.y, centre.z)) !== "water") {
    if (!mine) return { status: "failed", detail: `${where} is another member's and its middle is dry: not yours to water; say farm with no "beside" to make your own` };
    const kept = { ...plot, keep: keptCells(field.farmland, centre) };
    return makeFarm(context, await context.runtime.status(), kept, standing ?? crop, land);
  }
  if (standing !== null) return tendTakenUp(context, held, plot, standing);
  const planting = await plantingItem(context.runtime, crop);
  return "failure" in planting ? { status: "failed", detail: planting.failure } : tendTakenUp(context, held, plot, planting.item);
}

/**
 * The farm a `beside` names: its plot of the land (by name, or by a position in its columns) with its note if it has one, else
 * a noted farm with no plot that a position is in.
 */
type Named = { readonly land: readonly LandPlot[] } & (
  | { readonly plot: LandPlot; readonly known: undefined }
  | { readonly plot: LandPlot | undefined; readonly known: KnownFarm }
);

/** The columns of a noted farm's field (its size around its middle), as a box whose heights do not count. */
function fieldColumns(farm: KnownFarm): { readonly min: Position; readonly max: Position } {
  const field = farmPlot(farm.centre, farm.size as FarmSize);
  return { min: { x: field.min.x, y: 0, z: field.min.z }, max: { x: field.max.x, y: 0, z: field.max.z } };
}

/** The farm `beside` names from `snapshot`, or null. A bare "farm" names the nearest farm plot; a name is a plot's own (plotName). */
export function namedFarm(context: Pick<SkillContext, "self" | "farms" | "home">, areas: readonly ProtectedArea[], snapshot: BotSnapshot, beside: string): Named | null {
  const self = context.self ?? "";
  const home = context.home?.() ?? null;
  const plots = workedFarmPlots(areas, self, snapshot.dimension, home);
  const land = farmLand(areas, self, snapshot.dimension, home, snapshot.position);
  const farmPlots = land.filter((plot) => plot.kind === "farm");
  // A note of another dimension at the same place is another farm's; one the home's move left is none of this land's.
  const farms = farmsOnWorked(context.farms ?? [], areas, self, snapshot.dimension, home);
  const ofPlot = (plot: LandPlot): Named => ({ land, plot, known: farms.find((farm) => sameCentre(farm.centre, plot.centre)) });
  const at = POSITION.exec(beside);
  if (at === null) {
    const matches = plotsNamed(land, beside).filter((plot) => plot.kind === "farm");
    const nearest = [...matches].sort((a, b) => horizontal(a.centre, snapshot.position) - horizontal(b.centre, snapshot.position))[0];
    return nearest === undefined ? null : ofPlot(nearest);
  }
  const point = { x: Number(at[1]), y: snapshot.position.y, z: Number(at[2]) };
  const box = { min: point, max: point };
  const plot = farmPlots.find((other) => insideColumns(box, other));
  if (plot !== undefined) return ofPlot(plot);
  // A noted farm with a plot of the bot's on any land is that plot's: named by its plot, never walked to by its position.
  const plotted = plots.filter((other) => other.kind === "farm");
  const noted = farms.find((farm) => !plotted.some((other) => sameCentre(other.centre, farm.centre)) && insideColumns(box, fieldColumns(farm)));
  return noted === undefined ? null : { land, plot: undefined, known: noted };
}

/** The refusal of a position with a side that names a farm (`farm`, led by whose it is): the step that tends it, and what a new farm's place takes. */
function tendAdvice(beside: string, farm: string, how: string, plotText: string): SkillResult {
  return { status: "failed", detail: `"${beside}" is ${farm}: ${how} to tend it; a new farm takes a plot's name as "beside"${plotText}` };
}

/**
 * A `beside` naming a farm plot with no note. With no side it answers as a bare farm step standing on it: the same refusals
 * (a house, the reach, the farms kept: {@link newFarmRefusal}; no crop), else the plot taken up. With a position and a side,
 * the step that takes it up is named when a field stands there and that step would not be refused; else null.
 */
async function takeUpNamed(context: SkillContext, snapshot: BotSnapshot, step: Extract<Step, { skill: "farm" }>, plot: LandPlot, land: readonly LandPlot[]): Promise<SkillResult | null> {
  const { side, crop } = step;
  if (side !== undefined) {
    const { area, field } = await plotField(context.runtime, plot.centre);
    if (context.signal.aborted) return { status: "stopped" };
    if (field === null || field === "unloaded") return null;
    // A member's dry middle is not the bot's to water: the take-up refuses it, so it is not advised.
    if (plot.member !== undefined && area.blocks.get(areaKey(plot.centre.x, plot.centre.y, plot.centre.z)) !== "water") return null;
  }
  // A member's farm takes no plot of the bot's: only its reach is asked, not the house or the farms kept.
  const refused = plot.member === undefined ? ((await newFarmRefusal(context, snapshot))?.detail ?? null) : reachRefusal(context, await context.runtime.protectedRegions(), snapshot);
  if (context.signal.aborted) return { status: "stopped" };
  if (side !== undefined) {
    // Taking the plot up plants: the step it names needs a crop, as a bare one does.
    const whose = plot.member === undefined ? "your farm" : plotName(plot, land);
    return refused === null ? tendAdvice(step.beside!, whose, `${tendHow(plot.centre)}, with a "crop",`, ` (${plotName(plot, land)})`) : null;
  }
  if (refused !== null) return { status: "failed", detail: refused };
  return crop === undefined ? { status: "failed", detail: NEEDS_CROP } : takeUpFarm(context, plot, crop, land, step.size ?? FARM_SIZES[0]);
}

/**
 * The farm a farm step names by `beside` (a plot's name, or a position in its field), tended or refused as that farm and never
 * made again (plan 2026-12-22-one-farm-per-order Task 1). Null: go on to the new-farm path. A stop after any read is a stop.
 * A plot with no note: {@link takeUpNamed}. A noted farm on soil of the step's crop: with no side it is walked to and tended
 * (the reach check fails the step first), with a position and a side it is refused with how to tend it. A name with a side is
 * a new farm's place (null), and so is any other place.
 */
export async function tendNamed(context: SkillContext, snapshot: BotSnapshot, step: Extract<Step, { skill: "farm" }>): Promise<SkillResult | null> {
  const { beside } = step;
  if (beside === undefined) return null;
  const areas = await context.runtime.protectedRegions();
  if (context.signal.aborted) return { status: "stopped" };
  const named = namedFarm(context, areas, snapshot, beside);
  if (named === null) return null;
  // A name with a side is a new farm's place, made by the new-farm path.
  if (step.side !== undefined && !isPosition(beside)) return null;
  // No note, so no crop to hold the step's crop against: the take-up reads what stands there.
  if (named.known === undefined) return takeUpNamed(context, snapshot, step, named.plot, named.land);
  const { known } = named;
  if (step.crop !== undefined) {
    const planting = await plantingItem(context.runtime, step.crop);
    if (context.signal.aborted) return { status: "stopped" };
    if ("failure" in planting || planting.item !== known.crop) return null;
  }
  // A noted farm with no plot is reached by its own distance from the bot, not the land's (plan 2026-12-22-level6-leftovers-brain Task 9).
  const ownDistance = named.plot === undefined && horizontal(snapshot.position, known.centre) <= HOME_LIGHT_RANGE;
  const far = ownDistance ? null : reachRefusal(context, areas, snapshot);
  if (far !== null) return { status: "failed", detail: far };
  const onSoil = await farmStandsOnSoil(context.runtime, farmPlot(known.centre, known.size as FarmSize), context.soil);
  if (context.signal.aborted) return { status: "stopped" };
  if (!onSoil) return null;
  const member = farmMember(areas, context.self ?? "", known);
  if (step.side !== undefined) {
    // The advice names the step that tends this farm: only a farm that step tends is named, so the next step is not refused.
    const plotText = named.plot === undefined ? "" : ` (${plotName(named.plot, named.land)})`;
    return tendAdvice(beside, `${ownerWords(member)} ${known.crop} farm`, tendHow(known.centre), plotText);
  }
  const farm = `${known.crop} farm around ${known.centre.x} ${known.centre.y} ${known.centre.z}`;
  const walked = await walkToFarm(context, snapshot, known.centre, `${ownerWords(member)} ${farm}`, `${member === undefined ? "my" : ownerWords(member)} ${farm}`);
  if (walked !== null) return walked;
  const now = await context.runtime.status();
  if (context.signal.aborted) return { status: "stopped" };
  return tendKnown(context, now, known, step);
}
