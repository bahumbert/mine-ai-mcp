/**
 * The server's answer to food held in the main hand, as contract check `animal-tempt-follow` measured it on the real 1.21.4 server
 * (Mine Labs 2026-12-14, 3 runs at 20 tps and 3 at 10; facts `animal-farm.md` "Tempt and follow"): a grown animal whose food the bot holds
 * walks toward it, and keeps 2.11 blocks from it (60 of 60 readings). Each server tick it moves PACE blocks (0.102 to 0.134 at 20 tps, 0.087
 * to 0.151 at 10; the fake takes 0.125, in that span, which gives the 21 to 25 and 38 to 41 ticks the catch-up took) and the client hears
 * the move as the game's position packet. A cow 6, 9 and 10 blocks away came in every trial at both rates, 11 and 12 in 1 to 3 of 6, so the
 * fake's range is 10.05, just past the largest that always came (the limit between 10 and 11 is **unverified**). Two cows stopped outside a 1-wide
 * open doorway (b1c E, b1e J: 12 of 12); the fake holds an animal entering it while another tempted one stands on its side within 2 blocks
 * (that reach is **unverified**), and a 2-wide doorway lets them through. A young chicken came for seeds exactly as a grown animal does (5 of 5), so the
 * fake does not tell ages apart. A fence ring with a gap let a cow round the end of a 5-cell wall by a path 1.18 to 1.19 times the straight one
 * (6 of 6): the fake routes round obstacles by cell centres (its path length is not measured).
 * The open gate (facts `animal-farm.md` "The open gate"): a bot 3.0 blocks inside the gate plane got the cow in 18 of 18 at each rate (arm A),
 * a bot 2.0 blocks from it kept the cow outside, the 2.11 stand-off, in 6 of 6 at each rate (arm B); the fake lets the animal through an open gate.
 * Not measured, so the fake's convention (each marked in the code): the food leaving the hand stops the walk at the next tick (the check only
 * bounds the delay at 19 ticks: 6 of 6 at 20 tps and 5 of 6 at 10 stopped within it, and one 10-tps trial came 3.45 blocks nearer after it); an animal with no way to the bot stands (the
 * real one may walk to the fence); fence climbing, steps up and down, jumps, water and falls (the animal keeps its height); the path's shape and the yaw (the look of
 * the move); a follower beyond range already following (it stands); the range is read on the horizontal gap (the game's may be 3D); an animal with
 * NoAI stands still for a held food (**unverified**: no recorded run holds food near a NoAI animal; the real checks `animal-feed-love` and
 * `animal-breed-young` summon NoAI animals with wheat carried, and the master's contract run settles it).
 * The fake stops a follower at once when the food leaves the hand, as the trials did within 19 ticks; the one 10-tps trial that came 3.45 blocks
 * nearer after the switch (cause unknown, facts `animal-farm.md`) is not reproduced: a test green on this fake does not show the real animal stops.
 * The animal's position is the server's: the fake keeps it as it is, the client hears the move to 1/4096 of a block (`entity_move_look`).
 */
import { createRequire } from "node:module";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { isHeadPassable, isPassable, isStandableTop } from "../../navigation/world/block-geometry.js";
import { liveBlockReader } from "../../navigation/mineflayer/world.js";
import { isFoodOf, tagsOfItemFor } from "../../world/animal-food.js";
import { serverTagsOf } from "../../world/server-tags.js";
import type { FakeBot } from "./fake-bot.js";
import { onServerTick } from "./fake-bot-server-ticks.js";
import type { FakeServer } from "./fake-server.js";

const require = createRequire(import.meta.url);
const { toNotchianYaw, fromNotchianYawByte } = require("mineflayer/lib/conversions") as { toNotchianYaw(yaw: number): number; fromNotchianYawByte(byte: number): number };

/** Just past the largest start gap that came in every trial at both rates (facts `animal-farm.md` "Tempt and follow": 10 blocks, 6 of 6 each rate; 11 and 12 came in 1 to 3 of 6). **(unverified)** between 10 and 11 the fake's bound is a guess there. */
const TEMPT_RANGE = 10.05;
/** A tempted animal on the entering animal's side of a 1-wide doorway, within this many blocks of its centre, holds the animal at it (facts `animal-farm.md` "The open gate" arm E: two cows stopped outside, 12 of 12; `animal-pen-exit.md` "Out of the pen" arm J: inside 0 of 12 at 10 tps). The reach is **unverified**: the real pair's spacing at the doorway was not measured. */
const PAIR_REACH = 2;
/** The distance a follower keeps from a bot standing with the food (facts: 2.11 blocks, 60 of 60). */
const STAND_OFF = 2.11;
/**
 * Blocks a server tick on a walk behind the bot: inside the measured spans (20 tps 0.102 to 0.134, 10 tps 0.087 to 0.151). The span is a displacement over
 * a walk that starts and stops, so the steady pace is above its middle: the catch-up facts fit 0.125 (21 to 25 ticks after a lag of 5.4 to 5.7 at 20 tps, 38 to
 * 41 after 7.7 to 7.9 at 10), where the middle of the span (0.116) gave 27 and 45 and its top (0.130) gave 20 and 40.
 */
