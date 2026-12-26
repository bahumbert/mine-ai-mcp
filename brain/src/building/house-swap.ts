// Which house improve_house swaps (spec D3), with which roles and cells: the rules the swap line, the step menu and the step share.
import type { KnownPlace } from "../mind.ts";
import { isAir } from "../../../src/world/block-classification.ts";
import { BodyDown, type BotRuntime, type Position } from "../runtime-client.ts";
import { areaKey } from "../runtime-types.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { FACING_VECTOR, type BlockRole, type WorldCell } from "./blueprint.ts";
import { improvement, temporaryRoles } from "./materials.ts";
import { templateOfHouse } from "./templates.ts";

type House = NonNullable<KnownPlace["house"]>;

/**
 * The roles improve_house can swap in `house` now, the one rule behind the swap line, the step menu and the step: its
 * temporary roles by its template; none for a small home (a starter) until its door hangs and its claim stands, and none
 * for a house no template is known of.
 */
export function swappableRoles(house: House): BlockRole[] {
  if (house.starter === true && (house.hung !== true || house.claim === undefined)) return [];
  const template = templateOfHouse(house);
  return template === undefined ? [] : temporaryRoles(house.materials, template, house.plainRoles);
}

/**
 * The place `improve_house` works on: `home` when a step with no roles can swap some of it, else `temporary`, else a small
 * home whose only temporary part is its door (a step names it).
 */
export function placeToImprove(home: KnownPlace | null, temporary: KnownPlace | null): KnownPlace | null {
  const house = home?.house;
  const roles = house === undefined ? [] : swappableRoles(house);
  if (house !== undefined && defaultSwapRoles(house, roles).length > 0) return home;
  return temporary ?? (roles.length > 0 ? home : null);
}

/**
 * The roles a swap sends when its step names none: a small home's temporary roles without its door, which only a step that
 * names it swaps (a hung door is kept, and no oak door is bought for it); any other house's temporary roles.
 */
export function defaultSwapRoles(house: Pick<House, "starter">, temporary: readonly BlockRole[]): BlockRole[] {
  return house.starter === true ? temporary.filter((role) => role !== "door") : [...temporary];
}

/**
 * The roles the swap line names and bills: what a step with no roles swaps; for a small home whose only temporary part is
 * its door, that door, which a step must name.
 */
export function offeredSwapRoles(house: Pick<House, "starter">, temporary: readonly BlockRole[]): BlockRole[] {
  const plain = defaultSwapRoles(house, temporary);
  return plain.length > 0 ? plain : [...temporary];
}

/** The cells a house's claim sign takes: its own and the block it hangs on (a wall sign) or stands on; none with no claim. */
export function claimCells({ claim }: Pick<House, "claim">): Position[] {
  if (claim === undefined) return [];
  const [fx, fz] = FACING_VECTOR[claim.facing];
  const { position } = claim;
  return [position, claim.attach === "wall" ? { ...position, x: position.x - fx, z: position.z - fz } : { ...position, y: position.y - 1 }];
}

/** Whether `cell` is one of the cells `claimCells` names. */
export function takenByClaim(cell: Position, house: Pick<House, "claim">): boolean {
  return claimCells(house).some((at) => at.x === cell.x && at.y === cell.y && at.z === cell.z);
}

/**
 * The block each of `cells` holds in the world, read in one box (`areaKey`); null when the read fails. A cell the read knows
 * no kind of (a chunk not loaded) is left out: it is told neither right nor wrong. A body down is thrown on: the caller's
 * step ends with it, never with a guess.
 */
export async function readWorldOf(runtime: Pick<BotRuntime, "blocksIn">, cells: readonly Position[]): Promise<ReadonlyMap<string, string> | null> {
  if (cells.length === 0) return new Map();
  const min = { x: Math.min(...cells.map((cell) => cell.x)), y: Math.min(...cells.map((cell) => cell.y)), z: Math.min(...cells.map((cell) => cell.z)) };
  const max = { x: Math.max(...cells.map((cell) => cell.x)), y: Math.max(...cells.map((cell) => cell.y)), z: Math.max(...cells.map((cell) => cell.z)) };
  try {
    const { blocks, kinds } = await runtime.blocksIn(min, max);
    return new Map([...blocks].filter(([, name]) => kinds[name]?.known !== false));
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return null;
  }
}

/**
 * The cells a swap sends: of `changed`, those whose planned block is not air (a cell the plan wants empty, the room or the
 * space above the door, is spared) and whose world block is not the target. A cell the world holds as air but the plan
 * wants filled is sent: a stopped swap leaves such a hole, and asking again fills it. A starter sends only the cells at or
 * above its door's level (the ground under the door is never touched), and not the block its sign hangs on (digging it
 * drops the sign); its door is in `changed` only when a step names it (`defaultSwapRoles`). A cell the read did not return,
 * or a failed read (`world` null), stays. A door is sent with the block it stands on though the world already holds it:
 * it pops when that block is dug and is placed again, so it is billed.
 */
export function cellsToSwap(changed: readonly WorldCell[], world: ReadonlyMap<string, string> | null, house: Pick<House, "starter" | "door" | "claim">): WorldCell[] {
  const wrong = new Set(changed.filter((cell) => {
    if (isAir({ name: cell.block })) return false;
    if (house.starter === true && (cell.y < house.door.y || takenByClaim(cell, house))) return false;
    const now = world?.get(areaKey(cell.x, cell.y, cell.z));
    return now === undefined || now !== cell.block;
  }));
  const dug = new Set([...wrong].map((cell) => areaKey(cell.x, cell.y, cell.z)));
  return changed.filter((cell) => wrong.has(cell) || (cell.role === "door" && dug.has(areaKey(cell.x, cell.y - 1, cell.z))));
}

/**
 * The cells a swap of the house's offered roles sends now (`cellsToSwap` over the world read, from `dimension`, where the
 * bot is); none for a house nobody has a template for any more.
 */
export async function swapToday(runtime: Pick<BotRuntime, "blocksIn">, house: House, dimension: string): Promise<WorldCell[]> {
  const template = templateOfHouse(house);
  if (template === undefined) return [];
  const roles = offeredSwapRoles(house, temporaryRoles(house.materials, template, house.plainRoles));
  const changed = improvement(template, house, roles).changed;
  // The blocks at these coordinates in another dimension are not this house's: none of them is taken as right.
  const here = house.dimension === undefined || sameDimension(house.dimension, dimension);
  return cellsToSwap(changed, here ? await readWorldOf(runtime, changed) : null, house);
}
