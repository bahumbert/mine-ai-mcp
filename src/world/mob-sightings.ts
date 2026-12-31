/** Per-runtime records of where mob species were last loaded alive, several places per species. */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { caveReader } from "./cave.js";
import { isProtectedAnimal } from "./protected-animals.js";
import { HERD_RADIUS, type SightingPlace } from "./sighting-words.js";

export { SIGHTING_LEAD, describePlaces, sightingPlaceSchema } from "./sighting-words.js";
export type { SightingPlace };

const HERD_TICKS = 1200;
const TICKS_PER_MINUTE = 1200;
/** Owner's choice 2026-12-07 (O1 (c)): a fixed 192 blocks, horizontal, inclusive. Places farther are never kept. */
export const MAX_SIGHTING_DISTANCE = 192;
type Place = { dimension: string; x: number; y: number; z: number; worldAge: number; count: number; caveDepth?: number };
type MobSightings = ReturnType<typeof createMobSightings>;
const observers = new WeakMap<Bot, MobSightings>();

/** Horizontal distance in blocks between two floored positions (y is not counted). */
function horizontalBlocks(a: { x: number; z: number }, b: { x: number; z: number }): number {
  return Math.hypot(Math.floor(a.x) - Math.floor(b.x), Math.floor(a.z) - Math.floor(b.z));
}

/** True while an entity of `name` that is still loaded stands within the herd radius of `place`, horizontally. */
function herdLoadedAt(bot: Bot, isLoaded: (entity: Entity) => boolean, name: string, place: Place): boolean {
  const entityType = bot.registry.entitiesByName[name]?.id;
  if (entityType === undefined) return false;
  return Object.values(bot.entities).some((other) => other.entityType === entityType && isLoaded(other) && horizontalBlocks(other.position, place) <= HERD_RADIUS);
}

/** The places of `name` that stay after a move: other dimensions kept; this dimension's dropped when too far or reached with no herd loaded. */
function keptPlaces(bot: Bot, isLoaded: (entity: Entity) => boolean, name: string, list: Place[]): Place[] {
  const here = bot.entity.position;
  return list.filter((place) => {
    if (place.dimension !== bot.game.dimension) return true;
    const distance = horizontalBlocks(here, place);
    if (distance > MAX_SIGHTING_DISTANCE) return false;
    if (distance <= HERD_RADIUS && !herdLoadedAt(bot, isLoaded, name, place)) return false;
    return true;
  });
}

/**
 * An animal's cave depth: blocks from its floored feet up to the surface over it, when it stands under a cave roof of diggable
 * stone (the cave rule, `cave.ts`). A number: under a roof. null: read, and not under one (open ground, a bedrock roof, a mob
 * that is not an animal). undefined: the column cannot be read. One reader per reading (`cave.ts` keeps its minimum height and
 * its columns for its own life, so a long-lived one would go stale across a dimension change).
 */
function depthOf(bot: Bot, entity: Entity): number | null | undefined {
  const name = entity.name;
  if (!name || bot.registry.entitiesByName[name]?.type !== "animal") return null;
  const cell = entity.position.floored();
  const cave = caveReader(bot);
  cave.beginScan();
  const inside = cave.inCave(cell);
  if (inside === null) return undefined;
  if (!inside) return null;
  const surface = cave.surfaceAt(cell.x, cell.z);
  if (surface === null) return undefined;
  const roof = bot.blockAt(new Vec3(cell.x, surface, cell.z));
  if (roof === null) return undefined;
  return roof.diggable === false || surface <= cell.y ? null : surface - cell.y;
}

