// view_status `inWater`: how many loaded animals of a grown or baby animal group stand in water (plan 2026-12-19-pf1-live-fixes Task 1).
import type { Bot } from "mineflayer";
import { cellHoldsWater, liveBlockReader } from "../../navigation/index.js";
import { observeMobAge } from "../../world/mob-age.js";
import type { LiveSituation } from "./contract.js";

type MobGroup = LiveSituation["nearby"]["mobs"][number];

/**
 * The group with its `inWater` count: the loaded animals of its kind and age whose feet cell holds water (the rule `isWater`
 * reads: `cellHoldsWater` of the loaded cell). A count of 0 leaves the group as it is; the group as it is for any non-animal or hostile kind.
 */
export function withInWater(bot: Bot, group: MobGroup): MobGroup {
  if (group.kind !== "animal" || group.hostile) return group;
  const read = liveBlockReader(bot);
  const count = Object.values(bot.entities ?? {}).filter((entity) => {
    if (!entity?.position) return false;
    const registered = bot.registry.entities[entity.entityType ?? -1];
    if (registered?.name !== group.name || observeMobAge(bot, entity) !== group.age) return false;
    const feet = entity.position.floored();
    const block = read(feet.x, feet.y, feet.z);
    return block.kind === "loaded" && cellHoldsWater(block);
  }).length;
  return count === 0 ? group : { ...group, inWater: Math.min(count, group.count) };
}
