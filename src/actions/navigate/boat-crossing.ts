/**
 * Crossing deep open water by boat (spec 2026-10-04 deep-water-and-boats). Routes never set off across deep open
 * water (movement policy); when a route stops short and the straight way on crosses it, `navigate` says so, or, with a
 * boat carried, crosses here: the boat goes in from the shore, the bot rides it straight across, gets off a block
 * short of the far shore and takes the boat back.
 *
 * In vanilla the client drives a boat: the rider sends the boat's moves (`vehicle_move`) and the server checks them.
 * Mineflayer's `moveVehicle` only sends key presses, so the moves are sent here, at a boat's speed. Facts from the
 * 2026-10-04 prototype on 1.21.4: the boat is placed by `use_item` with the look aimed at the water 2.5 blocks or more
 * out (closer, it would touch the shore and is not placed); moves into the shore are refused ("moved wrongly"); the
 * server lets a passenger off on the shift it reads from `entity_action` and tells her nothing (run 14b, Mine Labs
 * 2026-10-17), so the get-off ends with the vehicle forgotten and physics resumed ({@link getOff}, in boat-get-off.ts).
 */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import { heldByBlockAt, liveBlockReader } from "../../navigation/index.js";
import { isDeepOpenWater, type WaterAt } from "../../navigation/world/deep-water.js";
import { blockHoldsWater, cutStep, lowBankAlong, SHORE_LOOKAHEAD, waterSurface } from "./boat-bank.js";
import { BOAT_REACH, boatsCarried, isBoatEntity, isBoatItemName, nearestBoat } from "./boat-entities.js";
import { getOff, type GetOffEnd } from "./boat-get-off.js";
import { movedOffDetail, watchMovedOff, type MovedOffWatch } from "./boat-moved-off.js";
import { type BoatLeft, boatLeftAfter, takeBoatBack, takeBoatBackReport } from "./boat-take-back.js";
import { MOUNT_WALL_MS, mountBoat } from "./boat-mount.js";
import { PLAYER_HALF_WIDTH } from "../../world/player-physics.js";
import { guardedBreak } from "../../world/chest-owner.js";
import { foreignRegionAt } from "../../world/protected-regions.js";
import { currentVehicle, ridersOf } from "./vehicle-sync.js";
import { SERVER_CLOCK_STOPPED_MS, waitForServerAnswer } from "../../world/world-age.js";
import { BOAT_STEP, BoatLegProgress, waitForBoatStep, type BoatStepCredit } from "./boat-server-progress.js";

/** The farthest one crossing goes: the edge of what is loaded is reached long before. */
const MAX_CROSSING = 512;
/** How close to the bank the boat comes before she gets off: its bow against it. */
const LANDING_GAP = 0.6;
/** How far along the straight way the water is looked for. */
const LINE_REACH = 160;
/** A boat is under her feet when its centre is this close to them... */
const BOAT_UNDER_FEET_WITHIN = 1.5;
/** ...and its origin (the bottom of its box) at most this far below them: a boat is 0.5625 high and rests 0.477 below the surface block's top (contract boat-follows-vehicle-move). */
const BOAT_UNDER_FEET_DEPTH = 1.2;
/** Half the width of a boat's box: 1.375 wide (fake-bot-vehicle.test.ts, from contract boat-follows-vehicle-move). */
const BOAT_HALF_WIDTH = 0.6875;

// The bank reads moved to boat-bank.ts; the importers of this module keep their names (boat-crossing.test.ts must not change).
export { cutStep, lowBankAlong } from "./boat-bank.js";

export interface DeepWaterLine {
  /** The last dry surface column before the deep water, where the boat goes in; null when the bot is already on it. */
  readonly shore: Vec3 | null;
  /** The first deep water column on the way, at its surface. */
  readonly start: Vec3;
  /** Deep water columns seen in a row from `start` (up to what is loaded). */
  readonly length: number;
  /** The far shore's first dry column, when loaded. */
  readonly farShore: Vec3 | null;
}

const isWater = (bot: Bot, x: number, y: number, z: number): boolean => {
  const block = bot.blockAt(new Vec3(x, y, z));
  return block !== null && blockHoldsWater(block);
};
const isAir = (name: string | undefined): boolean => name === "air" || name === "cave_air";

/**
 * Deep open water on the straight way from `from` toward `to` (horizontal), within {@link LINE_REACH} blocks of
 * loaded ground; null when there is none.
 */