const PACE = 0.125;
/** A position packet counts a move in 1/4096 of a block (`entity_move_look`; the fireballs' packets are the same). */
const POSITION_UNIT = 4_096;
/** The cells round a route the search looks at beyond the box of the animal and the bot (a wall's end must fit). */
const SEARCH_MARGIN = 6;
/** The yaw packet is a byte: 256 steps of a turn. */
const YAW_STEPS = 256;
const NEIGHBOURS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const;

export interface TemptOptions {
  /** Test data, labelled so (production code never reads it): the foods by animal name, instead of the game's `<animal>_food` item tag. */
  readonly foods?: Readonly<Record<string, readonly string[]>>;
}

export interface TemptParts {
  readonly bot: FakeBot;
  readonly server: FakeServer;
  /** Whether the animal has NoAI: the game's AI goals, tempt included, do not run for it, so it stands still (**unverified**, see the header). Absent: none has. */
  readonly hasNoAI?: (entity: Entity) => boolean;
}

/** What the fake knows of one animal: where the server has it, and the client's position at the last packet. */
interface Follower {
  server: Vec3;
  told: Vec3;
}

type Cell = readonly [number, number];

/** Whether `item` is the food of `animal`: the test's list, else the game's tag; an answer is kept until the server's tags change. */
function createFoodTest(bot: FakeBot, options: TemptOptions): (animal: string, item: string) => boolean {
  const cache = new Map<string, boolean>();
  const itemNames = Object.keys(bot.registry.itemsByName);
  const tagsOfItem = tagsOfItemFor(bot);
  let tagsSeen: unknown;
  return (animal, item) => {
    const tags = serverTagsOf(bot);
    if (tags !== tagsSeen) {
      cache.clear();
      tagsSeen = tags;
    }
    const key = `${animal}|${item}`;
    let food = cache.get(key);
    if (food === undefined) {
      const named = options.foods?.[animal];
      food = named !== undefined ? named.includes(item) : isFoodOf(animal, item, itemNames, tagsOfItem);
      cache.set(key, food);
    }
    return food;
  };
}

