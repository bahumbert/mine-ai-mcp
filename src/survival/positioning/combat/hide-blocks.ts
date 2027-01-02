/**
 * What the emergency hide builds a box out of.
 *
 * Two decisions turn on the same count and must not disagree about it: the
 * hide chooses between walling in and digging by how many blocks it carries,
 * and the policy's memory of a hide that could not be built clears the moment
 * that count changes. A second list would be a second answer to "could the bot
 * build a box here", and the two would drift.
 *
 * What counts (2026-12-29): the nine names of `HIDE_CAP_BLOCKS` first, then every other carried
 * item whose block is one full cube in every state and does not fall (game data:
 * the registry's collision shapes and `isFallingBlock`, no name list), by carried
 * count, most first. Stairs, slabs, chests, torches, sand and gravel count for nothing, and so does
 * a member of the `storage` family (a shulker box keeps its items: a wall must not take them away, 2027-01-02).
 * A caller that passes its own list (the End's `DRAGON_PROTECTION_BLOCKS`, a hide's
 * `blockNames`) counts only that list.
 */
import type { Bot } from "mineflayer";
import { isFallingBlock } from "../../../world/block-classes.js";
import { hasItemFamily } from "../../../world/item-families.js";
import { isFullCube } from "../../../world/placement.js";

type Item = ReturnType<Bot["inventory"]["items"]>[number];

/** Blocks worth spending on a wall or a cap, most common first. */
export const HIDE_CAP_BLOCKS: readonly string[] = [
  "cobblestone",
  "dirt",
  "cobbled_deepslate",
  "end_stone",
  "stone",
  "netherrack",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
];

/** Full shelter blocks that survive native dragon terrain destruction. */
export const DRAGON_PROTECTION_BLOCKS: readonly string[] = ["end_stone", "obsidian", "bedrock"];

type Registry = Bot["registry"];

/** Per registry, the verdict on each block name, read once: the registry does not change. */
const cubeVerdicts = new WeakMap<Registry, Map<string, boolean>>();

/**
 * Whether the block is one full cube in every state and does not fall (O2): read from the game data. A member of the
 * `storage` family is no cap: a shulker box is a full cube that holds items (2027-01-02).
 */
export function isCapCube(bot: Bot, name: string): boolean {
  const verdicts = cubeVerdicts.get(bot.registry) ?? new Map<string, boolean>();
  cubeVerdicts.set(bot.registry, verdicts);
  let verdict = verdicts.get(name);
  if (verdict === undefined) {
    verdict = readCapCube(bot.registry, name);
    verdicts.set(name, verdict);
  }
  return verdict && !hasItemFamily(bot, name, "storage");
}

function readCapCube(registry: Registry, name: string): boolean {
  const collision = registry.blockCollisionShapes;
  const entry = collision.blocks[name];
  if (entry === undefined || registry.blocksByName[name] === undefined || isFallingBlock(name)) return false;
  const stateShapes = Array.isArray(entry) ? entry : [entry];
  return stateShapes.every((shapeId) => isFullCube(collision.shapes[shapeId] ?? []));
}

/** The names a hide may build with: the nine first, then the other carried full cubes, most carried first. */
export function capBlockNames(bot: Bot): readonly string[] {
  const carried = new Map<string, number>();
  for (const item of bot.inventory.items()) {
    if (HIDE_CAP_BLOCKS.includes(item.name) || !isCapCube(bot, item.name)) continue;
    carried.set(item.name, (carried.get(item.name) ?? 0) + item.count);
  }
  const others = [...carried].sort((left, right) => right[1] - left[1]).map(([name]) => name);
  return [...HIDE_CAP_BLOCKS, ...others];
}

/** The carried stack the hide would place from, or null when it carries none. */
export function capBlock(bot: Bot, names: readonly string[] = capBlockNames(bot)): Item | null {
  const items = bot.inventory.items();
  for (const name of names) {
    const item = items.find((candidate) => candidate.name === name);
    if (item) return item;
  }
  return null;
}

/** How many blocks the bot has to build a hide with. */
export function countCapBlocks(bot: Bot, names: readonly string[] = capBlockNames(bot)): number {
  return bot.inventory
    .items()
    .filter((candidate) => names.includes(candidate.name))
    .reduce((total, item) => total + item.count, 0);
}
