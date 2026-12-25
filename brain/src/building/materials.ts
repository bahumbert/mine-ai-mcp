import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import type { KnownPlace } from "../mind.ts";
import type { BlockKind } from "../runtime-client.ts";
import { billOfMaterials, BUILD_ROLES, HAND_DOOR_TAG, STRUCTURAL_ROLES, type BlockRole, type MaterialCount, type Variants, type WorldCell } from "./blueprint.ts";
import { planTemplate, type HousePlan, type Materials } from "./plan.ts";
import { shapeVariantsOf } from "./shape-variants.ts";
import type { Template } from "./templates.ts";

/** The tag the game gives every door block (`doors`), read from `view_blocks` kinds. */
const DOOR_TAG = "doors";

/** The roles a house may leave open: any block, or `air` (open windows, no accent or railing). */
const OPEN_ROLES: readonly BlockRole[] = ["window", "accent", "railing"];

/**
 * Why `materials` cannot build `template`, from the game's data about each block (`kinds`, by block id as
 * `view_blocks` reports them): one sentence per bad role, null when all are fine. A block the game has no kind for is
 * no block id; the structural roles need a block that fills its cell; a door needs the `doors` tag; a window, accent or
 * railing may be `air` (open windows) or any block.
 */
export function checkMaterials(materials: Materials, template: Template, kinds: Readonly<Record<string, BlockKind>>): string | null {
  const refusals: string[] = [];
  for (const role of BUILD_ROLES) {
    const block = materials[role];
    if (block === undefined || (OPEN_ROLES.includes(role) && block === DIG_CLEAR_BLOCK)) continue;
    const kind = kinds[block];
    const own = template.palette[role];
    const preferred = own === undefined ? "" : ` (this house uses ${own})`;
    if (kind === undefined) refusals.push(`${role}: ${block} is no block id${preferred}.`);
    else if (STRUCTURAL_ROLES.includes(role) && kind.fullCube !== true) refusals.push(`${role}: ${block} is not a full block${preferred}.`);
    else if (role === "door" && !(kind.tags ?? []).includes(DOOR_TAG)) refusals.push(`${role}: ${block} is not a door${preferred}.`);
  }
  return refusals.length === 0 ? null : refusals.join(" ");
}

/** A site of no importance, for reading what a template's cells are made of. */
const ORIGIN_SITE = { door: { x: 0, y: 64, z: 0 }, facing: "north" } as const;

/**
 * The first item of `inventory` the game tags as a door a hand can open (`kindOf` reads the game's data per block id), if
 * any is carried. That is the tag the runtime's `openable` reads: the iron door is a `doors` block no hand opens, so a
 * house hung with it would shut its owner out.
 */
export function carriedDoor(inventory: readonly { readonly name: string }[], kindOf: (name: string) => BlockKind | null | undefined): string | undefined {
  return inventory.find((stack) => (kindOf(stack.name)?.tags ?? []).includes(HAND_DOOR_TAG))?.name;
}

const shaped = new WeakMap<Template, ReadonlySet<BlockRole>>();

/** The roles the template gives a shape beyond a full block: stairs or slabs of its own, or a log lying along an axis. */
function shapedRoles(template: Template): ReadonlySet<BlockRole> {
  let roles = shaped.get(template);
  if (roles === undefined) {
    const withAxis = planTemplate(template, ORIGIN_SITE).cells.filter((cell) => cell.axis !== undefined).map((cell) => cell.role as BlockRole);
    roles = new Set<BlockRole>([...BUILD_ROLES.filter((role) => template.variants[role] !== undefined), ...withAxis]);
    shaped.set(template, roles);
  }
  return roles;
}

/**
 * The roles built with a block other than the template's own: what makes a house temporary. A role the template has
 * no block for (a house with no accent, say) is not temporary whatever the step named for it: there is nothing to swap back.
 * A `plainRoles` role (built as full blocks with no shape) counts too while the template would shape it, even when its
 * block is the template's own.
 */
export function temporaryRoles(materials: Materials, template: Template, plainRoles: readonly BlockRole[] = []): BlockRole[] {
  const plain = plainRoles.filter((role) => shapedRoles(template).has(role));
  return BUILD_ROLES.filter((role) => (template.palette[role] !== undefined && materials[role] !== undefined && materials[role] !== template.palette[role]) || plain.includes(role));
}

/** Derives a new house's substitute shapes once; a resumed house uses its saved shapes instead. */
export function shapesForMaterials(template: Template, materials: Materials): Variants {
  return Object.fromEntries(temporaryRoles(materials, template).flatMap((role) => {
    const like = template.variants[role];
    if (like === undefined) return [];
    const shapes = shapeVariantsOf(materials[role]!, like);
    return Object.keys(shapes).length === 0 ? [] : [[role, shapes]];
  }));
}

/** What improving a temporary house takes: the house as it would be, the roles left temporary, and the blocks to bring. */
export interface Improvement {
  readonly after: HousePlan;
  readonly rest: Materials;
  /** The plain roles the swap leaves: those not improved that the template would still shape. */
  readonly plainRoles: readonly BlockRole[];
  /** The blocks the swap places, per block, most needed first: only the cells whose block changes. */
  readonly bill: readonly MaterialCount[];
  /** The cells whose block changes: what the swap places (the reach check reads their heights). */
  readonly changed: readonly WorldCell[];
}

/** The house `house` describes, with `roles` swapped back to the template's blocks (variants included). */
export function improvement(template: Template, house: Pick<NonNullable<KnownPlace["house"]>, "door" | "facing" | "materials" | "shapes" | "plainRoles" | "starter">, roles: readonly BlockRole[]): Improvement {
  const site = { door: house.door, facing: house.facing };
  const rest = Object.fromEntries(Object.entries(house.materials).filter(([role]) => !roles.includes(role as BlockRole))) as Materials;
  const plainRoles = (house.plainRoles ?? []).filter((role) => !roles.includes(role) && shapedRoles(template).has(role));
  const before = planTemplate(template, site, house.materials, house.shapes ?? {}, house.plainRoles ?? []);
  const after = planTemplate(template, site, rest, house.shapes ?? {}, plainRoles);
  // A cell changes with its block or its state (a plain log gains its axis): the swap digs it and places the new one.
  const stateOf = (cell: HousePlan["cells"][number]) => `${cell.block}|${cell.facing ?? ""}|${cell.half ?? ""}|${cell.axis ?? ""}`;
  const spot = (cell: { readonly x: number; readonly y: number; readonly z: number }) => `${cell.x},${cell.y},${cell.z}`;
  const was = new Map(before.cells.map((cell) => [spot(cell), stateOf(cell)]));
  const swapped = after.cells.filter((cell) => was.get(spot(cell)) !== stateOf(cell));
  const dug = new Set(swapped.map(spot));
  // A door stands on the block the swap digs, so it goes with it (`build-process.ts` `awaitsFinalBlock`): it is placed again,
  // changed too. A small home's ground is never dug (`cellsToSwap`), so its hung door is changed only when its role is.
  const changed = after.cells.filter((cell) => dug.has(spot(cell)) || (house.starter !== true && cell.role === "door" && dug.has(spot({ ...cell, y: cell.y - 1 }))));
  return { after, rest, plainRoles, bill: billOfMaterials(changed), changed };
}
