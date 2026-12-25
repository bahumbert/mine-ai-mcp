// What a new house or wall meets before anything is protected or dug: the areas, claims and home plots in the way, and the first stage's blocks.
import { placeText } from "#src/world/place-text.js";
import { sameOwner } from "../../../src/world/plots.ts";
import type { Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { boxOfHouse } from "../building/house-facts.ts";
import { siteBox } from "../building/house-site.ts";
import { temporaryRoles } from "../building/materials.ts";
import { homePlotRefusal, ownSiteRule, replacedHouseNote, siteRefusal } from "../building/new-site.ts";
import type { HousePlan } from "../building/plan.ts";
import { templateOfHouse, type FirstStepChoices } from "../building/templates.ts";
import { describeWay } from "../gathering/fetch-farther.ts";
import { homePlotClash, sameDimension as areaIn } from "../land/plots.ts";
import { claimsOver,claimsToKeepOff, everyArea, newSiteNote, overlapsBox, overlapsOf, type Box } from "../protected-areas.ts";
import type { BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { firstStageRefusal } from "./house-first-stage.ts";
import { sameCell } from "./structure-audit.ts";
import { droppedByReplacing } from "./unfinished-note.ts";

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
  /** The door the step named or a village move picked; null: built where the bot stands. */
  readonly at: Position | null;
  /** The player the house faces; null: her own. */
  readonly toward: Position | null;
  readonly unfinished: UnfinishedHouse | null | undefined;
  readonly again: FirstStepChoices;
  /** The door cell, `x,y,z`. */
  readonly site: string;
}

/** What a new house whose site is good ends its results with. */
interface NewHouseNotes {
  /** Ends the result of a new house for the note that left the record for it ("; your unfinished … is no longer tracked …"); "" when none did. */
  readonly replaced: string;
  /** The same for a house built to its end in the step that started it: the note that stood comes back whole then, unless this house takes its place. */
  readonly replacedWhenBuilt: string;
}

/** The refusal of a new house's site or first stage, before anything is protected or dug; else what its results say of the note it replaces. */
export async function checkNewHouseSite({ context, step, plan, what, snapshot, own, homed, at, toward, unfinished, again, site }: NewHouseSite): Promise<SkillResult | NewHouseNotes> {
  const { template } = plan;
  // A new site clear of every protected area before anything is protected or dug, and if not, where the nearest
  // clear one is (live 2026-10-03: told only "choose another zone clear of it", she stepped one block at a time,
  // and each refused start left its site protected for good: 16 house boxes, most of them never built).
  // Hers, then the areas other bots hold near the door when the runtime gives any (a setting, off by default).
  // Those of this dimension, and their claims: the same columns of another dimension stand in no way.
  const areas = (await everyArea(context.runtime, plan.site.door)).filter((area) => areaIn(area, snapshot.dimension));
  // What a new house or wall here would leave untracked, said before anything is replaced (the old structure's step is read first).
  const untracked = unfinished === null || unfinished === undefined ? "" : newSiteNote(unfinished, describeWay(plan.site.door, unfinished.site.door), context.self, template.structure, context.templates);
  // Others' sign claims are kept clear of too unless the step says otherwise.
  const claims = claimsToKeepOff(context, step.ignore_claims).filter((claim) => sameDimension(claim.dimension, snapshot.dimension));
  // The home plot (21 x 21 around the door) of a house must not overlap another home plot of the same bot; a house built
  // for another player and a wall reserve none, so they clash with none. The plot rule runs on the rows of her own
  // store, as the store runs it when the plot is reserved: an area another bot holds is no row of it (the site check
  // above the plot's keeps the house clear of those).
  const stored = areas.filter((area) => area.holder === undefined);
  const homeClash = (door: Position): ProtectedArea | undefined => !homed || context.self === undefined ? undefined : homePlotClash(stored, context.self, snapshot.dimension, door);
  const rule = homed && context.self !== undefined ? ownSiteRule(stored, context.self, snapshot.dimension) : null;
  // A site over a finished house of her own is told as that house, with the swap of its temporary parts (no claim in the way: it would name them).
  // Among the rows of her own store only: an area another bot holds is never hers, whoever it was made for.
  const blocked = overlapsOf(stored, siteBox(plan));
  const yours = own && blocked.length > 0 && claimsOver(claims, siteBox(plan)).length === 0 ? overHousesOfHers(context, blocked, snapshot.dimension, siteBox(plan)) : null;
  if (yours !== null) return { status: "failed", detail: `the site of ${what} (door at ${placeText(plan.site.door)}) ${yours}` };
  const newSite = { template, plan, what, areas, claims, toward, facing: step.facing, rule, as: step.as };
  const refused = await siteRefusal(context, { ...newSite, unfinished, untracked });
  if (refused !== null) return refused;
  const clashing = homeClash(plan.site.door);
  if (clashing !== undefined) return homePlotRefusal(context, { ...newSite, clashing, from: snapshot.position });
  const short = await firstStageRefusal({ context, step, plan, what, snapshot, own, at, untracked, again, site });
  if (short !== null) return short;
  // The note that leaves the record for this house: only that one is said to be no longer tracked (the one this house
  // keeps as its `previous` comes back in the slot once this house is finished or given up).
  const replaced = replacedHouseNote(context, droppedByReplacing(context, plan, snapshot.dimension, unfinished), areas);
  // Built to its end in this step, the note that stood comes back whole unless this house takes its place.
  const replacedWhenBuilt = replacedHouseNote(context, droppedByReplacing(context, plan, snapshot.dimension, unfinished, true), areas);
  return { replaced, replacedWhenBuilt };
}

/**
 * What a site says when each protected area it overlaps is hers, holds the door of a finished house of hers, and the site
 * overlaps that house itself (an area wider than its house, a base of radius 31, is no reason to name it): that it is
 * her house there, and that `improve_house` swaps the parts of a temporary one (when it is the house that step works
 * on); no site elsewhere is offered, the answer to "build another house here" being the house already standing (bench
 * `.agent/bench/replay-l6fix.ts` `overlap own-house`: 14 of 46 `build` steps after the answer against 41 of 46 with
 * today's text). Null for any other overlap.
 */
function overHousesOfHers(context: SkillContext, blocked: readonly ProtectedArea[], dimension: string, site: Box): string | null {
  const held = blocked.map((area) => context.ownHouses?.().find(({ house }) => house !== undefined && context.self !== undefined && sameOwner(area.owner, context.self) && holdsDoor(area, house.door) && (house.dimension === undefined || sameDimension(dimension, house.dimension))));
  if (held.length === 0 || held.some((place) => place === undefined)) return null;
  if (!held.every((place) => overlapsBox(boxOfHouse(place!.house!, context.templates), site))) return null;
  // `improve_house` works on one house (`ownHouse`): its parts are named only when that house is one of those held.
  const improvable = context.ownHouse?.()?.house;
  const improvableTemplate = improvable === undefined ? undefined : templateOfHouse(improvable, context.templates);
  const temporary = improvable !== undefined && improvableTemplate !== undefined && held.some((place) => sameCell(place!.house!.door, improvable.door)) && temporaryRoles(improvable.materials, improvableTemplate, improvable.plainRoles).length > 0;
  const areas = blocked.map((area) => `#${area.regionId} '${area.label}' (yours: the house you built there)`).join(", ");
  return `overlaps protected area${blocked.length === 1 ? "" : "s"} ${areas}${temporary ? "; improve_house swaps its temporary parts" : ""}`;
}

/** Whether the cell `door` lies inside `area`'s box. */
function holdsDoor(area: ProtectedArea, door: Position): boolean {
  return door.x >= area.min.x && door.x <= area.max.x && door.y >= area.min.y && door.y <= area.max.y && door.z >= area.min.z && door.z <= area.max.z;
}
