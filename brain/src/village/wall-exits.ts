// What makes a column of the wall line a way out of the village (spec D3): the one rule of a new gate's place and of a
// standing gate's worth, judged by the land's shape and by the cells right before and behind the gate.
import { areaKey, type BlockArea } from "../runtime-client.ts";
import { LAVA } from "../farming/site.ts";
import { type Column, columnKey, FOUR, type Shape, step } from "./wall-line.ts";

/** A block the bot walks through or opens by hand: no collision, a fence gate, a wooden door. Lava and unread cells are not. */
function letsThrough(read: BlockArea, column: Column, y: number): boolean {
  const name = read.blocks.get(areaKey(column.x, y, column.z));
  const kind = name === undefined ? undefined : read.kinds[name];
  if (name === LAVA || kind === undefined || kind.known === false) return false;
  return !kind.solid || kind.tags?.some((tag) => tag === "fence_gates" || tag === "wooden_doors") === true;
}

/** Whether a gate at row `y` opens onto a column: level or down with both cells free, or one full block up with room above. */
function canStepOnto(read: BlockArea, column: Column, y: number): boolean {
  const free = (row: number) => letsThrough(read, column, row);
  if (free(y) && free(y + 1)) return true;
  return read.kinds[read.blocks.get(areaKey(column.x, y, column.z)) ?? ""]?.fullCube === true && free(y + 1) && free(y + 2);
}

/** The keys of the 4-neighbours nobody can walk to from a gate at row `y` of the column: a trunk, a fence, a wall there. */
export function shutSides(read: BlockArea, column: Column, y: number): Set<string> {
  return new Set(FOUR.map((delta) => step(column, delta)).filter((next) => !canStepOnto(read, next, y)).map(columnKey));
}

/**
 * Whether a gate at a column leads out of the village, the one rule of an exit (a new gate's place, a standing gate's
 * worth): the column is on the line, with an interior 4-neighbour (land, not line, not a barrier: the gate's inward
 * cell) and an outside one, both walkable from the gate (`shut`, {@link shutSides}: the others). A plot corner, the
 * concave corner of an L and a column whose every other neighbour is wall have no such pair.
 */
export function isExit(column: Column, shape: Shape, lineKeys: ReadonlySet<string>, blocked: ReadonlySet<string>, shut: ReadonlySet<string> = new Set()): boolean {
  const neighbours = FOUR.map((delta) => columnKey(step(column, delta))).filter((key) => !shut.has(key));
  const interior = neighbours.some((key) => shape.landKeys.has(key) && !lineKeys.has(key) && !blocked.has(key));
  return lineKeys.has(columnKey(column)) && interior && neighbours.some((key) => shape.outside.has(key));
}
