// The small home's first build: which carried or standing full blocks its cells above the ground take, and what the home is made of.
import { isAir, isLiquid } from "../../../src/world/block-classification.ts";
import { isCanopy } from "../block-kinds.ts";
import type { BlockKind } from "../runtime-blocks.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import { areaKey, type BlockArea } from "../runtime-types.ts";
import { DIG_ROLE, type BlockRole, type WorldCell } from "./blueprint.ts";
import { chooseSite, planTemplate } from "./plan.ts";
import { starterFor, type Template } from "./templates.ts";

/** The tags the fill takes last: a home's wood is for its door and sign, so the earth and stone go first. */
const WOOD_TAGS: readonly string[] = ["logs", "planks"];

/** What the fill has to say about a starter: the block of each cell above the ground, the cells no block covers, the blocks it may use, the home's makeup. */
export interface StarterFill {
  /** The block of each cell the fill sets, by `areaKey`: a standing block kept, or one taken from the carried counts; the ground only when a standing block is kept on it. */
  readonly blocks: ReadonlyMap<string, string>;
  /** The cells above the ground that no carried block covers. */
  readonly short: number;
  /** The carried blocks the fill may use, counted in all (spare counts of the qualifying blocks). */
  readonly usable: number;
  /** Per part but the floor: the most used block among its cells that differ from the palette, which marks the part temporary. */
  readonly summary: Partial<Record<BlockRole, string>>;
  /** A home built before its roof covered its door, with no block for that cell: it is not short for it, and its plan leaves it out ({@link withoutOverDoor}). */
  readonly overDoorLeftOut: boolean;
}

/** The runtime's kind of a block name, undefined when it is not known. */
type KindOf = (name: string) => BlockKind | null | undefined;

/** The item families whose blocks a home never takes: a crafting table or a chest is for use, not for a wall or a doorway. */
export const UNUSED_FAMILIES: readonly string[] = ["station", "storage"];

/** The item names the build and the night shut-in leave out (`UNUSED_FAMILIES` as the runtime reads them): one list for both. */
export async function unusedItems(runtime: Pick<BotRuntime, "itemFamily">): Promise<ReadonlySet<string>> {
  return new Set((await Promise.all(UNUSED_FAMILIES.map((family) => runtime.itemFamily(family)))).flat());
}

/** A block the fill may keep or use: a full cube that does not fall, no tree canopy, and not an item the fill leaves out. */
function qualifies(name: string, kindOf: KindOf, excluded: ReadonlySet<string>): boolean {
  const kind = kindOf(name) ?? undefined;
  return kind?.fullCube === true && kind.falls !== true && !isCanopy(kind) && !excluded.has(name);
}

/** The carried names the fill takes in order: the names `last` gives at the end, the wood last of the rest, the most carried first, then by name. */
function fillOrder(carried: ReadonlyMap<string, number>, kindOf: KindOf, excluded: ReadonlySet<string>, last: ReadonlySet<string>): string[] {
  const isWood = (name: string) => (kindOf(name)?.tags ?? []).some((tag) => WOOD_TAGS.includes(tag));
  return [...carried]
    .filter(([name, count]) => count > 0 && qualifies(name, kindOf, excluded))
    .sort(([left, leftCount], [right, rightCount]) => Number(last.has(left)) - Number(last.has(right)) || Number(isWood(left)) - Number(isWood(right)) || rightCount - leftCount || left.localeCompare(right))
    .map(([name]) => name);
}

/** A solid block that does not fall, is no replaceable one and no tree canopy: a table or a fence of the player's, which no wall keeps but which is not dug. */
function isHeld(kind: BlockKind | null | undefined): boolean {
  return kind?.solid === true && kind.falls !== true && !(kind.tags ?? []).includes("replaceable") && !isCanopy(kind);
}

/**
 * Whether the block `name` under the door stays as the home's ground: one the fill may keep, or a held one. Under anything
 * else (sand, a hole, water) the ground takes a carried block.
 */
function keepsGround(name: string, kindOf: KindOf, excluded: ReadonlySet<string>): boolean {
  return qualifies(name, kindOf, excluded) || isHeld(kindOf(name));
}

