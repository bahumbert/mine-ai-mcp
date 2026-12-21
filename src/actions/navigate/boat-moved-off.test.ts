/**
 * A boat ride the server moves the rider out of (a `/tp`, a plugin), plan 2026-12-21-boat-ride-moved-off Task 2, rows a to n.
 * The packets are emitted here in the order the real server sent them (scenario `boat-ride-teleported`, runs of 2026-12-21,
 * Task 1): `position` first, then the passenger list without the bot, 15 to 207 ms later at 20 tps and 30 to 70 ms at 10
 * (`position to set_passengers` of the scene's result line, 3 runs each). The seat clear of a list is the runtime's own
 * (`watchVehicle`), running here as in the runtime next to `watchServerSeat`. A `teleportRider` answer of the fake with its
 * contract check is a backlog item of the master's: until then these tests emit the packets themselves.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { type FakeHarness, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { swingReadiness } from "../../survival/weapons/swing-readiness.js";
import { serverTickPace } from "../../world/server-tick-pace.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { BoatRide, crossByBoat, type CrossingResult } from "./boat-crossing.js";
import { SEATED_BOAT_ID, mountedSea, type SeaOptions, settled, shifts, theBoat, vehicleMoves } from "./boat-fixtures.test.js";
import { respondFromBoat } from "./boat-seated-response.js";
import { watchServerSeat } from "./server-seat-watch.js";
import { watchVehicle } from "./vehicle-sync.js";

const AHEAD = { x: 0, z: 1 };
/** The moved-off result's own words (Design 5): what the scene's driver and the model read. */
const MOVED_OFF = /^rode \d+ blocks by boat until the server moved the bot out of it, to -?\d+ -?\d+ -?\d+; the boat (floats at -?\d+ -?\d+, \d+ blocks away|is gone from view|was picked back up|was hit but not picked back up); the next movement starts from where the bot stands$/;
/** 100 blocks off, past the sea: where a `/tp` puts her. */
const FAR = new Vec3(100.5, 63, 100.5);
/** The slowest `position` to `set_passengers` gap measured (207 ms at 20 tps), rounded up to a clock slice. */
const SLOWEST_LIST_GAP_MS = 250;
/** The ride steps once per 50 ms: after this many ms the ride has gone on a while. */
const RIDING_MS = 1_000;

interface Readers {
  readonly bot: (event: string) => number;
  readonly client: (event: string) => number;
}

