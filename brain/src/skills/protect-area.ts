// Protecting another player's home from the bot's own digging and placing, and releasing protected areas (protect_area, release_area).
import { placeText } from "../../../src/world/place-text.ts";
import { insideColumns, sameOwner } from "../../../src/world/plots.ts";
import { type Step, stepSchema } from "../actions.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { asClause } from "../building/templates.ts";
import { homePlotClash, ownPlots, sameDimension } from "../land/plots.ts";
import { protectPlot, releasePlot } from "../land/reserve.ts";
import type { KnownPen } from "../memory.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { errorCode } from "../runtime-errors.ts";
import { saidText } from "../said-text.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { unfinishedHiddenFromSkill } from "../village/move-hides.ts";
import { isReplacedFromSkill } from "../village/replaced-warehouse.ts";
import { DOORS_TAG } from "./house-parts.ts";
import { penForStep, type StepPlace } from "./pen-choice.ts";
import type { PreviousNote } from "./unfinished-note.ts";
import { cellText, penPlotOf, penStep, penWords, regionOf } from "./pen-note.ts";
import { isSelf, unseenPlayer, whereIs } from "./positions.ts";
import { areaNamed, boxesOverlap } from "./protected-areas.ts";

/** What protect_area for the bot itself answers: its own land is made by building, not by this step (plan 2026-12-21-land-plots-w2 Task 12). */
export const OWN_LAND_REFUSAL = "your own land comes with what you build: a house makes your home plot, and a farm or a pen adds one beside it";

/** Keeps another player's home out of the bot's own digging and placing (ADR-012); its own choice, e.g. when asked. */
export async function protectArea(context: SkillContext, step: Extract<Step, { skill: "protect_area" }>): Promise<SkillResult> {
  if (isSelf(step.player, context.self)) return { status: "failed", detail: OWN_LAND_REFUSAL };
  const snapshot = await context.runtime.status();
  const seen = whereIs(snapshot, step.player, context.self);
  if (seen === null) return { status: "failed", detail: `cannot see ${step.player} to protect the area around them: ${unseenPlayer(snapshot, step.player, context.requester)}` };
  const cell = { x: Math.floor(seen.x), y: Math.floor(seen.y), z: Math.floor(seen.z) };
  const areas = await context.runtime.protectedRegions();
  const theirs = areas.find((area) => area.plot !== undefined && area.seen !== true && sameOwner(area.owner, step.player) && sameDimension(area, snapshot.dimension) && boxesOverlap(area, { min: cell, max: cell }));
  if (theirs !== undefined) return { status: "done", detail: `${step.player}'s home is already protected as #${theirs.regionId}` };
  const reserved = await protectPlot(context, "home", cell, step.label, `I chose to protect ${step.label}.`, step.player);
  if ("refused" in reserved) {
    // The row that blocks the plot, read from the stored rows (the store's refusal text is not parsed).
    // A seen row of the player's own is no protection (it is asked of the store), so it does not count as their plot.
    const blocking = homePlotClash(areas.filter((area) => area.seen !== true || !sameOwner(area.owner, step.player)), step.player, snapshot.dimension, cell, undefined, context.self);
    if (blocking === undefined) return { status: "failed", detail: reserved.refused };
    // Their own plot beside where they stand: their home is protected already; another owner's: they stand in it.
    if (sameOwner(blocking.owner, step.player)) return { status: "done", detail: `${step.player}'s home is already protected as #${blocking.regionId}` };
    // Outside the blocking plot the player has no better place to stand: their home is too close to it (plan 2026-12-22-level6-d-fixes-brain B5b, SF5).
    if (!boxesOverlap(blocking, { min: cell, max: cell })) {
      return { status: "failed", detail: `${step.player}'s home is too close to ${areaNamed(blocking, context.self)} for a plot of its own: nothing was protected, tell ${step.player} so` };
    }
    return { status: "failed", detail: `ask ${step.player} to stand in their home, away from #${blocking.regionId}` };
  }
  return {
    status: "done",
    detail: `protected ${step.player}'s home as #${reserved.plot.regionId} ${saidText(step.label, 80)} (a plot around ${cell.x} ${cell.y} ${cell.z}): I will not dig or place blocks there`,
  };
}

/**
 * A house the bot knows whose door lies in the columns of `plot`; `unfinished` when it is one still to build, `behind`
 * the house in the slot when its note is kept behind that one.
 */
export function houseInPlot(context: SkillContext, plot: { readonly min: Position; readonly max: Position }, dimension: string | undefined): { readonly door: Position; readonly unfinished?: PreviousNote; readonly behind?: UnfinishedHouse } | null {
  const inPlot = (door: Position, of: string | undefined) => insideColumns({ min: door, max: door }, plot) && (of === undefined || dimension === undefined || sameDimensionName(of, dimension));
  const home = context.home?.() ?? null;
  if (home !== null && inPlot(home.door, home.dimension)) return { door: home.door };
  const own = context.ownHouses?.().find(({ house }) => house !== undefined && inPlot(house.door, house.dimension))?.house;
  if (own !== undefined) return { door: own.door };
  const unfinished = context.building?.unfinished;
  if (unfinished && inPlot(unfinished.site.door, unfinished.dimension)) return { door: unfinished.site.door, unfinished };
  const kept = unfinished?.previous;
  return unfinished && kept && inPlot(kept.site.door, kept.dimension) ? { door: kept.site.door, unfinished: kept, behind: unfinished } : null;
}