/** Record departures that were not deaths for the lifetime of a bot runtime. */
export function createMobSightings(bot: Bot) {
  const entries = new Map<string, Place[]>();
  const dead = new Set<number>();
  // The cave depth each animal read when it spawned in view: it stands in for a departure whose column cannot be read then (only that case).
  const spawnDepth = new Map<number, number>();
  const onSpawn = (entity: Entity) => {
    const depth = depthOf(bot, entity);
    if (typeof depth === "number") spawnDepth.set(entity.id, depth);
  };
  // A respawn or a login is a new world for the bot: the readings of the animals it saw before are not its readings.
  const forgetSpawns = () => { spawnDepth.clear(); };
  const onDead = (entity: Entity) => { dead.add(entity.id); spawnDepth.delete(entity.id); };
  // A herd is the animals a hunt may take: a protected animal is loaded but is neither counted nor keeps a place alive (review 2026-12-14 S1).
  const isLoaded = (entity: Entity) => entity.isValid && !dead.has(entity.id) && !isProtectedAnimal(bot, entity);

  /** Drops this species' places of the bot's dimension that are too far, or reached and found empty. */
  const prune = (name: string) => {
    const list = entries.get(name);
    if (!list || list.length === 0) return;
    const kept = keptPlaces(bot, isLoaded, name, list);
    if (kept.length > 0) entries.set(name, kept); else entries.delete(name);
  };

  const onGone = (entity: Entity) => {
    const spawn = spawnDepth.get(entity.id);
    spawnDepth.delete(entity.id);
    if (dead.delete(entity.id)) return;
    if (isProtectedAnimal(bot, entity)) return;
    const name = entity.name;
    const age = bot.time.age;
    if (!name || age == null || bot.registry.entitiesByName[name]?.id !== entity.entityType) return;
    const position = entity.position.floored();
    const distanceFromBot = horizontalBlocks(position, bot.entity.position);
    if (distanceFromBot <= HERD_RADIUS || distanceFromBot > MAX_SIGHTING_DISTANCE) return;
    const count = Object.values(bot.entities).filter((other) => other.entityType === entity.entityType && isLoaded(other) && other.position.distanceTo(entity.position) <= HERD_RADIUS).length;
    const list = entries.get(name) ?? [];
    const herd = list.find((place) => place.dimension === bot.game.dimension && position.distanceTo(new Vec3(place.x, place.y, place.z)) <= HERD_RADIUS);
    const sameHerd = herd !== undefined && age >= herd.worldAge && age - herd.worldAge < HERD_TICKS;
    // A herd keeps a cave reading only when the place it joins has one too: a surface place and a cave one make a place with none.
    const now = depthOf(bot, entity);
    const departed = now === undefined ? spawn : (now ?? undefined);
    const caveDepth = herd !== undefined && herd.caveDepth === undefined ? undefined : departed;
    const place: Place = { dimension: bot.game.dimension, x: position.x, y: position.y, z: position.z, worldAge: age, count: sameHerd ? Math.max(count, herd.count) : count, ...(caveDepth === undefined ? {} : { caveDepth }) };
    entries.set(name, [place, ...list.filter((other) => other !== herd)]);
  };

  const onMove = () => { for (const name of entries.keys()) prune(name); };
  bot.on("entitySpawn", onSpawn);
  bot.on("entityDead", onDead);
  bot.on("entityGone", onGone);
  bot.on("move", onMove);
  bot.on("respawn", forgetSpawns);
  bot.on("login", forgetSpawns);
  const observer = {
    /** The kept places of `name` in the bot's dimension, newest first; empty when `now` is unknown. */
    places(name: string, now: number | null): readonly SightingPlace[] {
      prune(name);
      if (now == null) return [];
      return (entries.get(name) ?? [])
        .filter((place) => place.dimension === bot.game.dimension)
        .map(({ x, y, z, count, worldAge, caveDepth }) => ({ x, y, z, distance: Math.round(horizontalBlocks(bot.entity.position, { x, z })), minutesAgo: Math.floor(Math.max(0, now - worldAge) / TICKS_PER_MINUTE), count, ...(caveDepth === undefined ? {} : { caveDepth }) }));
    },
    /** Every species with kept places in the bot's dimension, sorted by name. */
    seen(now: number | null): readonly { species: string; places: readonly SightingPlace[] }[] {
      return [...entries.keys()].sort()
        .map((species) => ({ species, places: observer.places(species, now) }))
        .filter((entry) => entry.places.length > 0);
    },
    dispose() { bot.off("entitySpawn", onSpawn); bot.off("entityDead", onDead); bot.off("entityGone", onGone); bot.off("move", onMove); bot.off("respawn", forgetSpawns); bot.off("login", forgetSpawns); if (observers.get(bot) === observer) observers.delete(bot); },
  };
  observers.set(bot, observer);
  return observer;
}

/** Read the runtime-owned observer, when this bot has one. */
export function mobSightingsOf(bot: Bot): MobSightings | undefined { return observers.get(bot); }
