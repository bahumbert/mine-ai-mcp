/** Whether filling cells would seal the bot in: the builder's flood fill from its feet to open ground. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isSolid } from "../../../world/index.js";
import { opensByHand, packKey } from "../../index.js";

/**
 * How far a flood fill looks for open ground before calling the bot sealed in.
 * Three blocks beyond the structure is past any wall it could be asked to
 * close, so a doorway or an open top lets the fill out.
 */
const ENCLOSURE_MARGIN = 3;

const NEIGHBOURS = [
  new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0),
  new Vec3(0, 1, 0),
  new Vec3(0, -1, 0),
  new Vec3(0, 0, 1),
  new Vec3(0, 0, -1),
] as const;

/**
 * Whether the bot's feet would be sealed in once `filled` holds blocks: a
 * flood fill through passable cells from the feet that never reaches beyond
 * the structure's surroundings. The world's own blocks bound the fill too, so
 * a floor under a roofed box counts, and a doorway lets the fill out.
 * The feet cell is where the fill starts, never a wall: the bot stands there
 * (a correct gate, slab or carpet cell of `filled` under the feet included).
 * A block a hand opens (a wooden door or fence gate, open or shut) is a way
 * out, as the route opens it; an iron door is a wall.
 */
export function enclosesBot(
  bot: Bot,
  feet: Vec3,
  filled: ReadonlySet<number>,
  bounds: { readonly min: Vec3; readonly max: Vec3 },
): boolean {
  const min = bounds.min.offset(-ENCLOSURE_MARGIN, -ENCLOSURE_MARGIN, -ENCLOSURE_MARGIN);
  const max = bounds.max.offset(ENCLOSURE_MARGIN, ENCLOSURE_MARGIN, ENCLOSURE_MARGIN);
  const keyOf = (position: Vec3) => packKey(position.x, position.y, position.z);
  const blocked = (position: Vec3) => {
    const block = bot.blockAt(position);
    if (block !== null && opensByHand(block.name)) return false;
    // A cell of `filled` the world does not hold yet (air) stays a wall, whatever it is asked to be.
    return filled.has(keyOf(position)) || isSolid(block);
  };
  const seen = new Set<number>([keyOf(feet)]);
  const queue = [feet];
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const step of NEIGHBOURS) {
      const next = current.plus(step);
      if (next.x < min.x || next.y < min.y || next.z < min.z || next.x > max.x || next.y > max.y || next.z > max.z) {
        return false;
      }
      const key = keyOf(next);
      if (seen.has(key) || blocked(next)) continue;
      seen.add(key);
      queue.push(next);
    }
  }
  return true;
}
