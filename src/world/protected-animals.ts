/** The one census of animals a bot may hunt: an animal inside another owner's region or one of the bot's own built boxes (its own plots do not count, nor a village farm plot of another member) is none of its quarry, and a hunt also leaves young ones (`isHuntQuarry`). */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { isHostileSpecies } from "../survival/perception/combat/threats.js";
import { foodTagOf, tagsOfItemFor } from "./animal-food.js";
import { observeMobAge } from "./mob-age.js";
import { blockingRegionAt } from "./protected-regions.js";

/** Whether this registry name is a farm animal kind: registry type `animal`, and never a hostile one (a hoglin is registry `animal`). */
export function isFarmAnimalName(bot: Bot, name: string): boolean {
  return bot.registry.entitiesByName[name]?.type === "animal" && !isHostileSpecies(bot, name);
}

/** How a mob can be reached alive: `use` by `use_on_animals` (a farm animal), `food` also by `lead_animals` and `breed_animals` (it has a food tag some item carries). */
export interface LivingWays {
  readonly use: boolean;
  readonly food: boolean;
}

/** The living ways of a mob name for this bot (a name that is no farm animal has neither). */
export function livingWaysOf(bot: Bot): (mob: string) => LivingWays {
  return (mob) => {
    const use = isFarmAnimalName(bot, mob);
    return { use, food: use && foodTagOf(mob, Object.keys(bot.registry.itemsByName), tagsOfItemFor(bot)) !== null };
  };
}

/** Whether an animal (never a hostile one: a hoglin is registry `animal`) stands inside another owner's region or one of the bot's own built boxes (its own plots do not count, nor a village farm plot of another member) now, by the latest region list. */
export function isProtectedAnimal(bot: Bot, entity: Entity): boolean {
  const registered = bot.registry.entities[entity.entityType ?? -1];
  return registered !== undefined
    && isFarmAnimalName(bot, registered.name)
    && blockingRegionAt(bot, entity.position.floored()) !== null;
}

/** Whether this loaded entity is counted as loaded quarry now, including the latest protected-region list; age is not read (a hunt selects with `isHuntQuarry`, which also leaves young animals). */
export function isQuarry(bot: Bot, entity: Entity): boolean {
  return entity.isValid && !isProtectedAnimal(bot, entity);
}

/** Whether this is a young farm animal by its baby flag: a young cow, sheep or chicken drops nothing (contract check `animal-young-loot`; other kinds unverified). A hostile mob, or an age the client does not know, is never one. */
export function isYoungAnimal(bot: Bot, entity: Entity): boolean {
  const registered = bot.registry.entities[entity.entityType ?? -1];
  return registered !== undefined && isFarmAnimalName(bot, registered.name) && observeMobAge(bot, entity) === "baby";
}

/** Whether a hunt may select this entity: `isQuarry`, and no young farm animal (`isYoungAnimal`). Other readers of `isQuarry` keep young animals: they say what is loaded, not what is hunted. */
export function isHuntQuarry(bot: Bot, entity: Entity): boolean {
  return isQuarry(bot, entity) && !isYoungAnimal(bot, entity);
}

/** Valid loaded young animals of this type that are no protected animal: what a hunt that found no quarry says it spared. */
export function youngQuarryCount(bot: Bot, entityType: number): number {
  return Object.values(bot.entities ?? {})
    .filter((entity) => entity.entityType === entityType && isQuarry(bot, entity) && isYoungAnimal(bot, entity))
    .length;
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
