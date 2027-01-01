// What the agent tells the model about its houses, read from the templates: an unfinished house's bill, a temporary house's roles.
import type { KnownPlace } from "../mind.ts";
import type { OpportunityFacts } from "../opportunities.ts";
import type { Position } from "../runtime-client.ts";
import type { UnfinishedHouse } from "../skills.ts";
import { isReplacedWarehouse } from "../village/replaced-warehouse.ts";
import { billOfMaterials, shortfall, type BlockRole, type MaterialCount, type Variants, type WorldCell } from "./blueprint.ts";
import { houseBox } from "./house-site.ts";
import { defaultSwapRoles, offeredSwapRoles } from "./house-swap.ts";
import { temporaryRoles } from "./materials.ts";
import { planTemplate, type HousePlan, type Materials, type Site } from "./plan.ts";
import { STRUCTURE_WORDS } from "./structures.ts";
import { resumeStep, templateOfHouse, TEMPLATES, type Template } from "./templates.ts";

type Inventory = readonly { readonly name: string; readonly count: number }[];

/** What the plan of an unfinished house reads from its record: which template, and the materials and substitute shapes it is built with. */
export interface UnfinishedHouseRecord {
  readonly template?: string;
  readonly kind?: string;
  readonly style?: string;
  readonly size?: string;
  readonly site: Site;
  readonly materials?: Materials;
  readonly shapes?: Variants;
  /** The roles planned as plain full blocks (a house from a list of blocks); an older note has none. */
  readonly plainRoles?: readonly BlockRole[];
}

/**
 * How the texts name the unfinished build: "your unfinished <kind>", then "for <player>" when it was built for another
 * player (`owner` set and not `self`, case-insensitive). An owner with no `self` to compare is said: `build` records
 * one then only as the asker (`build-house.ts:103`). A build of its own, or an older record with no owner: no name.
 */
export function unfinishedName(house: Pick<UnfinishedHouse, "kind" | "owner">, self: string | undefined): string {
  const forOther = house.owner !== undefined && house.owner.toLowerCase() !== self?.toLowerCase();
  return `your unfinished ${house.kind}${forOther ? ` for ${house.owner}` : ""}`;
}

/** What is told of an unfinished warehouse that another member's replaced, in place of a step that builds it. */
export const GIVES_UP_REPLACED = `{"skill":"abandon_house"} gives it up`;

/** What the bot knows of itself and its village, as its own places are told from. */
interface Teller {
  readonly username: string;
  readonly villagePlaces: Parameters<typeof isReplacedWarehouse>[2];
  readonly areas: Parameters<typeof isReplacedWarehouse>[3];
}

/**
 * The unfinished build among the places the models read: where it stands and, unless `untold` (a pending move hides an
 * old home), the step that goes on with it, or that gives up a replaced warehouse.
 */
export function unfinishedPlace(house: UnfinishedHouse, bot: Teller, untold: boolean): KnownPlace {
  const { x, y, z } = house.site.door;
  const at = `${STRUCTURE_WORDS[house.structure ?? "house"].entry} ${x} ${y} ${z}`;
  const replaced = isReplacedWarehouse(house, bot.username, bot.villagePlaces, bot.areas);
  const step = replaced ? GIVES_UP_REPLACED : `${resumeStep(house)} walks there and goes on with it`;
  return { name: unfinishedName(house, bot.username), detail: untold ? at : `${at}; ${step}` };
}

/**
 * The plan of an unfinished house as `build` plans it: its template (by `templateOfHouse`), at its site, with the materials,
 * the substitute shapes and the plain roles saved in its record; null for a house nobody has a template for any more. Every
 * reader of an unfinished house (its bill, its reserve, its claim, the resume box, the note a new or finished house leaves in
 * the slot) plans it here, so none bills full blocks for cells built as stairs or slabs. A note of either older form is
 * read: one with no `template` by its `kind` (a classic file's name is the old `<size> <style> house`).
 */
export function unfinishedHousePlan(house: UnfinishedHouseRecord, templates: ReadonlyMap<string, Template> = TEMPLATES): HousePlan | null {
  const template = templateOfHouse(house, templates);
  return template === undefined ? null : planTemplate(template, house.site, house.materials ?? {}, house.shapes ?? {}, house.plainRoles ?? []);
}

/**
 * The protected box of a house of hers, as `build` planned it (a note's template, door, materials and shapes). A house whose
 * template is no longer known is the cell of its door: the box of what can no longer be planned.
 */
export function boxOfHouse(house: NonNullable<KnownPlace["house"]>, templates?: ReadonlyMap<string, Template>): ReturnType<typeof houseBox> {
  const template = templateOfHouse(house, templates);
  if (template === undefined) return { min: house.door, max: house.door };
  return houseBox(planTemplate(template, { door: house.door, facing: house.facing }, house.materials, house.shapes, house.plainRoles).batches.flat());
}

/** Whether a house has parts of other blocks than its template's; false for one whose template is no longer known. */
export function isTemporaryHouse(house: NonNullable<KnownPlace["house"]>): boolean {
  const template = templateOfHouse(house);
  return template !== undefined && temporaryRoles(house.materials, template, house.plainRoles).length > 0;
}

/** The item kinds an unfinished house is built of; none for a house nobody has a template for any more (never throws: read every step). */
export function houseBillItems(house: UnfinishedHouseRecord | null): string[] {
  return (house === null ? null : unfinishedHousePlan(house))?.bill.map((entry) => entry.item) ?? [];
}

/** What a finished house keeps of how it was built: its door, facing, materials, substitute shapes and plain roles. */
export function builtWith({ site, materials, shapes, plainRoles }: HousePlan) {
  return { door: site.door, facing: site.facing, materials, ...(Object.keys(shapes).length > 0 && { shapes }), ...(plainRoles.length > 0 && { plainRoles }) };
}

/**
 * A temporary house's door, the roles the swap line offers (`offeredSwapRoles`), the step to send when one with no roles
 * would swap none of them, what the cells not yet right (`toSwap`, the caller reads them: `cellsToSwap`) take (`bill`) and
 * what of that is beyond `inventory` (`missing`); null for a house nobody has a template for any more (nothing to swap
 * back).
 */
export function temporaryHouseLack(house: NonNullable<KnownPlace["house"]>, inventory: Inventory, toSwap: readonly WorldCell[]): { door: Position; roles: NonNullable<OpportunityFacts["temporaryHouse"]>["roles"]; step?: string; bill: readonly MaterialCount[]; missing: MaterialCount[] } | null {
  const template = templateOfHouse(house);
  if (template === undefined) return null;
  const temporary = temporaryRoles(house.materials, template, house.plainRoles);
  const roles = offeredSwapRoles(house, temporary);
  const bill = billOfMaterials(toSwap);
  return {
    bill,
    door: house.door,
    ...(roles.length > 0 && defaultSwapRoles(house, temporary).length === 0 && { step: JSON.stringify({ skill: "improve_house", roles }) }),
    // A plain part with the template's own block (a house from a list of blocks) is the template's stairs or slabs later.
    roles: roles.map((role) => house.materials[role] === undefined
      ? { role, block: template.palette[role]!, own: template.variants[role]?.stairs ?? template.palette[role]! }
      : { role, block: house.materials[role]!, own: template.palette[role]! }),
    missing: shortfall(bill, inventory),
  };
}
