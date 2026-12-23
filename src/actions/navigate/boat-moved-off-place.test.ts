/**
 * The bot's place in a boat ride the server sent a position in (R8, review s2 S1): a near position keeps the bot's place the
 * server's for its window (`PLACED_LAPSE_TICKS` of `boat-moved-off.ts`, 10, plus one time-packet interval: 30 ticks from the position),
 * then the ride's steps write the boat's place again. The far bound (row g), the lead of 7 blocks (row n), the cancel inside
 * and after the window (the stop's own write, and the next ride from the seat), and the list that follows a near position
 * (the place holds until it). The scene and the helpers: `boat-moved-off-fixtures.test.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { serverPacedWallMs } from "../../world/world-age.js";
import { crossByBoat } from "./boat-crossing.js";
import { settled, vehicleMoves } from "./boat-fixtures.test.js";
import { PLACED_LAPSE_TICKS, watchMovedOff } from "./boat-moved-off.js";
import {
  AHEAD, RIDING_MS, assertNothingLeft, assertPlaceWithBoat, assertStoppedAt, flatApart, inScene, sendPositionOffTheBoat, thenTheList,
} from "./boat-moved-off-fixtures.test.js";

test("row g: a position 7.9 blocks from the ride's place rides on, one 8.1 blocks away ends the ride", async () => {
  for (const [apart, endsTheRide] of [[7.9, false], [8.1, true]] as const) {
    await inScene({ landFromZ: 40 }, async (world, added) => {
      let writesAtPacket = -1;
      // The bot's place and the boat's last write at the get-off's shift (the first entity_action), not at the end of the ride.
      let atShift: { readonly place: Vec3; readonly boat: Record<string, unknown> | undefined } | undefined;
      world.server.onPacket("entity_action", () => {
        atShift ??= { place: world.bot.entity.position.clone(), boat: vehicleMoves(world).at(-1) };
      });
      world.clock.after(RIDING_MS, () => {
        world.server.sendPosition(world.bot.entity.position.offset(apart, 0, 0));
        writesAtPacket = vehicleMoves(world).length;
      });
      const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
      if (endsTheRide) {
        assert.equal(result.status, "failed", `${apart}: ${result.detail}`);
        assert.match(result.detail, /until the server moved the bot out of it/);
        assert.equal(vehicleMoves(world).length, writesAtPacket, `${apart}: no write after the packet`);
      } else {
        assert.equal(result.status, "crossed", `${apart}: ${result.detail}`);
        assert.ok(vehicleMoves(world).length > writesAtPacket, `${apart}: the ride went on`);
        assert.ok(atShift !== undefined, `${apart}: the get-off's shift was written`);
        assertPlaceWithBoat(atShift.place, atShift.boat, `${apart} at the get-off`);
      }
      await assertNothingLeft(world, added);
    });
  }
});

test("row n: a position at the server's seat with the largest lead, a vehicle_move 3 blocks back, and a death with its respawn are not a move off", async () => {
  await inScene({ landFromZ: 40 }, async (world, added) => {
    let writesAtPacket = -1;
    let atShift: { readonly place: Vec3; readonly boat: Record<string, unknown> | undefined } | undefined;
    world.server.onPacket("entity_action", () => {
      atShift ??= { place: world.bot.entity.position.clone(), boat: vehicleMoves(world).at(-1) };
    });
    // The ride leads the server's boat by 20 steps of 0.35 blocks at most (STEPS_PER_TIME_PACKET x BOAT_STEP = 7 blocks).
    world.clock.after(RIDING_MS, () => {
      world.server.sendPosition(world.bot.entity.position.offset(0, 0, -7));
      writesAtPacket = vehicleMoves(world).length;
    });
    const lead = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 100));
    assert.equal(lead.status, "crossed", lead.detail);
    assert.ok(vehicleMoves(world).length > writesAtPacket);
    assert.ok(atShift !== undefined, "the get-off's shift was written");
    assertPlaceWithBoat(atShift.place, atShift.boat, "the lead of 7 blocks at the get-off");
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

// R:s2 S1: a near position's place is the server's only while the list can still follow. A cancel inside that window leaves the
// bot seated in its boat, so the place is the boat's at the cancel (the stop's own write) and the next ride from the seat starts at
// the boat. Cancels 1 s and 5 s after the position, at both rates (the window is 30 ticks: 1.5 s at 20 tps, 3 s at 10).
for (const ticksPerSecond of [20, 10]) {
  for (const cancelAfterMs of [1_000, 5_000]) {
    test(`row o: a near position of a rider who stays seated, a cancel ${cancelAfterMs} ms later: the bot's place is the boat's, and so is the next ride's start (${ticksPerSecond} tps)`, async () => {
      await inScene({ ticksPerSecond }, async (world, added) => {
        world.clock.after(RIDING_MS, () => world.server.sendPosition(world.bot.entity.position.offset(0, 0, -6)));
        const first = new AbortController();
        world.clock.after(RIDING_MS + cancelAfterMs, () => first.abort(new Error("cancelled")));
        const result = await settled(world, crossByBoat(world.bot, AHEAD, first.signal, 60));
        assert.match(result.detail, /still seated in its boat/, result.detail);
        assertPlaceWithBoat(world.bot.entity.position.clone(), vehicleMoves(world).at(-1), `the cancel ${cancelAfterMs} ms after the position`);
        // The boat's last place: where the first ride's stop left it, and where she still sits.
        const boatAt = vehicleMoves(world).at(-1);
        assert.ok(boatAt !== undefined, "the first ride wrote the boat's place");
        const writesBefore = vehicleMoves(world).length;
        const second = new AbortController();
        world.clock.after(2_000, () => second.abort(new Error("cancelled")));
        await settled(world, crossByBoat(world.bot, AHEAD, second.signal, 60));
        const next = vehicleMoves(world)[writesBefore];
        assert.ok(next !== undefined, "the next ride writes a vehicle_move");
        const apart = flatApart({ x: next.x as number, z: next.z as number }, { x: boatAt.x as number, z: boatAt.z as number });
        assert.ok(apart < 2, `the next ride starts ${apart.toFixed(1)} blocks from the boat at z ${boatAt.z} (it wrote z ${next.z})`);
        await assertNothingLeft(world, added, { seated: true });
      });
    });
  }
}

// R:s2 S1 guard: the list that follows a near position 1 or 5 server ticks later ends the ride with the bot at the server's place:
// the steps between the position and the list write nothing of the boat's over it, with or without a time packet between.
// Seven of the eight combinations: 20 tps with 5 ticks and no time packet is left out (the same path as 20 tps with a packet).
const LIST_AFTER_NEAR: readonly (readonly [number, number, boolean])[] = [
  [20, 1, false], [20, 1, true], [20, 5, true], [10, 1, false], [10, 1, true], [10, 5, false], [10, 5, true],
];
for (const [ticksPerSecond, gapTicks, timePacket] of LIST_AFTER_NEAR) {
  test(`row q: the list ${gapTicks} tick(s) after a near position, ${timePacket ? "with" : "without"} a time packet between (${ticksPerSecond} tps): the bot stands at the server's place`, async () => {
    await inScene({ ticksPerSecond }, async (world, added) => {
      const gapMs = gapTicks * (1_000 / ticksPerSecond);
      let to = new Vec3(0, 0, 0);
      let atList = new Vec3(0, 0, 0);
      let writesAtList = -1;
      world.clock.after(RIDING_MS, () => {
        to = world.bot.entity.position.offset(5, 0, 0);
        sendPositionOffTheBoat(world, to);
        thenTheList(world, "list", gapMs, () => {
          atList = world.bot.entity.position.clone();
          writesAtList = vehicleMoves(world).length;
        });
        if (timePacket) world.clock.after(gapMs / 2, () => world.server.resendTime());
      });
      const result = await settled(world, crossByBoat(world.bot, AHEAD, undefined, 60));
      assert.ok(flatApart(atList, to) < 1, `at the list the bot stands at the server's place ${to}, not the boat's: ${atList}`);
      await assertStoppedAt(world, result, to, writesAtList);
      await assertNothingLeft(world, added);
    });
  });
}

// The place's own clock: a near position keeps the place for its window (30 server ticks: the budget plus one time-packet
// interval), and a server that stops is given up at the wall bound of the same window.
for (const ticksPerSecond of [20, 10]) {
  test(`placed: a near position keeps the place for its 30-tick window, not longer (${ticksPerSecond} tps)`, async () => {
    await inScene({ ticksPerSecond }, async (world) => {
      const watch = watchMovedOff(world.bot, () => ({ x: world.bot.entity.position.x, z: world.bot.entity.position.z }));
      try {
        world.server.sendPosition(world.bot.entity.position.offset(1, 0, 0));
        await world.clock.advance(1_000);
        assert.equal(watch.placed, true, "one second on: the place is still the server's");
        await world.clock.advance(3_000);
        assert.equal(watch.placed, false, "four seconds on: the ride's steps may write the boat's place again");
      } finally {
        watch.close();
      }
    });
  });
}

test("placed: with the server's clock stopped, the place holds to the wall bound of its window and then ends", async () => {
  await inScene({}, async (world) => {
    const watch = watchMovedOff(world.bot, () => ({ x: world.bot.entity.position.x, z: world.bot.entity.position.z }));
    try {
      world.server.stop();
      world.server.sendPosition(world.bot.entity.position.offset(1, 0, 0));
      const bound = serverPacedWallMs(PLACED_LAPSE_TICKS);
      await world.clock.advance(bound - 1);
      assert.equal(watch.placed, true, `${bound - 1} ms of wall time after the position: still the server's place`);
      await world.clock.advance(1);
      assert.equal(watch.placed, false, `${bound} ms of wall time after the position: the bound has passed`);
    } finally {
      watch.close();
    }
  });
});
