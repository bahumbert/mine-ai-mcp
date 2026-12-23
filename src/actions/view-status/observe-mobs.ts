// view_status `observe-mobs`: every loaded mob grouped by species and age, with its protected and free counts (plan 2026-12-20-ranching-r1-fixes-a3 Task a3-3).
import type { Bot } from "mineflayer";
import type { Position3 } from "../../utils/index.js";
import { isHostileSpecies } from "../../survival/perception/combat/threats.js";
import { isProtectedAnimal } from "../../world/protected-animals.js";
import { observeMobAge } from "../../world/mob-age.js";
import { withBreedable } from "./view-status-breedable.js";
import { withInWater } from "./view-status-water.js";
import { MOB_KINDS, type LiveSituation, type MobKind } from "./contract.js";
import { distanceBetween, roundedPosition } from "./geometry.js";

type MobGroup = LiveSituation["nearby"]["mobs"][number];
type MobEntity = MobGroup["nearest"];

/**
 * Every loaded mob, grouped by species and observed age, nearest first, at any distance.
 *
 * The hostile list beside it answers which threats the combat policy counts and
 * how close they are, within its own range. This answers what is loaded, so a
 * model can pick a species to hunt without listing `bot.entities` by hand. A
 * cow sixty blocks away belongs in exactly one of those two.
 *
 * Membership is the registry's own entity type, which `MOB_KINDS` lists: those
 * types occur only inside minecraft-data's two mob categories, so a player, a
 * dropped item, a projectile, a boat, and the bot's own entity carry none of
 * them and never reach the grouping.
 */
export function observeMobs(bot: Bot, origin: Position3): MobGroup[] {
  const groups = new Map<string, MobGroup>();
  const penned = new Map<string, number>();
  const freeNearest = new Map<string, MobEntity>();
  for (const entity of Object.values(bot.entities ?? {})) {
    const registered = entity?.position ? bot.registry.entities[entity.entityType ?? -1] : undefined;
    const kind = registered?.type;
    if (!registered || !isMobKind(kind)) continue;
    const nearest = {
      entityId: entity.id,
      distance: distanceBetween(origin, entity.position),
      position: roundedPosition(entity.position),
    };
    const age = observeMobAge(bot, entity);
    const group = `${registered.name}:${age}`;
    if (isProtectedAnimal(bot, entity)) penned.set(group, (penned.get(group) ?? 0) + 1);
    else {
      const best = freeNearest.get(group);
      if (!best || nearest.distance < best.distance) freeNearest.set(group, nearest);
    }
    const seen = groups.get(group);
    if (!seen) {
      groups.set(group, { name: registered.name, kind, hostile: isHostileSpecies(bot, registered.name), age, count: 1, nearest });
      continue;
    }
    seen.count += 1;
    if (nearest.distance < seen.nearest.distance) seen.nearest = nearest;
  }
  return [...groups].map(([key, group]) =>
    withInWater(bot, withBreedable(bot, origin, withProtected(group, penned.get(key) ?? 0, freeNearest.get(key))))
  ).sort((left, right) => left.nearest.distance - right.nearest.distance || left.name.localeCompare(right.name));
}

/** A group's protected census: `protected` once some of it is penned, and `free` (its nearest unpenned one) once some is not. */
function withProtected(group: MobGroup, penned: number, free: MobEntity | undefined): MobGroup {
  if (penned === 0) return group;
  return { ...group, protected: penned, ...(free ? { free } : {}) };
}

function isMobKind(type: string | undefined): type is MobKind {
  return MOB_KINDS.includes(type as MobKind);
}
