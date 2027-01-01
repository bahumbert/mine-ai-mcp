// What a new house or wall meets before anything is protected or dug: the areas, claims and home plots in the way, and the first stage's blocks.
import { sameOwner } from "../../../src/world/plots.ts";
import type { Step } from "../actions.ts";
import { shelterNightOf } from "../agent/situations.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { boxOfHouse } from "../building/house-facts.ts";
import { siteBox } from "../building/house-site.ts";
import { temporaryRoles } from "../building/materials.ts";
import { doorAwayFromBases, doorMayBeNamed, homePlotRefusal, ownSiteRule, plannedDoorWords, replacedHouseNote, siteRefusal, type MovedDoor, type NewSite, type OwnSiteRule } from "../building/new-site.ts";
import type { HousePlan } from "../building/plan.ts";
import { templateOfHouse, type FirstStepChoices, type Template } from "../building/templates.ts";
import { describeWay } from "../gathering/fetch-farther.ts";
import { homePlotClash, sameDimension as areaIn, smallOf } from "../land/plots.ts";
import { claimsOver,claimsToKeepOff, everyArea, newSiteNote, overlapsBox, overlapsOf, type Box } from "../protected-areas.ts";
import type { BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import { saidText } from "../said-text.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { unfinishedHiddenFromSkill } from "../village/move-hides.ts";
import { isReplacedFromSkill } from "../village/replaced-warehouse.ts";
import { firstStageRefusal } from "./house-first-stage.ts";
import { holdSite } from "./site-prep.ts";
import { sameCell } from "./structure-audit.ts";
import { droppedByReplacing } from "./unfinished-note.ts";

/** The areas of the snapshot's dimension near `door` (hers and, when the runtime gives them, other bots'), hers alone, and the sign claims kept clear of. */
async function siteReads(context: SkillContext, step: Extract<Step, { skill: "build" }>, door: Position, dimension: string) {
  const areas = (await everyArea(context.runtime, door)).filter((area) => areaIn(area, dimension));
  const claims = claimsToKeepOff(context, step.ignore_claims).filter((claim) => sameDimension(claim.dimension, dimension));
  return { areas, stored: areas.filter((area) => area.holder === undefined), claims };
}

/**
 * The door of an own new house that names no site, when the planned one is too near another's land (`doorAwayFromBases`).
 * Null in the shelter night too: a walk to a far site would end in the dark, so the house goes where it was planned.
 */
export async function ownDoorAway(context: SkillContext, step: Extract<Step, { skill: "build" }>, house: { readonly plan: HousePlan; readonly toward: Position | null; readonly snapshot: BotSnapshot }): Promise<MovedDoor | SkillResult | null> {
  const { plan, toward, snapshot } = house;
  const { template } = plan;
  if (context.self === undefined || shelterNightOf(snapshot)) return null;
  const { areas, stored, claims } = await siteReads(context, step, plan.site.door, snapshot.dimension);
  // A spot that is taken keeps its own refusal, which searches a site with the same rule.
  const box = siteBox(plan);
  if (overlapsOf(areas, box).length > 0 || claimsOver(claims, box).length > 0 || homePlotClash(stored, context.self, snapshot.dimension, plan.site.door, smallOf(template)) !== undefined) return null;
  const rule = siteRuleNow(context, context.self, stored, snapshot.dimension, smallOf(template));
  return doorAwayFromBases(context, { template, plan, what: `a ${template.kind}`, areas, claims, toward, facing: step.facing, rule, as: step.as });
}

/** The site rule of this moment for a new house of `self`'s own: a pending move's partner keeps no distance. */
function siteRuleNow(context: SkillContext, self: string, stored: readonly ProtectedArea[], dimension: string, small: true | undefined): OwnSiteRule {
  return ownSiteRule(stored, self, dimension, small, context.villageMove?.pendingMove()?.partner);
}

/** A new house whose results are about to name its door. */
interface PlannedDoor {
  readonly template: Template;
  readonly door: Position;
  readonly dimension: string;
  /** Whether it reserves a home plot. */
  readonly homed: boolean;
}

/**
 * The first step's choices as the results of a house not yet begun carry them: `unnamed` for a house of the bot's own
 * on a door code chose that the rule of this moment does not accept (the shelter night, a taken spot), so the next
 * build is tested by the rule of its own moment. A site the step named is repeated as given.
 */
export async function choicesToTell(context: SkillContext, step: Extract<Step, { skill: "build" }>, { template, door, dimension, homed }: PlannedDoor, again: FirstStepChoices): Promise<FirstStepChoices> {
  const given = step.x !== undefined && step.y !== undefined && step.z !== undefined;
  if (given || !homed || step.as !== undefined || context.self === undefined) return again;
  const { stored } = await siteReads(context, step, door, dimension);
  return await doorMayBeNamed(context, door, siteRuleNow(context, context.self, stored, dimension, smallOf(template))) ? again : { ...again, unnamed: true };
}

/** A new house as {@link checkNewHouseSite} reads it. */
interface NewHouseSite {
  readonly context: SkillContext;
  readonly step: Extract<Step, { skill: "build" }>;
  readonly plan: HousePlan;
  readonly what: string;
  readonly snapshot: BotSnapshot;
  readonly own: boolean;
  /** Whether it reserves a home plot. */
  readonly homed: boolean;
  /** The door the step named, for the door words a refusal ends with (`withDoorWords`). */
  readonly namedDoor: string | undefined;
  /** The player the house faces; null: her own. */
  readonly toward: Position | null;
  readonly unfinished: UnfinishedHouse | null | undefined;
  readonly again: FirstStepChoices;
  /** The door cell, `x,y,z`. */
  readonly site: string;
  /** A small home says its own shortage (`smallHomeShort`), so it has no first-stage refusal. */
  readonly ownShortage: boolean;
}

/** What a new house whose site is good ends its results with. */
interface NewHouseNotes {
  /** Ends the result of a new house for the note that left the record for it ("; your unfinished … is no longer tracked …"); "" when none did. */
  readonly replaced: string;
  /** The same for a house built to its end in the step that started it: the note that stood comes back whole then, unless this house takes its place. */
  readonly replacedWhenBuilt: string;
}

/** The refusal of a new house's site or first stage, before anything is protected or dug; else what its results say of the note it replaces. */
export async function checkNewHouseSite({ context, step, plan, what, snapshot, own, homed, namedDoor, toward, unfinished, again, site, ownShortage }: NewHouseSite): Promise<SkillResult | NewHouseNotes> {
  const { template } = plan;
  // A starter house's home plot is 9 x 9 (spec 2026-12-24-small-homes D7): its clash and its clearance are its own.
  const small = smallOf(template);
  // A new site clear of every protected area before anything is protected or dug, and if not, where the nearest
  // clear one is (live 2026-10-03: told only "choose another zone clear of it", she stepped one block at a time,
  // and each refused start left its site protected for good: 16 house boxes, most of them never built).
  // Hers, then the areas other bots hold near the door when the runtime gives any (a setting, off by default).
  // Those of this dimension, and their claims: the same columns of another dimension stand in no way.
  // Others' sign claims are kept clear of too unless the step says otherwise.
  const { areas, stored, claims } = await siteReads(context, step, plan.site.door, snapshot.dimension);
  // What a new house or wall here would leave untracked, said before anything is replaced (the old structure's step is read first).
  const untold = isReplacedFromSkill(context, unfinished) || await unfinishedHiddenFromSkill(context, unfinished, snapshot.dimension);
  const untracked = unfinished === null || unfinished === undefined ? "" : newSiteNote(unfinished, describeWay(plan.site.door, unfinished.site.door), context.self, template.structure, context.templates, untold);
  // The home plot (21 x 21 around the door, 9 x 9 for a starter) of a house must not overlap another home plot of the same bot; a house built
  // for another player and a wall reserve none, so they clash with none. The plot rule runs on the rows of her own
  // store, as the store runs it when the plot is reserved: an area another bot holds is no row of it (the site check
  // above the plot's keeps the house clear of those).
  const homeClash = (door: Position): ProtectedArea | undefined => !homed || context.self === undefined ? undefined : homePlotClash(stored, context.self, snapshot.dimension, door, small);
  const rule = homed && context.self !== undefined ? siteRuleNow(context, context.self, stored, snapshot.dimension, small) : null;
  const taken = await takenSite(context, { template, plan, what, areas, claims, toward, facing: step.facing, rule, as: step.as, unnamed: again.unnamed }, { own, stored, unfinished, untracked, untold, clashing: homeClash(plan.site.door), small, snapshot });
  if (taken !== null) {
    await holdSite(context, plan);
    return taken;
  }
  const short = ownShortage ? null : await firstStageRefusal({ context, step, plan, what, snapshot, own, untracked, namedDoor, again, site });
  if (short !== null) return short;
  // The note that leaves the record for this house: only that one is said to be no longer tracked (the one this house
  // keeps as its `previous` comes back in the slot once this house is finished or given up).
  const replaced = replacedHouseNote(context, droppedByReplacing(context, plan, snapshot.dimension, unfinished), areas);
  // Built to its end in this step, the note that stood comes back whole unless this house takes its place.
  const replacedWhenBuilt = replacedHouseNote(context, droppedByReplacing(context, plan, snapshot.dimension, unfinished, true), areas);
  return { replaced, replacedWhenBuilt };
}

/** What {@link takenSite} reads beside the site itself. */
interface SiteAround {
  readonly own: boolean;
  /** The rows of her own store among the site's areas. */
  readonly stored: readonly ProtectedArea[];
  readonly unfinished: UnfinishedHouse | null | undefined;
  readonly untracked: string;
  /** Whether the unfinished house is named with no step: a pending move hides it, or its warehouse was replaced. */
  readonly untold: boolean;
  /** The stored row the site's home plot overlaps, when it reserves one. */
  readonly clashing: ProtectedArea | undefined;
  readonly small: true | undefined;
  readonly snapshot: BotSnapshot;
}

/** The refusal of a site that is taken: over a finished house of her own, over protected areas or claims, or its home plot over a stored one; null when it is free. */
async function takenSite(context: SkillContext, site: NewSite, { own, stored, unfinished, untracked, untold, clashing, small, snapshot }: SiteAround): Promise<SkillResult | null> {
  const { template, plan, what, claims } = site;
  // A site over a finished house of her own is told as that house, with the swap of its temporary parts (no claim in the way: it would name them).
  // Among the rows of her own store only: an area another bot holds is never hers, whoever it was made for.
  const blocked = overlapsOf(stored, siteBox(plan));
  const yours = own && blocked.length > 0 && claimsOver(claims, siteBox(plan)).length === 0 ? overHousesOfHers(context, template, blocked, snapshot.dimension, siteBox(plan)) : null;
  if (yours !== null) return { status: "failed", detail: `the site of ${what}${plannedDoorWords("door", plan.site.door, site.unnamed)} ${yours}` };
  return await siteRefusal(context, { ...site, unfinished, untracked, untold })
    ?? (clashing === undefined ? null : await homePlotRefusal(context, { ...site, clashing, small, from: snapshot.position }));
}

/**
 * What a site says when each protected area it overlaps is hers, holds the door of a finished house of hers, and the site
 * overlaps that house itself (an area wider than its house, a base of radius 31, is no reason to name it): that it is
 * her house there, and that `improve_house` swaps the parts of a temporary one (when it is the house that step works
 * on); no site elsewhere is offered, the answer to "build another house here" being the house already standing (bench
 * `.agent/bench/replay-l6fix.ts` `overlap own-house`: 14 of 46 `build` steps after the answer against 41 of 46 with
 * today's text). Null for any other overlap, and for a structure that is no starter (a normal house, a wall) over small
 * homes only: a second house is the next goal, so `siteRefusal` names the nearest clear site (review 2026-12-24 s5 S2).
 */
function overHousesOfHers(context: SkillContext, asked: Template, blocked: readonly ProtectedArea[], dimension: string, site: Box): string | null {
  const held = blocked.map((area) => context.ownHouses?.().find(({ house }) => house !== undefined && context.self !== undefined && sameOwner(area.owner, context.self) && holdsDoor(area, house.door) && (house.dimension === undefined || sameDimension(dimension, house.dimension))));
  if (held.length === 0 || held.some((place) => place === undefined)) return null;
  if (!held.every((place) => overlapsBox(boxOfHouse(place!.house!, context.templates), site))) return null;
  if (asked.starter !== true && held.every((place) => templateOfHouse(place!.house!, context.templates)?.starter === true)) return null;
  // `improve_house` works on one house (`ownHouse`): its parts are named only when that house is one of those held.
  const improvable = context.ownHouse?.()?.house;
  const improvableTemplate = improvable === undefined ? undefined : templateOfHouse(improvable, context.templates);
  const temporary = improvable !== undefined && improvableTemplate !== undefined && held.some((place) => sameCell(place!.house!.door, improvable.door)) && temporaryRoles(improvable.materials, improvableTemplate, improvable.plainRoles).length > 0;
  // A home's plot and its house box are two areas of one house, named once with both numbers.
  const named = new Map<string, { readonly label: string | undefined; readonly numbers: string[] }>();
  for (const [index, area] of blocked.entries()) {
    const key = JSON.stringify([held[index]!.house!.door, area.label]);
    const known = named.get(key) ?? { label: area.label, numbers: [] };
    known.numbers.push(`#${area.regionId}`);
    named.set(key, known);
  }
  const areas = [...named.values()].map(({ label, numbers }) => `${numbers.join(", ")} ${saidText(label ?? "", 80)} (yours: the house you built there)`).join(", ");
  return `overlaps protected area${blocked.length === 1 ? "" : "s"} ${areas}${temporary ? "; improve_house swaps its temporary parts" : ""}`;
}

/** Whether the cell `door` lies inside `area`'s box. */
function holdsDoor(area: ProtectedArea, door: Position): boolean {
  return door.x >= area.min.x && door.x <= area.max.x && door.y >= area.min.y && door.y <= area.max.y && door.z >= area.min.z && door.z <= area.max.z;
}
