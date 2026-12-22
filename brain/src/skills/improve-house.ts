// Swapping the temporary parts of her own house for the style's blocks (improve_house).
import type { Step } from "../actions.ts";
import { describeMaterials, FACING_VECTOR, shortfall, type BlockRole, type MaterialCount } from "../building/blueprint.ts";
import { improvement, temporaryRoles } from "../building/materials.ts";
import { builderStand, styleOrDefault, type HousePlan, type Materials } from "../building/plan.ts";
import { withMaterialsKept, type Release } from "../gathering/gather-materials.ts";
import type { KnownPlace } from "../mind.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { protectHouseBox, protectPlot, releasePlot } from "../land/reserve.ts";
import { houseBox } from "./build-house.ts";
import { buildParts, spareCells } from "./house-parts.ts";
import { navigateInput } from "./positions.ts";
import { isHomeHouse } from "./set-home.ts";

/**
 * Swaps the temporary parts of its own house for the style's blocks, in place: the house's cells are sent again with
 * the style's blocks in those roles, and `build_structure` digs the wrong block of a cell and places the right one
 * (cells already right are skipped), so an interrupted swap is simply asked again.
 */
export async function improveHouse(context: SkillContext, step: Extract<Step, { skill: "improve_house" }>): Promise<SkillResult> {
  const place = context.ownHouse?.() ?? null;
  const house = place?.house;
  if (place === null || house === undefined) return { status: "failed", detail: "you have no temporary house of your own to improve" };
  const style = styleOrDefault(house.style);
  // Temporary parts: other blocks than the style's, and full-block parts the style would shape (a house from a list of blocks).
  const temporary = temporaryRoles(house.materials, style, house.plainRoles);
  if (temporary.length === 0) return { status: "failed", detail: "you have no temporary house of your own to improve" };
  const roles = step.roles ?? temporary;
  const notTemporary = roles.filter((role) => !temporary.includes(role));
  if (notTemporary.length > 0) return { status: "failed", detail: `your house is not temporary in ${notTemporary.join(", ")}: its temporary parts are ${temporary.join(", ")}` };
  const { after, rest, plainRoles, bill } = improvement(style, house, roles);
  const kind = `${house.size} ${style.id} house`;
  const what = `your ${kind}`;
  const snapshot = await context.runtime.status();
  const missing = shortfall(bill, snapshot.inventory);
  if (missing.length > 0) return { status: "failed", detail: `missing ${describeMaterials(missing)} to improve ${what} (the rest is carried): fetch exactly the missing items with get_items, then improve again`, bill: bill.map((entry) => entry.item) };
  const { x, y, z } = house.door;
  context.progress?.(`walking to ${what} at ${x} ${y} ${z}`);
  const there = await context.body.act("navigate", navigateInput(builderStand(after.site), 1), `Walk to ${what}.`, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  if (there.status !== "succeeded") return { status: "failed", detail: `could not reach ${what} at ${x} ${y} ${z}: ${there.error ?? there.status}` };
  return withMaterialsKept(context.runtime, bill.map((entry) => entry.item), (release) => improveOnSite(context, { place, house, style, roles, after, rest, plainRoles, bill, kind, what, release }));
}

/** What {@link improveHouse} worked out before the house is protected and improved. */
interface ImprovePlan {
  readonly place: KnownPlace;
  readonly house: NonNullable<KnownPlace["house"]>;
  readonly style: ReturnType<typeof styleOrDefault>;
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
async function improveOnSite(context: SkillContext, { place, house, style, roles, after, rest, plainRoles, bill, kind, what, release }: ImprovePlan): Promise<SkillResult> {
  // Protected again under the same label (the runtime keeps one region per box), as a build does. The home gets its home
  // plot again first; an old home whose plot is refused keeps its house box alone and says so in the result.
  const home = context.home?.();
  const atHome = home !== null && home !== undefined && isHomeHouse(home, house.door, house.dimension);
  const reason = `Keep my own digging out of the ${kind} I am improving.`;
  const box = houseBox(after.batches.flat());
  const reserved = atHome ? await protectPlot(context, "home", house.door, kind, `Keep my home plot of the ${kind} I am improving.`, context.self) : undefined;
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
  const spare = await spareCells(context, houseBox(after.batches.flat()), house.door, house.dimension);
  const stopped = await buildParts(context, after, what, { reserved: bill, keepAlways, spare, leave: () => undefined, again: "; improve your house again", release });
  if (stopped !== null) return stopped;
  const { plainRoles: _improved, ...kept } = house;
  const improved = { ...kept, materials: rest, ...(plainRoles.length > 0 && { plainRoles }) };
  // The home is kept in its record, never as a place under its "your home: ..." name; any other house is a place.
  if (atHome && home !== null && home !== undefined) context.setHome?.({ ...home, house: improved });
  else context.remember?.({ ...place, house: improved });
  const swapped = roles.map((role) => style.palette[role]);
  const still = [...Object.entries(rest).map(([role, block]) => `${role} ${block}`), ...plainRoles.filter((role) => rest[role] === undefined).map((role) => `${role} as full blocks`)].join(", ");
  return { status: "done", detail: `improved ${what}: ${roles.join(", ")} now ${swapped.join(", ")}${still === "" ? "" : `; still temporary: ${still}`}${noPlot === undefined ? "" : `; no home plot yet: ${noPlot}`}` };
}
