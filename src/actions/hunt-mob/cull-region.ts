// The own region of a cull and the grown animals standing in it (plan 2026-12-14-animal-farm-herd Task e2).
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { isYoungAnimal } from "../../world/protected-animals.js";
import { sameOwner } from "../../world/plots.js";
import { foreignRegionAt, readProtectedRegions, type BlockCorner, type ProtectedRegion } from "../../world/protected-regions.js";

/** This bot's own region of this id in its dimension, read now; null when it never existed, was released, is in another dimension or is someone else's. */
export function ownRegionById(bot: Bot, regionId: number): ProtectedRegion | null {
  return readProtectedRegions(bot).find((region) =>
    region.regionId === regionId && region.dimension === bot.game.dimension && sameOwner(region.owner, bot.username)) ?? null;
}

/** Whether the cell is inside the region's box (inclusive on every side). */
function regionHolds(region: ProtectedRegion, cell: BlockCorner): boolean {
  const { min, max } = region;
  return cell.x >= min.x && cell.x <= max.x && cell.y >= min.y && cell.y <= max.y && cell.z >= min.z && cell.z <= max.z;
}

/**
 * Whether this loaded entity is a grown quarry of the region: valid, not a young farm animal, not one that already died
 * (`dead`: a corpse stays in `bot.entities` until the server removes it), its feet cell inside the region and in no one
 * else's region. The entity's kind is the caller's to match.
 */
export function isGrownInRegion(bot: Bot, region: ProtectedRegion, entity: Entity, dead: ReadonlySet<number>): boolean {
  if (!entity.isValid || dead.has(entity.id) || isYoungAnimal(bot, entity)) return false;
  const cell = entity.position.floored();
  return regionHolds(region, cell) && foreignRegionAt(bot, cell) === null;
}

/** The grown animals of this entity type the region holds now: what the floor of a cull is counted against. */
export function grownInRegion(bot: Bot, region: ProtectedRegion, entityType: number, dead: ReadonlySet<number>): number {
  return Object.values(bot.entities ?? {})
    .filter((entity) => entity.entityType === entityType && isGrownInRegion(bot, region, entity, dead))
    .length;
}
