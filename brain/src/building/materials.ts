import type { KnownPlace } from "../mind.ts";
import type { BlockKind } from "../runtime-client.ts";
import { billOfMaterials, BUILD_ROLES, STRUCTURAL_ROLES, type BlockRole, type MaterialCount, type Variants } from "./blueprint.ts";
import type { HouseSize } from "./house.ts";
import { planHouse, type HousePlan, type Materials } from "./plan.ts";
import { shapeVariantsOf } from "./shape-variants.ts";
import type { Style } from "./styles.ts";

/** The tag the game gives every door block (`doors`), read from `view_blocks` kinds. */
const DOOR_TAG = "doors";
/** The game's tag of the doors a hand opens (`src/navigation/mineflayer/world.ts` `openable` reads it): every door but the iron one. */
const HAND_DOOR_TAG = "mob_interactable_doors";

/**
 * Why `materials` cannot build a house in `style`, from the game's data about each block (`kinds`, by block id as
 * `view_blocks` reports them): one sentence per bad role, null when all are fine. A block the game has no kind for is
 * no block id; the structural roles need a block that fills its cell; a door needs the `doors` tag; a window may be
 * `air` (open windows) or any block.
 */
export function checkMaterials(materials: Materials, style: Style, kinds: Readonly<Record<string, BlockKind>>): string | null {
  const refusals: string[] = [];
  for (const role of BUILD_ROLES) {
    const block = materials[role];
    if (block === undefined || (role === "window" && block === "air")) continue;
    const kind = kinds[block];
    const preferred = `(your style uses ${style.palette[role]})`;
    if (kind === undefined) refusals.push(`${role}: ${block} is no block id ${preferred}.`);
    else if (STRUCTURAL_ROLES.includes(role) && kind.fullCube !== true) refusals.push(`${role}: ${block} is not a full block ${preferred}.`);
    else if (role === "door" && !(kind.tags ?? []).includes(DOOR_TAG)) refusals.push(`${role}: ${block} is not a door ${preferred}.`);
  }
  return refusals.length === 0 ? null : refusals.join(" ");
}

/** How many cells of a role the house has, air left out. */
export interface RoleCells { readonly role: BlockRole; readonly count: number }

/** What `style`'s house of `size` is made of: its cells per role (air excluded), in the order of the roles. */
export function roleCells(style: Style, size: HouseSize): RoleCells[] {
  const cells = planHouse(style, size, { door: { x: 0, y: 64, z: 0 }, facing: "north" }).cells;
  return BUILD_ROLES.map((role) => ({ role, count: cells.filter((cell) => cell.role === role).length })).filter((entry) => entry.count > 0);
}

/**
 * The six structural roles filled from a list of full blocks (`build` with `"materials":["cobblestone", ...]`): the
 * biggest roles first (ties in `STRUCTURAL_ROLES` order), each with the first listed block whose count left covers its
 * cells, else the listed block with the most left (the build then fails on its shortfall, as any build does). `carried`
 * is what the bot carries of each block; `short` is what the assignment lacks per block (empty: covered). The window is
 * left open (`air`) and the door is the carried one, else the style's (not named: the bill asks for it). `lacking`: the
 * parts no block covered when their turn came (the biggest first), each with the block that had the most left then
 * (null with no block listed); empty exactly when `short` is.
 */
export function rolesFromBlocks(blocks: readonly string[], cells: readonly RoleCells[], carried: ReadonlyMap<string, number>, carriedDoor: string | undefined): { readonly materials: Materials; readonly short: readonly MaterialCount[]; readonly lacking: readonly LackingRole[] } {
  const listed = [...new Set(blocks)];
  const left = new Map(listed.map((block) => [block, carried.get(block) ?? 0]));
  const roles = STRUCTURAL_ROLES.map((role) => ({ role, count: cells.find((entry) => entry.role === role)?.count ?? 0 })).filter((entry) => entry.count > 0).sort((a, b) => b.count - a.count);
  const materials: Materials = { window: "air", ...(carriedDoor !== undefined && { door: carriedDoor }) };
  const lacking: LackingRole[] = [];
  for (const { role, count } of roles) {
    const covering = listed.find((name) => left.get(name)! >= count);
    const block = covering ?? listed.reduce<string | undefined>((most, name) => (most === undefined || left.get(name)! > left.get(most)! ? name : most), undefined);
    if (covering === undefined) lacking.push({ role, count, most: block === undefined ? null : { name: block, left: left.get(block)! } });
    if (block === undefined) continue;
    materials[role] = block;
    left.set(block, left.get(block)! - count);
  }
  return { materials, short: listed.flatMap((item) => (left.get(item)! < 0 ? [{ item, count: -left.get(item)! }] : [])), lacking };
}

