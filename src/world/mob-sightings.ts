/** Per-runtime records of where mob species were last loaded alive. */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";

const HERD_RADIUS = 16;
const HERD_TICKS = 1200;
const TICKS_PER_MINUTE = 1200;
type Sighting = { dimension: string; x: number; y: number; z: number; worldAge: number; count: number };
type MobSightings = ReturnType<typeof createMobSightings>;
const observers = new WeakMap<Bot, MobSightings>();

/** Record departures that were not deaths for the lifetime of a bot runtime. */
export function createMobSightings(bot: Bot) {
  const entries = new Map<string, Sighting>();
  const dead = new Set<number>();
  const onDead = (entity: Entity) => { dead.add(entity.id); };
  const onGone = (entity: Entity) => {
    if (dead.delete(entity.id)) return;
    const name = entity.name;
    const age = bot.time.age;
    if (!name || age == null || bot.registry.entitiesByName[name]?.id !== entity.entityType) return;
    const position = entity.position.floored();
    const count = Object.values(bot.entities).filter((other) => other.entityType === entity.entityType && other.isValid && !dead.has(other.id) && other.position.distanceTo(entity.position) <= HERD_RADIUS).length;
    const previous = entries.get(name);
    const sameHerd = previous && previous.dimension === bot.game.dimension && age >= previous.worldAge && age - previous.worldAge < HERD_TICKS && position.distanceTo(new Vec3(previous.x, previous.y, previous.z)) <= HERD_RADIUS;
    entries.set(name, { dimension: bot.game.dimension, x: position.x, y: position.y, z: position.z, worldAge: age, count: sameHerd ? Math.max(count, previous.count) : count });
  };
  bot.on("entityDead", onDead);
  bot.on("entityGone", onGone);
  const observer = {
    lastSeen(name: string, now: number | null) {
      const entry = entries.get(name);
      if (!entry || entry.dimension !== bot.game.dimension || now == null) return null;
      const { x, y, z, count, worldAge } = entry;
      return { x, y, z, distance: Math.round(bot.entity.position.distanceTo(new Vec3(x, y, z))), minutesAgo: Math.floor(Math.max(0, now - worldAge) / TICKS_PER_MINUTE), count };
    },
    dispose() { bot.off("entityDead", onDead); bot.off("entityGone", onGone); if (observers.get(bot) === observer) observers.delete(bot); },
  };
  observers.set(bot, observer);
  return observer;
}

/** Read the runtime-owned observer, when this bot has one. */
export function mobSightingsOf(bot: Bot): MobSightings | undefined { return observers.get(bot); }
