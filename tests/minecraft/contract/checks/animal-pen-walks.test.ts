// The pen exit's paced walk, leg wait and exit A on the shared fake (plan 2026-12-14-animal-farm-capture-a3, task c1b): the legs of a walk,
// the wait between them, the order of exit A, and the constants the facts row "for `lead-constants.ts`" gives.
// The fake has no way to say whether a cow keeps up in a real pen (the real-server batches measure that), so no number of the game is asserted here.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import test from "node:test";
import { ZERO_ARENA, arenaFrame } from "../../arena/frame.ts";
import { fakeHarnessFor } from "../fake-harness.ts";
import { fakeContractSubject } from "../subject.ts";
import { AGE_STALE } from "./animal-follow-analysis.ts";
import { FLOOR, type Rig, fakeProbes, stand, withBlocks, withMob } from "./animal-follow-scene.ts";
import { penRing } from "./animal-pen-geometry.ts";
import { PEN_EXIT_ARMS, type PenExitArm, type Tracker, animalPenExit } from "./animal-pen-exit.ts";
import { LEG_WAIT, PACE_LEG, PACE_NEAR, type Trial, leaveAlone, legTargets, legWait, pacedWalk, penPoints } from "./animal-pen-walks.ts";

const CLOSED_GATE = { name: "oak_fence_gate", properties: { facing: "north", open: false } };

function rigOn(ticksPerSecond: number) {
  const frame = arenaFrame(ZERO_ARENA);
  const harness = fakeHarnessFor(animalPenExit.fixture, frame, { ticksPerSecond }, 0, true, -61);
  const subject = fakeContractSubject(harness, frame);
  return { harness, subject, probes: fakeProbes(subject) };
}

/** A tracker that keeps no crossings and calls `onPhase` at each phase change. */
function quietTracker(onPhase: (phase: string) => void = () => undefined): Tracker {
  return { crossings: [], minGap: {}, setPhase: onPhase, stop: () => undefined };
}

function trialOf(rig: Rig, arm: PenExitArm, mobs: Entity[], tracker: Tracker = quietTracker()): Trial {
  const gates = [rig.subject.world([0, FLOOR, 0]), rig.subject.world([1, FLOOR, 0])].slice(0, arm.gates);
  return { rig, arm, gates, mobs, tracker, reach: [] };
}

const round6 = (value: number) => Math.round(value * 1e6) / 1e6;

