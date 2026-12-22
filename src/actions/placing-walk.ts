// The few steps to a spot from which a block is in sight, taken before it is put down at home.
import type { Bot } from "mineflayer";
import { createMovements, exactBlockGoal, type Navigate } from "../navigation/index.js";
import type { ViewWalk } from "../world/nearby-placement.js";

/** A walk of the action's own, which digs and builds nothing: a spot it cannot reach by the doors is left alone. */
export function placingWalk(bot: Bot, navigate: Navigate, signal?: AbortSignal, movements: typeof createMovements = createMovements): ViewWalk {
  return (spot) => navigate({ movements: movements(bot, { allowDigging: false, scaffolding: false }), goal: exactBlockGoal(spot), signal });
}