/** The door's cell of a starter plan: its level is the house's, and its column the ground under it is the ground the door stands on. */
function doorCellOf(cells: readonly WorldCell[]): WorldCell {
  const door = cells.find((cell) => cell.role === "door");
  if (door === undefined) throw new Error("[SMALL_HOME_NO_DOOR] a starter plan has a door cell: its fill starts at the door's level.");
  return door;
}

/**
 * The roof cell just above the doorway, on the door's column: the room is closed without it (the doorway's two cells are full,
 * or the door hangs), and the small homes built before 2027-01-01 were planned without it.
 */
export function isOverDoor(cell: Position, door: Position): boolean {
  return cell.x === door.x && cell.z === door.z && cell.y === door.y + 2;
}

/** `template` without the cell over its door: the plan of a home that leaves it open, so that no block is asked for it. */
export function withoutOverDoor(template: Template): Template {
  const { cells } = template.blueprint;
  const door = cells.filter((cell) => cell.role === "door").sort((a, b) => a.y - b.y)[0]!;
  return { ...template, blueprint: { ...template.blueprint, cells: cells.filter((cell) => !isOverDoor(cell, door)) } };
}

/** A floor cell not under the door: the ground under a wall of a standing home, which a carried block fills like any cell. */
function isHoleGround(cell: WorldCell, door: WorldCell): boolean {
  return cell.role === "floor" && (cell.x !== door.x || cell.z !== door.z);
}

/** The next carried block in fill order that still has one, counted down by one; undefined when none is left. */
function takeCarried(remaining: Map<string, number>): string | undefined {
  const name = [...remaining].find(([, count]) => count > 0)?.[0];
  if (name !== undefined) remaining.set(name, remaining.get(name)! - 1);
  return name;
}

/** The most used block of each part among the cells that took a block other than the palette's (the floor is left out). */
function summaryOf(replaced: readonly { readonly role: BlockRole; readonly name: string }[]): Partial<Record<BlockRole, string>> {
  const counts = new Map<BlockRole, Map<string, number>>();
  for (const { role, name } of replaced) {
    const byName = counts.get(role) ?? new Map<string, number>();
    byName.set(name, (byName.get(name) ?? 0) + 1);
    counts.set(role, byName);
  }
  const summary: Partial<Record<BlockRole, string>> = {};
  for (const [role, byName] of counts) {
    summary[role] = [...byName].sort(([left, leftCount], [right, rightCount]) => rightCount - leftCount || left.localeCompare(right))[0]![0];
  }
  return summary;
}

/**
 * Fills a starter's cells. A standing qualifying block is kept (`world` null: none stands); every other cell above the
 * ground takes the next carried block. The ground keeps a standing qualifying block and takes nothing from the carried
 * counts. `cells` are the planned cells of the starter with the palette's blocks; `excluded` names the station and storage
 * items the fill never uses. `asBuilt`: a home on record as built, whose cell over the door takes a block after every other
 * cell and is never short (one built before 2027-01-01 has air there); a home still being built needs it like any cell.
 */
export function fillStarter(cells: readonly WorldCell[], world: BlockArea | null, carried: ReadonlyMap<string, number>, kindOf: KindOf, excluded: ReadonlySet<string>, last: ReadonlySet<string> = new Set(), asBuilt = false): StarterFill {
  const door = doorCellOf(cells);
  const optional = asBuilt ? cells.find((cell) => isOverDoor(cell, door)) : undefined;
  const ordered = optional === undefined ? cells : [...cells.filter((cell) => cell !== optional), optional];
  const doorLevel = door.y;
  const remaining = new Map(fillOrder(carried, kindOf, excluded, last).map((name): [string, number] => [name, carried.get(name)!]));
  const usable = [...remaining.values()].reduce((sum, count) => sum + count, 0);
  const blocks = new Map<string, string>();
  const replaced: { role: BlockRole; name: string }[] = [];
  let short = 0;
  for (const cell of ordered) {
    if (cell.role === DIG_ROLE || cell.role === "door") continue;
    const key = areaKey(cell.x, cell.y, cell.z);
    const standing = world?.blocks.get(key);
    if (cell.y < doorLevel && !isHoleGround(cell, door)) {
      if (standing !== undefined && keepsGround(standing, kindOf, excluded)) blocks.set(key, standing);
      continue;
    }
    const kept = standing !== undefined && qualifies(standing, kindOf, excluded) ? standing : undefined;
    // A held block stands as it is: it is neither dug nor billed, and no block is short for its cell.
    const held = kept === undefined && standing !== undefined && isHeld(kindOf(standing)) ? standing : undefined;
    if (held !== undefined) {
      blocks.set(key, held);
      continue;
    }
    const name = kept ?? takeCarried(remaining);
    if (name === undefined) {
      if (cell !== optional) short += 1;
      continue;
    }
    blocks.set(key, name);
    // The floor is never a temporary part: a block other than the palette's under it marks nothing.
    if (name !== cell.block && cell.role !== "floor") replaced.push({ role: cell.role as BlockRole, name });
  }
  const overDoorLeftOut = optional !== undefined && !blocks.has(areaKey(optional.x, optional.y, optional.z));
  return { blocks, short, usable, summary: summaryOf(replaced), overDoorLeftOut };
}