/** The ground the animals walk: cells open at body height with a floor under them, read from the bot's world (navigation's own reading of a block). */
function createWalker(bot: FakeBot) {
  const read = liveBlockReader(bot);
  const walkable = new Map<string, boolean>();
  let level = 0;
  /** The animal's body (two cells high) fits in the cell and a floor is under it. An open gate has no collision shape, so it is walkable: the real cow entered through one 18 of 18 at each rate from 3.0 blocks inside (facts `animal-farm.md` "The open gate", arm A). */
  const cellWalkable = (x: number, z: number): boolean => {
    const key = `${x},${z}`;
    let open = walkable.get(key);
    if (open === undefined) {
      open = isPassable(read(x, level, z)) && isHeadPassable(read(x, level + 1, z)) && isStandableTop(read(x, level - 1, z));
      walkable.set(key, open);
    }
    return open;
  };
  /** A box of the animal's width centred on the point stands on walkable cells only. */
  const boxWalkable = (point: Vec3, half: number): boolean =>
    [-half, half].every((dx) => [-half, half].every((dz) => cellWalkable(Math.floor(point.x + dx), Math.floor(point.z + dz))));
  const lineClear = (from: Vec3, to: Vec3, half: number): boolean => {
    const samples = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.z - from.z) / 0.25));
    for (let index = 0; index <= samples; index += 1) {
      const fraction = index / samples;
      if (!boxWalkable(new Vec3(from.x + (to.x - from.x) * fraction, from.y, from.z + (to.z - from.z) * fraction), half)) return false;
    }
    return true;
  };

  /** Cell centres from the animal's cell to the bot's, by the shortest walk over the walkable cells (8 ways; a diagonal needs both cells beside it). Null when the box has none. */
  const route = (from: Vec3, to: Vec3): Vec3[] | null => {
    const start: Cell = [Math.floor(from.x), Math.floor(from.z)];
    const goal: Cell = [Math.floor(to.x), Math.floor(to.z)];
    const box = {
      minX: Math.min(start[0], goal[0]) - SEARCH_MARGIN, maxX: Math.max(start[0], goal[0]) + SEARCH_MARGIN,
      minZ: Math.min(start[1], goal[1]) - SEARCH_MARGIN, maxZ: Math.max(start[1], goal[1]) + SEARCH_MARGIN,
    };
    const key = ([x, z]: Cell) => `${x},${z}`;
    const came = new Map<string, Cell | null>([[key(start), null]]);
    const queue: Cell[] = [start];
    for (let head = 0; head < queue.length; head += 1) {
      const [x, z] = queue[head]!;
      if (x === goal[0] && z === goal[1]) return centresOf(came, [x, z], from.y);
      for (const [dx, dz] of NEIGHBOURS) {
        const next: Cell = [x + dx, z + dz];
        if (next[0] < box.minX || next[0] > box.maxX || next[1] < box.minZ || next[1] > box.maxZ || came.has(key(next))) continue;
        if (!cellWalkable(...next) || (dx !== 0 && dz !== 0 && !(cellWalkable(x + dx, z) && cellWalkable(x, z + dz)))) continue;
        came.set(key(next), [x, z]);
        queue.push(next);
      }
    }
    return null;
  };

  return {
    /** A new tick: what the world holds may have changed. */
    newTick: () => walkable.clear(),
    /** The passage axis of a 1-wide gap at `cell` (`"z"`: walkable on both sides along z, walled along x; `"x"`: the reverse), else null. Only an open fence gate is such a gap here: a stone gap is not measured. */
    gapAxis(cell: Cell, y: number): "x" | "z" | null {
      level = Math.floor(y + 1e-6);
      const [x, z] = cell;
      if (!cellWalkable(x, z) || !(bot.blockAt(new Vec3(x, level, z))?.name ?? "").endsWith("fence_gate")) return null;
      if (cellWalkable(x, z - 1) && cellWalkable(x, z + 1) && !cellWalkable(x - 1, z) && !cellWalkable(x + 1, z)) return "z";
      if (cellWalkable(x - 1, z) && cellWalkable(x + 1, z) && !cellWalkable(x, z - 1) && !cellWalkable(x, z + 1)) return "x";
      return null;
    },
    /** Where an animal at `from` goes next toward `to`: straight when the way is clear, else the farthest cell of its route it can see. Null: no way. */
    heading(from: Vec3, to: Vec3, half: number): Vec3 | null {
      level = Math.floor(from.y + 1e-6);
      if (lineClear(from, to, half)) return to;
      const cells = route(from, to);
      if (cells === null) return null;
      return cells.slice(1).reverse().find((cell) => lineClear(from, cell, half)) ?? cells[1] ?? null;
    },
  };
}

/** The route's cell centres, walked back from the goal along where each cell was reached from. */
function centresOf(came: ReadonlyMap<string, Cell | null>, goal: Cell, y: number): Vec3[] {
  const cells: Vec3[] = [];
  for (let at: Cell | null = goal; at !== null; at = came.get(`${at[0]},${at[1]}`) ?? null) cells.unshift(new Vec3(at[0] + 0.5, y, at[1] + 0.5));
  return cells;
}

/** The length of a step from `from` along `direction` (unit) that stops at the stand-off from `target`, at most `PACE`. */
function stepLength(from: Vec3, direction: Vec3, target: Vec3): number {
  const offsetX = from.x - target.x;
  const offsetZ = from.z - target.z;
  const along = offsetX * direction.x + offsetZ * direction.z;
  const reach = along * along - (offsetX * offsetX + offsetZ * offsetZ - STAND_OFF * STAND_OFF);
  return reach < 0 ? PACE : Math.min(PACE, Math.max(0, -along - Math.sqrt(reach)));
}