/**
 * `release_area` on a home or warehouse plot of the bot's own: given back with its boxes when it holds no house. The door of
 * a known or unfinished house keeps it, and so does a door block at its middle (a house no note names), read from where the
 * bot is. A warehouse or a free house given back is told ended.
 */
async function releaseHomePlot(context: SkillContext, area: ProtectedArea, centre: Position): Promise<SkillResult> {
  const kept = (why: string): SkillResult => ({ status: "failed", detail: `area #${area.regionId} ${why}` });
  const status = await context.runtime.status();
  const house = houseInPlot(context, area, area.dimension ?? status.dimension);
  if (house !== null) {
    const { door, unfinished, behind } = house;
    if (unfinished === undefined) return kept(`holds your house (door at ${placeText(door)}): its ${area.plot?.kind} plot stays with it; a farm or a pen goes beside it`);
    const holds = `holds your unfinished ${unfinished.kind} (door at ${placeText(door)})`;
    // While a move hides it, or it is a warehouse another member's replaced, no step builds there.
    const unbuildable = isReplacedFromSkill(context, unfinished) || await unfinishedHiddenFromSkill(context, unfinished, status.dimension);
    const orFinish = isReplacedFromSkill(context, behind) ? "" : "finish that one or ";
    if (behind !== undefined) return kept(`${holds}, kept behind the ${behind.kind} you began after it: its ${area.plot?.kind} plot stays with it; ${orFinish}{"skill":"abandon_house"} gives it up, then ${unbuildable ? '{"skill":"abandon_house"} gives this one up' : "go on with this one"}`);
    if (unbuildable) return kept(`${holds}: its ${area.plot?.kind} plot stays with it; {"skill":"abandon_house"} gives the house up`);
    return kept(`${holds}: build it there with those coordinates${asClause(unfinished.as)} to finish it`);
  }
  const unchecked = (why: string) => kept(`cannot be checked from here: its middle (${placeText(centre)}) is ${why}; go there first, then release it`);
  const plot = ownPlots([area], context.self ?? "", status.dimension)[0];
  if (plot === undefined) return unchecked(`in ${area.dimension}`);
  const [cell] = await context.runtime.cellsAt([centre]);
  if (cell?.loaded !== true) return unchecked("not loaded");
  const kind = (await context.runtime.blockKinds([cell.name]))[cell.name];
  if (kind?.tags?.includes(DOORS_TAG) === true) return kept(`has a door at its middle (${placeText(centre)}): a house stands there, and its ${plot.kind} plot stays with it; a farm or a pen goes beside it`);
  const released = await releasePlot(context, plot);
  if (released.status === "done") {
    if (plot.kind === "warehouse") context.villageMove?.warehouse?.released(centre);
    else context.villageMove?.freeHouses?.released(centre);
  }
  return released;
}

/**
 * The own home or warehouse plot of the land that holds a built box (no plot of its own) in its columns, when that plot
 * holds no house: the box is given back with its plot (`releaseHomePlot`), so the answer names it. A box of a farm or a
 * pen, or of a house that stands, names no such plot.
 */
async function housePlotHoldingBox(context: SkillContext, regions: readonly ProtectedArea[], area: ProtectedArea): Promise<ProtectedArea | undefined> {
  if (area.plot !== undefined) return undefined;
  const dimension = (await context.runtime.status()).dimension;
  return regions.find((known) => (known.plot?.kind === "home" || known.plot?.kind === "warehouse") && sameOwner(known.owner, context.self ?? "") && (known.landId ?? known.regionId) === area.landId
    && sameDimension(known, dimension) && insideColumns(area, known) && houseInPlot(context, known, known.dimension ?? dimension) === null);
}

/**
 * `release_area`: a home plot of the bot's own with no house is given back ({@link releaseHomePlot}); any other plot or
 * built box of its own land is given back with its build, never on its own; any other area is released.
 */