/** A part of the house no listed block covered when its turn came, and the block with the most left then. */
export interface LackingRole { readonly role: BlockRole; readonly count: number; readonly most: { readonly name: string; readonly left: number } | null }

/**
 * The first item of `inventory` the game tags as a door a hand can open (`kindOf` reads the game's data per block id), if
 * any is carried. That is the tag the runtime's `openable` reads: the iron door is a `doors` block no hand opens, so a
 * house hung with it would shut its owner out.
 */
export function carriedDoor(inventory: readonly { readonly name: string }[], kindOf: (name: string) => BlockKind | null | undefined): string | undefined {
  return inventory.find((stack) => (kindOf(stack.name)?.tags ?? []).includes(HAND_DOOR_TAG))?.name;
}

const shaped = new WeakMap<Style, ReadonlySet<BlockRole>>();

/** The roles the style gives a shape beyond a full block: stairs or slabs of its own, or a log lying along an axis. */
function shapedRoles(style: Style): ReadonlySet<BlockRole> {
  let roles = shaped.get(style);
  if (roles === undefined) {
    const withAxis = planHouse(style, "small", { door: { x: 0, y: 64, z: 0 }, facing: "north" }).cells.filter((cell) => cell.axis !== undefined).map((cell) => cell.role as BlockRole);
    roles = new Set<BlockRole>([...BUILD_ROLES.filter((role) => style.variants?.[role] !== undefined), ...withAxis]);
    shaped.set(style, roles);
  }
  return roles;
}

/**
 * The roles whose block is not the style's: what makes a house temporary. A `plainRoles` role (built as full blocks
 * with no shape) counts too while the style would shape it, even when its block is the style's own.
 */
export function temporaryRoles(materials: Materials, style: Style, plainRoles: readonly BlockRole[] = []): BlockRole[] {
  const plain = plainRoles.filter((role) => shapedRoles(style).has(role));
  return BUILD_ROLES.filter((role) => (materials[role] !== undefined && materials[role] !== style.palette[role]) || plain.includes(role));
}

/** Derives a new house's substitute shapes once; a resumed house uses its saved shapes instead. */
export function shapesForMaterials(style: Style, materials: Materials): Variants {
  return Object.fromEntries(temporaryRoles(materials, style).flatMap((role) => {
    const like = style.variants?.[role];
    if (like === undefined) return [];
    const shapes = shapeVariantsOf(materials[role]!, like);
    return Object.keys(shapes).length === 0 ? [] : [[role, shapes]];
  }));
}

/** What improving a temporary house takes: the house as it would be, the roles left temporary, and the blocks to bring. */
export interface Improvement {
  readonly after: HousePlan;
  readonly rest: Materials;
  /** The plain roles the swap leaves: those not improved that the style would still shape. */
  readonly plainRoles: readonly BlockRole[];
  /** The blocks the swap places, per block, most needed first: only the cells whose block changes. */
  readonly bill: readonly MaterialCount[];
}

/** The house `house` describes, with `roles` swapped back to the style's blocks (variants included). */
export function improvement(style: Style, house: Pick<NonNullable<KnownPlace["house"]>, "size" | "door" | "facing" | "materials" | "shapes" | "plainRoles">, roles: readonly BlockRole[]): Improvement {
  const site = { door: house.door, facing: house.facing };
  const rest = Object.fromEntries(Object.entries(house.materials).filter(([role]) => !roles.includes(role as BlockRole))) as Materials;
  const plainRoles = (house.plainRoles ?? []).filter((role) => !roles.includes(role) && shapedRoles(style).has(role));
  const before = planHouse(style, house.size, site, house.materials, house.shapes ?? {}, house.plainRoles ?? []);
  const after = planHouse(style, house.size, site, rest, house.shapes ?? {}, plainRoles);
  // A cell changes with its block or its state (a plain log gains its axis): the swap digs it and places the new one.
  const stateOf = (cell: HousePlan["cells"][number]) => `${cell.block}|${cell.facing ?? ""}|${cell.half ?? ""}|${cell.axis ?? ""}`;
  const was = new Map(before.cells.map((cell) => [`${cell.x},${cell.y},${cell.z}`, stateOf(cell)]));
  const changed = after.cells.filter((cell) => was.get(`${cell.x},${cell.y},${cell.z}`) !== stateOf(cell));
  return { after, rest, plainRoles, bill: billOfMaterials(changed) };
}
