/** The buried-head response: the eye cell a full block covers, why it may not be dug, and the dig-out that frees the head. */
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import { longestBreakDurationMs } from "../../navigation/index.js";
import { selectHarvestTool } from "../../navigation/mineflayer/movement-policy.js";
import { raceSignal } from "../../utils/race-signal.js";
import { qualifiedEyeHeight } from "../../world/eyes-in-water.js";
import { foreignRegionAt } from "../../world/protected-regions.js";
import { STALE_AGE_TICKS, ticksOnTime, waitForServerTicks } from "../../world/world-age.js";

/**
 * Half the width of the eye box on x and z (the player's box is 0.6 wide; the eyes count inside 0.24 of the centre).
 * The figure of spec `2026-12-24-r64-body.md` D1 (vanilla's `isInWall` box, **unverified**: not measured here).
 */
const EYE_HALF_WIDTH = 0.24;

/**
 * Server ticks with no suffocating cell and no falling block over the head before the head counts as free: twice the
 * landing interval of a gravel column into the head cell, 8 server ticks at 10 and 20 tps (plan 2026-12-24-r64-body T2,
 * commit cd5efc6f5: game time at each landing of an 8-block column, 20 tps [1089,1099,1107,1115,1123], 10 tps
 * [74,84,92,100,108]; the first gap is the fall from the fill).
 */
export const UNBURY_FREE_TICKS = 16;

/** A falling block this many blocks above the head cell (its column's height) still counts as over the head. */
const FALLING_OVER_HEAD_BLOCKS = 4;

/** Dig attempts the server refuses in a row before the head cannot be dug out by this body. */
const REJECTIONS_STUCK = 3;

export type UnburyOutcome = { readonly dug: number; readonly cell: Vec3 | null } & (
  | { readonly kind: "freed" | "bot_died" }
  /** `why`: the sentence the model reads about a head that was not confirmed free. */
  | { readonly kind: "stuck"; readonly why: string }
);

/** A full cube the eye box reaches at the eyes: the cell where the body's breathing is blocked. Null while the eye height is not true. */
export function suffocatingCell(bot: Bot): Vec3 | null {
  if (bot.isSleeping) return null;
  const eyeCell = headCell(bot);
  if (eyeCell === null) return null;
  const feet = bot.entity.position;
  const candidates = [eyeCell];
  for (const x of spanCells(feet.x)) for (const z of spanCells(feet.z)) if (x !== eyeCell.x || z !== eyeCell.z) candidates.push(new Vec3(x, eyeCell.y, z));
  return candidates.find((cell) => isFullCube(bot.blockAt(cell))) ?? null;
}

/** The cell holding the eye point, or null while the eye height is not true (sleeping, seated, any other pose). */
function headCell(bot: Bot): Vec3 | null {
  const height = qualifiedEyeHeight(bot);
  if (height === null) return null;
  const feet = bot.entity.position;
  return new Vec3(Math.floor(feet.x), Math.floor(feet.y + height), Math.floor(feet.z));
}

/** The cells the eye box spans on one axis: the centre's cell, and the neighbour the box's edge reaches. */
function spanCells(coordinate: number): number[] {
  const low = Math.floor(coordinate - EYE_HALF_WIDTH);
  const high = Math.floor(coordinate + EYE_HALF_WIDTH);
  return low === high ? [low] : [low, high];
}

/** A block whose shape fills its cell and is not seen through: a slab, stairs or a chest is not one, glass and leaves neither. */
function isFullCube(block: Block | null): boolean {
  if (block === null || block.transparent || block.shapes.length !== 1) return false;
  const [minX, minY, minZ, maxX, maxY, maxZ] = block.shapes[0]!;
  return minX === 0 && minY === 0 && minZ === 0 && maxX === 1 && maxY === 1 && maxZ === 1;
}

/**
 * Why this body may not dig the cell now (another owner's protected region, or no finite dig time with the carried tool),
 * or null when it may. The reason is the reflex's stand-down premise, so the model reads why the head stays covered.
 */
export function unburyRefusal(bot: Bot, cell: Vec3): string | null {
  if (foreignRegionAt(bot, cell) !== null) return "the block is in another owner's protected region";
  const block = bot.blockAt(cell);
  if (!block) return "the block is not loaded";
  return carriedDigMs(bot, cell, block) === null ? "no tool carried digs it" : null;
}

/** The longest the dig of the cell takes with the carried tool it would use; null when no carried tool digs it. */
function carriedDigMs(bot: Bot, cell: Vec3, block: Block): number | null {
  const digMs = longestBreakDurationMs(bot, cell, selectHarvestTool(bot, block)?.type ?? null);
  return digMs !== null && Number.isFinite(digMs) ? digMs : null;
}

