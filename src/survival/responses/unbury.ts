/**
 * The buried-head response: the eye cell a full block covers, how the head gets free (that block dug, or a side way out
 * when the dig would let lava in or another owner guards the block), and the digging and stepping that do it.
 */
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import { centerBodyOnCell, liveBlockReader, longestBreakDurationMs } from "../../navigation/index.js";
import { selectHarvestTool } from "../../navigation/mineflayer/movement-policy.js";
import { releasesLava } from "../../navigation/movements/excavation.js";
import { hasUnstableFallingSupport } from "../../navigation/world/block-geometry.js";
import { raceSignal } from "../../utils/race-signal.js";
import { guardedBreak } from "../../world/chest-owner.js";
import { qualifiedEyeHeight } from "../../world/eyes-in-water.js";
import { foreignRegionAt } from "../../world/protected-regions.js";
import { STALE_AGE_TICKS, ticksOnTime, waitForServerTicks } from "../../world/world-age.js";
import { floorHoldsCentre, SIDES, solid } from "./shelter-cells.js";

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

/** Dig attempts the server refuses, or steps aside that end short, in a row before this body cannot free its head. */
const REJECTIONS_STUCK = 3;

/**
 * Server ticks of suffocation per health point left: one point a hit, a hit each 10 ticks (vanilla's hurt cooldown; run
 * set 64, r64c 37.7: 23 hits, dead in 11 s).
 */
const SUFFOCATION_TICKS_PER_HEALTH = 10;

/** Ticks a step to the next column may take: the bound of navigation's `centerOnCell`. */
const SIDE_STEP_TICKS = 20;

/** The bot's own column, tried as a way out before the four sides: an eye box reaching a neighbour's block leaves it. */
const OWN_COLUMN = new Vec3(0, 0, 0);

/** Why the covering block stays when digging it would pour lava onto the bot. */
const LAVA_BEHIND = "digging it would let lava in";

/**
 * How a covered head gets free: the covering block dug; when that block stays (`because`: lava behind it, or another
 * owner guards it), the head and feet cell of one column dug (`digs`, in that order) and stepped into; or neither, and why.
 */
export type UnburyPlan =
  | { readonly kind: "dig" }
  | { readonly kind: "aside"; readonly feet: Vec3; readonly digs: readonly Vec3[]; readonly because: string }
  | { readonly kind: "none"; readonly why: string };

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
 * The plan for the covering block at `cell`. A `none` reason is the reflex's stand-down premise, so the model reads why
 * the head stays covered.
 */
export function unburyPlan(bot: Bot, cell: Vec3): UnburyPlan {
  // A protected region's block stands the reflex down; a block another owner guards stays, and the head may still leave it.
  if (foreignRegionAt(bot, cell) !== null) return { kind: "none", why: "the block is in another owner's protected region" };
  const guarded = guardedBreak(bot, cell);
  if (guarded !== null) return sideWayOut(bot, guarded);
  const refusal = digRefusal(bot, cell);
  if (refusal !== null) return { kind: "none", why: refusal };
  return digLetsLavaIn(bot, cell) ? sideWayOut(bot, LAVA_BEHIND) : { kind: "dig" };
}

/**
 * Whether digging the cell lets lava in: from beside it, from beside a block of the falling column that slides down after
 * it, or from on top of that column (`releasesLava`, the route's rule, asked up the column).
 */
export function digLetsLavaIn(bot: Bot, cell: Vec3): boolean {
  const read = liveBlockReader(bot);
  for (let y = cell.y; ; y++) {
    if (releasesLava(read, cell.x, y, cell.z)) return true;
    const above = read(cell.x, y + 1, cell.z);
    if (above.kind !== "loaded") return false;
    if (above.traits.liquid === "lava") return true;
    if (!above.traits.falling) return false;
  }
}

/**
 * The side way out from a covering block that stays (`because`): the safe column whose digs take the shortest time, or why
 * none is taken. A column with digs is taken only when they and the step are over before suffocation ends the health left;
 * one already open needs no such time. `guardedBreak` is a break rule: asked of the cells to dig, never of one only walked
 * into.
 */
function sideWayOut(bot: Bot, because: string): UnburyPlan {
  const own = headCell(bot);
  let best: { readonly feet: Vec3; readonly digs: readonly Vec3[]; readonly ticks: number } | null = null;
  for (const side of own === null ? [] : [OWN_COLUMN, ...SIDES]) {
    const head = own!.plus(side);
    const feet = head.offset(0, -1, 0);
    if (!safeToStandIn(bot, feet, head)) continue;
    const digs = [head, feet].filter((cell) => solid(bot.blockAt(cell)));
    if (digs.some((cell) => guardedBreak(bot, cell) !== null)) continue;
    const ticks = digTicksOf(bot, digs).reduce((total, each) => total + each, 0);
    if (Number.isFinite(ticks) && (best === null || ticks < best.ticks)) best = { feet, digs, ticks };
  }
  if (best === null) return { kind: "none", why: `${because}, and no side way out is safe` };
  if (best.digs.length > 0 && best.ticks + SIDE_STEP_TICKS > bot.health * SUFFOCATION_TICKS_PER_HEALTH) {
    return { kind: "none", why: `${because}, and every safe side way out takes longer to dig than the health left lasts` };
  }
  return { kind: "aside", feet: best.feet, digs: best.digs, because };
}

/**
 * Whether the body may move into the column of `feet` and `head`: a floor at its own height that does not fall when a
 * cell beside it is dug, nothing in the floor or the two cells that hurts or holds the body, both cells and every cell
 * around them loaded and free of lava, nothing falling in from above, and neither cell in another owner's protected
 * region.
 */
