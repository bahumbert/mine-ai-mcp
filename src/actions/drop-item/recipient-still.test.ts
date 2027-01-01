// The giver tosses only at a recipient who stands still within reach: stillness is the recipient's total displacement over
// ten ticks of the world age, so a stalled server (no age, no moves) never reads as still, and a wait ends on the wall clock.
// Over water a recipient's bob is no move and its height is judged at the bottom of the bob (the plane counts, not the bob).
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeHarness } from "../../test-support/fake-bot/index.js";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { listenersAddedSince } from "../../test-support/fake-bot/listener-counts.js";
import { Vec3 } from "vec3";
import {
  awaitStillRecipient,
  overWater,
  RECIPIENT_STILL_EPSILON,
  RECIPIENT_STILL_TICKS,
  RECIPIENT_WAIT_MS,
  standingFeet,
  type StillStanding,
  type StillWait,
  trackRecipientMoves,
} from "./recipient-still.js";
import { inHandOverStance } from "./hand-over-stance.js";

const RANGE = 2;
const wait = (harness: FakeHarness, overrides: Partial<StillWait> = {}) =>
  awaitStillRecipient(harness.bot, "Dev", {
    range: RANGE,
    stillTicks: RECIPIENT_STILL_TICKS,
    epsilon: RECIPIENT_STILL_EPSILON,
    maxWallMs: RECIPIENT_WAIT_MS,
    ...overrides,
  });
const beside = (harness: FakeHarness, x: number, y = 0, z = 0) => harness.bot.entity.position.offset(x, y, z);
/** A bot at the origin and the recipient 1.5 blocks east of it, on a server at `ticksPerSecond`. */
function withRecipient(ticksPerSecond = 20) {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond } });
  const recipient = harness.otherPlayers.join("Dev", beside(harness, 1.5));
  return { harness, recipient };
}

test("a recipient who stands still is still once the world age has moved 10 ticks", async () => {
  const { harness } = withRecipient();
  using _timers = harness.clock.install();
  assert.equal(await harness.clock.settle(wait(harness), 5_000), "still");
});

test("a server stalled with the client's ticks running never reads as still: the wall bound ends the wait", async () => {
  const { harness } = withRecipient();
  using _timers = harness.clock.install();
  await harness.clock.advance(100);
  harness.server.stop();
  assert.equal(await harness.clock.settle(wait(harness, { maxWallMs: 3_000 }), 6_000), "timeout");
});

test("a slow drift of 0.03 block a tick is not still: the total over the window counts, not each step", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  let x = 1.0;
  harness.clock.every(() => recipient.moveTo(beside(harness, (x += 0.03))), 50);
  assert.equal(await harness.clock.settle(wait(harness, { maxWallMs: 1_500 }), 4_000), "timeout");
});

test("a recipient who walks for a second and then stops is still", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  let x = 1.5;
  const walking = harness.clock.every(() => recipient.moveTo(beside(harness, (x = x === 1.5 ? 1.0 : 1.5))), 50);
  harness.clock.after(1_000, walking);
  assert.equal(await harness.clock.settle(wait(harness), 8_000), "still");
});

test("a recipient beyond reach is away", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  recipient.moveTo(beside(harness, 4));
  await harness.clock.advance(100);
  assert.equal(await harness.clock.settle(wait(harness), 5_000), "away");
});

test("reach is the 3-D distance: 1.5 across and 1.5 up is beyond 2 blocks", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  recipient.moveTo(beside(harness, 1.5, 1.5));
  await harness.clock.advance(100);
  assert.equal(await harness.clock.settle(wait(harness), 5_000), "away");
});

test("a recipient who never stops is a timeout at the wall bound", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  let x = 1.5;
  harness.clock.every(() => recipient.moveTo(beside(harness, (x = x === 1.5 ? 1.0 : 1.5))), 50);
  const started = performance.now();
  assert.equal(await harness.clock.settle(wait(harness, { maxWallMs: 2_000 }), 6_000), "timeout");
  assert.ok(performance.now() - started >= 2_000);
});

test("no client ticks: the wall bound still ends the wait", async () => {
  const { harness } = withRecipient();
  using _timers = harness.clock.install();
  harness.bot.physicsEnabled = false;
  assert.equal(await harness.clock.settle(wait(harness, { maxWallMs: 2_000 }), 6_000), "timeout");
});