/** The animal's server position to `server`, told to the client as the game's `entity_move_look` (to 1/4096 of a block, as `fake-bot-fireballs.ts` tells one) and filed on the client's entity as Mineflayer files it (`entities.js:341-351`). */
function tellMove(bot: FakeBot, entity: Entity, follower: Follower, direction: Vec3): void {
  const moved = { dX: Math.round((follower.server.x - entity.position.x) * POSITION_UNIT), dY: 0, dZ: Math.round((follower.server.z - entity.position.z) * POSITION_UNIT) };
  const yawByte = Math.round((toNotchianYaw(Math.atan2(-direction.x, -direction.z)) / 360) * YAW_STEPS) & (YAW_STEPS - 1);
  bot._client.emit("entity_move_look", { entityId: entity.id, ...moved, yaw: yawByte, pitch: 0, onGround: true });
  entity.position.translate(moved.dX / POSITION_UNIT, 0, moved.dZ / POSITION_UNIT);
  entity.yaw = fromNotchianYawByte(yawByte);
  follower.told = entity.position.clone();
  bot.emit("entityMoved", entity);
}

/** Give the animals of the fake the walk to a held food. */
export function installTemptAnswers(parts: TemptParts, options: TemptOptions = {}): void {
  const { bot, server } = parts;
  const isFood = createFoodTest(bot, options);
  const walker = createWalker(bot);
  const followers = new WeakMap<Entity, Follower>();

  /** The animal's server position: where the client last heard it, unless a test moved the client's entity since. */
  const followerOf = (entity: Entity): Follower => {
    const known = followers.get(entity);
    if (known !== undefined && known.told.distanceTo(entity.position) < 1 / POSITION_UNIT) return known;
    const fresh = { server: entity.position.clone(), told: entity.position.clone() };
    followers.set(entity, fresh);
    return fresh;
  };

  /** An animal of the bot's food, within the range of the held food (the animal may stand at the stand-off). */
  const isTempted = (entity: Entity, held: string): boolean => {
    if (entity === bot.entity || entity.isValid === false || parts.hasNoAI?.(entity) === true || bot.registry.entitiesByName[entity.name ?? ""]?.type !== "animal") return false;
    const gap = Math.hypot(entity.position.x - bot.entity.position.x, entity.position.z - bot.entity.position.z);
    return gap <= TEMPT_RANGE && isFood(entity.name!, held);
  };

  /**
   * Whether the step from `from` to `to` enters an open gate while exactly one other tempted animal stands on the entering animal's side of it, within PAIR_REACH of
   * its centre: the pair jams outside (b1c E, b1e J: 12 of 12 stopped; a 2-wide doorway let them through). Only that pair is measured: a third animal, or a doorway
   * that is not a gate, is not answered here (unverified), so it passes.
   */
  const jamsAtDoorway = (entity: Entity, from: Vec3, to: Vec3, held: string): boolean => {
    const cell: Cell = [Math.floor(to.x), Math.floor(to.z)];
    if (cell[0] === Math.floor(from.x) && cell[1] === Math.floor(from.z)) return false;
    const axis = walker.gapAxis(cell, from.y);
    if (axis === null) return false;
    const centre = new Vec3(cell[0] + 0.5, from.y, cell[1] + 0.5);
    const sideOf = (point: Vec3): number => Math.sign(axis === "z" ? point.z - centre.z : point.x - centre.x);
    const entering = sideOf(from);
    const partners = Object.values(bot.entities).filter((other) => {
      if (other === entity || !isTempted(other, held)) return false;
      const at = followerOf(other).server;
      return sideOf(at) === entering && Math.hypot(at.x - centre.x, at.z - centre.z) <= PAIR_REACH;
    });
    return partners.length === 1;
  };

  /** The animal's walk of one tick toward the bot. */
  const walk = (entity: Entity, held: string): void => {
    const follower = followerOf(entity);
    const goal = walker.heading(follower.server, bot.entity.position, entity.width / 2);
    if (goal === null) return;
    const length = Math.hypot(goal.x - follower.server.x, goal.z - follower.server.z);
    if (length === 0) return;
    const direction = new Vec3((goal.x - follower.server.x) / length, 0, (goal.z - follower.server.z) / length);
    const step = Math.min(stepLength(follower.server, direction, bot.entity.position), length);
    if (step <= 0) return;
    const next = follower.server.offset(direction.x * step, 0, direction.z * step);
    if (jamsAtDoorway(entity, follower.server, next, held)) return;
    follower.server = next;
    tellMove(bot, entity, follower, direction);
  };

  onServerTick(server, () => {
    const held = bot.heldItem?.name;
    if (held === undefined) return;
    walker.newTick();
    for (const entity of Object.values(bot.entities)) {
      if (!isTempted(entity, held)) continue;
      const gap = Math.hypot(entity.position.x - bot.entity.position.x, entity.position.z - bot.entity.position.z);
      if (gap > STAND_OFF) walk(entity, held);
    }
  });
}
