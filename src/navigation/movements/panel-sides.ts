/**
 * The side an open door's panel stands along, the movements that panel bars, and the panel tops that are no floor (plan
 * 2026-12-24-door-first-a2, Tasks 10 and 11).
 *
 * An open door's panel is a thin box on one side of its cell (`block-geometry.ts` `isOpenablePanel`). A body cannot
 * cross the side the panel stands on: it would walk into the panel. These helpers read the box and the traits only,
 * never a block name, so a door and a fence gate, both `openable`, are judged by the same geometry. A trapdoor and an
 * iron door are not `openable` (`mineflayer/world.ts`), so no side rule sees them; `isPanelTop` (`block-geometry.ts`) does.
 */
import type { MovementGenerationContext } from "./catalogue.js";
import { isHeadPassable, isOpenablePanel, isPassable } from "../world/block-geometry.js";
import type { BlockObservation, BlockPosition, CollisionBox } from "../world/world.js";

/** The cells a panel rule reads: the expansion's view of the world. */
export interface PanelRead {
  look(x: number, y: number, z: number): BlockObservation;
}

/** Whether the collision box lies along the side (dx, dz) of its cell, touching that face and spanning the cell across it. */
function boxOnSide(box: CollisionBox, dx: number, dz: number): boolean {
  if (dx === -1) return box.minX === 0 && box.maxX < 0.5 && box.minZ === 0 && box.maxZ === 1;
  if (dx === 1) return box.maxX === 1 && box.minX > 0.5 && box.minZ === 0 && box.maxZ === 1;
  if (dz === -1) return box.minZ === 0 && box.maxZ < 0.5 && box.minX === 0 && box.maxX === 1;
  if (dz === 1) return box.maxZ === 1 && box.minZ > 0.5 && box.minX === 0 && box.maxX === 1;
  return false;
}

/** Whether an open door's panel lies along the side (dx, dz) of this cell. A closed door's box is not a panel. */
export function panelOnSide(block: BlockObservation, dx: number, dz: number): boolean {
  if (block.kind !== "loaded" || !isOpenablePanel(block) || !block.traits.open) return false;
  return block.collisionShapes.some((box) => boxOnSide(box, dx, dz));
}

/** Whether an open panel stands on any side of this cell: `panelOnSide` for each of the four sides, one pass over the boxes. */
function panelBeside(block: BlockObservation): boolean {
  if (block.kind !== "loaded" || !isOpenablePanel(block) || !block.traits.open) return false;
  return block.collisionShapes.some(
    (box) => boxOnSide(box, -1, 0) || boxOnSide(box, 1, 0) || boxOnSide(box, 0, -1) || boxOnSide(box, 0, 1),
  );
}

/**
 * Whether any cell the panel rule can read from `feet` holds an open panel, on any side.
 *
 * `panelBars` and `takeoffBars` read only the 3 x 3 columns around the feet, rows `feet.y - 1` to `feet.y + 2`, so when
 * this is false each of their answers is false and the caller need not ask them. The answer is the same whatever order the
 * cells are read in: a cell reads the same block whenever it is asked for, and the rule reads the same cells through the
 * same `look`. Asked once per expansion.
 */
export function panelsNear(read: PanelRead, feet: BlockPosition): boolean {
  for (let x = feet.x - 1; x <= feet.x + 1; x += 1)
    for (let z = feet.z - 1; z <= feet.z + 1; z += 1)
      if (columnHasPanel(read, x, z, feet.y - 1, feet.y + 2)) return true;
  return false;
}

/** Whether an open panel sits in the column at `x`, `z` between the rows `bottom` and `top`, both included. */
function columnHasPanel(read: PanelRead, x: number, z: number, bottom: number, top: number): boolean {
  for (let y = bottom; y <= top; y += 1) if (panelBeside(read.look(x, y, z))) return true;
  return false;
}

/** Whether any cell of the column at (x, z), rows from `low` to `high`, has a panel on one of the sides. */
function anyPanel(read: PanelRead, x: number, z: number, low: number, high: number, sides: ReadonlyArray<readonly [number, number]>): boolean {
  for (let y = low; y <= high; y += 1)
    for (const [dx, dz] of sides) if (panelOnSide(read.look(x, y, z), dx, dz)) return true;
  return false;
}

/**
 * Whether a panel bars the move from `from` toward (dx, dz), landing `rise` blocks up (-1, 0 or 1).
 *
 * Cardinal: the source column's rows `from.y` and `from.y + 1` on its side (dx, dz), and the destination column's rows
 * on its side (-dx, -dz). Diagonal: the same for the two sides each cell shares with the diagonal's path, the source's
 * and destination's own and the two corners' (`diagonalClear` already needs those corners open).
 */
export function panelBars(read: PanelRead, from: BlockPosition, dx: number, dz: number, rise: -1 | 0 | 1): boolean {
  const low = from.y + Math.min(rise, 0);
  const high = from.y + Math.max(rise, 0) + 1;
  if (dx !== 0 && dz !== 0) {
    const top = from.y + 1 + Math.max(rise, 0);
    return (
      anyPanel(read, from.x, from.z, from.y, from.y + 1, [[dx, 0], [0, dz]]) ||
      anyPanel(read, from.x + dx, from.z + dz, low, high, [[-dx, 0], [0, -dz]]) ||
      anyPanel(read, from.x + dx, from.z, from.y, top, [[-dx, 0], [0, dz]]) ||
      anyPanel(read, from.x, from.z + dz, from.y, top, [[dx, 0], [0, -dz]])
    );
  }
  return (
    anyPanel(read, from.x, from.z, from.y, from.y + 1, [[dx, dz]]) ||
    anyPanel(read, from.x + dx, from.z + dz, low, high, [[-dx, -dz]])
  );
}

/** Whether a panel stands on the side (dx, dz) of the source column, rows `from.y` to `from.y + 2`: a gap jump's takeoff. */
export function takeoffBars(read: PanelRead, from: BlockPosition, dx: number, dz: number): boolean {
  return anyPanel(read, from.x, from.z, from.y, from.y + 2, [[dx, dz]]);
}

/** Both corners of a diagonal must be open at feet and head, or the box catches on one of them. */
export function diagonalClear(context: MovementGenerationContext, dx: number, dz: number): boolean {
  const from = context.state.node.feet;
  for (const [x, z] of [
    [from.x + dx, from.z],
    [from.x, from.z + dz],
  ] as const) {
    if (!isPassable(context.cells.look(x, from.y, z))) return false;
    if (!isHeadPassable(context.cells.look(x, from.y + 1, z))) return false;
    if (context.cells.stepPenalty(x, from.y, z, context.policy) === null) return false;
  }
  return true;
}