/**
 * The floor cells a standing home needs under its walls (spec 2026-12-25-vg1-homes T7): a wall cell at the door's level that
 * is still to place (the fill keeps no block of it) over air or a liquid gets a floor cell under it, of the palette's floor
 * block; `fillStarter` fills it from the carried blocks before the wall. Only the ground of a standing home is read this way:
 * a new site's read is the ground under its door, so none is found there.
 */
export function holeGroundCells(cells: readonly WorldCell[], world: BlockArea, kindOf: KindOf, excluded: ReadonlySet<string>): WorldCell[] {
  const door = doorCellOf(cells);
  const floor = cells.find((cell) => cell.role === "floor");
  if (floor === undefined) return [];
  const planned = new Set(cells.map((cell) => areaKey(cell.x, cell.y, cell.z)));
  return cells.flatMap((wall): WorldCell[] => {
    if (wall.role !== "wall" || wall.y !== door.y) return [];
    const standing = world.blocks.get(areaKey(wall.x, wall.y, wall.z));
    if (standing !== undefined && keepsGround(standing, kindOf, excluded)) return [];
    const below = { x: wall.x, y: wall.y - 1, z: wall.z };
    const name = world.blocks.get(areaKey(below.x, below.y, below.z));
    if (name === undefined || planned.has(areaKey(below.x, below.y, below.z)) || !(isAir({ name }) || isLiquid({ name }))) return [];
    return [{ ...below, block: floor.block, role: "floor" }];
  });
}

/** The block under a new home's door, read as one cell; null when it is not loaded. */
export async function groundUnder(runtime: Pick<BotRuntime, "cellsAt">, door: Position): Promise<string | null> {
  const [cell] = await runtime.cellsAt([{ ...door, y: door.y - 1 }]);
  return cell?.loaded === true ? cell.name : null;
}

/**
 * What a new starter takes where nothing of it stands, as the hint and a refused house's offer count it: the blocks, one
 * more for a `ground` under its door that cannot be kept (null: not read, nothing said of it), and the carried ones it may use.
 */
export function countStarter(cells: readonly WorldCell[], carried: ReadonlyMap<string, number>, ground: string | null, kindOf: KindOf, excluded: ReadonlySet<string>): { readonly blocks: number; readonly usable: number } {
  const fill = fillStarter(cells, null, carried, kindOf, excluded);
  const forGround = ground !== null && !keepsGround(ground, kindOf, excluded) ? 1 : 0;
  return { blocks: fill.blocks.size + fill.short + forGround, usable: fill.usable };
}

/** The blocks a starter takes above the ground, each cell offered a full block of any kind: the number the fill's count gives with every block carried. */
export function starterBlockCount(template: Template): number {
  const anyFull: BlockKind = { tool: null, solid: true, fullCube: true, falls: false, harvest: null, tags: [] };
  const cells = planTemplate(template, chooseSite({ x: 0, y: 0, z: 0 }, null)).cells;
  return fillStarter(cells, null, new Map([["any block", cells.length]]), () => anyFull, new Set()).blocks.size;
}

/** The first-small-home sentence of the `build` line (spec D6): the starter of the family, its blocks counted with every cell given a full block (no world read). */
export function starterUsage(family: string, templates: ReadonlyMap<string, Template>): string {
  const starter = starterFor(family, templates);
  return starter === undefined ? "" : `. {"skill":"build","template":"${starter.id}","own":true} is a small home to start: ${starterBlockCount(starter)} full blocks of any kind, door and sign later`;
}
