import { z } from "zod";
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import { inAnyVersionTag } from "#src/world/block-tags.ts";
import type { Plot } from "../land/plots.ts";
import { areaKey, type BlockArea } from "../runtime-client.ts";
import { fullCube, groupEntryOf, standsOnFullBlock, supportGroups, waitedFor, type SupportGroup } from "./support.ts";

/**
 * Material roles (ADR-006): a blueprint says what each cell is for, a style says which block plays that role. `air`
 * cells are dug clear (interior, doorway); cells a blueprint does not list are left as they are.
 */
export const ROLES = ["foundation", "floor", "wall", "pillar", "trim", "roof", "window", "door", "accent", "railing", "air"] as const;
export const DIG_ROLE = "air";
export type Role = (typeof ROLES)[number];
export type BlockRole = Exclude<Role, typeof DIG_ROLE>;

/** The roles a house is built with: every role but `air`; `build` may name a block for each. */
export const BUILD_ROLES = ["foundation", "floor", "wall", "pillar", "trim", "roof", "window", "door", "accent", "railing"] as const satisfies readonly BlockRole[];

/** Decorative roles (coloured bands, ladders, fences around a veranda): a palette may leave them out. */
export const OPTIONAL_ROLES = ["accent", "railing"] as const satisfies readonly BlockRole[];
export type OptionalRole = (typeof OPTIONAL_ROLES)[number];
export type RequiredRole = Exclude<BlockRole, OptionalRole>;

/** The roles that hold the house up and shut it: a block for one of these must fill its cell. */
export const STRUCTURAL_ROLES = BUILD_ROLES.slice(0, 6) as readonly BlockRole[];

/** Shapes a cell may take from its role's material: stairs or a slab of the same wood or stone. */
export const SHAPES = ["stairs", "slab"] as const;
export type Shape = (typeof SHAPES)[number];

/** Per role, the blocks a style uses for each shape; a role without one builds the shape as its full block. */
export type Variants = Readonly<Partial<Record<BlockRole, Readonly<Partial<Record<Shape, string>>>>>>;

export const FACINGS = ["north", "south", "east", "west"] as const;

/** The runtime's `build_structure` limit (src/actions/build-structure/contract.ts `MAX_STRUCTURE_CELLS`). */
export const MAX_BATCH_CELLS = 256;

const index = z.number().int().nonnegative();

/** The claim sign's cell in the blueprint frame and the way the sign faces (a template file declares it, see `templates.ts`). */
export const signCellSchema = z.strictObject({ x: index, y: index, z: index, facing: z.enum(FACINGS) });

/** A cell of the blueprint frame that stands for the site's anchor: where the site's cell lands (a wall has no door). */
export const anchorSchema = z.strictObject({ x: index, y: index, z: index });

/**
 * A structure in its own frame: x to the right, y up (0 = the ground layer the floor replaces), and the front, where
 * the single door is, facing -z. Cells may ask block states (ADR-013): a shape with its facing and half, or a log's
 * axis; `build_structure` places and audits them (door hinge is left to Minecraft).
 */
