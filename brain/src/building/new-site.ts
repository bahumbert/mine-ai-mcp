// What a new house's site meets before anything is protected or dug: the protected areas and others' sign claims in the
// way and where the nearest clear site is, how far a house of the bot's own stays from another's land, and what the new
// house would do to the unfinished one on record.
import { placeText } from "#src/world/place-text.js";
import { isGroundPlot, plotBox, plotGap, sameOwner, SMALL_HOME_PLOT_SIDE } from "../../../src/world/plots.ts";
import { quotedSignText } from "../../../src/world/protected-regions.ts";
import { askerWay } from "../asker-words.ts";
import { ZONE_KEEP_DISTANCE } from "../engine-settings.ts";
import { LAVA } from "../farming/site.ts";
import { describeWay } from "../gathering/fetch-farther.ts";
import { basesApartFrom, FREE_PLOT_LABEL, homeClearance, homePlotClash, horizontal, knownBases, nearOthersZone, sameDimension } from "../land/plots.ts";
import { areaBoxes, claimsOver, describeClaimBlocker, describeSiteBlockers, earlierProtections, ignoreClaimsClause, overlapsOf } from "../protected-areas.ts";
import type { Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { areaNamed } from "../skills/protected-areas.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import type { Facing } from "./blueprint.ts";
import { unfinishedName } from "./house-facts.ts";
import { groundedDoor, nearestClearSite, OWN_SITE_SEARCH, SITE_SEARCH, siteBox, standingDoor } from "./house-site.ts";
import { chooseSite, type HousePlan } from "./plan.ts";
import { STRUCTURE_WORDS } from "./structures.ts";
import { asClause, type BuildAs, type Template } from "./templates.ts";

/** A new house or wall as a refusal of its site reads it: its plan, what stands around, and what a site named instead must be. */
export interface NewSite {
  readonly template: Template;
  readonly plan: HousePlan;
  readonly what: string;
  readonly areas: readonly ProtectedArea[];
  readonly claims: readonly SignClaimFact[];
  readonly toward: Position | null;
  readonly facing?: Facing | undefined;
  /** What the door of a site named instead must be (a bot's own house; null for a wall or another player's house). */
  readonly rule: OwnSiteRule | null;
  /** What the house is built as; a refusal naming a site to build at says it. */
  readonly as?: BuildAs | undefined;
  /** The planned door's coordinates are not to be named (`FirstStepChoices.unnamed`). */
  readonly unnamed?: true | undefined;
}

/** ` (door at x y z)` of the planned house a refusal is about, nothing when its coordinates are not to be named. */
export const plannedDoorWords = (entry: string, door: Position, unnamed: true | undefined): string => unnamed === true ? "" : ` (${entry} at ${placeText(door)})`;

/** What a new house of the bot's own asks of the door of a site searched for it (spec 2026-12-23-collab-s1c-zone-known D8). */
export interface OwnSiteRule {
  /** The lands of others its home plot keeps {@link ZONE_KEEP_DISTANCE} free blocks from. */
  readonly bases: readonly ProtectedArea[];
  /** Whether a home plot on `door` is free and far enough from those lands. */
  readonly fits: (door: Position) => boolean;
  /** How far around the site asked a door is looked for. */
  readonly reach: number;
}

/**
 * The rule of a new house of `self`'s own, on the rows of its own store. It binds the search only: a site given by its
 * coordinates is the model's choice, and is refused for no distance. `small`: the house is a starter, its home plot 9 x 9
 * (spec 2026-12-24-small-homes D7); the distance to another's land is measured from the full 21 x 21 plot all the same.
 * `partner`, a pending move's: no distance from their land, whose plots still refuse an overlap.
 */
export function ownSiteRule(stored: readonly ProtectedArea[], self: string, dimension: string, small?: true, partner?: string): OwnSiteRule {
  const known = knownBases(stored.filter((area) => sameDimension(area, dimension)), self);
  const bases = basesApartFrom(known, partner);
  return {
    bases,
    // The zones first: the plot rule maps every row, the costly one of the two.
    fits: (door) => nearOthersZone(bases, plotBox("home", door)).length === 0 && homePlotClash(stored, self, dimension, door, small) === undefined,
    // The partner's land too: a way round all of it may be longer than the short search.
    reach: known.length === 0 ? SITE_SEARCH : OWN_SITE_SEARCH,
  };
}

/** Whether another's land is known to the rule, so a site is kept from it and the refusal says so. */
function keepsFromBases(rule: OwnSiteRule | null): rule is OwnSiteRule {
  return rule !== null && rule.bases.length > 0;
}

/** The land a home door is told about: the least free blocks to its home plot, then the nearest by its middle. */
function landByDoor(bases: readonly ProtectedArea[], door: Position): { readonly on: boolean; readonly owner: string; readonly middle: Position } | null {
  const plot = plotBox("home", door);
  const ranked = bases.map((base) => {
    const middle = { x: (base.min.x + base.max.x) / 2, y: door.y, z: (base.min.z + base.max.z) / 2 };
    return { base, middle, gap: plotGap(base, plot), away: horizontal(middle, door) };
  }).sort((left, right) => left.gap - right.gap || left.away - right.away);
  const first = ranked[0];
  return first === undefined ? null : { on: first.gap === -1, owner: quotedSignText(first.base.owner), middle: first.middle };
}

/** No door within the rule's reach is free and far enough from another's land: which land, how far, and the way off it. */
function noOwnSite(rule: OwnSiteRule, asked: Position, orAsk: string): string {
  const head = `no site within ${rule.reach} blocks is both clear and ${ZONE_KEEP_DISTANCE} free blocks from another's land`;
  const land = landByDoor(rule.bases, asked)!;
  return land.on
    ? `${head}: this site is on ${land.owner}'s land; walk off it and look again`
    : `${head}: ${land.owner}'s lies ${describeWay(asked, land.middle)}; ${orAsk}walk away from it and build there`;
}

/** Why a home plot here is too near `land`, the way told from `from`; `spot` names `from` where the words are read elsewhere. */
function tooNearWords(land: NonNullable<ReturnType<typeof landByDoor>>, from: Position, spot = ""): string {
  return land.on
    ? `its home plot would overlap ${land.owner}'s land`
    : `${land.owner}'s land lies ${describeWay(from, land.middle)}${spot}, and a house of yours keeps ${ZONE_KEEP_DISTANCE} free blocks from it`;
}

/** Whether a liquid fills the cell a door would stand in: water (a water plant or a waterlogged block too) or lava. */
async function underLiquid(context: SkillContext, door: Position): Promise<boolean> {
  const [cell] = await context.runtime.cellsAt([door]);
  return cell!.holdsWater || cell!.name === LAVA;
}

/**
 * Whether the results of a new house may name a door code chose: the model copies coordinates it reads into its next
 * build, and a site it names is refused for no distance (run Z3), so only one the site rule accepts, clear of a liquid.
 */
export async function doorMayBeNamed(context: SkillContext, door: Position, rule: OwnSiteRule): Promise<boolean> {
  return rule.fits(door) && !(await underLiquid(context, door));
}

/** The door of a new house taken instead of the one it was planned on, and what its results say of it. */
export interface MovedDoor {
  readonly door: Position;
  readonly why: string;
}

/**
 * A new house whose site nothing named stands on the planned door (where the bot stands) only when that door keeps the
 * rule's distance to every known base: a code-chosen door repeated in a refusal reaches the model as coordinates, which
 * the rule never tests (run Z3). Else the nearest door the rule accepts; the search's refusal when there is none, and
 * the walk there when its ground is not read, and no coordinates for a door on a sea or lava bed (the search is geometry
 * only, and the ground read passes through a liquid). Null: the planned door stands.
 */
export async function doorAwayFromBases(context: SkillContext, site: NewSite & { readonly rule: OwnSiteRule }): Promise<MovedDoor | SkillResult | null> {
  const { plan, what, rule } = site;
  const planned = plan.site.door;
  const land = landByDoor(nearOthersZone(rule.bases, plotBox("home", planned)), planned);
  if (land === null) return null;
  // The planned door is where the bot stands, and the rule has just refused it: it is never named.
  const refused = (where: string): SkillResult => ({ status: "failed", detail: `the site of ${what} (where you stand) is too close to another's land; ${where}` });
  const found = clearDoor(site);
  if (found === null) return refused(noOwnSite(rule, planned, context.requester ? `${askerWay(context.requester)}, or ` : ""));
  const door = await standingDoor(context.runtime, found);
  if (door === null) return refused(await namedSite(context, found, site, { entry: "door", from: planned, of: "" }));
  if (await underLiquid(context, door)) return refused(`the nearest site clear of them and ${ZONE_KEEP_DISTANCE} free blocks from another's land, ${describeWay(planned, door)}, is under a liquid: walk away from ${land.owner}'s land and build there`);
  return { door, why: `; not built where you stood: ${tooNearWords(land, planned, " of that spot")}` };
}

/**
 * Why the home hint offers no ready `build` step where the bot stands: the home plot that step would reserve is on
 * another's land or too close to it; empty when it is neither.
 */
export function noHouseHereWords(areas: readonly ProtectedArea[], self: string, dimension: string, position: Position, partner?: string): string {
  const { door } = chooseSite(position, null);
  const bases = basesApartFrom(knownBases(areas.filter((area) => sameDimension(area, dimension)), self), partner);
  const land = landByDoor(nearOthersZone(bases, plotBox("home", door)), door);
  if (land === null) return "";
  return `; no small home from what you carry where you stand: ${tooNearWords(land, position)}; walk away from it to build`;
}

/**
 * The nearest door clear of the protected areas and the claims that the site's rule accepts, within its reach. A house's
 * sign claims at least the small home square on its door (`claimOfSign`): that keeps off every farm and pen plot too
 * (village run Z5: a newcomer's house named beside its builder's pen claimed a column of it).
 */
function clearDoor({ template, plan, areas, claims, toward, facing, rule }: NewSite): Position | null {
  const grounds = template.structure === "house" ? areas.filter((area) => isGroundPlot(area.plot?.kind)) : [];
  const fits = (door: Position): boolean =>
    grounds.every((ground) => plotGap(ground, plotBox("home", door, true)) !== -1) && (rule?.fits(door) ?? true);
  return nearestClearSite([...areaBoxes(areas), ...claims], template, plan.site, toward, facing, fits, rule?.reach);
}

/**
 * The site `found` as a refusal names it: how far from `from`, where, and what to do there. Kept from another's land it
 * says so, and a door whose ground cannot be told is named by x and z only: a far door given the asked height can lie
 * inside a hill. A house built "as" something says so after either way of building there.
 */
async function namedSite(context: SkillContext, found: Position, { rule, as }: Pick<NewSite, "rule" | "as">, way: { readonly entry: string; readonly from: Position; readonly of: string }): Promise<string> {
  const kept = keepsFromBases(rule);
  const door = kept ? await standingDoor(context.runtime, found) : await groundedDoor(context.runtime, found);
  const far = kept ? ` and ${ZONE_KEEP_DISTANCE} free blocks from another's land` : "";
  if (door !== null && await underLiquid(context, door)) return `the nearest site clear of them${far}, ${describeWay(way.from, found)}${way.of}, is under a liquid: walk on to dry ground and send build with no coordinates${asClause(as)}`;
  const lead = `the nearest site clear of them${far} has its ${way.entry} ${describeWay(way.from, found)}${way.of}, at `;
  const there = door === null
    ? `x=${found.x} z=${found.z} (height not read): walk there with go_to ${found.x} ${found.z}, then send build without coordinates`
    : `${placeText(door)}: build there with those coordinates`;
  return `${lead}${there}${asClause(as)}`;
}

/**
 * What a new house's site meets: a refusal naming the protected areas and others' sign claims (`claims`: empty when the
 * step ignores them) in the way and where the nearest site clear of both is, null when it is clear. A claim is a fact
 * and a default, never a protection: when claims alone are in the way, the refusal names `ignore_claims` (spec
 * 2026-11-25-sign-claims D6).
 */
export async function siteRefusal(context: SkillContext, site: NewSite & { readonly unfinished: UnfinishedHouse | null | undefined; readonly untracked: string; readonly untold: boolean }): Promise<SkillResult | null> {
  const { plan, what, areas, claims, unfinished, untracked, untold } = site;
  const box = siteBox(plan);
  const { entry } = STRUCTURE_WORDS[plan.template.structure];
  const blocked = overlapsOf(areas, box);
  const claimed = claimsOver(claims, box);
  if (blocked.length === 0 && claimed.length === 0) return null;
  // The unfinished house's own area among the blockers is described with its step already (`describeSiteBlockers`): no second note.
  const ownArea = unfinished !== null && unfinished !== undefined && earlierProtections(context, unfinished.kind, unfinished.site.door, -1, blocked).length > 0;
  const found = clearDoor(site);
  const { rule } = site;
  const orAsk = context.requester ? `${askerWay(context.requester)}, or ` : "";
  const where = found !== null
    ? `${await namedSite(context, found, site, { entry,from: plan.site.door, of: ` of this one's ${entry}` })}${context.requester ? `, or ${askerWay(context.requester)}` : ""}`
    : keepsFromBases(rule)
      ? noOwnSite(rule, plan.site.door, orAsk)
      : `no site clear of protected areas${claims.length === 0 ? "" : " and claimed places"} within ${SITE_SEARCH} blocks: ${orAsk}build somewhere else`;
  const houses = { self: context.self, unfinished, untold, places: context.places?.() ?? [], templates: context.templates };
  const blockers = [...describeSiteBlockers(houses, blocked), ...claimed.map(describeClaimBlocker)].join("; ");
  const override = blocked.length === 0 ? ignoreClaimsClause("build here") : "";
  return { status: "failed", detail: `the site of ${what}${plannedDoorWords(entry, plan.site.door, site.unnamed)} overlaps ${blockers}${ownArea ? "" : untracked}; ${where}${override}` };
}

/**
 * A new house whose home plot would overlap the stored row `clashing`: the refusal, with the nearest site clear of
 * protected areas, claims and home plots, told from where the bot stands (`from`), and over her own home the clearance to
 * build at (spec 2026-12-24-small-homes D7: a starter's plot is 9 x 9, `small`, so its clearance is its own).
 */
export async function homePlotRefusal(context: SkillContext, site: NewSite & { readonly clashing: ProtectedArea; readonly small: true | undefined; readonly from: Position }): Promise<SkillResult> {
  const { plan, what, clashing, small, from } = site;
  const near = clearDoor(site);
  const { rule } = site;
  const where = near !== null
    ? `${await namedSite(context, near, site, { entry: "door",from, of: "" })}, or ask whoever asked you`
    : keepsFromBases(rule)
      ? noOwnSite(rule, plan.site.door, "ask whoever asked you, or ")
      : `no site clear of home plots within ${SITE_SEARCH} blocks: ask whoever asked you, or build somewhere else`;
  // Only over the bot's own home is there a house to build away from or improve (plan 2026-12-22-level6-d-fixes-brain B5b, S5);
  // a free house it built is no home, and `improve_house` never works on it; over a small home (its plot 9 x 9) improving
  // it is not offered: it makes no room for a second house.
  const ownPlot = clashing.plot?.kind === "home" && context.self !== undefined && sameOwner(clashing.owner, context.self);
  const improve = clashing.max.x - clashing.min.x + 1 === SMALL_HOME_PLOT_SIDE ? "" : ", or improve that house";
  const overlapping = !ownPlot
    ? areaNamed(clashing, context.self)
    : clashing.label === FREE_PLOT_LABEL
      ? `your free house #${clashing.regionId}: build at least ${homeClearance(clashing, small)} blocks from its door`
      : `your home #${clashing.regionId}: build at least ${homeClearance(clashing, small)} blocks from that door${improve}`;
  return { status: "failed", detail: `the site of ${what}${plannedDoorWords("door", plan.site.door, site.unnamed)}: its home plot would overlap ${overlapping}; ${where}` };
}

/** A new house replaces the record of an unfinished one: the result says so, and where the old house's area stays protected. */
export function replacedHouseNote(context: SkillContext, unfinished: UnfinishedHouse | null | undefined, areas: readonly ProtectedArea[]): string {
  if (unfinished === null || unfinished === undefined) return "";
  const { door } = unfinished.site;
  const held = earlierProtections(context, unfinished.kind, door, -1, areas).map((id) => `#${id}`);
  return `; ${unfinishedName(unfinished, context.self)} at ${door.x} ${door.y} ${door.z} is no longer tracked${held.length === 0 ? "" : `; its area ${held.join(", ")} stays protected until released (release_area)`}`;
}