/** The ticks the carried tool needs to dig the cell (the no-progress window of the claim is at least this plus 40). */
export function unburyDigTicks(bot: Bot, cell: Vec3): number {
  const block = bot.blockAt(cell);
  const digMs = block ? carriedDigMs(bot, cell, block) : null;
  return digMs === null ? 0 : ticksOnTime(digMs);
}

/** A falling block of the column over the head cell: the next block still on its way into the head. */
function fallingOverHead(bot: Bot): boolean {
  const eyeCell = headCell(bot);
  if (eyeCell === null) return false;
  return Object.values(bot.entities).some(
    (entity) =>
      entity.name === "falling_block" &&
      Math.floor(entity.position.x) === eyeCell.x &&
      Math.floor(entity.position.z) === eyeCell.z &&
      entity.position.y >= eyeCell.y &&
      entity.position.y < eyeCell.y + FALLING_OVER_HEAD_BLOCKS,
  );
}

/**
 * One dig of a cell with the carried tool; `gone`: no full cube is left to dig. The stop signal ends the dig at once and
 * leaves no control set.
 */
async function digOut(bot: Bot, cell: Vec3, signal: AbortSignal): Promise<"dug" | "rejected" | "gone"> {
  const chosen = bot.blockAt(cell);
  if (!chosen) return "rejected";
  const tool = selectHarvestTool(bot, chosen);
  let digging = false;
  const stopDigging = () => {
    if (digging) bot.stopDigging();
  };
  signal.addEventListener("abort", stopDigging, { once: true });
  try {
    if (tool && bot.heldItem?.name !== tool.name) await raceSignal(bot.equip(tool, "hand"), signal);
    signal.throwIfAborted();
    // Read again after the equip, and set the look at once (`true`): a falling column changes the cell in between, and a
    // finish that arrives while the cell is air is never answered (contract check `dig-started-on-air`): the block that
    // landed there afterwards stayed in the head for 80 ticks.
    const block = bot.blockAt(cell);
    if (block === null || !isFullCube(block)) return "gone";
    digging = true;
    await bot.dig(block, true);
    return "dug";
  } catch {
    signal.throwIfAborted();
    return "rejected";
  } finally {
    digging = false;
    signal.removeEventListener("abort", stopDigging);
  }
}

/**
 * Digs the head out: each suffocating cell is dug with the carried tool, again while the column keeps falling in. A
 * rejected dig waits one server tick and is tried again; the third rejection in a row is `stuck`. The head counts as free
 * after `UNBURY_FREE_TICKS` server ticks with no suffocating cell and no falling block over it, never on wall time.
 * The wait adds `STALE_AGE_TICKS`: the age it starts from comes in 20-tick packets and may be that old.
 */
export async function unbury(bot: Bot, signal: AbortSignal): Promise<UnburyOutcome> {
  let dug = 0;
  let rejections = 0;
  for (;;) {
    signal.throwIfAborted();
    if (bot.health <= 0) return { kind: "bot_died", dug, cell: null };
    const cell = suffocatingCell(bot);
    if (cell !== null) {
      const refusal = unburyRefusal(bot, cell);
      if (refusal !== null) return { kind: "stuck", dug, cell, why: `The head stays covered: ${refusal}` };
      const result = await digOut(bot, cell, signal);
      if (result === "gone") continue;
      if (result === "dug") {
        dug += 1;
        rejections = 0;
        continue;
      }
      rejections += 1;
      if (rejections >= REJECTIONS_STUCK) return { kind: "stuck", dug, cell, why: "The head stays covered: the dig did not finish three times in a row" };
      await waitForServerTicks(bot, 1, { signal });
      continue;
    }
    if (fallingOverHead(bot)) {
      // Woken by the landing or the next suffocating cell, not only by the next world age (a 20-tick packet at 10 tps).
      await waitForServerTicks(bot, 1, { signal, until: () => suffocatingCell(bot) !== null || !fallingOverHead(bot) });
      continue;
    }
    const wait = await waitForServerTicks(bot, UNBURY_FREE_TICKS + STALE_AGE_TICKS, {
      signal,
      until: () => bot.health <= 0 || suffocatingCell(bot) !== null || fallingOverHead(bot),
    });
    if (bot.health <= 0) return { kind: "bot_died", dug, cell: null };
    if (wait === "stalled") return { kind: "stuck", dug, cell: null, why: "The head was dug out, but the server's clock stopped before it could be confirmed free" };
    if (suffocatingCell(bot) === null && !fallingOverHead(bot)) return { kind: "freed", dug, cell: null };
  }
}
