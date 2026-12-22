/**
 * A boat ride the server moves the rider out of (a `/tp`, a plugin), plan 2026-12-21-boat-ride-moved-off Task 2, rows a to s
 * without the place rows (`boat-moved-off-place.test.ts`), the deaths of the ride and its get-off (R8 S2). The packets are emitted here in the order the real server sent them (scenario
 * `boat-ride-teleported`, runs of 2026-12-21, Task 1): `position` first, then the passenger list without the bot, 15 to 207 ms
 * later at 20 tps and 30 to 70 ms at 10 (`position to set_passengers` of the scene's result line, 3 runs each). The seat clear of
 * a list is the runtime's own (`watchVehicle`), running here as in the runtime next to `watchServerSeat`. A `teleportRider` answer
 * of the fake with its contract check is a backlog item of the master's: until then these tests emit the packets themselves.
 * The bot's place (near positions, the stop, the lapse) is in `boat-moved-off-place.test.ts`; the scene is `boat-moved-off-fixtures.test.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { BoatRide, crossByBoat } from "./boat-crossing.js";
import { SEATED_BOAT_ID, settled, shifts, theBoat, vehicleMoves } from "./boat-fixtures.test.js";
import { respondFromBoat } from "./boat-seated-response.js";
import {
  AHEAD, FAR, MOVED_OFF, RIDING_MS, SLOWEST_LIST_GAP_MS, afterTheWrite, assertNothingLeft, assertStoppedAt, boatHits, flatApart,
  inScene, sendPositionOffTheBoat, thenTheList,
} from "./boat-moved-off-fixtures.test.js";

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

// Row h's 10 tps case: the move at 10 tps ends the ride the same.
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

// R:s2 S2: a death during the get-off that a far position started is the death's result, not a move's. The death listener of the
// ride is still on here (the ride has not stopped): this is the first of the two ways a death reaches the result.
for (const ticksPerSecond of [20, 10]) {
  test(`row p: a far position with no list, then a death while the get-off waits: the result is the death, no take-back (${ticksPerSecond} tps)`, async () => {
    await inScene({ ticksPerSecond }, async (world, added) => {
      world.clock.after(RIDING_MS, () => sendPositionOffTheBoat(world, FAR));
      world.clock.after(RIDING_MS + 500, () => world.bot.emit("death"));
      const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 60));
      assert.equal(result.status, "failed", result.detail);
      assert.match(result.detail, /^rode \d+ blocks by boat and died during the ride$/);
      assert.equal(boatHits(world), 0, "no hit on the boat");
      await assertNothingLeft(world, added);
    });
  });
}

// R:s2 S2, the second way: the move came during the ride's stop, which stopped listening for deaths, so the get-off's own
// death is the only one that can answer. Without its reading (`ended === "died"` in movedOffResult) the moved-off text returns.
for (const ticksPerSecond of [20, 10]) {
  test(`row p2: a far position during the ride's stop, then a death in the get-off: the result is the death (${ticksPerSecond} tps)`, async () => {
    await inScene({ ticksPerSecond, landFromZ: 30 }, async (world, added) => {
      let previous = -1;
      let triggered = false;
      world.server.onPacket("vehicle_move", (raw) => {
        const z = (raw as { z: number }).z;
        // The stop's first write repeats the last step's place: that is the move's cue (the stop has begun).
        if (!triggered && z === previous) {
          triggered = true;
          afterTheWrite(() => {
            sendPositionOffTheBoat(world, FAR);
            world.clock.after(500, () => world.bot.emit("death"));
          });
        }
        previous = z;
      });
      const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
      assert.ok(triggered, "the move came during the stop");
      assert.equal(result.status, "failed", result.detail);
      assert.match(result.detail, /^rode \d+ blocks by boat and died during the ride$/);
      assert.equal(boatHits(world), 0, "no hit on the boat");
      await assertNothingLeft(world, added);
    });
  });
}

// R:s2 S2: a death in the normal get-off (no move at all): the result is the death, the boat is not taken back.
for (const ticksPerSecond of [20, 10]) {
  test(`row s: a death in the get-off after a normal end is the death's result: no take-back (${ticksPerSecond} tps)`, async () => {
    await inScene({ ticksPerSecond, landFromZ: 30 }, async (world, added) => {
      const stop = world.server.onPacket("entity_action", () => {
        stop();
        afterTheWrite(() => world.bot.emit("death"));
      });
      const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
      assert.equal(result.status, "failed", result.detail);
      assert.match(result.detail, /^rode \d+ blocks by boat and died during the ride$/);
      assert.equal(boatHits(world), 0, "no hit on the boat");
      await assertNothingLeft(world, added);
    });
  });
}
