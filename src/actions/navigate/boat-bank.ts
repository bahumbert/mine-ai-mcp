/**
 * The water surface and the bank a boat ride lands on (moved out of boat-crossing.ts unchanged, plan 2026-12-21-boat-ride-moved-off
 * Task 2): where the surface is, where along a shore a swimmer can climb out, and the step cut into a bank that is too high.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { MineflayerBlock } from "../../navigation/index.js";
import { holdsWater } from "../../navigation/world/deep-water.js";
import { guardedBreak } from "../../world/chest-owner.js";
import { regionChangeRefusal } from "../../world/protected-regions.js";

/** How far ahead the ride looks for the far shore, so it stops a block of water short of it. */
export const SHORE_LOOKAHEAD = 2;
/** How far along the far shore, each way, a bank low enough to climb out on is looked for (live 2026-10-04: a
 * stone cliff ran 16 blocks each way; a step cut in it was no way up). */
const LANDING_SEARCH = 48;

export const blockHoldsWater = (block: { readonly name: string; getProperties?(): Record<string, unknown> }): boolean => holdsWater(block.name, block.getProperties?.() ?? {});

/** How far below the bot a column's top is looked for: a sea seen from a hill (live 2026-10-04: 19 blocks down). */
const SURFACE_DEPTH = 48;

/**
 * The water surface in this column, the first thing under `around` (water with air above), or null when the column's
 * top is dry ground or it is unloaded.
 */
export function waterSurface(bot: Bot, x: number, z: number, around: number): number | null {
  for (let y = around + 4; y >= around - SURFACE_DEPTH; y -= 1) {
    const block = bot.blockAt(new Vec3(x, y, z));
    if (block === null) return null;
    if (blockHoldsWater(block)) return bot.blockAt(new Vec3(x, y + 1, z))?.name === "air" ? y : null;
    if (block.boundingBox === "block") return null;
  }
  return null;
}

/**
 * Where along the shore ahead a swimmer can climb out: the sideways offset from `from` (+ to the heading's left, - to
 * its right, the nearest first) whose first dry column ahead has its walkable top at most one block above the water,
 * with water all the way along to it; null when there is none within {@link LANDING_SEARCH} blocks.
 */
export function lowBankAlong(bot: Bot, from: { readonly x: number; readonly z: number }, heading: { readonly x: number; readonly z: number }, surface: number): number | null {
  const side = { x: -heading.z, z: heading.x };
  const open = { left: true, right: true };
  for (let distance = 0; distance <= LANDING_SEARCH; distance += 1) {
    for (const offset of distance === 0 ? [0] : [distance, -distance]) {
      const way = offset >= 0 ? "left" : "right";
      if (!open[way]) continue;
      const column = { x: from.x + side.x * offset, z: from.z + side.z * offset };
      if (waterSurface(bot, Math.floor(column.x), Math.floor(column.z), surface) === null) {
        closeWay(open, way, offset);
        continue;
      }
      if (firstDryColumnClimbable(bot, column, heading, surface)) return offset;
    }
  }
  return null;
}

/** No water in the column at `offset`: that side is shut, and at offset 0 (straight ahead) both are. */
function closeWay(open: { left: boolean; right: boolean }, way: "left" | "right", offset: number): void {
  open[way] = false;
  if (offset === 0) open.right = false;
}

/** Whether the first dry column ahead of `column` (looked for {@link SHORE_LOOKAHEAD} + 4 blocks on, over water) can be climbed out on. */
function firstDryColumnClimbable(bot: Bot, column: { readonly x: number; readonly z: number }, heading: { readonly x: number; readonly z: number }, surface: number): boolean {
  for (let ahead = 1; ahead <= SHORE_LOOKAHEAD + 4; ahead += 1) {
    const x = Math.floor(column.x + heading.x * ahead);
    const z = Math.floor(column.z + heading.z * ahead);
    if (waterSurface(bot, x, z, surface) !== null) continue;
    return climbable(bot, x, z, surface);
  }
  return false;
}

/** A dry column a swimmer at this water surface steps onto: its top at the water's level or one above, room over it. */
function climbable(bot: Bot, x: number, z: number, surface: number): boolean {
  const passable = (block: MineflayerBlock | null) => block !== null && block.boundingBox === "empty" && !holdsWater(block.name, block.getProperties?.() ?? {});
  for (const top of [surface, surface + 1]) {
    const ground = bot.blockAt(new Vec3(x, top, z));
    if (ground?.boundingBox === "block" && passable(bot.blockAt(new Vec3(x, top + 1, z))) && passable(bot.blockAt(new Vec3(x, top + 2, z)))) return true;
  }
  return false;
}

/**
 * Judges the two blocks of a bank column above the water's surface before any dig: the first refusal says why, and the
 * blocks to dig come back only when the column is clear, so a refusal of the upper one leaves the lower one standing.
 * Another owner's chest, door or sign support (ADR-012, the guarded break) is not dug by a boat's bank step either.
 */
function judgeBankColumn(bot: Bot, x: number, z: number, surface: number): { readonly blocks: MineflayerBlock[]; readonly refusal: string } {
  const blocks: MineflayerBlock[] = [];
  for (const y of [surface + 2, surface + 3]) {
    const block = bot.blockAt(new Vec3(x, y, z));
    if (block === null || block.boundingBox === "empty") continue;
    if (!bot.canDigBlock(block)) return { blocks, refusal: `the bank ahead (${block.name}) cannot be dug from the boat` };
    const refusal = regionChangeRefusal(bot, block.position, "dig");
    if (refusal !== null) return { blocks, refusal: `the bank ahead (${block.name}) cannot be cut: ${refusal}` };
    const guard = guardedBreak(bot, block.position);
    if (guard !== null) return { blocks, refusal: `the bank ahead (${block.name}) cannot be cut: (${block.position.x}, ${block.position.y}, ${block.position.z}) ${guard}; cross somewhere else` };
    blocks.push(block);
  }
  return { blocks, refusal: "" };
}

/**
 * Makes the bank ahead climbable from the water: the blocks of its first dry column above one over the water dug out,
 * so its top is a step up. A ledge over the water (nothing under it at the water's level, live 2026-10-04: grass over a
 * gap) is dug open and the column behind it is the bank. "" when done or nothing was needed, else why not.
 */
export async function cutStep(bot: Bot, from: { readonly x: number; readonly z: number }, heading: { readonly x: number; readonly z: number }, surface: number): Promise<string> {
  const dig = async (x: number, z: number): Promise<string> => {
    const column = judgeBankColumn(bot, x, z, surface);
    if (column.refusal !== "") return column.refusal;
    for (const block of column.blocks) {
      try {
        await bot.dig(block, true);
      } catch (error) {
        return `the bank ahead could not be dug: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    return "";
  };
  for (let ahead = 1; ahead <= SHORE_LOOKAHEAD + 4; ahead += 1) {
    const x = Math.floor(from.x + heading.x * ahead);
    const z = Math.floor(from.z + heading.z * ahead);
    if (waterSurface(bot, x, z, surface) !== null) continue;
    if (climbable(bot, x, z, surface)) return "";
    const ledge = bot.blockAt(new Vec3(x, surface + 1, z))?.boundingBox !== "block";
    const failed = await dig(x, z);
    if (failed !== "") return failed;
    if (ledge) continue;
    return climbable(bot, x, z, surface) ? "" : "the bank ahead is still too high after a step was cut";
  }
  return "no bank to climb out on within reach ahead";
}
