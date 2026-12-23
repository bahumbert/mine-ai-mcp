/**
 * The shared scene and helpers of the boat rides the server moves the rider out of (`boat-moved-off.test.ts` and
 * `boat-moved-off-place.test.ts`): the packets in the order the real server sent them, the seat watches of the runtime, and
 * the assertions each row ends with. Plan 2026-12-21-boat-ride-moved-off Task 2; the list order is the scene's measurement
 * (`position to set_passengers`, 3 runs each, 15 to 207 ms at 20 tps and 30 to 70 ms at 10).
 */
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { type FakeHarness, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { swingReadiness } from "../../survival/weapons/swing-readiness.js";
import { serverTickPace } from "../../world/server-tick-pace.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import type { CrossingResult } from "./boat-crossing.js";
import { SEATED_BOAT_ID, mountedSea, type SeaOptions, vehicleMoves } from "./boat-fixtures.test.js";
import { watchServerSeat } from "./server-seat-watch.js";
import { watchVehicle } from "./vehicle-sync.js";

export const AHEAD = { x: 0, z: 1 };
/** The moved-off result's own words (Design 5): what the scene's driver and the model read. */
export const MOVED_OFF = /^rode \d+ blocks by boat until the server moved the bot out of it, to -?\d+ -?\d+ -?\d+; the boat (floats at -?\d+ -?\d+, \d+ blocks away|is gone from view|was picked back up|was hit but not picked back up); the next movement starts from where the bot stands$/;
/** 100 blocks off, past the sea: where a `/tp` puts her. */
export const FAR = new Vec3(100.5, 63, 100.5);
/** The slowest `position` to `set_passengers` gap measured (207 ms at 20 tps), rounded up to a clock slice. */
export const SLOWEST_LIST_GAP_MS = 250;
/** The ride steps once per 50 ms: after this many ms the ride has gone on a while. */
export const RIDING_MS = 1_000;

export interface Readers {
  readonly bot: (event: string) => number;
  readonly client: (event: string) => number;
}

/** A seated bot on a mocked clock with the runtime's seat watches running; `body` runs while the clock is installed. */
export async function inScene<T>(options: SeaOptions, body: (world: FakeHarness, added: Readers) => Promise<T>): Promise<T> {
  const world = await mountedSea(options);
  using _clock = world.clock.install();
  // The server-tick pace and the swing readiness the take-back's hits take lazily keep a death listener of their own: taken before the baseline.
  using _pace = serverTickPace(world.bot);
  using _readiness = swingReadiness(world.bot);
  const stopVehicleWatch = watchVehicle(world.bot);
  const seatWatch = watchServerSeat(world.bot);
  const added = { bot: listenersAddedSince(world.bot), client: listenersAddedSince(world.bot._client) };
  try {
    return await body(world, added);
  } finally {
    stopVehicleWatch();
    seatWatch.stop();
  }
}

/** What the server does for a `/tp` of the rider: she is off the boat on its side and the client hears the position (the list follows, or not). */
export function sendPositionOffTheBoat(world: FakeHarness, to: Vec3): void {
  world.server.freeRider(SEATED_BOAT_ID, world.bot.entity.id);
  world.server.sendPosition(to);
}

/** The passenger list without her, `gapMs` after the position (the measured order), or the boat removed, or nothing. */
export function thenTheList(world: FakeHarness, then: "list" | "boat removed" | "nothing", gapMs: number, onList: () => void = () => undefined): void {
  if (then === "nothing") return;
  world.clock.after(gapMs, () => {
    if (then === "list") world.bot._client.emit("set_passengers", { entityId: SEATED_BOAT_ID, passengers: [] });
    else world.entities.remove(SEATED_BOAT_ID);
    onList();
  });
}

/** The server hears the client's packet inside `write`, and its answer reaches the client later: after the write that called it, never inside it. */
export const afterTheWrite = (answer: () => void): void => queueMicrotask(answer);

/** The hits (`use_entity` with the attack mouse) the client sent at the boat: the mount's own use of it is not one. */
export const boatHits = (world: FakeHarness): number =>
  world.server.packets.filter((packet) => packet.name === "use_entity" && (packet.data as { mouse: number; target: number }).mouse === 1 && (packet.data as { target: number }).target === SEATED_BOAT_ID).length;

export const flatApart = (a: { x: number; z: number }, b: { x: number; z: number }): number => Math.hypot(a.x - b.x, a.z - b.z);

/**
 * The bot's place is the boat's, within two blocks: `place` is the bot's (a copy, taken when the point of the row is reached)
 * and `boat` the last `vehicle_move` the ride wrote (taken at the same point).
 */
export function assertPlaceWithBoat(place: Vec3, boat: Record<string, unknown> | undefined, when: string): void {
  assert.ok(boat !== undefined, `${when}: a vehicle_move was written`);
  const apart = flatApart(place, { x: boat.x as number, z: boat.z as number });
  assert.ok(apart < 2, `${when}: the bot ${place} is ${apart.toFixed(1)} blocks from the boat at x ${boat.x} z ${boat.z}`);
}

/** Each row's end: nothing left of the ride, and a clock that passes the stopped-server bound fires nothing. */
export async function assertNothingLeft(
  world: FakeHarness,
  added: Readers,
  options: { readonly physicsRuns?: boolean; readonly seated?: boolean } = {},
): Promise<void> {
  assert.equal(added.bot("dismount"), 0, "dismount");
  assert.equal(added.client("position"), 0, "position");
  assert.equal(added.bot("death"), 0, "death");
  assert.equal(added.bot("entityGone"), 0, "entityGone");
  assert.equal(added.client("vehicle_move"), 0, "vehicle_move");
  assert.equal(added.client("set_passengers"), 0, "set_passengers");
  // A rider who stays seated keeps the seated body-tick pace (src/runtime/body-ticks.ts: one 50 ms interval while seated, the
  // interval a ride without a get-off must keep for the next movement): that one timer is the bot's, not the ride's.
  assert.equal(world.clock.pendingGlobalTimers(), options.seated === true ? 1 : 0, "timers");
  // A body that walks on goes on writing its own positions: only the ride's listeners and timers are checked then.
  if (options.physicsRuns === true) return;
  const packets = world.server.packets.length;
  await world.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
  assert.equal(world.server.packets.length, packets, "nothing is written once the ride is over");
}

/** The ride stopped for good where the server put the bot: no write for the boat after `writesAtPacket`, the bot at `to`. */
export async function assertStoppedAt(world: FakeHarness, result: CrossingResult, to: Vec3, writesAtPacket: number): Promise<void> {
  await world.clock.advance(5_000);
  assert.equal(vehicleMoves(world).length, writesAtPacket, "no vehicle_move after the packet");
  assert.ok(flatApart(world.bot.entity.position, to) < 1, `the bot stands at the server's place, not the boat's: ${world.bot.entity.position}`);
  assert.equal(result.status, "failed", result.detail);
  assert.match(result.detail, MOVED_OFF);
  assert.equal(world.bot.physicsEnabled, true, "physics on");
  assert.equal(world.bot.vehicle, null, "the seat is forgotten");
}
