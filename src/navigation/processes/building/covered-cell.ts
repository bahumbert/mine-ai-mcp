// A cell no stance can see: the dig's sight test fails from everywhere, so a route to it only spends its search budget.
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { isFullCube } from "../../../world/placement.js";

/** The six cells that share a face with a cell. */
const SIDES: readonly (readonly [number, number, number])[] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

/** A side that is not loaded is not known to hold a full block. */
function fullBlockAt(bot: Bot, position: Vec3): boolean {
  const block = bot.blockAt(position);
  return block !== null && isFullCube(block.shapes);
}

/** Whether a full block stands on all six sides of this cell. */
export function coveredOnEverySide(bot: Bot, position: Vec3): boolean {
  return SIDES.every(([x, y, z]) => fullBlockAt(bot, position.offset(x, y, z)));
}

/** Whether filling `filled` would cover `cell`: `filled` is beside it and is the only side it shows. */
export function coveredOnceFilled(bot: Bot, cell: Vec3, filled: Vec3): boolean {
  const sides = SIDES.map(([x, y, z]) => cell.offset(x, y, z));
  return sides.some((side) => side.equals(filled)) && sides.every((side) => side.equals(filled) || fullBlockAt(bot, side));
}
