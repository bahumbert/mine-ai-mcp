/**
 * What `navigate` does with `open_floor` (plan 2026-12-11-l5-death-trips-a2 Task 1): a walk with no height named but a
 * `near_y` ends on the open floor of its column, never on a cave floor under it. A cave is what the cave rule
 * (`world/cave.ts`, owner 2026-11-08) says, the one the collection draw and `view_status` already use. Overworld only: the
 * Nether's bedrock roof is the column's surface there, so every real floor would read as a cave.
 */
import type { Bot } from "mineflayer";
import type { Goal } from "../../navigation/index.js";
import { caveReader, type CaveReader } from "../../world/cave.js";
import { anyRegionAt } from "../../world/protected-regions.js";
import { landNear, SHORE_SEARCH_RADIUS, solidGroundFloor, type AmbiguousSurface, type ShoreFloor } from "./target-ground.js";

type Cell = { readonly x: number; readonly y: number; readonly z: number };

/** The floor nearest `nearY`. */
function nearestTo(floors: readonly number[], nearY: number): number {
  return [...floors].sort((a, b) => Math.abs(a - nearY) - Math.abs(b - nearY))[0]!;
}

/**
 * True for a cell the cave rule calls a cave, outside every protected region (a house floor under its roof is no cave
 * to walk away from: owner via master 2026-12-12). An unknown answer (the reader's budget gone) is no cave.
 */
function isCaveCell(bot: Bot, reader: CaveReader, cell: Cell): boolean {
  if (reader.inCave(cell) !== true) return false;
  return anyRegionAt(bot, cell) === null;
}

/** The floors of an ambiguous column that are no cave. */
function openFloorsOf(bot: Bot, reader: CaveReader, column: { x: number; z: number }, floors: readonly number[]): number[] {
  return floors.filter((y) => !isCaveCell(bot, reader, { x: column.x, y, z: column.z }));
}

/** Where a walk to an ambiguous column ends: the floor nearest `nearY`, with `openFloor` after the cave floors are set aside. */
export function floorDestination(
  bot: Bot,
  target: { x: number; z: number; nearY: number; openFloor: boolean },
  surface: AmbiguousSurface,
): Cell {
  return target.openFloor
    ? openFloorDestination(bot, target, surface)
    : { x: target.x, y: nearestTo(surface.floors, target.nearY), z: target.z };
}

/**
 * Where a walk to this ambiguous column ends. The open floors nearest `nearY` first; a column with none and sea over it
 * goes to the nearest land that has one (the shore search, read past an ambiguous column); otherwise, and in any
 * dimension but the overworld, the floor nearest `nearY` as without the field. `reader` is the cave reader (one per
 * call by default: a scan's reads are budgeted).
 */
export function openFloorDestination(
  bot: Bot,
  target: { x: number; z: number; nearY: number },
  surface: AmbiguousSurface,
  reader: CaveReader = caveReader(bot),
): Cell {
  const here = (y: number) => ({ x: target.x, y, z: target.z });
  if (bot.game.dimension !== "overworld") return here(nearestTo(surface.floors, target.nearY));
  const open = openFloorsOf(bot, reader, target, surface.floors);
  if (open.length > 0) return here(nearestTo(open, target.nearY));
  if (!surface.topSolid) {
    const land = landNear(bot, target, landWithOpenFloor(bot, reader, target.nearY), SHORE_SEARCH_RADIUS);
    if (land !== null) return land;
  }
  return here(nearestTo(surface.floors, target.nearY));
}

/** A shore column's floor: solid ground as the plain shore search takes it, or the open floor nearest `nearY` of an ambiguous one with a solid top. */
function landWithOpenFloor(bot: Bot, reader: CaveReader, nearY: number): ShoreFloor {
  const ground = solidGroundFloor(bot);
  return (column, x, z) => {
    if (column.kind === "surface") return ground(column, x, z);
    if (!column.topSolid) return null;
    // A budget of its own for each candidate column: one for the whole ring search would run dry after a few columns, and an unknown answer reads as "no cave".
    reader.beginScan();
    const open = openFloorsOf(bot, reader, { x, z }, column.floors);
    return open.length > 0 ? nearestTo(open, nearY) : null;
  };
}

/**
 * The goal with arrival narrowed: a cell the cave reader calls a cave is no arrival (the range is a 3D distance, so a
 * cave floor 6 to 12 blocks under the destination would count), the destination cell itself excepted.
 */
export function arrivalOutsideCaves(bot: Bot, request: { y: number | null; openFloor: boolean }, destination: Cell, goal: ReturnType<Goal["resolve"]>): typeof goal {
  // Only a walk that asked for the open floor of a column (no height named), in the overworld.
  if (!request.openFloor || request.y !== null || goal.kind !== "active" || bot.game.dimension !== "overworld") return goal;
  const reader = caveReader(bot);
  const outsideCaves = (cell: Cell) => {
    if (cell.x === destination.x && cell.y === destination.y && cell.z === destination.z) return true;
    reader.beginScan();
    return !isCaveCell(bot, reader, cell);
  };
  // `endpoints` listed every cell the plain range accepts; with the cave test the set is not enumerated.
  const { endpoints: _enumerated, ...rest } = goal;
  return { ...rest, isSatisfied: (node, world) => goal.isSatisfied(node, world) && outsideCaves(node.feet) };
}
