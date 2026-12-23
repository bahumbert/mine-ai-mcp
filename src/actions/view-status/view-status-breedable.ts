// view_status `breedable`: whether a grown animal kind near the bot can be fed to a breed now (plan 2026-12-14-animal-breeding Task 6).
import type { Bot } from "mineflayer";
import { carriedFood, tagsOfItemFor } from "../../world/animal-food.js";
import { observeMobAge } from "../../world/mob-age.js";
import type { Position3 } from "../../utils/index.js";
import { BREED_FOOD_MIN, BREED_RANGE } from "../breed-animals/contract.js";
import { breedRestOf, restKeyOf } from "../breed-animals/breed-run.js";
import type { LiveSituation } from "./contract.js";

type MobGroup = LiveSituation["nearby"]["mobs"][number];

/** The group with its `breedable` fact, when it is a grown, not hostile animal kind that qualifies; the group as it is otherwise. */
export function withBreedable(bot: Bot, origin: Position3, group: MobGroup): MobGroup {
  if (group.kind !== "animal" || group.hostile || group.age !== "adult") return group;
  const breedable = breedableOf(bot, origin, group.name);
  return breedable === undefined ? group : { ...group, breedable };
}

/**
 * The `breedable` fact of one animal kind: 2 or more of its food carried (the first food stack in inventory order, counted over
 * all its stacks), and 2 or more grown ones within BREED_RANGE that hold no rest mark: not resting after a breed, nor refused, nor fed
 * in love with no young (`breed-run.ts` `restAtLeast`, `markFedInLove`). The food and the rest read the breed action's own sources
 * (`breedRestOf`; `carriedFood`); the rest key is the one `restKeyOf` (`breed-run.ts`) gives, which the breed action writes (its uuid,
 * else `entity:<id>`). A mark that holds can leave the breed skill line out of the prompt.
 */
function breedableOf(bot: Bot, origin: Position3, name: string): MobGroup["breedable"] {
  const stacks = bot.inventory.items().map(({ name: item, count }) => ({ name: item, count }));
  const food = carriedFood(name, stacks, Object.keys(bot.registry.itemsByName), tagsOfItemFor(bot));
  if (food.kind !== "food" || food.count < BREED_FOOD_MIN) return undefined;
  const rest = breedRestOf(bot);
  const now = bot.time?.age ?? 0;
  const adults = Object.values(bot.entities ?? {}).filter((entity) => {
    if (!entity?.isValid || entity.name !== name || observeMobAge(bot, entity) !== "adult") return false;
    const restUntil = rest.get(restKeyOf(entity));
    const inRange = Math.hypot(entity.position.x - origin.x, entity.position.y - origin.y, entity.position.z - origin.z) <= BREED_RANGE;
    return inRange && (restUntil === undefined || restUntil <= now);
  }).length;
  return adults >= 2 ? { food: food.item, carried: food.count, adults } : undefined;
}