function safeToStandIn(bot: Bot, feet: Vec3, head: Vec3): boolean {
  if (!floorHoldsCentre(bot, feet) || fallingInto(bot, head.offset(0, 1, 0))) return false;
  if (foreignRegionAt(bot, feet) !== null || foreignRegionAt(bot, head) !== null) return false;
  const read = liveBlockReader(bot);
  const above = read(head.x, head.y + 1, head.z);
  if (above.kind !== "loaded" || above.traits.falling) return false;
  if (hasUnstableFallingSupport(read, feet.x, feet.y - 1, feet.z)) return false;
  const hurts = (cell: Vec3) => {
    const block = read(cell.x, cell.y, cell.z);
    return block.kind === "loaded" && (block.traits.damaging || block.traits.entangling === true);
  };
  if ([feet.offset(0, -1, 0), feet, head].some(hurts)) return false;
  const beside = [feet, head].flatMap((cell) => [cell, ...SIDES.map((side) => cell.plus(side))]);
  return [feet.offset(0, -1, 0), head.offset(0, 1, 0), ...beside].every((cell) => {
    const block = read(cell.x, cell.y, cell.z);
    return block.kind === "loaded" && block.traits.liquid !== "lava";
  });
}

/** The ticks of each cell's dig with its carried tool; a cell no carried tool digs counts as endless. */
function digTicksOf(bot: Bot, cells: readonly Vec3[]): number[] {
  return cells.map((cell) => {
    const block = bot.blockAt(cell);
    const digMs = block ? carriedDigMs(bot, cell, block) : null;
    return digMs === null ? Number.POSITIVE_INFINITY : ticksOnTime(digMs);
  });
}

/** Why this body cannot dig the cell's block (not loaded, or no finite dig time), or null when it can. */
function digRefusal(bot: Bot, cell: Vec3): string | null {
  const block = bot.blockAt(cell);
  if (!block) return "the block is not loaded";
  return carriedDigMs(bot, cell, block) === null ? "no tool carried digs it" : null;
}

/** The longest the dig of the cell takes with the carried tool it would use; null when no carried tool digs it. */
function carriedDigMs(bot: Bot, cell: Vec3, block: Block): number | null {
  const digMs = longestBreakDurationMs(bot, cell, selectHarvestTool(bot, block)?.type ?? null);
  return digMs !== null && Number.isFinite(digMs) ? digMs : null;
}

/**
 * The ticks of the slowest dig the response may make (the no-progress window of the claim is at least this plus 40): the
 * covering block's, or a side way's, which lava arriving mid-claim turns to.
 */
export function unburyDigTicks(bot: Bot, cell: Vec3): number {
  const side = sideWayOut(bot, LAVA_BEHIND);
  const ticks = digTicksOf(bot, [cell, ...(side.kind === "aside" ? side.digs : [])]);
  return Math.max(0, ...ticks.filter(Number.isFinite));
}

/** A falling block of the column over the head cell: the next block still on its way into the head. */
function fallingOverHead(bot: Bot): boolean {
  const eyeCell = headCell(bot);
  return eyeCell !== null && fallingInto(bot, eyeCell);
}

/** A falling block of the column still on its way into `cell`. */
function fallingInto(bot: Bot, cell: Vec3): boolean {
  return Object.values(bot.entities).some(
    (entity) =>
      entity.name === "falling_block" &&
      Math.floor(entity.position.x) === cell.x &&
      Math.floor(entity.position.z) === cell.z &&
      entity.position.y >= cell.y &&
      entity.position.y < cell.y + FALLING_OVER_HEAD_BLOCKS,
  );
}

/**
 * One dig of a cell with the carried tool; `gone`: nothing that `covers` is left to dig. The stop signal ends the dig at
 * once and leaves no control set.
 */
async function digOut(bot: Bot, cell: Vec3, covers: (block: Block | null) => boolean, signal: AbortSignal): Promise<"dug" | "rejected" | "gone"> {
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
    if (block === null || !covers(block)) return "gone";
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

/** The plan's next move: its next dig, or with nothing left to dig the step into the open column. */
async function unburyStep(bot: Bot, covering: Vec3, plan: Exclude<UnburyPlan, { kind: "none" }>, signal: AbortSignal) {
  if (plan.kind === "dig") return digOut(bot, covering, isFullCube, signal);
  const next = plan.digs[0];
  if (next !== undefined) return digOut(bot, next, solid, signal);
  return (await centerBodyOnCell(bot, plan.feet, signal)) ? "stepped" as const : "rejected" as const;
}

/** Why a plan whose move failed `REJECTIONS_STUCK` times in a row is given up. */
function refusedMove(plan: Exclude<UnburyPlan, { kind: "none" }>): string {
  if (plan.kind === "aside" && plan.digs.length === 0) return `${plan.because}, and the step aside did not get there`;
  return "the dig did not finish three times in a row";
}

/**
 * Frees the head: each suffocating cell is dug with the carried tool, again while the column keeps falling in, or a side
 * way out is taken when that dig would let lava in. A rejected dig or a step that ends short waits one server tick and is
 * tried again; the third in a row is `stuck`. The head counts as free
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
      const plan = unburyPlan(bot, cell);
      if (plan.kind === "none") return { kind: "stuck", dug, cell, why: `The head stays covered: ${plan.why}` };
      const result = await unburyStep(bot, cell, plan, signal);
      if (result === "gone") continue;
      if (result === "dug") dug += 1;
      if (result === "dug" || result === "stepped") {
        rejections = 0;
        continue;
      }
      rejections += 1;
      if (rejections >= REJECTIONS_STUCK) return { kind: "stuck", dug, cell, why: `The head stays covered: ${refusedMove(plan)}` };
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
