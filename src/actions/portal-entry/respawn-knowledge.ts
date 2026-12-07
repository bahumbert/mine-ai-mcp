import type { Bot } from "mineflayer";
import type { Position3 } from "../../utils/index.js";

export interface PersonalRespawnObservation {
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly dimension: "overworld";
  readonly observedAt: number;
}

const observations = new WeakMap<Bot, PersonalRespawnObservation>();
const wakes = new WeakMap<Bot, { position: { x: number; y: number; z: number }; dimension: string; observedAt: number }>();
const watched = new WeakMap<Bot, () => void>();
const consumers = new WeakMap<Bot, number>();

function watchReset(bot: Bot): void {
  if (watched.has(bot)) return;
  const reset = () => { observations.delete(bot); };
  watched.set(bot, reset);
  bot.on("spawnReset", reset);
}

/** Retain lazy invalidation while a runtime uses this bot; the final release invalidates unobserved knowledge. */
export function retainRespawnKnowledge(bot: Bot): () => void {
  consumers.set(bot, (consumers.get(bot) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = consumers.get(bot)! - 1;
    if (remaining) { consumers.set(bot, remaining); return; }
    consumers.delete(bot);
    const reset = watched.get(bot);
    if (reset) bot.off("spawnReset", reset);
    watched.delete(bot);
    observations.delete(bot);
  };
}

/** Record only a server-accepted bed use, never Mineflayer's world-spawn coordinate. */
export function recordPersonalRespawn(bot: Bot, position: { x: number; y: number; z: number }): void {
  watchReset(bot);
  observations.set(bot, { position: { ...position }, dimension: "overworld", observedAt: Date.now() });
}

/** Session-local knowledge. Missing means unknown, not world spawn. */
export function personalRespawnObservation(bot: Bot): PersonalRespawnObservation | null {
  watchReset(bot);
  return observations.get(bot) ?? null;
}

/** Forget the recorded respawn when it is one of `cells` (a bed this bot broke or took back); true when it was cleared. */
export function forgetPersonalRespawn(bot: Bot, cells: readonly Position3[]): boolean {
  const recorded = observations.get(bot);
  if (!recorded) return false;
  const { x, y, z } = recorded.position;
  if (!cells.some((cell) => cell.x === x && cell.y === y && cell.z === z)) return false;
  observations.delete(bot);
  return true;
}

/** Record the position the server gave after a death, independently of bed resets. */
export function recordWake(bot: Bot, position: { x: number; y: number; z: number }, dimension: string): void {
  wakes.set(bot, { position: { ...position }, dimension, observedAt: Date.now() });
}

/** The last observed post-death wake in this session. */
export function lastWake(bot: Bot) {
  return wakes.get(bot) ?? null;
}