/** A seated bot on a mocked clock with the runtime's seat watches running; `body` runs while the clock is installed. */
async function inScene<T>(options: SeaOptions, body: (world: FakeHarness, added: Readers) => Promise<T>): Promise<T> {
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
function sendPositionOffTheBoat(world: FakeHarness, to: Vec3): void {
  world.server.freeRider(SEATED_BOAT_ID, world.bot.entity.id);
  world.server.sendPosition(to);
}

/** The passenger list without her, `gapMs` after the position (the measured order), or the boat removed, or nothing. */
function thenTheList(world: FakeHarness, then: "list" | "boat removed" | "nothing", gapMs: number, onList: () => void = () => undefined): void {
  if (then === "nothing") return;
  world.clock.after(gapMs, () => {
    if (then === "list") world.bot._client.emit("set_passengers", { entityId: SEATED_BOAT_ID, passengers: [] });
    else world.entities.remove(SEATED_BOAT_ID);
    onList();
  });
}

/** The server hears the client's packet inside `write`, and its answer reaches the client later: after the write that called it, never inside it. */
const afterTheWrite = (answer: () => void): void => queueMicrotask(answer);

/** The hits (`use_entity` with the attack mouse) the client sent at the boat: the mount's own use of it is not one. */
const boatHits = (world: FakeHarness): number =>
  world.server.packets.filter((packet) => packet.name === "use_entity" && (packet.data as { mouse: number; target: number }).mouse === 1 && (packet.data as { target: number }).target === SEATED_BOAT_ID).length;

const flatApart =(a: { x: number; z: number }, b: { x: number; z: number }) => Math.hypot(a.x - b.x, a.z - b.z);

/** Each row's end: nothing left of the ride, and a clock that passes the stopped-server bound fires nothing. */
async function assertNothingLeft(world: FakeHarness, added: Readers, options: { readonly physicsRuns?: boolean } = {}): Promise<void> {
  assert.equal(added.bot("dismount"), 0, "dismount");
  assert.equal(added.client("position"), 0, "position");
  assert.equal(added.bot("death"), 0, "death");
  assert.equal(added.bot("entityGone"), 0, "entityGone");
  assert.equal(added.client("vehicle_move"), 0, "vehicle_move");
  assert.equal(added.client("set_passengers"), 0, "set_passengers");
  assert.equal(world.clock.pendingGlobalTimers(), 0, "timers");
  // A body that walks on goes on writing its own positions: only the ride's listeners and timers are checked then.
  if (options.physicsRuns === true) return;
  const packets = world.server.packets.length;
  await world.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
  assert.equal(world.server.packets.length, packets, "nothing is written once the ride is over");
}

/** The ride stopped for good where the server put the bot: no write for the boat after the packet, the bot at `to`. */
async function assertStoppedAt(world: FakeHarness, result: CrossingResult, to: Vec3, writesAtPacket: number): Promise<void> {
  await world.clock.advance(5_000);
  assert.equal(vehicleMoves(world).length, writesAtPacket, "no vehicle_move after the packet");
  assert.ok(flatApart(world.bot.entity.position, to) < 1, `the bot stands at the server's place, not the boat's: ${world.bot.entity.position}`);
  assert.equal(result.status, "failed", result.detail);
  assert.match(result.detail, MOVED_OFF);
  assert.equal(world.bot.physicsEnabled, true, "physics on");
  assert.equal(world.bot.vehicle, null, "the seat is forgotten");
}

test("row a: a position 100 blocks off in the middle of the ride, and nothing else, ends the ride where the server put the bot", async () => {
  await inScene({}, async (world, added) => {
    let writesAtPacket = -1;
    let packetAt = 0;
    world.clock.after(RIDING_MS, () => {
      sendPositionOffTheBoat(world, FAR);
      writesAtPacket = vehicleMoves(world).length;
      packetAt = world.clock.now();
      // The client's last writes before the move were refused: the server's correction of the boat comes after the position (review B2).
      world.clock.after(50, () => world.bot._client.emit("vehicle_move", { x: 0.5, y: 62.52, z: 5, yaw: 0, pitch: 0 }));
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 60));
    assert.ok(world.clock.now() - packetAt < 4_000, "the get-off's own bound ends the rest");
    await assertStoppedAt(world, result, FAR, writesAtPacket);
    assert.match(result.detail, /the boat floats at -?\d+ -?\d+, \d+ blocks away; the next movement starts from where the bot stands$/, "the boat is still in view, far from her");
    await assertNothingLeft(world, added);
  });
});

test("row b: the position, then the list without the bot 250 ms later (the slowest measured): the list ends the ride, the same as row a", async () => {
  await inScene({}, async (world, added) => {
    let writesAtPacket = -1;
    world.clock.after(RIDING_MS, () => {
      sendPositionOffTheBoat(world, FAR);
      writesAtPacket = vehicleMoves(world).length;
      thenTheList(world, "list", SLOWEST_LIST_GAP_MS);
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 60));
    await assertStoppedAt(world, result, FAR, writesAtPacket);
    await assertNothingLeft(world, added);
  });
});

test("row c: the position, then the boat removed instead of a list: the same, the boat is gone from view", async () => {
  await inScene({}, async (world, added) => {
    let writesAtPacket = -1;
    world.clock.after(RIDING_MS, () => {
      sendPositionOffTheBoat(world, FAR);
      writesAtPacket = vehicleMoves(world).length;
      thenTheList(world, "boat removed", SLOWEST_LIST_GAP_MS);
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 60));
    await assertStoppedAt(world, result, FAR, writesAtPacket);
    assert.match(result.detail, /the boat is gone from view; the next movement starts from where the bot stands$/);
    await assertNothingLeft(world, added);
  });
});

test("row d: a move of 5 blocks, then the list: the list ends the ride and the boat 5 blocks off is hit for the take-back", async () => {
  await inScene({}, async (world, added) => {
    let to = new Vec3(0, 0, 0);
    let writesAtList = -1;
    world.clock.after(RIDING_MS, () => {
      // 5 blocks from the ride's own place (the ride keeps the bot's entity at it): under the 8-block limit of a far position.
      to = world.bot.entity.position.offset(5, 0, 0);
      sendPositionOffTheBoat(world, to);
      thenTheList(world, "list", SLOWEST_LIST_GAP_MS, () => { writesAtList = vehicleMoves(world).length; });
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 60));
    assert.equal(result.status, "failed", result.detail);
    assert.match(result.detail, MOVED_OFF);
    assert.equal(vehicleMoves(world).length, writesAtList, "no vehicle_move after the list");
    assert.ok(writesAtList > 0, "the ride went on until the list came");
    assert.ok(boatHits(world) > 0, "the boat within reach is hit");
    // The fake breaks the boat and does not hand its item to the bot: the text says what happened, not that it floats or was picked up.
    assert.match(result.detail, /the boat was hit but not picked back up/);
    // The server's place stands: the steps between the position and the list wrote nothing over it (review B1), and the text names it.
    assert.ok(flatApart(world.bot.entity.position, to) < 1, `the bot stands at the server's place ${to}, not the ride's copy: ${world.bot.entity.position}`);
    assert.ok(result.detail.includes(`to ${Math.floor(to.x)} ${Math.floor(to.y)} ${Math.floor(to.z)}`), result.detail);
    await assertNothingLeft(world, added);
  });
});

test("row e: the boat broken under her, no position: the ride ends where she is, physics on, the boat gone from view", async () => {
  await inScene({}, async (world, added) => {
    let writesAtBreak = -1;
    world.clock.after(RIDING_MS, () => {
      world.server.freeRider(SEATED_BOAT_ID, world.bot.entity.id);
      world.entities.remove(SEATED_BOAT_ID);
      writesAtBreak = vehicleMoves(world).length;
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 60));
    assert.equal(result.status, "failed", result.detail);
    assert.match(result.detail, MOVED_OFF);
    assert.match(result.detail, /the boat is gone from view; the next movement starts from where the bot stands$/);
    await world.clock.advance(5_000);
    assert.equal(vehicleMoves(world).length, writesAtBreak, "no vehicle_move after the boat is gone");
    assert.equal(world.bot.physicsEnabled, true);
    assert.equal(world.bot.vehicle, null);
    await assertNothingLeft(world, added);
  });
});

test("row f: a far position, then a list naming the bot again: nothing is written after the packet, the shift gets her off where she is", async () => {
  await inScene({}, async (world, added) => {
    let writesAtPacket = -1;
    world.clock.after(RIDING_MS, () => {
      sendPositionOffTheBoat(world, FAR);
      writesAtPacket = vehicleMoves(world).length;
      world.clock.after(100, () => {
        world.server.seatRider(SEATED_BOAT_ID, world.bot.entity.id);
        world.bot._client.emit("set_passengers", { entityId: SEATED_BOAT_ID, passengers: [world.bot.entity.id] });
      });
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 60));
    // The server seated her again, so the shift gets her off at the boat's top: where the server's last word puts her.
    await assertStoppedAt(world, result, world.server.serverPositionOf(world.bot.entity.id)!, writesAtPacket);
    assert.ok(shifts(world).includes(true), "the get-off's shift");
    await assertNothingLeft(world, added);
  });
});

test("row g: a position 7.9 blocks from the ride's place rides on, one 8.1 blocks away ends the ride", async () => {
  for (const [apart, endsTheRide] of [[7.9, false], [8.1, true]] as const) {
    await inScene({ landFromZ: 40 }, async (world, added) => {
      let writesAtPacket = -1;
      world.clock.after(RIDING_MS, () => {
        world.server.sendPosition(world.bot.entity.position.offset(apart, 0, 0));
        writesAtPacket = vehicleMoves(world).length;
      });
      const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
      if (endsTheRide) {
        assert.equal(result.status, "failed", `${apart}: ${result.detail}`);
        assert.match(result.detail, MOVED_OFF);
        assert.equal(vehicleMoves(world).length, writesAtPacket, `${apart}: no write after the packet`);
      } else {
        assert.equal(result.status, "crossed", `${apart}: ${result.detail}`);
        assert.ok(vehicleMoves(world).length > writesAtPacket, `${apart}: the ride went on`);
      }
      await assertNothingLeft(world, added);
    });
  }
});

// Row a is the 20 tps case; this is the slow server's.
test("row h: the move at 10 tps ends the ride the same", async () => {
  await inScene({ ticksPerSecond: 10 }, async (world, added) => {
    let writesAtPacket = -1;
    world.clock.after(RIDING_MS, () => {
      sendPositionOffTheBoat(world, FAR);
      writesAtPacket = vehicleMoves(world).length;
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 60));
    await assertStoppedAt(world, result, FAR, writesAtPacket);
    await assertNothingLeft(world, added);
  });
});

test("row h: with the server's clock stopped and the credit spent, the credit wait ends within 1 s of the move, and the get-off's own bound ends the rest", async () => {
  await inScene({}, async (world, added) => {
    const stoppedAt = 1_000;
    let packetAt = -1;
    let shiftAt = -1;
    world.server.onPacket("entity_action", () => { if (shiftAt < 0) shiftAt = world.clock.now(); });
    world.clock.after(stoppedAt, () => world.server.stop());
    // After 20 steps without a new world age the ride waits for the age; the move comes 3 s after the stop.
    world.clock.after(stoppedAt + 3_000, () => {
      sendPositionOffTheBoat(world, FAR);
      packetAt = world.clock.now();
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100, { getOffWallMs: 2_000 }));
    assert.equal(result.status, "failed", result.detail);
    assert.match(result.detail, MOVED_OFF);
    assert.ok(shiftAt >= packetAt && shiftAt - packetAt <= 1_000, `the get-off began ${shiftAt - packetAt} ms after the move`);
    await assertNothingLeft(world, added);
  });
});

test("row i: the move during the dig of the step cut into the bank: the dig is stopped, nothing more is dug, the moved-off result", async () => {
  await inScene({ landFromZ: 30, bankRise: 2 }, async (world, added) => {
    let dugAfter = -1;
    const stop = world.server.onPacket("block_dig", () => {
      stop();
      afterTheWrite(() => {
        sendPositionOffTheBoat(world, FAR);
        dugAfter = vehicleMoves(world).length;
      });
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
    assert.equal(result.status, "failed", result.detail);
    assert.match(result.detail, MOVED_OFF);
    assert.equal(vehicleMoves(world).length, dugAfter, "no write after the move");
    assert.equal(world.bot.blockAt(new Vec3(0, 64, 30))?.name, "stone", "the dig did not go on to the end");
    await assertNothingLeft(world, added);
  });
});

test("row i: the move on the way back to where the boat went in ends it: no write after the packet", async () => {
  await inScene({ loadedTo: 24 }, async (world, added) => {
    let last = 0;
    let triggered = false;
    let writesAtPacket = -1;
    world.server.onPacket("vehicle_move", (raw) => {
      const z = (raw as { z: number }).z;
      if (!triggered && z < last - 0.1) {
        triggered = true;
        afterTheWrite(() => {
          sendPositionOffTheBoat(world, FAR);
          writesAtPacket = vehicleMoves(world).length;
        });
      }
      last = Math.max(last, z);
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
    assert.ok(writesAtPacket > 0, "the ride came back");
    await assertStoppedAt(world, result, FAR, writesAtPacket);
    assert.doesNotMatch(result.detail, /rode back/);
    await assertNothingLeft(world, added);
  });
});

test("row i: the move while the ride stops its boat: the stop's wait ends at once and says nothing of an unconfirmed stop", async () => {
  await inScene({ landFromZ: 30 }, async (world, added) => {
    let previous = -1;
    let triggered = false;
    let packetAt = -1;
    let writesAtPacket = -1;
    let shiftAt = -1;
    world.server.onPacket("entity_action", () => { if (shiftAt < 0) shiftAt = world.clock.now(); });
    world.server.onPacket("vehicle_move", (raw) => {
      const z = (raw as { z: number }).z;
      if (!triggered && z === previous) {
        triggered = true;
        afterTheWrite(() => {
          sendPositionOffTheBoat(world, FAR);
          packetAt = world.clock.now();
          writesAtPacket = vehicleMoves(world).length;
        });
      }
      previous = z;
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
    assert.equal(result.status, "failed", result.detail);
    assert.match(result.detail, MOVED_OFF);
    assert.equal(vehicleMoves(world).length, writesAtPacket, "no stop is sent for the boat after the move");
    assert.ok(packetAt > 0 && shiftAt - packetAt <= 1_000, `the get-off began ${shiftAt - packetAt} ms after the move`);
    await assertNothingLeft(world, added);
  });
});

test("row i: the move during the get-off: no take-back is started, the moved-off result", async () => {
  await inScene({ landFromZ: 30 }, async (world, added) => {
    const stop = world.server.onPacket("entity_action", () => {
      stop();
      afterTheWrite(() => sendPositionOffTheBoat(world, FAR));
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
    assert.equal(result.status, "failed", result.detail);
    assert.match(result.detail, MOVED_OFF);
    assert.equal(boatHits(world), 0, "no hit on the boat");
    await assertNothingLeft(world, added);
  });
});

test("row i: the move on the last leg to the bank, before the cut: no dig is started", async () => {
  await inScene({ landFromZ: 30, bankRise: 2 }, async (world, added) => {
    let triggered = false;
    world.server.onPacket("vehicle_move", (raw) => {
      // The ride stops short of the bank at z 27.3 and steers its bow against it on a few more steps: the move comes on one of them.
      if (triggered || (raw as { z: number }).z < 28) return;
      triggered = true;
      // A move of 2 blocks and the list at once: she stays within reach of the bank, so a dig started now would be one she could make.
      afterTheWrite(() => {
        sendPositionOffTheBoat(world, world.bot.entity.position.offset(2, 0, 0));
        world.bot._client.emit("set_passengers", { entityId: SEATED_BOAT_ID, passengers: [] });
      });
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
    assert.ok(triggered, "the ride came to the bank");
    assert.equal(result.status, "failed", result.detail);
    assert.match(result.detail, MOVED_OFF);
    assert.equal(world.server.packets.filter((packet) => packet.name === "block_dig").length, 0, "no dig was started");
    await assertNothingLeft(world, added);
  });
});

for (const [apart, hit] of [[5, true], [7, false]] as const) test(`row i: a get-off that leaves her ${apart} blocks from the boat takes it back only within reach (6 blocks)`, async () => {
  await inScene({ landFromZ: 30 }, async (world, added) => {
    const stop = world.server.onPacket("entity_action", () => {
      stop();
      afterTheWrite(() => sendPositionOffTheBoat(world, world.bot.entity.position.offset(apart, 0, 0)));
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
    assert.equal(boatHits(world) > 0, hit, `${apart} blocks: ${result.detail}`);
    await assertNothingLeft(world, added);
  });
});

test("row i: a cancel during the take-back after a move stops the hits", async () => {
  await inScene({}, async (world, added) => {
    const controller = new AbortController();
    const stop = world.server.onPacket("use_entity", (raw) => {
      if ((raw as { mouse: number }).mouse !== 1) return;
      stop();
      afterTheWrite(() => controller.abort(new Error("cancelled in the take-back")));
    });
    world.clock.after(RIDING_MS, () => {
      sendPositionOffTheBoat(world, world.bot.entity.position.offset(5, 0, 0));
      thenTheList(world, "list", SLOWEST_LIST_GAP_MS);
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, controller.signal, 60));
    assert.equal(result.status, "failed", result.detail);
    assert.match(result.detail, MOVED_OFF);
    assert.equal(boatHits(world), 1, "the first hit was the last");
    await assertNothingLeft(world, added);
  });
});

test("row h: the credit wait that the move ends is no stall of the boat", async () => {
  await inScene({}, async (world) => {
    const ride = new BoatRide(world.bot, theBoat(world), AHEAD, world.bot.entity.position, undefined);
    world.clock.after(RIDING_MS, () => world.server.stop());
    world.clock.after(RIDING_MS + 3_000, () => sendPositionOffTheBoat(world, FAR));
    try {
      const across = await settled(world, ride.across(100));
      assert.equal(across.stoppedBy, "stopped");
      assert.equal(ride.movedOff, true);
      assert.equal(ride.stalled, false, "the wait ended by the move, not by a boat that made no progress");
    } finally {
      ride.close();
    }
  });
});

test("row j: a cancel in the same tick as the move: the moved-off result, not 'still seated'", async () => {
  await inScene({}, async (world, added) => {
    const controller = new AbortController();
    world.clock.after(RIDING_MS, () => {
      sendPositionOffTheBoat(world, FAR);
      controller.abort(new Error("cancelled at the move"));
    });
    const result = await settled(world, crossByBoat(world.bot, AHEAD, controller.signal, 60));
    assert.equal(result.status, "failed", result.detail);
    assert.match(result.detail, MOVED_OFF);
    assert.doesNotMatch(result.detail, /still seated/);
    await assertNothingLeft(world, added);
  });
});

test("row k: after a far position and after a far position with the list, the next movement's preparation frees nothing and a walk moves", async () => {
  for (const withList of [false, true]) {
    await inScene({ landFromZ: 40, physics: true }, async (world, added) => {
      const landing = new Vec3(0.5, 63, 50.5);
      world.clock.after(RIDING_MS, () => {
        if (withList) {
          sendPositionOffTheBoat(world, landing);
          thenTheList(world, "list", SLOWEST_LIST_GAP_MS);
        } else {
          world.server.sendPosition(landing);
        }
      });
      const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
      assert.equal(result.status, "failed", result.detail);
      await settled(world, prepareBotForMovement(world.bot, { cancel: () => undefined } as unknown as NavigationRuntime));
      const before = world.bot.entity.position.clone();
      world.bot.setControlState("forward", true);
      await world.clock.advance(1_000);
      world.bot.setControlState("forward", false);
      assert.ok(flatApart(world.bot.entity.position, before) > 1, `the walk moved (list ${withList})`);
      await assertNothingLeft(world, added, { physicsRuns: true });
    });
  }
});

test("row l: the move during a rowing leg away from a threat: the response reads the seat gone and the boat is not stopped", async () => {
  // The zombie stands 6 blocks behind the boat: out of melee reach, so the response rows away from it.
  const threatAt = new Vec3(0.5, 62.5, -2.5);
  await inScene({ entities: { 20: { name: "zombie", position: threatAt } } }, async (world, added) => {
    let writesAtPacket = -1;
    world.clock.after(RIDING_MS, () => {
      sendPositionOffTheBoat(world, FAR);
      writesAtPacket = vehicleMoves(world).length;
    });
    const outcome = await settled(world, respondFromBoat(world.bot, () => [{ id: 20, position: threatAt }], new AbortController().signal));
    assert.equal(outcome.outcome, "unseated");
    assert.equal(vehicleMoves(world).length, writesAtPacket, "no write after the move, and no stop sent");
    await assertNothingLeft(world, added);
  });
});

test("row n: a position at the server's seat with the largest lead, a vehicle_move 3 blocks back, and a death with its respawn are not a move off", async () => {
  await inScene({ landFromZ: 40 }, async (world, added) => {
    let writesAtPacket = -1;
    // The ride leads the server's boat by 20 steps of 0.35 blocks at most (STEPS_PER_TIME_PACKET x BOAT_STEP = 7 blocks).
    world.clock.after(RIDING_MS, () => {
      world.server.sendPosition(world.bot.entity.position.offset(0, 0, -7));
      writesAtPacket = vehicleMoves(world).length;
    });
    const lead = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
    assert.equal(lead.status, "crossed", lead.detail);
    assert.ok(vehicleMoves(world).length > writesAtPacket);
    await assertNothingLeft(world, added);
  });
  await inScene({ landFromZ: 40 }, async (world, added) => {
    world.clock.after(RIDING_MS, () => {
      const at = world.bot.entity.position;
      world.bot._client.emit("vehicle_move", { x: at.x, y: at.y - 0.5, z: at.z - 3, yaw: 0, pitch: 0 });
    });
    const corrected = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
    assert.equal(corrected.status, "crossed", corrected.detail);
    await assertNothingLeft(world, added);
  });
  await inScene({}, async (world, added) => {
    world.clock.after(RIDING_MS, () => {
      world.bot.emit("death");
      world.bot.emit("respawn");
    });
    const died = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 60));
    assert.match(died.detail, /died during the ride/);
    await assertNothingLeft(world, added);
  });
});
