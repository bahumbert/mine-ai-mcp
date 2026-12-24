// Swapping the temporary parts of her own house for the template's blocks (improve_house).
import type { Step } from "../actions.ts";
import { FACING_VECTOR, type BlockRole, type MaterialCount } from "../building/blueprint.ts";
import { houseBox } from "../building/house-site.ts";
import { improvement, temporaryRoles } from "../building/materials.ts";
import { builderStand, type HousePlan, type Materials } from "../building/plan.ts";
import { describeShortfall, fetchClause, inPlaceWorks, scaffoldNeed, scaffoldReserve } from "../building/stage-progress.ts";
import { templateOfHouse, type Template } from "../building/templates.ts";
import { remadeClause } from "../building/tool-loss.ts";
import { withMaterialsKept, type Release } from "../gathering/gather-materials.ts";
import type { KnownPlace } from "../mind.ts";
import { billShortfall } from "../relations/items.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { smallOf } from "../land/plots.ts";
import { protectHouseBox, protectPlot, releasePlot } from "../land/reserve.ts";
import { walkKeeping } from "../walks.ts";
import { noted } from "./build-house.ts";
import { buildParts, spareCells } from "./house-parts.ts";
import { isHomeHouse } from "./set-home.ts";

/**
 * Swaps the temporary parts of its own house for the template's blocks, in place: the house's cells are sent again with
 * the template's blocks in those roles, and `build_structure` digs the wrong block of a cell and places the right one
 * (cells already right are skipped), so an interrupted swap is simply asked again.
 */
export async function improveHouse(context: SkillContext, step: Extract<Step, { skill: "improve_house" }>): Promise<SkillResult> {
  const place = context.ownHouse?.() ?? null;
  const house = place?.house;
  // A small home is never the house offered (today's swap would open its roof and dig under its door): as the home with no
  // other temporary house, it is told why (plan 2026-12-24-small-homes Task 3 removes this).
  if (place === null || house === undefined) return { status: "failed", detail: context.home?.()?.house.starter === true ? "your small home's blocks cannot be swapped yet" : "you have no temporary house of your own to improve" };
  const template = templateOfHouse(house, context.templates);
  if (template === undefined) return { status: "failed", detail: `${place.name} is no longer a house you know how to build: its temporary parts stay as they are` };
  // Temporary parts: other blocks than the template's, and full-block parts the template would shape (a house from a list of blocks).
  const temporary = temporaryRoles(house.materials, template, house.plainRoles);
  if (temporary.length === 0) return { status: "failed", detail: "you have no temporary house of your own to improve" };
  const roles = step.roles ?? temporary;
  const notTemporary = roles.filter((role) => !temporary.includes(role));
  if (notTemporary.length > 0) return { status: "failed", detail: `your house is not temporary in ${notTemporary.join(", ")}: its temporary parts are ${temporary.join(", ")}` };
  const { after, rest, plainRoles, bill, changed } = improvement(template, house, roles);
  const kind = template.kind;
  const what = `your ${kind}`;
  const snapshot = await context.runtime.status();
  const { missing, owedNote } = billShortfall(bill, snapshot.inventory, context.owed?.() ?? []);
  // A roof swapped in place is reached the same way a roof built is: from the ground, by the routes' scaffold.
  const scaffold = scaffoldNeed(inPlaceWorks(after, changed), house.door.y, snapshot.inventory, snapshot.policy?.scaffoldBlocks, bill.map((entry) => entry.item));
  // The whole bill goes with the refusal: the step's record keeps it, its work keeps the names.
  if (missing.length > 0 || scaffold !== null) return { status: "failed", detail: `missing ${describeShortfall({ missing, scaffold })} to improve ${what} (the rest is carried${owedNote === "" ? "" : `; ${owedNote}`}): ${fetchClause({ missing, scaffold })}, then improve again`, bill };
  const { x, y, z } = house.door;
  context.progress?.(`walking to my ${kind} at ${x} ${y} ${z}`);
  const there = await walkKeeping(context, builderStand(after.site), `Walk to my ${kind}.`, { items: bill.map((entry) => entry.item), reserve: [], scaffold: scaffoldReserve(inPlaceWorks(after, changed), house.door.y, snapshot.policy?.scaffoldBlocks, bill.map((entry) => entry.item)) }, bill);
  if (context.signal.aborted) return { status: "stopped" };
  if (there.status !== "succeeded") return { status: "failed", detail: `could not reach ${what} at ${x} ${y} ${z}: ${there.error ?? there.status}` };
  return withMaterialsKept(context.runtime, bill.map((entry) => entry.item), (release) => improveOnSite(context, { place, house, template, roles, after, rest, plainRoles, bill, kind, what, release }));
}

