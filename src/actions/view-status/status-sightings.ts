// Kept animal sighting places for the view_status situation: animal species with places and none loaded now.
import type { Bot } from "mineflayer";
import { mobSightingsOf } from "../../world/mob-sightings.js";
import { isFarmAnimalName, loadedQuarryCount } from "../../world/protected-animals.js";

/** Whether no quarry of this species is loaded now: a protected animal is loaded, but no hunt takes it. */
function noQuarryLoaded(bot: Bot, species: string): boolean {
  const entityType = bot.registry.entitiesByName[species]?.id;
  return entityType === undefined || loadedQuarryCount(bot, entityType) === 0;
}

/** Animal species with kept places and no quarry loaded now: the species a hunt may take, not every mob; the memory keeps the others for a read by name. Newest place first; the memory's places, copied. */
export function unloadedSightings(bot: Bot) {
  const memory = mobSightingsOf(bot);
  if (!memory) return [];
  return memory.seen(bot.time?.age ?? null)
    .filter(({ species }) => isFarmAnimalName(bot, species) && noQuarryLoaded(bot, species))
    .map(({ species, places }) => ({ species, places: [...places] }));
}
