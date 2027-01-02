// The shaft of a hide (D2): the cells it digs down from the feet, and the cells of its pit's sides it must fill. Read
// with no change to the world, so the estimate (`shelter-estimate.ts`) and the construction (`shelter-construction.ts`)
// share one answer. It imports nothing from the construction: the depth is the caller's.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isDry, liveBlockReader } from "../../navigation/index.js";
import { fullProtectionBlock } from "../positioning/combat/build-protection.js";
import { diggable, shaftCellRefusal, SIDES, solid } from "./shelter-cells.js";

export type MinecraftBlock = NonNullable<ReturnType<Bot["blockAt"]>>;

/**
 * The cells the shaft digs, at most `depth`: each needs a diggable cell under the body and a solid one under that
 * (`digShelterShaftCell`), and no water or lava beside it (`besideLiquid`). A cell another owner's (`shaftCellRefusal`) fails
 * the whole hide (`othersShaftCellFailure`): `foreign` is its refusal, and the cells above it are kept for the reason.
 */
export interface ShaftCells {
  readonly cells: MinecraftBlock[];
  readonly foreign: string | null;
}

const UP = new Vec3(0, 1, 0);

/** The shaft from `feet` down, through the cells `depth` allows; see `ShaftCells`. */
export function shaftCells(bot: Bot, feet: Vec3, depth: number): ShaftCells {
  const cells: MinecraftBlock[] = [];
  for (let step = 1; step <= depth; step += 1) {
    const below = bot.blockAt(feet.offset(0, -step, 0));
    const under = bot.blockAt(feet.offset(0, -step - 1, 0));
    if (!diggable(below) || !solid(under) || besideLiquid(bot, below.position)) break;
    const refusal = shaftCellRefusal(bot, below);
    if (refusal !== null) return { cells, foreign: refusal };
    cells.push(below);
  }
  return { cells, foreign: null };
}

/** Why the hide may not fill this pit side cell, another owner's (`shaftCellRefusal`), or null. */
export function pitSideRefusal(bot: Bot, cell: Vec3): string | null {
  return shaftCellRefusal(bot, { name: bot.blockAt(cell)?.name ?? "not loaded", position: cell }, "pit side cell");
}

/**
 * Whether water or lava, or a cell not loaded, is on one of the four sides of `cell`: the hide does not dig such a cell,
 * and the shaft stops above it.
 */
export function besideLiquid(bot: Bot, cell: Vec3): boolean {
  const read = liveBlockReader(bot);
  return SIDES.some((side) => !isDry(read(cell.x + side.x, cell.y + side.y, cell.z + side.z)));
}

/**
 * The cells of the pit's sides the hide must fill: per side, the lower cell (`bottom + side`) and the upper one above it,
 * each only when it is not a full block, in placing order. The first placed is the one with a face to place against: the
 * lower cell when it has one, else the upper, else the cell under the lower one (the extension), when neither has one.
 * A face is a solid block beside, below or above the cell, the bot's own column (`bottom`'s x and z) excluded.
 */
export function shaftFill(bot: Bot, bottom: Vec3, sides: readonly Vec3[] = SIDES): Vec3[] {
  const cells: Vec3[] = [];
  for (const side of sides) {
    const lower = bottom.plus(side);
    const upper = lower.plus(UP);
    const extension = lower.minus(UP);
    let order: Vec3[];
    if (hasFace(bot, lower, bottom)) order = [lower, upper];
    else if (hasFace(bot, upper, bottom)) order = [upper, lower];
    else order = [extension, lower, upper];
    for (const cell of order) if (!fullProtectionBlock(bot.blockAt(cell))) cells.push(cell);
  }
  return cells;
}

/** A solid block beside, below or above `cell`, not in the bot's own column. */
function hasFace(bot: Bot, cell: Vec3, column: Vec3): boolean {
  const around = [cell.offset(0, 1, 0), cell.offset(0, -1, 0), ...SIDES.map((side) => cell.plus(side))];
  return around.some((at) => !(at.x === column.x && at.z === column.z) && solid(bot.blockAt(at)));
}
