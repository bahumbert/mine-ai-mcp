/** The one census of animals a bot may hunt: an animal inside a protected region is none of its quarry. */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { isHostileSpecies } from "../survival/perception/combat/threats.js";
import { anyRegionAt } from "./protected-regions.js";

/** Whether this registry name is a farm animal kind: registry type `animal`, and never a hostile one (a hoglin is registry `animal`). */
export function isFarmAnimalName(bot: Bot, name: string): boolean {
  return bot.registry.entitiesByName[name]?.type === "animal" && !isHostileSpecies(bot, name);
}

/** Whether an animal (never a hostile one: a hoglin is registry `animal`) stands inside a protected region now, by the latest region list. */
export function isProtectedAnimal(bot: Bot, entity: Entity): boolean {
  const registered = bot.registry.entities[entity.entityType ?? -1];
  return registered !== undefined
    && isFarmAnimalName(bot, registered.name)
    && anyRegionAt(bot, entity.position.floored()) !== null;
}

/** Whether this loaded entity may be selected as quarry now, including the latest protected-region list. */
export function isQuarry(bot: Bot, entity: Entity): boolean {
  return entity.isValid && !isProtectedAnimal(bot, entity);
}

/** Valid loaded protected animals of this type: the count a hunt's answer says it left alone. */
export function protectedAnimalCount(bot: Bot, entityType: number): number {
  return Object.values(bot.entities ?? {})
    .filter((entity) => entity.isValid && entity.entityType === entityType && isProtectedAnimal(bot, entity))
    .length;
}

/** Valid loaded entities of this type a hunt may take now: the census a source's `loaded` count must agree with. */
export function loadedQuarryCount(bot: Bot, entityType: number): number {
  return Object.values(bot.entities ?? {}).filter((entity) => entity.entityType === entityType && isQuarry(bot, entity)).length;
}