/** What {@link improveHouse} worked out before the house is protected and improved. */
interface ImprovePlan {
  readonly place: KnownPlace;
  readonly house: NonNullable<KnownPlace["house"]>;
  readonly template: Template;
  readonly roles: readonly BlockRole[];
  readonly after: HousePlan;
  readonly rest: Materials;
  readonly plainRoles: readonly BlockRole[];
  readonly bill: readonly MaterialCount[];
  readonly kind: string;
  readonly what: string;
  /** Gives the bill's blocks back to the scaffold list once no part still places them (`withMaterialsKept`). */
  readonly release: Release;
}

/** {@link improveHouse} from the protection of the house to the end. */
async function improveOnSite(context: SkillContext, { place, house, template, roles, after, rest, plainRoles, bill, kind, what, release }: ImprovePlan): Promise<SkillResult> {
  // Protected again under the same label (the runtime keeps one region per box), as a build does. The home gets its home
  // plot again first; an old home whose plot is refused keeps its house box alone and says so in the result.
  const home = context.home?.();
  const atHome = home !== null && home !== undefined && isHomeHouse(home, house.door, house.dimension);
  const reason = `Keep my own digging out of the ${kind} I am improving.`;
  const box = houseBox(after.batches.flat());
  const reserved = atHome ? await protectPlot(context, "home", house.door, kind, `Keep my home plot of the ${kind} I am improving.`, context.self, smallOf(template)) : undefined;
  const { outcome: protection, noPlot } = await protectHouseBox(context, reserved, box, kind, reason, context.self);
  if (protection.status === "failed") {
    // A plot this step made, with no box in it, is given back (an improve keeps what stands).
    if (reserved !== undefined && !("refused" in reserved) && reserved.created) await releasePlot(context, reserved.plot);
    return { status: "failed", detail: `could not protect ${what}: ${protection.error}` };
  }
  const claim = house.claim;
  const [fx, fz] = FACING_VECTOR[claim?.facing ?? house.facing];
  const keepAlways = claim === undefined ? [] : [claim.position, claim.attach === "wall"
    ? { ...claim.position, x: claim.position.x - fx, z: claim.position.z - fz }
    : { ...claim.position, y: claim.position.y - 1 }];
  const remadeNotes: { readonly item: string; readonly note: string }[] = [];
  const spare = await spareCells(context, houseBox(after.batches.flat()), house.door, house.dimension);
  const stopped = await buildParts(context, after, what, { reserved: bill, keepAlways, spare, region: protection.area.regionId, leave: () => undefined, again: "; improve your house again", remadeNotes, release, told: `my ${kind}` });
  if (stopped !== null) return noted(stopped, remadeClause(remadeNotes));
  const { plainRoles: _improved, ...kept } = house;
  const improved = { ...kept, materials: rest, ...(plainRoles.length > 0 && { plainRoles }) };
  // The home is kept in its record, never as a place under its "your home: ..." name; any other house is a place.
  if (atHome && home !== null && home !== undefined) context.setHome?.({ ...home, house: improved });
  else context.remember?.({ ...place, house: improved });
  const swapped = roles.map((role) => template.palette[role] ?? "nothing"); // a role the house has no block for has nothing to swap back
  const still = [...Object.entries(rest).map(([role, block]) => `${role} ${block}`), ...plainRoles.filter((role) => rest[role] === undefined).map((role) => `${role} as full blocks`)].join(", ");
  return { status: "done", detail: `improved ${what}: ${roles.join(", ")} now ${swapped.join(", ")}${still === "" ? "" : `; still temporary: ${still}`}${remadeClause(remadeNotes)}${noPlot === undefined ? "" : `; no home plot yet: ${noPlot}`}` };
}