export function deepWaterOnTheWay(bot: Bot, from: Vec3, to: { readonly x: number; readonly z: number }): DeepWaterLine | null {
  const waterAt: WaterAt = (x, y, z) => isWater(bot, x, y, z);
  const [dx, dz] = [to.x - from.x, to.z - from.z];
  const length = Math.hypot(dx, dz);
  if (length < 1) return null;
  const level = Math.floor(from.y);
  let shore: Vec3 | null = null;
  let start: Vec3 | null = null;
  let run = 0;
  for (let step = 0; step <= Math.min(length, LINE_REACH); step += 1) {
    const [x, z] = [Math.floor(from.x + (dx / length) * step), Math.floor(from.z + (dz / length) * step)];
    if (bot.blockAt(new Vec3(x, level, z)) === null) break;
    const surface = waterSurface(bot, x, z, level);
    const deep = surface !== null && isDeepOpenWater(waterAt, x, surface, z);
    if (deep) {
      start ??= new Vec3(x, surface, z);
      run += 1;
    } else if (start !== null) {
      // Back on land (or shallow water) after the deep water: the far shore.
      return { shore, start, length: run, farShore: new Vec3(x, level, z) };
    } else {
      shore = surface === null ? new Vec3(x, level, z) : shore;
    }
  }
  return start === null ? null : { shore, start, length: run, farShore: null };
}

/** How far around the start of the deep water a shore at the water's level is looked for. */
const SHORE_SEARCH = 12;

/**
 * Where to stand to put a boat in: the nearest dry cell, at the water's level (ground one block above the water's
 * surface at most), beside surface water, around where the deep water starts; null when there is none near. From a
 * cliff the water is out of reach (live 2026-10-04: 19 blocks below).
 */
export function launchSpot(bot: Bot, water: Vec3, searchRange = SHORE_SEARCH, acceptSpot: (spot: Vec3) => boolean = () => true): Vec3 | null {
  const surface = water.y;
  for (let ring = 0; ring <= searchRange; ring += 1) {
    const spots: Vec3[] = [];
    for (let dx = -ring; dx <= ring; dx += 1) {
      for (let dz = -ring; dz <= ring; dz += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
        const [x, z] = [water.x + dx, water.z + dz];
        for (const ground of [surface, surface + 1]) {
          const below = bot.blockAt(new Vec3(x, ground, z));
          const feet = bot.blockAt(new Vec3(x, ground + 1, z));
          const head = bot.blockAt(new Vec3(x, ground + 2, z));
          // Plain air at the feet and the head: a plant there is where the server's look ray stops, and the boat it
          // would put there is refused (live 2026-10-04: no angle placed one, not even on land, from a grassy shore).
          if (below?.boundingBox !== "block" || !isAir(feet?.name) || !isAir(head?.name)) continue;
          const besideWater = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([ox, oz]) => waterSurface(bot, x + ox!, z + oz!, surface + 1) === surface);
          const spot = new Vec3(x, ground + 1, z);
          if (besideWater && acceptSpot(spot)) spots.push(spot);
        }
      }
    }
    if (spots.length > 0) return spots.sort((a, b) => a.distanceTo(water) - b.distanceTo(water))[0]!;
  }
  return null;
}

export function carriesBoat(bot: Bot): boolean {
  return bot.inventory.items().some((item) => isBoatItemName(item.name));
}

