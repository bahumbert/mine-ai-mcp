/**
 * A boat ride the server ended by moving the rider (a `/tp`, a plugin; a portal: unverified): plan
 * 2026-12-21-boat-ride-moved-off. The ride writes the boat's place from its own copy each step, so after such a move it
 * wrote over the server's position, was refused each tick ("moved too quickly") and was kicked for floating 4 s later
 * (scenario `boat-ride-teleported`, 198 to 201 writes for the old place in the 120-tick hold at 20 and 10 tps).
 *
 * The server's order is `position` first, then the passenger list without the bot, 15 to 207 ms later (20 tps) or 30 to
 * 70 ms (10 tps); this watch ends the ride at the first of the two signs:
 * - a far `position`: one that puts the bot, flat, farther from the ride's place than the largest lead the ride may have over the
 *   server's boat ({@link MAX_RIDE_LEAD_BLOCKS}), plus a block. Latched. Not any `position`: the server sends one at each mount, at
 *   the seat, and `resumePhysics` feeds one at the bot's own place.
 * - the seat gone: the runtime's vehicle watch forgot the vehicle (a list without the bot, or the boat gone). A move nearer than
 *   the limit shows only here, and the steps go on for the few ticks until the list comes.
 */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { monotonicNow } from "../../utils/monotonic-clock.js";
import { serverPacedWallMs, serverTickDeadline, type ServerTickDeadline } from "../../world/world-age.js";
import { MAX_RIDE_LEAD_BLOCKS } from "./boat-server-progress.js";
import { currentVehicle, NO_TELEPORT } from "./vehicle-sync.js";

/** A server position farther than this from the ride's place is the server's word, not the boat's lead. */
const FAR_POSITION_BLOCKS = MAX_RIDE_LEAD_BLOCKS + 1;
/**
 * Server ticks a near position keeps the bot's place the server's: the passenger list that ends the ride follows it in 15 to
 * 207 ms (20 tps), so ten ticks is more than it needs. The window is the budget plus one time-packet interval (packet origin of
 * `serverTickDeadline`): it ends once the world age has moved 30 ticks from the position (about 1.5 s at 20 tps, 3 s at 10),
 * or 4.5 s of wall time with the server's clock stopped. After it the ride's steps write the
 * boat's place again (review s2 S1).
 */
export const PLACED_LAPSE_TICKS = 10;

export interface MovedOffWatch {
  /** The server moved the bot out of the ride: a far position (latched), or the seat gone. */
  readonly moved: boolean;
  /**
   * A real server position came in the ride (any distance), and its window ({@link PLACED_LAPSE_TICKS} plus a time-packet interval) has not passed yet: the bot's place is
   * the server's for that time, and the ride's steps write none of their own over it, so the get-off that follows a list
   * resumes physics where the server put her (review B1). Once they pass, the steps write the boat's place again (review s2 S1).
   */
  readonly placed: boolean;
  /** Only the far position, which stays known after the get-off has forgotten the seat. */
  readonly far: boolean;
  /** Settles (never rejects) at a far position or when the vehicle is forgotten: a dig that races it. */
  readonly whenMoved: Promise<void>;
  close(): void;
}

/** Watches one ride from the seat: `boatAt` is the ride's own place (its copy of the boat's), read at each position. */
export function watchMovedOff(bot: Bot, boatAt: () => { readonly x: number; readonly z: number }): MovedOffWatch {
  let far = false;
  let placedUntil: ServerTickDeadline | undefined;
  let settleMoved: () => void = () => undefined;
  const whenMoved = new Promise<void>((resolve) => { settleMoved = resolve; });
  // Heard after Mineflayer's own handler (registered at login), which has set the bot's place to the packet's. The position
  // `resumePhysics` feeds (`NO_TELEPORT`) is the client's own and never counts.
  const onPosition = (packet: { readonly teleportId: number }) => {
    if (packet.teleportId === NO_TELEPORT) return;
    placedUntil = serverTickDeadline(() => bot.time?.age, PLACED_LAPSE_TICKS, monotonicNow(), { origin: "packet", wallMs: serverPacedWallMs(PLACED_LAPSE_TICKS) });
    if (far) return;
    const at = bot.entity.position;
    const boat = boatAt();
    if (Math.hypot(at.x - boat.x, at.z - boat.z) <= FAR_POSITION_BLOCKS) return;
    far = true;
    settleMoved();
  };
  bot._client.on("position", onPosition);
  bot.on("dismount", settleMoved);
  return {
    get moved() { return far || currentVehicle(bot) === null; },
    get placed() { return placedUntil !== undefined && !placedUntil.passed(monotonicNow()); },
    get far() { return far; },
    whenMoved,
    close() {
      bot._client.off("position", onPosition);
      bot.off("dismount", settleMoved);
    },
  };
}

/** What the take-back that followed did, as far as the detail needs it. */
export interface TakeBackOutcome {
  readonly carried: boolean;
  readonly hits: number;
}

/**
 * What the model reads of a ride the server ended: the blocks ridden, where the bot is now, what is in view of the boat
 * (floating where, gone from view, picked back up or hit by the take-back and not picked up) and where the next movement
 * starts. No gender, no claim past what the client sees.
 */
export function movedOffDetail(bot: Bot, ridden: number, boat: Entity, takeBack: TakeBackOutcome | null = null): string {
  const at = bot.entity.position;
  const head = `rode ${ridden} blocks by boat until the server moved the bot out of it, to ${Math.floor(at.x)} ${Math.floor(at.y)} ${Math.floor(at.z)}`;
  const inView = bot.entities[boat.id];
  const boatText = takeBack?.carried === true ? "the boat was picked back up"
    : inView !== undefined ? `the boat floats at ${Math.floor(inView.position.x)} ${Math.floor(inView.position.z)}, ${Math.round(inView.position.distanceTo(at))} blocks away`
    : takeBack !== null && takeBack.hits > 0 ? "the boat was hit but not picked back up"
    : "the boat is gone from view";
  return `${head}; ${boatText}; the next movement starts from where the bot stands`;
}
