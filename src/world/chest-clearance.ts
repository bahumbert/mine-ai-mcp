import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { blockClass } from "../navigation/mineflayer/world.js";
import { tagsOf } from "./block-tags.js";
import { familyIndexOf } from "./item-families.js";

/** An opaque full cube: what shuts a chest's lid from above, and keeps a bed from being slept in. */
export function isOpaqueCube(block: { readonly transparent: boolean; readonly shapes: readonly (readonly number[])[] }): boolean {
  return (
    !block.transparent &&
    block.shapes.some(([x0, y0, z0, x1, y1, z1]) => x0 === 0 && y0 === 0 && z0 === 0 && x1 === 1 && y1 === 1 && z1 === 1)
  );
}

/**
 * A chest lid (block family `chest`) cannot open beneath an opaque full cube. Glass and slabs leave it usable. `over`
 * gives the block over it: the one there now, or one about to be put there; asked for a chest only.
 */
export function chestOpeningObstruction(bot: Bot, name: string, position: Vec3, over = () => bot.blockAt(position.offset(0, 1, 0))): string | null {
  if (!familyIndexOf(bot).blockFamilies(name).includes("chest")) return null;
  const above = over();
  if (!above) return `[CHEST_CLEARANCE_UNLOADED] The cell above ${name} at ${position} is not loaded.`;
  if (isOpaqueCube(above)) {
    return `[CHEST_BLOCKED] The ${name} at ${position} cannot open: ${above.name} is directly above it at ${position.offset(0, 1, 0)}.`;
  }
  return null;
}

/** Whether `name` put at `position` would shut the lid of a chest, or cover a bed (tag `beds`), standing right under it. */
export function coversChestOrBed(bot: Bot, name: string, position: Vec3): boolean {
  const under = position.offset(0, -1, 0);
  const below = bot.blockAt(under);
  const definition = bot.registry.blocksByName[name];
  // Nothing to cover in an empty cell: the usual case, over open floor or air.
  if (!below || below.boundingBox === "empty" || !definition) return false;
  const put = () => blockClass(bot).fromStateId(definition.defaultState!, 0);
  if (tagsOf(below.name, bot.version).includes("beds")) return isOpaqueCube(put());
  return chestOpeningObstruction(bot, below.name, under, put) !== null;
}