export interface CrossingResult {
  readonly status: "crossed" | "failed";
  /** Net blocks gained along the requested direction, after server corrections. */
  readonly blocks: number;
  readonly detail: string;
  /** Still in the boat, out at sea where the ride stopped for want of land: no get-off, no ride back (owner, run 13). */
  readonly atSea?: boolean;
  /** Stopped by an abort, still seated in the stopped boat; the next movement gets off. */
  readonly interrupted?: boolean;
  /** Set when the take-back after the get-off left the boat: why, and what the hits measured (run 20: Dirk's 41 minutes left no word of it). */
  readonly boatLeft?: BoatLeft;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Puts the carried boat in the water toward `heading` (a unit vector), rides straight across, gets off a block short
 * of the far shore and takes the boat back. The bot stands at the shore, facing the water.
 */
export async function crossByBoat(bot: Bot, heading: { readonly x: number; readonly z: number }, signal?: AbortSignal, maxBlocks = MAX_CROSSING, timing: CrossingTiming = {}): Promise<CrossingResult> {
  const item = bot.inventory.items().find((stack) => isBoatItemName(stack.name));
  // Already in a boat (a ride cancelled, a stay at sea): ridden on from where it floats, with no launch and no mount.
  const seat = currentVehicle(bot);
  const riding = seat !== null && isBoatEntity(seat) ? seat : null;
  if (item === undefined && riding === null) return { status: "failed", blocks: 0, detail: "no boat is carried" };
  const origin = bot.entity.position.clone();
  const attempt = { tried: false };
  const boat = riding ?? (item === undefined ? null : await launchBoat(bot, item, heading, () => { attempt.tried = true; }));
  if (boat === null) {
    // A cell at her feet or head another owner keeps is why the water could not be reached: the detail names it.
    const kept = attempt.tried ? keptAtBody(bot) : null;
    return { status: "failed", blocks: 0, detail: `could not put the boat in the water here${kept === null ? "" : `: ${kept}; step a block aside and cross again`}` };
  }

  if (riding === null && !(await mountBoat(bot, boat, timing.mountWallMs ?? MOUNT_WALL_MS, signal))) {
    // The boat she put in the water is hers to take back (a boat left floating is lost to the next bot, and to her).
    await takeBoatBack(bot, boat, signal);
    return { status: "failed", blocks: 0, detail: "could not get into the boat" };
  }

  const ride = new BoatRide(bot, boat, heading, origin, signal, riding === null ? boat.position : origin);
  try {
    return await rideAndLand(bot, ride, signal, maxBlocks, timing);
  } finally {
    ride.close();
  }
}

/** The ride itself, from the seat to the far bank (or the stop), and the get-off; the caller closes the ride. */
async function rideAndLand(bot: Bot, ride: BoatRide, signal: AbortSignal | undefined, maxBlocks: number, timing: CrossingTiming): Promise<CrossingResult> {
  const interrupted = () => ride.died || signal?.aborted === true;
  const across = await ride.across(Math.min(maxBlocks, MAX_CROSSING));
  let stoppedBy = across.stoppedBy;
  // Stopped over water that is not deep (live 2026-10-04: shallows one or two deep, with stone islets): no bank is
  // needed, she gets off and the route wades on.
  if (stoppedBy === "" && !interrupted() && !ride.movedOff && ride.deepUnder()) stoppedBy = await ride.toBank();
  // No land by the distance asked for, on deep water: she stays there, in her boat (owner, run 13: bots rode back to their
  // start; the target is where the model's next order starts from). Any other stop that is not ashore and is out on deep
  // water (the water ahead not loaded, a bank step that could not be cut) goes back the way it came, to where the boat
  // went in, rather than stranded there.
  const staysAtSea = (across.noLand || ride.stalled) && ride.deepUnder();
  if (!staysAtSea && stoppedBy !== "" && stoppedBy !== "stopped" && !interrupted() && ride.deepUnder()) {
    await ride.back();
    stoppedBy += "; rode back to where the boat went in";
  }
  // The server moved her out of the ride (checked before a cancel or a death: a cancel in the same tick is no "still seated").
  if (ride.movedOff) return movedOffRide(bot, ride, signal, timing);
  // A cancel or a death ends the ride where it is, in the boat: a get-off in deep water would leave her swimming without
  // it (the next movement gets off and takes the boat back), and a boat she left in a death is nobody's to stop.
  if (interrupted()) return interruptedRide(bot, ride, signal, timing);
  const { x, y, z } = await ride.end();
  if (ride.movedOff) return movedOffRide(bot, ride, signal, timing);
  if (interrupted()) return interruptedRide(bot, ride, signal, timing);
  const ridden = Math.round(ride.ridden);
  if (staysAtSea) {
    return { status: "failed", blocks: ridden, atSea: true, detail: `rode ${ridden} blocks by boat and stays at sea in its boat at ${Math.floor(x)} ${Math.floor(z)} (${stoppedBy})` };
  }
  const { answered, ended } = await getOff(bot, timing.getOffWallMs === undefined ? {} : { wallMs: timing.getOffWallMs });
  // A death in the get-off that ends the ride is a death: no boat is taken back for a dead rider (its listener is gone by now).
  if (ride.died || ended === "died") return diedDuringRide(Math.round(ride.ridden));
  // The server moved her during the get-off: no boat is fetched for a ride that is over.
  if (ride.movedFar) return movedOffResult(bot, ride, signal, ended);

  // Only a boat within reach of where she stands now is hers to take back (else nothing goes to fetch it).
  const boat = nearestBoat(bot, new Vec3(x, y, z), BOAT_REACH, (entity) => entity.position.distanceTo(bot.entity.position) <= BOAT_REACH);
  const taken = await takeBoatBackReport(bot, boat, signal);
  const boatLeft = taken.carried ? undefined : boatLeftAfter(bot, taken, { boat, underFeet: boatUnderFeet(bot) !== null, cancelled: signal?.aborted === true });
  const kept = boatLeft === undefined ? "" : `; the boat was not picked back up: ${boatLeft.reason}`;
  const seated = answered ? "" : "; the server did not answer the get-off, she may still be seated in the boat";
  const detail = `rode ${ridden} blocks by boat${stoppedBy === "" ? "" : ` (${stoppedBy})`}${kept}${seated}`;
  return { status: stoppedBy === "" ? "crossed" : "failed", blocks: ridden, detail, ...(boatLeft !== undefined && { boatLeft }) };
}

/**
 * The result of a ride the server ended by moving the rider: she gets off where she is (the get-off ends the seat and turns
 * physics on in every case, a boat that kept her included), then {@link movedOffResult}.
 */
async function movedOffRide(bot: Bot, ride: BoatRide, signal: AbortSignal | undefined, timing: CrossingTiming): Promise<CrossingResult> {
  const { ended } = await getOff(bot, timing.getOffWallMs === undefined ? {} : { wallMs: timing.getOffWallMs });
  return movedOffResult(bot, ride, signal, ended);
}

/**
 * The moved-off result once she is off: the boat is taken back only when it is in view and within reach of where she stands
 * now. A death, in the ride or in the get-off that ended it, keeps its own result (the get-off's end is read too: the ride's
 * death listener is gone once it has stopped).
 */
async function movedOffResult(bot: Bot, ride: BoatRide, signal: AbortSignal | undefined, ended: GetOffEnd): Promise<CrossingResult> {
  const blocks = Math.round(ride.ridden);
  if (ride.died || ended === "died") return diedDuringRide(blocks);
  // The boat she just left within reach of where she stands now, else the one under her feet: as any get-off's take-back finds it.
  const boat = boatToTakeBack(bot, ride.boat);
  const taken = boat === null ? null : await takeBoatBackReport(bot, boat, signal);
  return { status: "failed", blocks, detail: movedOffDetail(bot, blocks, ride.boat, taken) };
}

/** The result of a ride she died in: the boat is nobody's to take back, so nothing is written for it after the death. */
function diedDuringRide(blocks: number): CrossingResult {
  return { status: "failed", blocks, detail: `rode ${blocks} blocks by boat and died during the ride` };
}

/** The result of a ride an abort or a death cut short: still seated in the stopped boat, or dead. */
async function interruptedRide(bot: Bot, ride: BoatRide, signal: AbortSignal | undefined, timing: CrossingTiming): Promise<CrossingResult> {
  const blocks = Math.round(ride.ridden);
  if (ride.died) return diedDuringRide(blocks);
  const { x, z } = await ride.end();
  if (ride.died) return diedDuringRide(blocks);
  if (ride.movedOff) return movedOffRide(bot, ride, signal, timing);
  const reason = signal?.reason instanceof Error ? signal.reason.message : String(signal?.reason);
  const detail = `rode ${blocks} blocks by boat and was stopped (${reason}); still seated in its boat at ${Math.floor(x)} ${Math.floor(z)}, the next movement gets off and takes the boat back`;
  return { status: "failed", blocks, atSea: ride.deepUnder(), interrupted: true, detail };
}

/** Test knobs: the wall-clock bounds of the two waits of a crossing. */
export interface CrossingTiming {
  readonly mountWallMs?: number;
  readonly getOffWallMs?: number;
}

/**
 * The carried boat put in the water toward `heading`, or null. Placed by the look: aimed at the water surface 2.5
 * blocks out or more (closer, it would touch the shore), the way on first, then turning away from it as the shore
 * allows (live 2026-10-04: straight on was the shore bend).
 */
export async function launchBoat(bot: Bot, item: Item, heading: { readonly x: number; readonly z: number }, onTry?: () => void): Promise<Entity | null> {
  await bot.equip(item, "hand");
  // A plant at the feet or the head stops the server look ray: cleared first.
  for (const dy of [0, 1]) {
    const plant = bot.blockAt(bot.entity.position.floored().offset(0, dy, 0));
    // A plant in another owner's region stays (ADR-012), and so does a guarded cell of another owner's (a chest, a door, a
    // sign's support): the launch looks for another heading, as with any plant left.
    if (plant !== null && foreignRegionAt(bot, plant.position) !== null) continue;
    if (plant !== null && guardedBreak(bot, plant.position) !== null) continue;
    if (plant !== null && !isAir(plant.name) && plant.name !== "water" && plant.boundingBox === "empty") await bot.dig(plant, true).catch(() => undefined);
  }
  await bot.equip(item, "hand");
  const eye = bot.entity.position.offset(0, 1.62, 0);
  const level = Math.floor(bot.entity.position.y);
  const tries: { readonly x: number; readonly z: number }[] = [];
  for (const turn of [0, 30, -30, 60, -60, 90, -90]) {
    const angle = (turn * Math.PI) / 180;
    const way = { x: heading.x * Math.cos(angle) - heading.z * Math.sin(angle), z: heading.x * Math.sin(angle) + heading.z * Math.cos(angle) };
    for (const distance of [2.5, 3, 3.5, 4]) tries.push({ x: eye.x + way.x * distance, z: eye.z + way.z * distance });
  }
  let attempts = 0;
  // Only the boat she puts in the water now: one already there (a player one) is not hers to take.
  const known = new Set(Object.values(bot.entities).map((entity) => entity.id));
  for (const at of tries) {
    if (attempts >= 6) break;
    const surface = waterSurface(bot, Math.floor(at.x), Math.floor(at.z), level);
    if (surface === null) continue;
    attempts += 1;
    onTry?.();
    await bot.lookAt(new Vec3(at.x, surface + 0.9, at.z), true);
    // Mineflayer turns the head a few degrees a tick, and the server places a boat by the look it last received
    // (live 2026-10-04: still 56 degrees off after 300 ms, nothing placed): the look is sent at once.
    bot._client.write("look", {
      yaw: (180 - (bot.entity.yaw * 180) / Math.PI),
      pitch: (-bot.entity.pitch * 180) / Math.PI,
      flags: { onGround: bot.entity.onGround, hasHorizontalCollision: false },
    });
    await sleep(150);
    const before = boatsCarried(bot);
    bot.activateItem();
    await sleep(100);
    bot.deactivateItem();
    await sleep(700);
    // Put in the water: a new boat by her, or one boat fewer carried (live 2026-10-07 on a modded server: the count
    // never dropped while her inventory was misread, and the boat placed went unseen).
    const appeared = nearestBoat(bot, bot.entity.position, 6, (entity) => !known.has(entity.id));
    const boat = appeared ?? (boatsCarried(bot) < before ? nearestBoat(bot, bot.entity.position, BOAT_REACH) : null);
    if (boat !== null) return boat;
  }
  return null;
}

/** The first cell at her feet or head that another owner keeps (guarded break), as `(x, y, z) <why>`, or null. */
export function keptAtBody(bot: Bot): string | null {
  for (const dy of [0, 1]) {
    const cell = bot.entity.position.floored().offset(0, dy, 0);
    // Air names nothing to leave: a standing sign's support reads as guarded air, and the sign itself is the cell to name.
    if (isAir(bot.blockAt(cell)?.name)) continue;
    const why = guardedBreak(bot, cell);
    if (why !== null) return `(${cell.x}, ${cell.y}, ${cell.z}) ${why}`;
  }
  return null;
}

/** Minecraft yaw (degrees) facing a horizontal unit vector. */
const yawOf = (way: { readonly x: number; readonly z: number }) => (Math.atan2(-way.x, way.z) * 180) / Math.PI;

/**
 * One ride in a boat she is in: the moves are sent here (`vehicle_move`), at a boat speed, at the water surface the
 * boat floats on. The server puts the boat back when a move runs it into something (live 2026-10-04: three "moved
 * wrongly" at a bank): the position is resynchronised, and only observed terrain ends the water leg.
 */
export class BoatRide {
  readonly #bot: Bot;
  readonly #heading: { readonly x: number; readonly z: number };
  readonly #signal: AbortSignal | undefined;
  readonly #position: { x: number; y: number; z: number };
  readonly #launch: { readonly x: number; readonly z: number };
  readonly #surfaceLevel: number;
  /** She died in the ride: the boat is hers no more, and nothing more is sent for it. */
  died = false;
  #corrected = false;
  #stalled = false;
  readonly #origin: Vec3;
  readonly #boat: Entity;
  /** Sees the server move the bot out of the ride: from the constructor to {@link close}, so a move during the get-off is seen too. */
  readonly #moved: MovedOffWatch;
  readonly #credit: BoatStepCredit = { age: undefined, steps: 0 };
  #ending: Promise<{ readonly x: number; readonly y: number; readonly z: number }> | undefined;
  readonly #onDeath = () => {
    this.died = true;
  };
  readonly #onCorrection = (packet: { readonly x: number; readonly y: number; readonly z: number }) => {
    // The server moved the bot: a late correction of the boat is not hers to write over the server's place.
    if (this.movedOff) return;
    this.#position.x = packet.x;
    this.#position.y = packet.y;
    this.#position.z = packet.z;
    this.#corrected = true;
    this.#bot.entity.position = new Vec3(packet.x, packet.y + 0.5, packet.z);
  };

  constructor(bot: Bot, boat: Entity, heading: { readonly x: number; readonly z: number }, origin: Vec3, signal: AbortSignal | undefined, start = boat.position) {
    this.#bot = bot;
    this.#heading = heading;
    this.#signal = signal;
    this.#position = { x: start.x, y: boat.position.y, z: start.z };
    this.#launch = { x: start.x, z: start.z };
    // The water the boat floats on (a boat sits lower than its surface block: floor(y) was a block under it, live).
    this.#surfaceLevel = waterSurface(bot, Math.floor(start.x), Math.floor(start.z), Math.floor(boat.position.y) + 1) ?? Math.floor(boat.position.y);
    this.#origin = origin.clone();
    this.#boat = boat;
    this.#moved = watchMovedOff(bot, () => this.#position);
    bot._client.on("vehicle_move", this.#onCorrection);
    bot.on("death", this.#onDeath);
  }

  /** The boat she rides. */
  get boat(): Entity { return this.#boat; }

  /** The server moved her out of the ride (a far position, or the seat gone): nothing more is written for the boat. A death keeps its own result. */
  get movedOff(): boolean { return !this.died && this.#moved.moved; }

  /** The server put her far from the ride (a far position): known after the get-off has forgotten the seat too. */
  get movedFar(): boolean { return !this.died && this.#moved.far; }

  /** Net displacement along the requested direction, after server corrections, never attempted steps. */
  get ridden(): number {
    return Math.max(0, (this.#position.x - this.#origin.x) * this.#heading.x + (this.#position.z - this.#origin.z) * this.#heading.z);
  }

  /** No new ground was gained within the monotonic progress window. */
  get stalled(): boolean { return this.#stalled; }

  /** The ride's listeners removed, the move-off watch included; every exit of a crossing ends here (`crossByBoat`'s and `rowBoat`'s `finally`). */
  close(): void {
    this.#unlisten();
    this.#moved.close();
  }

  /** The correction and death listeners: ended with the stop's server answer; the move-off watch lives on, through the get-off. */
  #unlisten(): void {
    this.#bot._client.removeListener("vehicle_move", this.#onCorrection);
    this.#bot.off("death", this.#onDeath);
  }

  /** Straight on until the shore is close ahead, the distance asked for is ridden, or she is stopped. */
  async across(maxBlocks: number): Promise<{ readonly stoppedBy: string; readonly noLand: boolean }> {
    const progress = new BoatLegProgress();
    while (true) {
      // No land by the distance asked for: never out on open sea with no end (live 2026-10-04: Vex, exploring 64 blocks,
      // rode 518 blocks of ocean and was stranded at its far side).
      if (this.ridden >= maxBlocks) return { stoppedBy: `no land within ${Math.round(this.ridden)} blocks that way`, noLand: true };
      if (this.#signal?.aborted || this.died || this.movedOff) return { stoppedBy: "stopped", noLand: false };
      if (this.#stalled || progress.stalled(this.ridden)) {
        this.#stalled = true;
        return { stoppedBy: "the boat made no progress; try another direction when the server responds", noLand: false };
      }
      const open = this.#waterAhead(SHORE_LOOKAHEAD);
      if (open === null) return { stoppedBy: "the water ahead is not loaded", noLand: false };
      if (!open) return { stoppedBy: "", noLand: false };
      this.#corrected = false;
      await this.#step(this.#heading);
      // A correction is a position, not a shore (P4 level-1 Task 12, 2026-11-09).
    }
  }

  /**
   * Up to the bank where it is low enough to climb (live 2026-10-04: a bank two blocks above the water held a swimmer
   * in it): along the shore to the nearest such place, then the bow against it; none along it, straight on, with a step
   * cut into the bank from the boat, as a player does. Returns why she is still out on deep water, or "".
   */
  async toBank(): Promise<string> {
    const heading = this.#heading;
    const offset = lowBankAlong(this.#bot, this.#position, heading, this.#surfaceLevel) ?? 0;
    const side = { x: -heading.z * Math.sign(offset), z: heading.x * Math.sign(offset) };
    await this.#steer(side, (along) => along < Math.abs(offset));
    await this.#steer(heading, (closer) => closer < SHORE_LOOKAHEAD + 4 && this.#waterAhead(LANDING_GAP) === true);
    if (this.movedOff) return "";
    // The dig races the move-off: the server moved her, so the bank is not hers to cut (the dig in progress is stopped).
    const cut = await Promise.race([
      cutStep(this.#bot, this.#position, heading, this.#surfaceLevel),
      this.#moved.whenMoved.then(() => { this.#bot.stopDigging(); return ""; }),
    ]);
    return cut !== "" && this.deepUnder() && !this.movedOff ? cut : "";
  }

  /** Open water {@link SHORE_LOOKAHEAD} blocks ahead on the way (false at a shore, or where it is not loaded). */
  waterAheadOpen(): boolean {
    return this.#waterAhead(SHORE_LOOKAHEAD) === true;
  }

  /** Rows up to `blocks` straight on while the water ahead is open; returns why it stopped ("" at the distance). */
  async row(blocks: number): Promise<string> {
    await this.#steer(this.#heading, (gone) => gone < blocks && this.waterAheadOpen() && currentVehicle(this.#bot) !== null);
    if (this.died) return "she died";
    if (this.movedOff) return "the server moved her out of the boat";
    return this.#signal?.aborted ? "stopped" : this.#stalled ? "the boat made no progress; try another direction when the server responds" : this.waterAheadOpen() ? "" : "a shore ahead";
  }

  /** Back the way it came, to where the boat went in. */
  async back(): Promise<void> {
    const left = Math.hypot(this.#launch.x - this.#position.x, this.#launch.z - this.#position.z);
    await this.#steer({ x: -this.#heading.x, z: -this.#heading.z }, (gone) => left - gone > 1);
  }

  /**
   * The ride over: brought to a stop, the same place sent a few ticks (let go moving, it drifts off: live 2026-10-04,
   * its item 16 blocks out from where she got off). Returns where the boat is.
   */
  end(): Promise<{ readonly x: number; readonly y: number; readonly z: number }> {
    return this.#ending ??= this.#stop();
  }

  /** Keep correction and death listeners until the stop has a bounded server answer. */
  async #stop(): Promise<{ readonly x: number; readonly y: number; readonly z: number }> {
    try {
      this.#corrected = false;
      // The server moved her: no stop is sent for a boat that is not hers to steer, and none is waited for.
      for (let tick = 0; tick < 4 && !this.died && !this.movedOff; tick += 1) {
        this.#bot._client.write("vehicle_move", { ...this.#position, yaw: yawOf(this.#heading), pitch: 0, onGround: false });
        await sleep(50);
      }
      const answer = await waitForServerAnswer(this.#bot, this.#bot.time?.age, {
        wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS, until: () => this.#corrected || this.died || this.movedOff,
      });
      if (answer === "stalled") throw new Error("[BOAT_STOP_UNCONFIRMED] The server did not answer the boat stop. The rider remains seated; retry movement when the server responds.");
      // Still seated: her place is the boat's even when a near position of the ride holds hers (the list will not follow it).
      if (!this.died && !this.movedOff) this.#placeAtBoat(this.#position);
      return { ...this.#position };
    } finally {
      this.#unlisten();
    }
  }

  /** Deep open water under the boat. */
  deepUnder(): boolean {
    return isDeepOpenWater((wx, wy, wz) => isWater(this.#bot, wx, wy, wz), Math.floor(this.#position.x), this.#surfaceLevel, Math.floor(this.#position.z));
  }

  /** Water `lookahead` blocks ahead on the way; null where it is not loaded. */
  #waterAhead(lookahead: number): boolean | null {
    const ahead = { x: Math.floor(this.#position.x + this.#heading.x * (lookahead + 0.7)), z: Math.floor(this.#position.z + this.#heading.z * (lookahead + 0.7)) };
    if (this.#bot.blockAt(new Vec3(ahead.x, this.#surfaceLevel, ahead.z)) === null) return null;
    return waterSurface(this.#bot, ahead.x, ahead.z, this.#surfaceLevel) !== null;
  }

  /** One leg toward `way`, while corrected progress is needed and the server keeps answering. */
  async #steer(way: { readonly x: number; readonly z: number }, more: (gone: number) => boolean): Promise<void> {
    this.#corrected = false;
    const start = { ...this.#position };
    const progress = new BoatLegProgress();
    const gone = () => (this.#position.x - start.x) * way.x + (this.#position.z - start.z) * way.z;
    while (more(gone()) && !this.#signal?.aborted && !this.died && !this.movedOff) {
      if (this.#stalled || progress.stalled(gone())) { this.#stalled = true; break; }
      if (this.#corrected && !this.waterAheadOpen()) break;
      await this.#step(way);
    }
  }

  async #step(way: { readonly x: number; readonly z: number }): Promise<void> {
    // The credit wait ends at the move-off too, and that is no stall of the boat.
    if (!(await waitForBoatStep(this.#bot, this.#credit, () => this.#signal?.aborted === true || this.died || this.movedOff))) {
      if (!this.movedOff) this.#stalled = true;
      return;
    }
    const position = this.#position;
    position.x += way.x * BOAT_STEP;
    position.z += way.z * BOAT_STEP;
    this.#bot._client.write("vehicle_move", { x: position.x, y: position.y, z: position.z, yaw: yawOf(way), pitch: 0, onGround: false });
    // Mineflayer does not move a passenger with its vehicle: kept where the boat is, unless the server has put her somewhere
    // (a position came in the ride, until its lapse): that place is hers, and the list that follows gets her off there.
    if (!this.#moved.placed) this.#placeAtBoat(position);
    await sleep(50);
  }

  /** Her client's place at the boat: the boat's place with her seat's height above it. */
  #placeAtBoat(boat: { readonly x: number; readonly y: number; readonly z: number }): void {
    this.#bot.entity.position = new Vec3(boat.x, boat.y + 0.5, boat.z);
  }
}

/**
 * A boat she stands on (not in): the server holds her up on the boat entity while her client, which sees only blocks,
 * sees water and air under her feet (run 20: Dirk 41 min by a shore, Vex 19 min a few blocks off deep water; run 17c:
 * Theo over water two deep; live 2026-10-10: Vex at sea). Standing on one pins every route, so any such boat is the one
 * to take back, whoever put it there and whatever she carries. Null when she is seated (the get-off comes first), when
 * a block holds her up or nothing is known of the cells under her ({@link heldByBlockAt}: a boat beside the bank she
 * stands on is not broken), and when the server's last passenger list for the boat names another rider
 * ({@link ridersOf}: another bot's or a player's boat).
 */
export function boatUnderFeet(bot: Bot): Entity | null {
  if (bot.entity.vehicle || bot.entities === undefined) return null;
  const feet = bot.entity.position;
  if (heldByBlockAt(liveBlockReader(bot), feet) !== false) return null;
  return nearestBoat(bot, feet, BOAT_UNDER_FEET_WITHIN, (boat) => feet.y >= boat.position.y && feet.y - boat.position.y < BOAT_UNDER_FEET_DEPTH && footprintOnBoat(feet, boat) && hasNoOtherRider(bot, boat));
}

/** Her footprint overlaps the boat's box horizontally: a boat beside her, or one she swims past, is not under her feet. */
function footprintOnBoat(feet: Vec3, boat: Entity): boolean {
  const reach = BOAT_HALF_WIDTH + PLAYER_HALF_WIDTH;
  return Math.abs(feet.x - boat.position.x) < reach && Math.abs(feet.z - boat.position.z) < reach;
}

/** Whether the server's last passenger list for this boat names nobody but her (none heard: nobody). */
function hasNoOtherRider(bot: Bot, boat: Entity): boolean {
  return ridersOf(bot, boat.id).every((id) => id === bot.entity.id);
}

/**
 * The boat to break after a get-off: the one she just left while it is within reach, whatever she carries (live
 * 2026-10-19, Cleo: with a second boat carried nothing broke the one she left, and the server kept her seated); else a
 * boat under her feet ({@link boatUnderFeet}).
 */
export function boatToTakeBack(bot: Bot, justLeft: Entity | null): Entity | null {
  const stillThere = justLeft !== null && bot.entities[justLeft.id] !== undefined && justLeft.position.distanceTo(bot.entity.position) <= BOAT_REACH;
  return stillThere ? justLeft : boatUnderFeet(bot);
}