export async function releaseAreaStep(context: SkillContext, regionId: number): Promise<SkillResult> {
  const regions = await context.runtime.protectedRegions();
  const area = regions.find((known) => known.regionId === regionId);
  const ownLand = area !== undefined && sameOwner(area.owner, context.self ?? "") && (area.plot !== undefined || (area.landId ?? null) !== null);
  if (ownLand) {
    // The warehouse's plot, like a home's, is given back once no house stands on it.
    if (area.plot?.kind === "home" || area.plot?.kind === "warehouse") return await releaseHomePlot(context, area, area.plot.centre);
    const home = await housePlotHoldingBox(context, regions, area);
    if (home !== undefined) return { status: "failed", detail: `area #${regionId} is part of your land: it is given back with its ${home.plot?.kind} plot: release_area #${home.regionId}` };
    return { status: "failed", detail: await releaseRefusal(context, regions, regionId, area) };
  }
  // A seen row (a sign's land, not told to the store) is given back only to its owner, a village row included.
  if (area?.seen === true) {
    if (sameOwner(area.owner, context.requester ?? "")) return await releaseArea(context, regionId);
    return { status: "failed", detail: `that is ${JSON.stringify(area.owner)}'s land, seen from a sign: only ${JSON.stringify(area.owner)} may open it` };
  }
  // A village row is another member's house or farm on the shared land: it stays protected whoever asks. A neighbour's
  // (players-in-villages D1) is a player's house beside the land, who is no member.
  if (area?.neighbour === true) return { status: "failed", detail: `that is a house of ${JSON.stringify(area.owner)}, who is no member of your village: it stays protected` };
  if (area?.village === true && !sameOwner(area.owner, context.self ?? "")) {
    const what = area.plot?.kind === "warehouse" ? "a warehouse" : "a house or farm";
    return { status: "failed", detail: `that is ${what} of ${JSON.stringify(area.owner)} on your shared land: it stays protected` };
  }
  return await releaseArea(context, regionId);
}

/** The region id of a pen's plot or fence box in the land as it is now (`penPlotOf`, else `regionOf`), when the land holds one. */
function penAreaId(regions: readonly ProtectedArea[], pen: KnownPen, self: string | undefined): number | undefined {
  return penPlotOf(regions, pen, self)?.regionId ?? regionOf(regions, pen, self)?.regionId;
}

/** A pen in words with its gate: `your cow pen at gate x=.. y=.. z=..`, or `your pen for any kind at gate ...`. */
function penName(pen: KnownPen): string {
  return `${penWords(pen)}${pen.animal === undefined ? " for any kind" : ""} at gate ${cellText(pen.gate)}`;
}

/** A pen's entry in a list: its area id when the land holds it (`area #4 is your cow pen at gate ...`), then its name. */
function penEntry(regions: readonly ProtectedArea[], self: string | undefined, pen: KnownPen): string {
  const id = penAreaId(regions, pen, self);
  return `${id === undefined ? "" : `area #${id} is `}${penName(pen)}`;
}

/** The step that gives a pen back, or first a walk to its gate when the pen the step picks from here is another one. */
function releaseHow(pens: readonly KnownPen[], pen: KnownPen, at: StepPlace): string {
  const step = penStep(pen, "release");
  const picked = penForStep(pens, stepSchema.parse({ skill: "pen", do: "release", ...(pen.animal !== undefined && { animal: pen.animal }) }), at);
  return picked === pen ? step : `go to its gate first, then ${step}`;
}

/**
 * The refusal of a release of an own plot or box with no house: the pen whose it is names its release step, the other
 * pens are named after it; with pens but none whose, the bot is told so and shown its pens without a step; with no pen
 * known, the area is given back with its build.
 */
async function releaseRefusal(context: SkillContext, regions: readonly ProtectedArea[], regionId: number, area: ProtectedArea): Promise<string> {
  const subject = area.plot?.kind === "farm" ? "your farm's plot" : "part of your land";
  const pens = context.pens?.() ?? [];
  const owner = pens.find((pen) => penPlotOf(regions, pen, context.self)?.regionId === regionId || regionOf(regions, pen, context.self)?.regionId === regionId);
  if (owner !== undefined) {
    const snapshot = await context.runtime.status();
    const at = { position: snapshot.position, dimension: snapshot.dimension };
    const others = pens.filter((pen) => pen !== owner);
    const otherText = others.length === 0 ? "" : `; your other pens: ${others.map((pen) => `${penEntry(regions, context.self, pen)}: ${releaseHow(pens, pen, at)}`).join("; ")}`;
    return `area #${regionId} is part of your land: it is given back with its build, ${penName(owner)}: ${releaseHow(pens, owner, at)}${otherText}`;
  }
  if (pens.length === 0) return `area #${regionId} is ${subject}: it is given back with its build`;
  const list = pens.map((pen) => penEntry(regions, context.self, pen)).join("; ");
  return `area #${regionId} is ${subject} and none of your pens: it is given back with its build, never on its own; your pens: ${list}`;
}

export async function releaseArea(context: SkillContext, regionId: number): Promise<SkillResult> {
  const outcome = await context.runtime.unprotectRegion(regionId);
  // A give-back cut before its answer may have removed the row: an area known here that the store no longer finds is gone.
  const gone = outcome.status === "failed" && errorCode(outcome.error) === "REGION_NOT_FOUND" && (context.areas?.some((area) => area.regionId === regionId) ?? false);
  if (outcome.status === "failed" && !gone) return { status: "failed", detail: outcome.error };
  if (gone) context.landSurvey?.invalidate(regionId);
  const index = context.areas?.findIndex((area) => area.regionId === regionId) ?? -1;
  if (index !== -1) context.areas?.splice(index, 1);
  return { status: "done", detail: `released area #${regionId}: I may dig and place blocks there again` };
}