export const blueprintSchema = z.strictObject({
  name: z.string().min(1),
  size: z.strictObject({ x: index.min(1), y: index.min(1), z: index.min(1) }),
  sign: signCellSchema.optional(),
  anchor: anchorSchema.optional(),
  cells: z.array(z.strictObject({
    x: index,
    y: index,
    z: index,
    role: z.enum(ROLES),
    /** Built from the role's stairs or slab variant when the style has one (ADR-013). */
    shape: z.enum(SHAPES).optional(),
    /** In the blueprint frame, where the front (the door side) is north. */
    facing: z.enum(FACINGS).optional(),
    half: z.enum(["top", "bottom"]).optional(),
    axis: z.enum(["x", "y", "z"]).optional(),
  })).min(1),
}).superRefine((blueprint, context) => {
  const seen = new Set<string>();
  let doors = 0;
  for (const cell of blueprint.cells) {
    const key = `${cell.x},${cell.y},${cell.z}`;
    if (cell.x >= blueprint.size.x || cell.y >= blueprint.size.y || cell.z >= blueprint.size.z) {
      context.addIssue({ code: "custom", message: `cell ${key} is outside the ${blueprint.size.x}x${blueprint.size.y}x${blueprint.size.z} bounds` });
    }
    if (seen.has(key)) context.addIssue({ code: "custom", message: `cell ${key} is listed twice` });
    seen.add(key);
    if (cell.role === "door") doors += 1;
  }
  const anchor = blueprint.anchor;
  if (anchor !== undefined) {
    if (anchor.x >= blueprint.size.x || anchor.y >= blueprint.size.y || anchor.z >= blueprint.size.z) context.addIssue({ code: "custom", message: "anchor is outside the blueprint bounds" });
  } else if (doors !== 1) context.addIssue({ code: "custom", message: `a blueprint has exactly one door cell (the lower half), not ${doors}` });
  const sign = blueprint.sign;
  if (sign !== undefined) {
    const door = blueprint.cells.find((cell) => cell.role === "door");
    if (sign.x >= blueprint.size.x || sign.y >= blueprint.size.y || sign.z >= blueprint.size.z) context.addIssue({ code: "custom", message: "sign is outside the blueprint bounds" });
    if (blueprint.cells.some((cell) => cell.x === sign.x && cell.y === sign.y && cell.z === sign.z && cell.role !== DIG_ROLE)) context.addIssue({ code: "custom", message: "sign overlaps a non-air cell" });
    if (door !== undefined && sign.x === door.x && sign.z === door.z - 1 && (sign.y === door.y || sign.y === door.y + 1)) context.addIssue({ code: "custom", message: "sign overlaps the doorway walk cell" });
  }
});

export type Blueprint = z.infer<typeof blueprintSchema>;
export type Palette = Readonly<Record<RequiredRole, string>> & Readonly<Partial<Record<OptionalRole, string>>>;

/** Where the door faces once built. */
export type Facing = "north" | "south" | "east" | "west";

export interface WorldCell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Block id, or `air` for a cell to dig clear. */
  readonly block: string;
  readonly role: Role;
  /** For the door and stairs: the facing Minecraft must give it (`build_structure` places it looking that way). */
  readonly facing?: Facing;
  /** For stairs and slabs: the half (ADR-013). */
  readonly half?: "top" | "bottom";
  /** For logs: the axis they lie along (ADR-013). */
  readonly axis?: "x" | "y" | "z";
}