test("a recipient who logs out mid-wait is left", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  const waiting = wait(harness);
  harness.clock.after(300, () => recipient.leave());
  assert.equal(await harness.clock.settle(waiting, 5_000), "left");
});

test("a recipient that is not observed at the start is left", async () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }) });
  using _timers = harness.clock.install();
  assert.equal(await harness.clock.settle(wait(harness), 1_000), "left");
});

test("jitter under 0.1 block is still", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  let flip = false;
  harness.clock.every(() => recipient.moveTo(beside(harness, 1.5 + ((flip = !flip) ? 0.04 : 0))), 50);
  assert.equal(await harness.clock.settle(wait(harness), 8_000), "still");
});

test("an abort rejects with its reason and leaves no listener or timer", async () => {
  const { harness } = withRecipient();
  using _timers = harness.clock.install();
  const added = listenersAddedSince(harness.bot);
  const timersBefore = harness.clock.pendingTimers();
  const controller = new AbortController();
  const waiting = wait(harness, { signal: controller.signal });
  const settled = assert.rejects(waiting, (reason) => reason === controller.signal.reason);
  harness.clock.after(200, () => controller.abort());
  await harness.clock.settle(settled, 3_000);
  assert.equal(added("physicsTick"), 0);
  assert.equal(harness.clock.pendingTimers(), timersBefore);
  await assert.rejects(wait(harness, { signal: AbortSignal.abort(new Error("cancelled")) }), /cancelled/, "already aborted: rejects at once");
});

test("with a stance, reach is the stance's: a recipient 1 block across and 1 up is away although 1.41 blocks off", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  recipient.moveTo(beside(harness, 1, 1));
  await harness.clock.advance(100);
  assert.equal(await harness.clock.settle(wait(harness, { inStance: inHandOverStance }), 5_000), "away");
});

test("with a stance, a recipient 1.5 across and 1.5 below is still, though 2.1 blocks off in 3-D", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  recipient.moveTo(beside(harness, 1.5, -1.5));
  await harness.clock.advance(100);
  assert.equal(await harness.clock.settle(wait(harness, { inStance: inHandOverStance }), 5_000), "still");
});

/** Water in the cells of one column, from world height `fromY` to `toY`, at (`x`, `z`) on the flat floor (stone at y 63). */
function waterColumn(harness: FakeHarness, x: number, z: number, fromY: number, toY: number): void {
  for (let y = fromY; y <= toY; y++) harness.world.setCell(new Vec3(x, y, z), "water");
}

/**
 * The recipient at (2, feet, 0.5) bobs between `low` and `high` feet height every 50 ms, its first move to `firstAt` (default
 * `low`). A wait that starts while the bob is at its top sees that top first. Cancelled by the returned function.
 */
function bob(harness: FakeHarness, recipient: { moveTo(position: Vec3): void }, low: number, high: number, firstAt = low): () => void {
  let next = firstAt;
  return harness.clock.every(() => {
    recipient.moveTo(new Vec3(2, next, 0.5));
    next = next === low ? high : low;
  }, 50);
}

test("a recipient bobbing 1.9 blocks over 2-deep water is still, its stance named at the bottom of the bob (feetY 64)", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const { harness, recipient } = withRecipient(ticksPerSecond);
    using _timers = harness.clock.install();
    waterColumn(harness, 2, 0, 64, 65);
    bob(harness, recipient, 64, 65.9);
    const standing: StillStanding = { feetY: null };
    assert.equal(await harness.clock.settle(wait(harness, { inStance: inHandOverStance, standing }), 8_000), "still", `${ticksPerSecond} tps`);
    assert.equal(standing.feetY, 64, `the bottom of the bob, where the floor is touched (${ticksPerSecond} tps)`);
  }
});

