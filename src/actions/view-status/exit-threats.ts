// The mobs that would hit or shoot a bot standing at an exit, for view_status `exit`: the same threat rule the fight
// reflex uses, with a clear line from a standing eye at the exit.
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { entityDimensions } from "../../world/entity-dimensions.js";
import { STANDING_EYE_HEIGHT } from "../../world/block-visibility.js";
import { exposedBodyFrom } from "../../world/entity-geometry.js";
import { isRangedAttacker } from "../../survival/perception/combat/observations.js";
import {
  HOSTILE_CONTACT_RANGE,
  HOSTILE_OBSERVATION_RANGE,
  hostileRelationship,
  type HostileKnowledge,
} from "../../survival/perception/combat/threats.js";

export interface ExitThreat {
  readonly name: string;
  /** Blocks from the exit's cell to the mob, one decimal. */
  readonly distance: number;
}

/**
 * Threats that reach the exit: a mob the reflex would defend against, in sight of the exit, and either within contact
 * range or a ranged attacker within observation range. Nearest first. `exit` is a cell: a bot stands in its middle, and
 * the distance and the sight line are taken from there, at a standing eye height (not the bot's crouch).
 */
export function exitThreats(bot: Bot, exit: Vec3, context: Pick<HostileKnowledge, "resolvedIds" | "attackerIds" | "foes">): ExitThreat[] {
  const feet = exit.floored().offset(0.5, 0, 0.5);
  const eye = feet.offset(0, STANDING_EYE_HEIGHT, 0);
  return Object.values(bot.entities)
    .flatMap((entity): ExitThreat[] => {
      if (!hostileRelationship(bot, entity, context).defend) return [];
      const distance = entity.position.distanceTo(feet);
      const reaches = distance <= HOSTILE_CONTACT_RANGE || (distance <= HOSTILE_OBSERVATION_RANGE && isRangedAttacker(bot, entity));
      if (!reaches || !exposedBodyFrom(bot.world, eye, { position: entity.position, ...entityDimensions(bot, entity) })) return [];
      return [{ name: entity.name ?? entity.displayName ?? "hostile mob", distance: Math.round(distance * 10) / 10 }];
    })
    .sort((left, right) => left.distance - right.distance);
}