export interface Position {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Local offset from the door → world offset, for each facing (rotations only, never mirrored). */
const ROTATE: Readonly<Record<Facing, (x: number, z: number) => readonly [number, number]>> = {
  north: (x, z) => [x, z],
  south: (x, z) => [-x, -z],
  east: (x, z) => [-z, x],
  west: (x, z) => [z, -x],
};

/** Unit vector a facing points to. */
export const FACING_VECTOR: Readonly<Record<Facing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

/** The facing straight back. */
const OPPOSITE: Readonly<Record<Facing, Facing>> = { north: "south", south: "north", east: "west", west: "east" };

/** The blueprint cell the site's cell lands on: the declared anchor, else the door cell (undefined when neither). */
export function anchorOf(blueprint: Blueprint): Position | undefined {
  return blueprint.anchor ?? blueprint.cells.find((cell) => cell.role === "door");
}

/** Turns a local direction into the site's world direction. */
export function turnFacing(local: Facing, facing: Facing): Facing {
  const [x, z] = ROTATE[facing](...FACING_VECTOR[local]);
  return x > 0 ? "east" : x < 0 ? "west" : z > 0 ? "south" : "north";
}

export interface SignSpot {
  readonly position: Position;
  readonly facing: Facing;
  readonly support: Position;
  readonly wall: Position;
}

/** Places the optional sign in the same world frame as the blueprint cells. */
export function placeSign(blueprint: Blueprint, at: Position, facing: Facing): SignSpot | null {
  const sign = blueprint.sign;
  if (sign === undefined) return null;
  const anchor = anchorOf(blueprint);
  if (anchor === undefined) throw new Error(`${blueprint.name} has no door`);
  const [dx, dz] = ROTATE[facing](sign.x - anchor.x, sign.z - anchor.z);
  const position = { x: at.x + dx, y: at.y + sign.y - anchor.y, z: at.z + dz };
  const signFacing = turnFacing(sign.facing, facing);
  const [fx, fz] = FACING_VECTOR[signFacing];
  return { position, facing: signFacing, support: { ...position, y: position.y - 1 }, wall: { ...position, x: position.x - fx, z: position.z - fz } };
}

/**
 * Turns a blueprint into world cells: the anchor cell (the declared anchor, else the door) lands on `at` and the front faces `facing`; each role takes
 * its block from the palette. The upper door half is never listed: the door item places it. The door itself faces
 * into the house, as a player hanging it from the doorstep would place it, so it swings along the doorway: hung
 * sideways (the bot's own yaw), its open panel closed the way out and navigation walked into it.
 * A shaped cell takes its role's stairs or slab from `variants`, its facing and axis turned with the site; without a
 * variant it is the role's full block and asks no stair or slab state.
 */
export function placeBlueprint(blueprint: Blueprint, palette: Readonly<Partial<Record<BlockRole, string>>>, at: Position, facing: Facing, variants: Variants = {}): WorldCell[] {
  const anchor = anchorOf(blueprint);
  if (anchor === undefined) throw new Error(`${blueprint.name} has no door`);
  // A direction in the blueprint frame, turned like the offsets; an axis across x and z swaps on a quarter turn.
  const quarter = facing === "east" || facing === "west";
  const paletteBlock = (role: BlockRole): string => {
    const block = palette[role];
    if (block === undefined) throw new Error(`${blueprint.name}: the palette has no block for the role ${role}`);
    return block;
  };
  return blueprint.cells.map((cell): WorldCell => {
    const position = worldSpot(cell, anchor, at, facing);
    if (cell.role === DIG_ROLE) return { ...position, block: DIG_CLEAR_BLOCK, role: DIG_ROLE };
    if (cell.role === "door") return { ...position, block: paletteBlock("door"), role: "door", facing: OPPOSITE[facing] };
    const shaped = cell.shape === undefined ? undefined : variants[cell.role]?.[cell.shape];
    const block = shaped ?? paletteBlock(cell.role);
    const axis = cell.axis === undefined || cell.axis === "y" || !quarter ? cell.axis : cell.axis === "x" ? "z" : "x";
    // A cell with a shape but no variant is a full block and asks no state; a cell with no shape (a ladder) asks what it names.
    const asksStates = cell.shape === undefined || shaped !== undefined;
    return {
      ...position,
      block,
      role: cell.role,
      ...(asksStates && cell.facing !== undefined && { facing: turnFacing(cell.facing, facing) }),
      ...(asksStates && cell.half !== undefined && { half: cell.half }),
      ...(axis !== undefined && { axis }),
    };
  });
}

/** A blueprint cell's world position: the anchor (the declared anchor, else the door) cell lands on `at`, the front turned to `facing`. */
function worldSpot(cell: Position, anchor: Position, at: Position, facing: Facing): Position {
  const [dx, dz] = ROTATE[facing](cell.x - anchor.x, cell.z - anchor.z);
  return { x: at.x + dx, y: at.y + cell.y - anchor.y, z: at.z + dz };
}

/** Whether the cell at `x,y,z` is read as air, with the cell above it too: a chest fits there, and a bot walks through. */
export function isOpenColumn(area: BlockArea, spot: Position): boolean {
  return area.blocks.get(areaKey(spot.x, spot.y, spot.z)) === "air" && area.blocks.get(areaKey(spot.x, spot.y + 1, spot.z)) === "air";
}

/** Whether the cell at `x,y,z` holds a block the game data calls solid (grass, stone): a chest can stand on it. */
function solidAt(area: BlockArea, x: number, y: number, z: number): boolean {
  const block = area.blocks.get(areaKey(x, y, z));
  return block !== undefined && area.kinds[block]?.solid === true;
}

/** Whether `spot` touches a `taken` cell along a side (a chest beside a chest is a double chest). */
function isBesideTaken(spot: Position, taken: readonly Position[]): boolean {
  return taken.some((other) => other.y === spot.y && Math.abs(other.x - spot.x) + Math.abs(other.z - spot.z) <= 1);
}

/**
 * Where a home's chest may go (spec D1a), in the world frame `placeBlueprint` uses: the blueprint's `air` cells at the
 * door's height, strictly inside its walls (never the doorstep outside), minus the cell in front of the door inside.
 * `area` (a world read of the door layer and the one above) keeps a cell only when it and the cell above are `air`.
 * A cell touching a `taken` cell along a side is dropped too, so no chest sits beside a chest (a double chest).
 * Farthest from the door first, then x, then z.
 */
export function chestSpots(blueprint: Blueprint, door: Position, facing: Facing, taken: readonly Position[], area: BlockArea): Position[] {
  const anchor = anchorOf(blueprint);
  if (anchor === undefined) throw new Error(`${blueprint.name} has no door`);
  const inFront = worldSpot({ x: anchor.x, y: anchor.y, z: anchor.z + 1 }, anchor, door, facing);
  const spots = roomCells(blueprint, door, facing)
    .filter((spot) => spot.x !== inFront.x || spot.z !== inFront.z)
    .filter((spot) => isOpenColumn(area, spot))
    .filter((spot) => !isBesideTaken(spot, taken));
  const distance = (spot: Position) => (spot.x - door.x) ** 2 + (spot.z - door.z) ** 2;
  return spots.sort((a, b) => distance(b) - distance(a) || a.x - b.x || a.z - b.z);
}

/**
 * The open cells joined to `start` at its height, strictly inside `box`'s x and z. None when they run to the box's edge:
 * no walls closed them in.
 */
function closedFloor(box: { readonly min: Position; readonly max: Position }, start: Position, area: BlockArea): Position[] {
  const floor = new Map<string, Position>();
  const next: Position[] = [start];
  for (let at = next.pop(); at !== undefined; at = next.pop()) {
    const key = areaKey(at.x, at.y, at.z);
    if (floor.has(key) || !isOpenColumn(area, at)) continue;
    if (at.x <= box.min.x || at.x >= box.max.x || at.z <= box.min.z || at.z >= box.max.z) return [];
    floor.set(key, at);
    next.push({ ...at, x: at.x + 1 }, { ...at, x: at.x - 1 }, { ...at, z: at.z + 1 }, { ...at, z: at.z - 1 });
  }
  return [...floor.values()];
}

/**
 * Where a chest may go in a house whose plan is not known, a player's claimed one: the cells with a solid floor of the
 * closed room behind its door, none beside the door or a `taken` cell. The room is read from the world: the claim's box
 * (`home`) is that room joined with the home plot, yard and all (`claimOfSign`). Farthest from the door first, then x,
 * then z. None with no closed room, or for a box of one cell (a claim with no room read).
 */
export function roomChestSpots(home: { readonly min: Position; readonly max: Position }, door: Position, facing: Facing, taken: readonly Position[], area: BlockArea): Position[] {
  const behindDoor = worldSpot({ x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: 0 }, door, facing);
  const distance = (spot: Position) => (spot.x - door.x) ** 2 + (spot.z - door.z) ** 2;
  return closedFloor(home, behindDoor, area)
    .filter((spot) => solidAt(area, spot.x, spot.y - 1, spot.z) && !isBesideTaken(spot, [door, ...taken]))
    .sort((a, b) => distance(b) - distance(a) || a.x - b.x || a.z - b.z);
}

/** The blueprint's `air` cells at the door's height, strictly inside its walls, in the world frame: the room of a house. */
export function roomCells(blueprint: Blueprint, door: Position, facing: Facing): Position[] {
  const anchor = anchorOf(blueprint);
  if (anchor === undefined) throw new Error(`${blueprint.name} has no door`);
  return blueprint.cells
    .filter((cell) => cell.role === "air" && cell.y === anchor.y && cell.x > 0 && cell.x < blueprint.size.x - 1 && cell.z > anchor.z && cell.z < blueprint.size.z - 1)
    .map((cell) => worldSpot(cell, anchor, door, facing));
}

/**
 * The pairs of the room a bed fits (plan 2026-12-25-vg1-homes T12b): two cells side by side at the door's height, outside
 * the door's 3 x 3 columns, both free as `isFree` reads them.
 */
export function freeBedPairs(blueprint: Blueprint, door: Position, facing: Facing, isFree: (cell: Position) => boolean): [Position, Position][] {
  const free = roomCells(blueprint, door, facing).filter((cell) => (Math.abs(cell.x - door.x) > 1 || Math.abs(cell.z - door.z) > 1) && isFree(cell));
  const pairs: [Position, Position][] = [];
  for (const first of free) {
    for (const second of free) {
      const beside = first.y === second.y && Math.abs(first.x - second.x) + Math.abs(first.z - second.z) === 1;
      if (beside && (first.x < second.x || first.z < second.z)) pairs.push([first, second]);
    }
  }
  return pairs;
}

/**
 * Whether a chest at `spot` takes the room's last bed pair (plan 2026-12-25-vg1-homes T12b): no bed stands in the room's
 * columns, `area` reads at least one pair of the room as `air` (`freeBedPairs`), and every such pair holds `spot`. Then a
 * chest there leaves no pair a bed fits.
 */
export function takesLastBedPair(blueprint: Blueprint, door: Position, facing: Facing, spot: Position, area: BlockArea): boolean {
  const columns = new Set(roomCells(blueprint, door, facing).map((cell) => `${cell.x},${cell.z}`));
  for (const [key, block] of area.blocks) {
    const [x, , z] = key.split(",").map(Number);
    if (columns.has(`${x},${z}`) && inAnyVersionTag(block, "beds")) return false;
  }
  const pairs = freeBedPairs(blueprint, door, facing, (cell) => area.blocks.get(areaKey(cell.x, cell.y, cell.z)) === "air");
  const holds = (cell: Position) => pairs.every(([first, second]) => sameCell(first, cell) || sameCell(second, cell));
  return pairs.length > 0 && holds(spot);
}

function sameCell(a: Position, b: Position): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

/**
 * Where a chest may go beside the house (w3 Task 15), when the inside has none left: the cells at the door's height one
 * cell outside the walls (the ring round the footprint), inside the home `plot`, with air at the cell and above it and
 * ground below. Never the door's 3 x 3 columns (the three cells in front of the door, as the runtime's placing rule
 * refuses them), nor the lane those columns make in front of the door, however far out the ring is (a porch puts the
 * ring past them, and a chest there shuts its way in), nor a cell beside a `taken` chest. Nearest the door first,
 * then x, then z.
 */
export function besideHouseSpots(blueprint: Blueprint, door: Position, facing: Facing, plot: Plot, taken: readonly Position[], area: BlockArea): Position[] {
  const anchor = blueprint.cells.find((cell) => cell.role === "door");
  if (anchor === undefined) throw new Error(`${blueprint.name} has no door`);
  // The footprint is the walls' span on the door's row: its solid cells (the doorstep's air is no wall; the size counts the eaves too).
  const row = blueprint.cells.filter((cell) => cell.y === anchor.y && cell.role !== "air");
  const [x0, x1] = [Math.min(...row.map((cell) => cell.x)), Math.max(...row.map((cell) => cell.x))];
  const [z0, z1] = [Math.min(...row.map((cell) => cell.z)), Math.max(...row.map((cell) => cell.z))];
  const ring: Position[] = [];
  for (let x = x0 - 1; x <= x1 + 1; x += 1) {
    for (let z = z0 - 1; z <= z1 + 1; z += 1) {
      const onRing = x === x0 - 1 || x === x1 + 1 || z === z0 - 1 || z === z1 + 1;
      if (onRing) ring.push(worldSpot({ x, y: anchor.y, z }, anchor, door, facing));
    }
  }
  const [outX, outZ] = FACING_VECTOR[facing];
  // Within a column of the door sideways, from one cell behind it outwards: the door's 3 x 3 columns and the lane before them.
  const inDoorLane = (spot: Position) => Math.abs((spot.x - door.x) * outZ - (spot.z - door.z) * outX) <= 1 && (spot.x - door.x) * outX + (spot.z - door.z) * outZ >= -1;
  const spots = ring
    .filter((spot) => !inDoorLane(spot))
    .filter((spot) => spot.x >= plot.min.x && spot.x <= plot.max.x && spot.z >= plot.min.z && spot.z <= plot.max.z)
    .filter((spot) => isOpenColumn(area, spot))
    .filter((spot) => solidAt(area, spot.x, spot.y - 1, spot.z))
    .filter((spot) => !isBesideTaken(spot, taken));
  const distance = (spot: Position) => (spot.x - door.x) ** 2 + (spot.z - door.z) ** 2;
  return spots.sort((a, b) => distance(a) - distance(b) || a.x - b.x || a.z - b.z);
}

export interface MaterialCount {
  readonly item: string;
  readonly count: number;
}

/** Blocks to carry, most needed first; every block used here is placed from the item of the same id. */
export function billOfMaterials(cells: readonly WorldCell[]): MaterialCount[] {
  const counts = new Map<string, number>();
  for (const cell of cells) if (cell.block !== DIG_CLEAR_BLOCK) counts.set(cell.block, (counts.get(cell.block) ?? 0) + 1);
  return [...counts].map(([item, count]) => ({ item, count })).sort((a, b) => b.count - a.count || a.item.localeCompare(b.item));
}

/** What the inventory lacks for a bill of materials. */
export function shortfall(bill: readonly MaterialCount[], inventory: readonly { readonly name: string; readonly count: number }[]): MaterialCount[] {
  const carried = new Map<string, number>();
  for (const stack of inventory) carried.set(stack.name, (carried.get(stack.name) ?? 0) + stack.count);
  return bill
    .map(({ item, count }) => ({ item, count: count - (carried.get(item) ?? 0) }))
    .filter((missing) => missing.count > 0);
}

export function describeMaterials(materials: readonly MaterialCount[]): string {
  return materials.map(({ item, count }) => `${count} ${item}`).join(", ");
}

/**
 * The cells each call is answerable for: a cell that is in several calls (the door's support sits in its layer's call and
 * again in the door's; an air cell in its layer and in the clearing pass) counts in its last call only, as `buildParts`
 * does, so the bills of the calls add up to the bill of the house.
 */
export function cellsCountedOnce(batches: readonly (readonly WorldCell[])[]): WorldCell[][] {
  const lastCall = new Map<string, number>();
  batches.forEach((batch, index) => batch.forEach((cell) => lastCall.set(`${cell.x},${cell.y},${cell.z}`, index)));
  return batches.map((batch, index) => batch.filter((cell) => lastCall.get(`${cell.x},${cell.y},${cell.z}`) === index));
}

/**
 * Splits cells into `build_structure` calls, one support group each (the layer `y` when no `groups` are given), bottom
 * up. A group is finished before the next starts: packed together, the first live house raised a wall on terrain the
 * foundation had not yet replaced, sealing that stone in where it could never be dug. A group larger than the limit is
 * cut by round (stable), so no cell lands in an earlier call than the cells it rests on; a smaller group keeps its
 * order, the runtime works a call in passes.
 */
export function batchCells(cells: readonly WorldCell[], max = MAX_BATCH_CELLS, groups?: ReadonlyMap<string, SupportGroup>): WorldCell[][] {
  const callOf = new Map<number, WorldCell[]>();
  for (const cell of cells) {
    const group = groupEntryOf(cell, groups)?.group ?? cell.y;
    callOf.set(group, [...(callOf.get(group) ?? []), cell]);
  }
  const roundOf = (cell: WorldCell) => groupEntryOf(cell, groups)?.round ?? 0;
  const batches: WorldCell[][] = [];
  for (const group of [...callOf.keys()].sort((a, b) => a - b)) {
    const members = callOf.get(group) ?? [];
    const ordered = members.length > max ? [...members].sort((a, b) => roundOf(a) - roundOf(b)) : members;
    for (let start = 0; start < ordered.length; start += max) batches.push(ordered.slice(start, start + max));
  }
  return batches;
}

/** The game's tag of the doors a hand opens (`src/navigation/mineflayer/world.ts` `openable` reads it): every door but the iron one. */
export const HAND_DOOR_TAG = "mob_interactable_doors";

/** Whether a cell is a door a hand opens: it can stand in the call of the block under it (no iron door: nothing opens it). */
export function isHandDoor(cell: WorldCell): boolean {
  return cell.role === "door" && inAnyVersionTag(cell.block, HAND_DOOR_TAG);
}

/**
 * Whether `cell` is beside a door's lower half, at its level. Only its left and right can hold a block: the cells before
 * and behind a door are open in a valid house (`validateBlueprint`). No facing is read: a door of another block asks none.
 */
function isBesideDoor(cell: WorldCell, door: WorldCell): boolean {
  return door.role === "door" && cell.y === door.y && Math.abs(cell.x - door.x) + Math.abs(cell.z - door.z) === 1;
}

/**
 * What goes in before the hand doors: the full blocks left and right of each door's lower half (a door standing with no
 * wall beside it traps a bot: measured, plan 2026-12-24-door-first), each with the blocks it waits for (a log lying along
 * the wall is placed against the next one). A block that rests on something above its own level stays in its layer.
 */
function doorSides(cells: readonly WorldCell[], doors: readonly WorldCell[], groups: ReadonlyMap<string, SupportGroup>): ReadonlySet<WorldCell> {
  const firm = standsOnFullBlock(cells);
  const sides = new Set<WorldCell>();
  for (const door of doors) {
    for (const side of cells.filter((other) => isBesideDoor(other, door) && fullCube(other.block) && firm(other))) {
      if (groupEntryOf(side, groups)?.group !== side.y) continue;
      for (const cell of [side, ...waitedFor(side, cells, groups)]) sides.add(cell);
    }
  }
  return sides;
}

/** The cells of `cells` directly under one of the `doors`: what each door stands on. */
function underDoors(cells: readonly WorldCell[], doors: readonly WorldCell[]): WorldCell[] {
  return cells.filter((cell) => doors.some((door) => cell.x === door.x && cell.y === door.y - 1 && cell.z === door.z));
}

/**
 * `batches` (without `sides`) with two calls put in right after the last one that lays a block under a door or a side: the
 * sides' call, then each hand door with the block under it. The runtime orders the cells of one call itself, so only the
 * calls put the walls first. The floor's call stays one level: walls in it went up while the floor behind them still held
 * earth, hid it from outside, and the builder walked to and fro until it stopped (scenario template-builds-adobe-pueblo, 2026-12-24).
 */
function withDoorCalls(batches: WorldCell[][], cells: readonly WorldCell[], doors: readonly WorldCell[], sides: ReadonlySet<WorldCell>, max: number, groups: ReadonlyMap<string, SupportGroup>): WorldCell[][] {
  if (doors.length === 0) return batches;
  const footing = underDoors(cells, [...doors, ...sides]);
  const last = batches.findLastIndex((batch) => batch.some((cell) => footing.includes(cell)));
  return [...batches.slice(0, last + 1), ...batchCells([...sides], max, groups), [...underDoors(cells, doors), ...doors], ...batches.slice(last + 1)];
}

/**
 * The `build_structure` calls for a placed blueprint: everything but the door, one layer at a time, with the doorway
 * dug clear so the bot can walk in and out while it works; then every air cell of the blueprint again, because reaching
 * the roof the bot pillars up on scaffold blocks and leaves them in the room it had already cleared (the first live house
 * kept four dirt blocks inside). A door a hand opens goes in with the block it stands on (spec D1 of
 * 2026-12-24-door-first), in a call of its own right after that block's layer and then a call of the full blocks beside
 * its lower half (`doorSides`, `withDoorCalls`): it is placed with the house's first stage, and no doorway air or clearing touches its
 * two cells. Any other door (iron) is placed last, alone with the block under it: Minecraft drops a door that has
 * nothing under it, and a doorstep dug out after the first layer (live 2026-10-01) left it refused for good; the doorway
 * is not cleared again then, as a finished house's door stands there, which navigation will not break.
 */
export function buildBatches(cells: readonly WorldCell[], max = MAX_BATCH_CELLS): WorldCell[][] {
  const lateDoors = cells.filter((cell) => cell.role === "door" && !isHandDoor(cell));
  const handDoors = cells.filter(isHandDoor);
  const doorway = lateDoors.flatMap((door): WorldCell[] => [
    { x: door.x, y: door.y, z: door.z, block: DIG_CLEAR_BLOCK, role: DIG_ROLE },
    { x: door.x, y: door.y + 1, z: door.z, block: DIG_CLEAR_BLOCK, role: DIG_ROLE },
  ]);
  // Air at a hand door's two cells would dig the door out: the body and the clearing pass leave them out.
  const dug = (cell: WorldCell) => cell.role === DIG_ROLE && handDoors.some((door) => cell.x === door.x && cell.z === door.z && (cell.y === door.y || cell.y === door.y + 1));
  const { groups } = supportGroups(cells);
  const sides = doorSides(cells, handDoors, groups);
  const rest = cells.filter((cell) => cell.role !== "door" && !dug(cell) && !sides.has(cell));
  const body = withDoorCalls(batchCells([...rest, ...doorway], max, groups), cells, handDoors, sides, max, groups);
  const air = cells.filter((cell) => cell.role === DIG_ROLE && !dug(cell));
  const clearing: WorldCell[][] = [];
  for (let start = 0; start < air.length; start += max) clearing.push(air.slice(start, start + max));
  return [...body, ...clearing, ...(lateDoors.length === 0 ? [] : [[...underDoors(cells, lateDoors), ...lateDoors]])];
}