for (const ticksPerSecond of [20, 10]) {
  test(`a wait that starts while the bob is at its top is still, not away: the window's lowest feet height is judged (${ticksPerSecond} tps)`, async () => {
    const { harness, recipient } = withRecipient(ticksPerSecond);
    using _timers = harness.clock.install();
    waterColumn(harness, 2, 0, 64, 65);
    recipient.moveTo(new Vec3(2, 65.9, 0.5));
    harness.clock.after(120, () => bob(harness, recipient, 64, 65.9));
    const standing: StillStanding = { feetY: null };
    assert.equal(await harness.clock.settle(wait(harness, { inStance: inHandOverStance, standing }), 8_000), "still");
    assert.equal(standing.feetY, 64);
  });

  test(`a giver at the surface height, or floating at it, gets the bob as still from its top and from its bottom (${ticksPerSecond} tps)`, async () => {
    for (const giverY of [65, 66]) {
      for (const start of ["low", "high"] as const) {
        const { harness, recipient } = withRecipient(ticksPerSecond);
        using _timers = harness.clock.install();
        harness.bot.entity.position = new Vec3(0.5, giverY, 0.5);
        waterColumn(harness, 2, 0, 64, 65);
        const bobbing = () => bob(harness, recipient, 64, 65.9);
        if (start === "low") bobbing();
        else {
          recipient.moveTo(new Vec3(2, 65.9, 0.5));
          harness.clock.after(120, bobbing);
        }
        const assertion = `giver at ${giverY}, bob starts ${start}`;
        assert.equal(await harness.clock.settle(wait(harness, { inStance: inHandOverStance }), 8_000), "still", assertion);
      }
    }
  });
}

test("a still wait on land leaves no standing height: the stance is judged where the recipient stands", async () => {
  const { harness } = withRecipient();
  using _timers = harness.clock.install();
  const standing: StillStanding = { feetY: 64 };
  assert.equal(await harness.clock.settle(wait(harness, { inStance: inHandOverStance, standing }), 5_000), "still");
  assert.equal(standing.feetY, null);
});

test("a wait that ends away clears the standing height an earlier still left", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  recipient.moveTo(beside(harness, 4));
  await harness.clock.advance(100);
  const standing: StillStanding = { feetY: 64 };
  assert.equal(await harness.clock.settle(wait(harness, { standing }), 5_000), "away");
  assert.equal(standing.feetY, null);
});

test("standingFeet: over water the stance is at the standing height; on land, or with no still wait yet, where the recipient stands", () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }) });
  waterColumn(harness, 2, 0, 64, 65);
  assert.equal(standingFeet(harness.bot, new Vec3(2.5, 65.9, 0.5), { feetY: 64 }).y, 64, "over water: the bottom of the bob");
  assert.equal(standingFeet(harness.bot, new Vec3(0.5, 64.5, 0.5), { feetY: 64 }).y, 64.5, "on land: where it stands");
  assert.equal(standingFeet(harness.bot, new Vec3(2.5, 65.9, 0.5), { feetY: null }).y, 65.9, "no still wait yet");
});

test("a recipient moving 0.5 across over water is not still: the plane counts over water, not only the height", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  waterColumn(harness, 2, 0, 64, 65);
  let across = false;
  harness.clock.every(() => recipient.moveTo(new Vec3((across = !across) ? 2.5 : 2, 64, 0.5)), 50);
  assert.equal(await harness.clock.settle(wait(harness, { maxWallMs: 1_500 }), 4_000), "timeout");
});

test("on land a recipient jumping 0.5 is not still: the height counts where there is no water", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  let up = false;
  harness.clock.every(() => recipient.moveTo(new Vec3(2, (up = !up) ? 64.5 : 64, 0.5)), 50);
  assert.equal(await harness.clock.settle(wait(harness, { maxWallMs: 1_500 }), 4_000), "timeout");
});

test("trackRecipientMoves: a bob over water is no move, a step across it is", async () => {
  const { harness, recipient } = withRecipient();
  using _timers = harness.clock.install();
  waterColumn(harness, 2, 0, 64, 65);
  const bobbing = bob(harness, recipient, 64, 65.9);
  using tracker = trackRecipientMoves(harness.bot, "Dev", RECIPIENT_STILL_EPSILON);
  await harness.clock.advance(1_000);
  assert.equal(tracker.moved, false, "the bob is no move over water");
  bobbing();
  recipient.moveTo(new Vec3(2.5, 64, 0.5));
  await harness.clock.advance(100);
  assert.equal(tracker.moved, true, "a step of 0.5 across the water is a move");
});

test("overWater: the feet cell or the one below holds water; on land there is none", () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }) });
  waterColumn(harness, 2, 0, 64, 65);
  assert.equal(overWater(harness.bot, new Vec3(2.5, 64, 0.5)), true, "feet in the water");
  assert.equal(overWater(harness.bot, new Vec3(2.5, 66, 0.5)), true, "feet in the air over the water");
  assert.equal(overWater(harness.bot, new Vec3(2.5, 67, 0.5)), false, "two blocks above the water");
  assert.equal(overWater(harness.bot, new Vec3(0.5, 64, 0.5)), false, "on the land");
});
