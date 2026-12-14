// Kept mob sighting places for the view_status situation: mob species with places and none loaded now.
import type { Bot } from "mineflayer";
import { mobSightingsOf } from "../../world/mob-sightings.js";
import { loadedQuarryCount } from "../../world/protected-animals.js";
import { MOB_KINDS, type MobKind } from "./contract.js";

/** The registry's entity type of a species is one `MOB_KINDS` lists; a player, a dropped item, a projectile or a boat is not. */
function isMobSpecies(bot: Bot, species: string): boolean {
  return MOB_KINDS.includes(bot.registry.entitiesByName[species]?.type as MobKind);
}

/** Whether no quarry of this species is loaded now: a protected animal is loaded, but no hunt takes it. */
function noQuarryLoaded(bot: Bot, species: string): boolean {
  const entityType = bot.registry.entitiesByName[species]?.id;
  return entityType === undefined || loadedQuarryCount(bot, entityType) === 0;
}

/** Mob species with kept sighting places and no quarry loaded now, newest place first; the memory's places, copied. */
export function unloadedSightings(bot: Bot) {
  const memory = mobSightingsOf(bot);
  if (!memory) return [];
  return memory.seen(bot.time?.age ?? null)
    .filter(({ species }) => isMobSpecies(bot, species) && noQuarryLoaded(bot, species))
    .map(({ species, places }) => ({ species, places: [...places] }));
}
