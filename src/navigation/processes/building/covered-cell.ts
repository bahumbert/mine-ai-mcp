// A cell no stance can see: the dig's sight test fails from everywhere, so a route to it only spends its search budget.
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { isFullCube } from "../../../world/placement.js";
import { NEIGHBOURS } from "./build-enclosure.js";

/** A side that is not loaded is not known to hold a full block. */
function fullBlockAt(bot: Bot, position: Vec3): boolean {
  const block = bot.blockAt(position);
  return block !== null && isFullCube(block.shapes);
}

/** Whether a full block stands on all six sides of this cell. */
export function coveredOnEverySide(bot: Bot, position: Vec3): boolean {
  return NEIGHBOURS.every((side) => fullBlockAt(bot, position.plus(side)));
}

/** Whether filling `filled` would cover `cell`: `filled` is beside it and is the only side it shows. */
export function coveredOnceFilled(bot: Bot, cell: Vec3, filled: Vec3): boolean {
  const sides = NEIGHBOURS.map((side) => cell.plus(side));
  return sides.some((side) => side.equals(filled)) && sides.every((side) => side.equals(filled) || fullBlockAt(bot, side));
}