for (const ticksPerSecond of [20, 10]) {
  test(`pacedWalk splits a 12-block walk into legs of 5, 5 and 2 at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    using _installed = rig.harness.clock.install();
    await stand(rig.subject, [0.5, FLOOR, -2.5]);
    const legs = await pacedWalk(trialOf(rig, PEN_EXIT_ARMS.P9, []), [0.5, FLOOR, 9.5], "z");
    assert.deepEqual(legs.map(({ length }) => round6(length)), [5, 5, 2]);
  });

  test(`a walk of exactly 5 is one leg, and a walk of 5.01 is two legs, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    using _installed = rig.harness.clock.install();
    await stand(rig.subject, [0.5, FLOOR, -2.5]);
    const exact = await pacedWalk(trialOf(rig, PEN_EXIT_ARMS.P1, []), [0.5, FLOOR, 2.5], "z");
    assert.deepEqual(exact.map(({ length }) => round6(length)), [5]);
    await stand(rig.subject, [0.5, FLOOR, -2.5]);
    const over = await pacedWalk(trialOf(rig, PEN_EXIT_ARMS.P1, []), [0.5, FLOOR, 2.51], "z");
    assert.deepEqual(over.map(({ length }) => round6(length)), [5, 0.01]);
  });

  test(`legWait ends near at 3.11: a cow at PACE_NEAR counts as near, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    using _installed = rig.harness.clock.install();
    await stand(rig.subject, [0.5, FLOOR, 0.5]);
    await withMob(rig.subject, { name: "cow", at: [0.5, FLOOR, 0.5 + 3.11], baby: false }, async (mob) => {
      const wait = await legWait(trialOf(rig, PEN_EXIT_ARMS.P1, [mob]));
      assert.equal(wait.near, true, "a cow at 3.11 blocks is near");
    });
  });

  test(`legWait does not end near at 3.12, and ends at LEG_WAIT, not failed, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    using _installed = rig.harness.clock.install();
    await stand(rig.subject, [0.5, FLOOR, 0.5]);
    await withMob(rig.subject, { name: "cow", at: [0.5, FLOOR, 0.5 + 3.12], baby: false }, async (mob) => {
      const wait = await legWait(trialOf(rig, PEN_EXIT_ARMS.P1, [mob]));
      assert.equal(wait.near, false, "a cow at 3.12 blocks is not near");
      // The cow has no AI and never moves: the wait ends on its bound, which is a result, not a failure.
      // Exact: waitFor observes LEG_WAIT + AGE_STALE (60 + 19 = 79) server ticks past the start, and the fake's world age moves in jumps of 20 (one packet
      // per 20 ticks), so the first packet at or past 79 is at 80. A different bound (a 60 to 99 window) would pass a wait of 99 ticks too.
      assert.equal(wait.ticks, Math.ceil((LEG_WAIT + AGE_STALE) / 20) * 20, `${wait.ticks} ticks`);
    });
  });

  test(`a server that stops during a leg wait fails it at the bound and leaves no timer, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    using _installed = rig.harness.clock.install();
    await stand(rig.subject, [0.5, FLOOR, 0.5]);
    // The cow cannot be removed on a dead server (its removal is answered by the server too), so the failure is the wait's and the cleanup's together.
    const failure = await withMob(rig.subject, { name: "cow", at: [0.5, FLOOR, 0.5 + 3.12], baby: false }, async (mob) => {
      rig.harness.server.stop();
      await legWait(trialOf(rig, PEN_EXIT_ARMS.P1, [mob]));
    }).then(() => null, (error: unknown) => error);
    assert.ok(failure instanceof AggregateError, "the wait and the cleanup both fail on a dead server");
    const messages = (function flat(error: unknown): string[] { return error instanceof AggregateError ? error.errors.flatMap(flat) : [(error as Error).message]; })(failure);
    assert.ok(messages.includes("P1: cows near the bot after a leg: no change for 10000 ms"), `the leg wait ends at its stall: ${[...new Set(messages)].join(" | ")}`);
    assert.equal(rig.harness.clock.pendingGlobalTimers(), 0, "a timer was left after the stall");
    await rig.harness.clock.advance(60_000);
    assert.equal(rig.harness.clock.pendingGlobalTimers(), 0, "a timer fired late after the stall");
  });

  test(`exit A swaps the food at the lane cell, then walks to the door, opens, walks out and shuts, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    const { subject } = rig;
    using _installed = rig.harness.clock.install();
    const arm = PEN_EXIT_ARMS.P1;
    const seen: string[] = [];
    const cells = penRing(arm.half, arm.gates).map(({ x, z, gate }) => ({ cell: subject.world([x, FLOOR, z]), block: gate ? CLOSED_GATE : "oak_fence" }));
    await withBlocks(subject, cells, async () => {
      await stand(subject, penPoints(arm).lane);
      await withMob(subject, { name: "cow", at: [0.5, FLOOR, 2.5], baby: false }, async (mob) => {
        const trial = trialOf(rig, arm, [mob], quietTracker((phase) => seen.push(`${phase}:${subject.bot.heldItem?.name ?? "none"}`)));
        await leaveAlone(trial, {});
      });
    });
    const order = seen.map((entry) => entry.split(":")[0]);
    assert.deepEqual(order, ["settle", "leave", "open", "out", "shut"]);
    assert.equal(seen[1], "leave:dirt", "the food is away before the walk to the door");
  });
}

test("the constants equal the lead-constants row: PACE_LEG 5, PACE_NEAR 3.11, LEG_WAIT 60", () => {
  assert.equal(PACE_LEG, 5);
  assert.equal(PACE_NEAR, 3.11);
  assert.equal(LEG_WAIT, 60);
});

test("legTargets cuts a walk into legs of PACE_LEG from the start, the last leg the remainder, ending at the target", () => {
  const legs = legTargets([0.5, FLOOR, -2.5], [0.5, FLOOR, 9.5], "z");
  assert.deepEqual(legs.map(({ to }) => to[2]), [2.5, 7.5, 9.5]);
  assert.deepEqual(legTargets([0.5, FLOOR, -2.5], [0.5, FLOOR, 2.5], "z").map(({ to }) => to[2]), [2.5]);
});
