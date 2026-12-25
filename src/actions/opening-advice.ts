/** Why the blocks walling a bot's spot are none of them its to open: its tools, or their protection (the no-room refusals' words). */
import type { Bot } from "mineflayer";
import { expectedDropOfBreak, isLiquid, isPassable } from "../navigation/index.js";
import { liveBlockReader } from "../navigation/mineflayer/world.js";
import { diggable, shelterFeet, SIDES, solid } from "../survival/responses/shelter-cells.js";
import { anyRegionAt } from "../world/protected-regions.js";
import type { WorldBlock } from "../world/placement.js";
import type { Vec3 } from "vec3";

/** What the no-room refusal may say about the blocks walling the spot (plan 2026-12-24-r64-words D5). */
export type OpeningAdvice = {
  /** Solid blocks wall the spot and none of them is one the carried tools would open. */
  blocked: boolean;
  /** Some solid block beside is outside every protected area: a walk to open ground digs by hand there. */
  byHand: boolean;
  /** Blocked, and a protected block beside is one the carried tools would open: the protection is what keeps it. */
  byProtection: boolean;
  /**
   * A niche: an openable block beside the spot whose other sides (the far side, both flanks, above, below) are loaded
   * blocks that are neither passable nor liquid, so opening it leaves the spot closed (plan 2026-12-25-vg1-work Task 11).
   * Absent when no such block is beside.
   */
  cell?: WorldBlock;
};

/** Why no block beside is the bot's to collect, when the advice says `blocked`. */
export function blockedBeside(advice: OpeningAdvice): string {
  return advice.byProtection
    ? "the blocks beside you that your tools could collect are in a protected area"
    : "you can collect no block beside you with the tools you carry";
}

/**
 * The spot's walls read once (plan 2026-12-24-r64-words D5). Of the eight cells beside the bot (four sides at feet and
 * head height, the feet cell `shelterFeet` names), a block is open to the carried tools when it is diggable, outside a
 * protected area, and has an expected drop (`expectedDropOfBreak`, the rule the collect goes by). Blocked: at least one
 * solid block beside and none open. No solid block beside: not blocked; the refusal keeps its words.
 */
export function openingAdvice(bot: Bot): OpeningAdvice {
  const feet = shelterFeet(bot);
  const observe = liveBlockReader(bot);
  let anySolid = false;
  let openable = false;
  let byHand = false;
  let shielded = false;
  let niche: WorldBlock | undefined;
  for (const at of [feet, feet.offset(0, 1, 0)]) {
    for (const side of SIDES) {
      const cell = at.plus(side);
      const block = bot.blockAt(cell);
      if (!solid(block)) continue;
      anySolid = true;
      const collectable = diggable(block) && expectedDropOfBreak(bot, block) !== "nothing";
      if (anyRegionAt(bot, cell) !== null) {
        shielded ||= collectable;
        continue;
      }
      byHand = true;
      openable ||= collectable;
      if (collectable && niche === undefined && walledBehind(observe, cell, side)) niche = block;
    }
  }
  const blocked = anySolid && !openable;
  return { blocked, byHand, byProtection: blocked && shielded, ...(niche ? { cell: niche } : {}) };
}

/**
 * Whether the cell beside the spot is a niche: its far side, both flanks, above and below are loaded blocks that are
 * neither passable nor liquid (navigation's own tests), so opening it walls nothing in from outside. A block that falls
 * into the cell when it is opened, or the other half of a two-block block (a door), opens a cell of the wall too: no niche.
 * `side` points from the spot to the cell.
 */
function walledBehind(observe: ReturnType<typeof liveBlockReader>, cell: Vec3, side: Vec3): boolean {
  const own = observe(cell.x, cell.y, cell.z);
  const above = observe(cell.x, cell.y + 1, cell.z);
  if (own.kind !== "loaded" || above.kind !== "loaded") return false;
  if (own.traits.upperHalf || above.traits.falling || above.traits.upperHalf) return false;
  const others = [cell.plus(side), cell.offset(0, 1, 0), cell.offset(0, -1, 0), ...SIDES.filter((flank) => flank.dot(side) === 0).map((flank) => cell.plus(flank))];
  return others.every((at) => {
    const block = observe(at.x, at.y, at.z);
    return block.kind === "loaded" && !isPassable(block) && !isLiquid(block);
  });
}
