// Where a house for the village goes (`build` with `as`, collaboration S3 D1 and D4): the site of a warehouse or a free
// house beside the village land, and the places the work prompt names for one.
import { insideColumns, liesBeside, plotBox, plotGap, sameOwner } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import type { Step } from "../actions.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { siteBox } from "../building/house-site.ts";
import { siteAt, type HousePlan, type Site } from "../building/plan.ts";
import { farmLand, type FarmHome, type LandPlot } from "../land/farm-land.ts";
import { findPlot, placesLine, plotPlaces, plotWords, unreadWork, type PlotWish } from "../land/places.ts";
import { FREE_PLOT_LABEL, nearestPlot, PLOT_SIDES, sameDimension } from "../land/plots.ts";
import { claimsOver, claimsToKeepOff, overlapsOf } from "../protected-areas.ts";
import type { Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { walkKeeping } from "../walks.ts";
import { columnsOf, firstFreeDoor } from "./site-spots.ts";

/** The village land a house for the village goes beside, and what may stand in the way of a site there. */
interface SiteSearch {
  readonly context: SkillContext;
  /** What the refusals call it: "warehouse" or "free house". */
  readonly noun: string;
  readonly planAt: (site: Site) => HousePlan;
  readonly facing: HousePlan["site"]["facing"] | undefined;
  readonly ignoreClaims: boolean | undefined;
}

/** The areas and claims that stand in the way of a site: those of the bot's dimension only. */
interface Standing {
  readonly areas: readonly ProtectedArea[];
  readonly claims: readonly SignClaimFact[];
}

/** What stands in `dimension` now: the store's areas and the claims the step keeps off. */
async function standingIn(search: SiteSearch, dimension: string): Promise<Standing> {
  const areas = await search.context.runtime.protectedRegions();
  const claims = claimsToKeepOff(search.context, search.ignoreClaims);
  return { areas: areas.filter((area) => sameDimension(area, dimension)), claims: claims.filter((claim) => sameDimensionName(claim.dimension, dimension)) };
}

/** Whether no area or claim stands in the columns a house with its door on `spot` and its leveling take. */
function siteClear(search: SiteSearch, standing: Standing, spot: Position): boolean {
  const columns = columnsOf(siteBox(search.planAt(siteAt(spot, null, search.facing))));
  return overlapsOf(standing.areas, columns).length === 0 && claimsOver(standing.claims, columns).length === 0;
}

/** Whether `land` is the village's: it holds a member's plot, or this bot's home. */
function isVillageLand(context: SkillContext, land: readonly LandPlot[]): boolean {
  const home = context.home?.() ?? null;
  return land.some((plot) => plot.member !== undefined || (home !== null && insideColumns({ min: home.door, max: home.door }, plot)));
}

/** `findPlot`'s choice for a house for the village: the grounded door on the first clear, loaded spot with no house, walking to the land when there is none. */
async function chooseDoor(search: SiteSearch, spots: readonly Position[], land: readonly LandPlot[]): Promise<{ readonly centre: Position } | { readonly refused: string }> {
  const { context, noun } = search;
  if (!isVillageLand(context, land)) return { refused: "this is not your village's land: walk back to it, then send build again" };
  const standing = await standingIn(search, (await context.runtime.status()).dimension);
  const clear = spots.filter((spot) => siteClear(search, standing, spot));
  const taken = `every place for the ${noun} beside your village land is taken or claimed: try another "beside" or "side", or choose other work`;
  if (clear.length === 0) return { refused: taken };
  const plan = search.planAt(siteAt(clear[0]!, null, search.facing));
  let found = await firstFreeDoor(context, clear, plan);
  if (!("door" in found)) {
    const target = nearestPlot(land, (await context.runtime.status()).position)!.centre;
    const outcome = await walkKeeping(context, target, `Walk to my village land to find a site for the ${noun}.`, { items: [], reserve: [], scaffold: [] }, []);
    if (context.signal.aborted) return { refused: "stopped" };
    if (outcome.status !== "succeeded") return { refused: `could not reach your village land at ${placeText(target)}: ${outcome.error ?? outcome.status}; send build again to try` };
    found = await firstFreeDoor(context, clear, plan);
    if (!("door" in found)) return { refused: found.built ? taken : "the ground beside your village land is not loaded: walk closer and send build again" };
  }
  return { centre: found.door };
}

/**
 * The place a step "as" wishes. A side word in `beside` is the side of the land, not a plot's name (17 of 40 builds of the
 * second warehouse bench sent "beside":"north" with no "side"): it takes that side's place, of the one plot that has one
 * there. A `side` that is another word contradicts it: a refusal.
 */
function placeWish(step: Extract<Step, { skill: "build" }>): { readonly wish: PlotWish } | { readonly refused: string } {
  const sideWord = PLOT_SIDES.find((side) => side === step.beside);
  if (sideWord === undefined) return { wish: { ...(step.beside !== undefined && { beside: step.beside }), ...(step.side !== undefined && { side: step.side }) } };
  if (step.side !== undefined && step.side !== sideWord) return { refused: `"beside" "${sideWord}" is a side, and "side" "${step.side}" is another: give one side, or the same word` };
  return { wish: { side: sideWord, isSideAlone: true } };
}

/**
 * The door of a new warehouse beside the village land, at the step's `beside` and `side` (as a farm's plot is chosen); null
 * when the step names its own coordinates and no place. A refusal ends the step.
 */
export async function warehouseSite(context: SkillContext, step: Extract<Step, { skill: "build" }>, planAt: (site: Site) => HousePlan, at: Position | null): Promise<{ readonly door: Position } | SkillResult | null> {
  if (at !== null && step.beside === undefined && step.side === undefined) return null;
  return wishedSite(context, "warehouse", step, { context, noun: "warehouse", planAt, facing: step.facing, ignoreClaims: step.ignore_claims });
}

/**
 * The door of a new free house (S3 D4): at the step's coordinates when they stand beside the village land and off the
 * builder's own home plot (null then: the step's door is taken), else beside the village land at its `beside` and `side`,
 * as a warehouse's. A refusal ends the step.
 */
export async function freeHouseSite(context: SkillContext, step: Extract<Step, { skill: "build" }>, planAt: (site: Site) => HousePlan, at: Position | null): Promise<{ readonly door: Position } | SkillResult | null> {
  if (at !== null && step.beside === undefined && step.side === undefined) {
    const why = await namedSiteRefusal(context, at);
    return why === null ? null : { status: "failed", detail: why };
  }
  return wishedSite(context, "home", step, { context, noun: "free house", planAt, facing: step.facing, ignoreClaims: step.ignore_claims });
}

/** The door at the place of the room the step wishes, for a plot of `kind`. */
async function wishedSite(context: SkillContext, kind: "warehouse" | "home", step: Extract<Step, { skill: "build" }>, search: SiteSearch): Promise<{ readonly door: Position } | SkillResult> {
  const picked = placeWish(step);
  if ("refused" in picked) return { status: "failed", detail: picked.refused };
  const found = await findPlot(context, kind, picked.wish, (spots, land) => chooseDoor(search, spots, land));
  if (context.signal.aborted) return { status: "stopped" };
  return "refused" in found ? { status: "failed", detail: found.refused } : { door: found.centre };
}

/** Why a free house may not have its door at `at`: on the builder's own home plot, or beside no plot of the village land; else null. */
async function namedSiteRefusal(context: SkillContext, at: Position): Promise<string | null> {
  const { dimension } = await context.runtime.status();
  const self = context.self ?? "";
  const areas = await context.runtime.protectedRegions();
  const box = plotBox("home", at);
  const own = areas.find((area) => area.plot?.kind === "home" && sameOwner(area.owner, self) && sameDimension(area, dimension) && plotGap(box, area) === -1);
  if (own !== undefined) return `a free house at ${placeText(at)} overlaps your own ${own.label === FREE_PLOT_LABEL ? FREE_PLOT_LABEL : "home"} plot #${own.regionId}: a free house takes its own ground beside your village land; leave out x y z, or give "beside" or "side"`;
  const home = context.home?.() ?? null;
  const land = farmLand(areas, self, dimension, home !== null && sameDimensionName(home.dimension, dimension) ? home : null, at);
  if (isVillageLand(context, land) && land.some((plot) => liesBeside(plot, box))) return null;
  return `a free house at ${placeText(at)} is not beside your village land: give "beside" or "side", or leave out x y z`;
}

/**
 * The places the work prompt names for a warehouse beside the village land ("room for a warehouse: south of your home,
 * ..."), ground unread; null with none.
 */
export function warehouseRoom(facts: RoomFacts): string | null {
  return villageRoom(facts, "warehouse", "warehouse");
}

/** The places a free house's plot fits beside the village land, for its `build` step; else null. */
export function freeHouseRoom(facts: RoomFacts): string | null {
  return villageRoom(facts, "home", "free house");
}

/** What a room line reads of the bot: its rows, its home, and where it stands. */
export interface RoomFacts {
  readonly areas: readonly ProtectedArea[];
  readonly self: string;
  readonly dimension: string;
  readonly position: Position;
  readonly home: FarmHome;
}

/** The places a `plot` of the kind fits beside the village land, as the room line names them for a `noun`; else null. */
function villageRoom(facts: RoomFacts, plot: "warehouse" | "home", noun: string): string | null {
  const { areas, self, dimension, position, home } = facts;
  const here = home !== null && sameDimensionName(home.dimension, dimension) ? home : null;
  // The village land is the home's own: a bot far from it is still told the places on it.
  const land = farmLand(areas, self, dimension, here, here?.door ?? position);
  if (!land.some((plot) => plot.member !== undefined)) return null;
  const places = plotPlaces(plot, land, areas.filter((area) => sameDimension(area, dimension)), position, self);
  return placesLine(`room for a ${noun}`, unreadWork(places), (beside) => plotWords(beside, land), () => "");
}
