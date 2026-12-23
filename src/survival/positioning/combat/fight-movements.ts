/** The movements a fight plans its routes with: only a fight for the bot's life may come down on farmland. */
import type { Bot } from "mineflayer";
import { createEscapeMovements, createMovements, type MovementPolicy } from "../../../navigation/index.js";
import { isThreat } from "../../perception/combat/threats.js";

/** The fight whose target decides: read when the route is planned, as a quarry can turn on the bot. */
interface FightedTarget {
  readonly bot: Bot;
  readonly target: Parameters<typeof isThreat>[1];
  readonly perception: Parameters<typeof isThreat>[2];
}

/** Fighting a threat may trample a crop; a hunt of anything else walks around the field. */
export function fightMovements(fight: FightedTarget, options: Parameters<typeof createMovements>[1]): MovementPolicy {
  return (isThreat(fight.bot, fight.target, fight.perception) ? createEscapeMovements : createMovements)(fight.bot, options);
}
