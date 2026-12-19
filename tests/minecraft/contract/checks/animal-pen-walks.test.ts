// The pen exit's paced walk, leg wait, exit A and exit N on the shared fake (plan 2026-12-14-animal-farm-capture-a2, task b1e; paced legs and exit A by task c1b;
// exit N, the body-clear rule and the trace's helpers by plan 2026-12-14-animal-farm-capture-a4, task d1a): the legs of a walk, the wait between them, the order
// of each exit, the reads it makes, and the constants the facts row "for `lead-constants.ts`" gives.
// The fake has no way to say whether a cow keeps up in a real pen (the real-server batches measure that), so no number of the game is asserted here.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import test from "node:test";
import { ZERO_ARENA, arenaFrame } from "../../arena/frame.ts";
import { fakeHarnessFor } from "../fake-harness.ts";
import { fakeContractSubject } from "../subject.ts";
import { AGE_STALE } from "./animal-follow-analysis.ts";
import { FOLLOW_NEAR, FOLLOW_WAIT, LEAD_LEG } from "../../../../src/actions/lead-animals/lead-constants.ts";
import { FLOOR, type Probes, type Rig, fakeProbes, stand, withBlocks, withMob } from "./animal-follow-scene.ts";
import { penRing } from "./animal-pen-geometry.ts";
import { PEN_EXIT_ARMS, type PenExitArm, type Tracker, animalPenExit } from "./animal-pen-exit.ts";
import {
  DOORWAY, EXIT_CELL, type Trial, bodyMeetsGate, inGateCell, leaveAlone, leaveOnArrival, legTargets, legWait, overGate, pacedWalk,
  penPoints, shutFromOutside, side,
} from "./animal-pen-walks.ts";

const CLOSED_GATE = { name: "oak_fence_gate", properties: { facing: "north", open: false } };
const OPEN_GATE = { name: "oak_fence_gate", properties: { facing: "north", open: true } };

function rigOn(ticksPerSecond: number): Rig & { harness: ReturnType<typeof fakeHarnessFor> } {
  const frame = arenaFrame(ZERO_ARENA);
  const harness = fakeHarnessFor(animalPenExit.fixture, frame, { ticksPerSecond }, 0, true, -61);
  const subject = fakeContractSubject(harness, frame);
  return { harness, subject, probes: fakeProbes(subject) };
}

/** A tracker that keeps no crossings and no samples and calls `onPhase` at each phase change. */
function quietTracker(onPhase: (phase: string) => void = () => undefined): Tracker {
  return {
    crossings: [], minGap: {}, samples: [], ticks: 0, open: null, shut: null,
    startTrace: () => undefined, opened: () => undefined, shutSent: () => undefined, setPhase: onPhase, stop: () => undefined,
  };
}

function trialOf(rig: Rig, arm: PenExitArm, mobs: Entity[], tracker: Tracker = quietTracker()): Trial {
  const gates = [rig.subject.world([0, FLOOR, 0]), rig.subject.world([1, FLOOR, 0])].slice(0, arm.gates);
  return { rig, arm, gates, mobs, tracker, reach: [] };
}

/** The pen's fence and gate blocks, the gates open or closed, placed on the server (`withBlocks` takes them away after the run). */
function penBlocks(rig: Rig, arm: PenExitArm, open: boolean) {
  return penRing(arm.half, arm.gates).map(({ x, z, gate }) => ({
    cell: rig.subject.world([x, FLOOR, z]), block: gate ? (open ? OPEN_GATE : CLOSED_GATE) : "oak_fence",
  }));
}

/** Client ticks allowed between the bot's arrival at the doorway and exit N's open: the walk's own end (the wait for the position, the key lifted) and no more; DOOR_WAIT is 20 server ticks. */
const EXIT_N_OPEN_TICKS = 2;

const round6 =(value: number) => Math.round(value * 1e6) / 1e6;

for (const ticksPerSecond of [20, 10]) {
  test(`pacedWalk splits a 12-block walk into legs of 5, 5 and 2 at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    using _installed = rig.harness.clock.install();
    await stand(rig.subject, [0.5, FLOOR, -2.5]);
    const legs = await pacedWalk(trialOf(rig, PEN_EXIT_ARMS.N9, []), [0.5, FLOOR, 9.5], "z");
    assert.deepEqual(legs.map(({ length }) => round6(length)), [5, 5, 2]);
  });

  test(`a walk of exactly 5 is one leg, and a walk of 5.01 is two legs, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    using _installed = rig.harness.clock.install();
    await stand(rig.subject, [0.5, FLOOR, -2.5]);
    const exact = await pacedWalk(trialOf(rig, PEN_EXIT_ARMS.N1, []), [0.5, FLOOR, 2.5], "z");
    assert.deepEqual(exact.map(({ length }) => round6(length)), [5]);
    await stand(rig.subject, [0.5, FLOOR, -2.5]);
    const over = await pacedWalk(trialOf(rig, PEN_EXIT_ARMS.N1, []), [0.5, FLOOR, 2.51], "z");
    assert.deepEqual(over.map(({ length }) => round6(length)), [5, 0.01]);
  });

  test(`legWait ends near at 3.11: a cow at FOLLOW_NEAR counts as near, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    using _installed = rig.harness.clock.install();
    await stand(rig.subject, [0.5, FLOOR, 0.5]);
    await withMob(rig.subject, { name: "cow", at: [0.5, FLOOR, 0.5 + 3.11], baby: false }, async (mob) => {
      const wait = await legWait(trialOf(rig, PEN_EXIT_ARMS.N1, [mob]));
      assert.equal(wait.near, true, "a cow at 3.11 blocks is near");
    });
  });

  test(`legWait does not end near at 3.12, and ends at FOLLOW_WAIT, not failed, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    using _installed = rig.harness.clock.install();
    await stand(rig.subject, [0.5, FLOOR, 0.5]);
    await withMob(rig.subject, { name: "cow", at: [0.5, FLOOR, 0.5 + 3.12], baby: false }, async (mob) => {
      const wait = await legWait(trialOf(rig, PEN_EXIT_ARMS.N1, [mob]));
      assert.equal(wait.near, false, "a cow at 3.12 blocks is not near");
      // The cow has no AI and never moves: the wait ends on its bound, which is a result, not a failure.
      // Exact: waitFor observes FOLLOW_WAIT + AGE_STALE (60 + 19 = 79) server ticks past the start, and the fake's world age moves in jumps of 20 (one packet
      // per 20 ticks), so the first packet at or past 79 is at 80. A different bound (a 60 to 99 window) would pass a wait of 99 ticks too.
      assert.equal(wait.ticks, Math.ceil((FOLLOW_WAIT + AGE_STALE) / 20) * 20, `${wait.ticks} ticks`);
    });
  });

  test(`a server that stops during a leg wait fails it at the bound and leaves no timer, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    using _installed = rig.harness.clock.install();
    await stand(rig.subject, [0.5, FLOOR, 0.5]);
    // The cow cannot be removed on a dead server (its removal is answered by the server too), so the failure is the wait's and the cleanup's together.
    const failure = await withMob(rig.subject, { name: "cow", at: [0.5, FLOOR, 0.5 + 3.12], baby: false }, async (mob) => {
      rig.harness.server.stop();
      await legWait(trialOf(rig, PEN_EXIT_ARMS.N1, [mob]));
    }).then(() => null, (error: unknown) => error);
    assert.ok(failure instanceof AggregateError, "the wait and the cleanup both fail on a dead server");
    const messages = (function flat(error: unknown): string[] { return error instanceof AggregateError ? error.errors.flatMap(flat) : [(error as Error).message]; })(failure);
    assert.ok(messages.includes("N1: cows near the bot after a leg: no change for 10000 ms"), `the leg wait ends at its stall: ${[...new Set(messages)].join(" | ")}`);
    assert.equal(rig.harness.clock.pendingGlobalTimers(), 0, "a timer was left after the stall");
    await rig.harness.clock.advance(60_000);
    assert.equal(rig.harness.clock.pendingGlobalTimers(), 0, "a timer fired late after the stall");
  });

  test(`exit A swaps the food at the lane cell, then walks to the door, opens, walks out and shuts, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    const { subject } = rig;
    using _installed = rig.harness.clock.install();
    const arm = PEN_EXIT_ARMS.A2;
    const seen: string[] = [];
    await withBlocks(subject, penBlocks(rig, arm, false), async () => {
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

  // Exit N has no wait at the doorway: the open follows the walk's end at once, and the walk out follows the open's answer.
  test(`exit N opens the gate on arrival: dirt, settle reads, walk, open, walk, shut, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    const { subject } = rig;
    using _installed = rig.harness.clock.install();
    const arm = PEN_EXIT_ARMS.N1;
    const seen: string[] = [];
    await withBlocks(subject, penBlocks(rig, arm, false), async () => {
      await stand(subject, penPoints(arm).lane);
      await withMob(subject, { name: "cow", at: [0.5, FLOOR, 2.5], baby: false }, async (mob) => {
        const trial = trialOf(rig, arm, [mob], quietTracker((phase) => seen.push(`${phase}:${subject.bot.heldItem?.name ?? "none"}`)));
        await leaveOnArrival(trial, {});
      });
    });
    assert.deepEqual(seen.map((entry) => entry.split(":")[0]), ["settle", "leave", "open", "out", "shut"]);
    assert.equal(seen[1], "leave:dirt", "the food is away before the walk to the doorway");
  });

  test(`exit N reads the server only at the settle and after the shut, never between the arrival and the shut send, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    const { subject } = rig;
    using _installed = rig.harness.clock.install();
    const arm = PEN_EXIT_ARMS.N1;
    let phase = "start";
    const reads: string[] = [];
    const inner = fakeProbes(subject);
    const probes: Probes = { place: inner.place, read: (mob, held) => { reads.push(phase); return inner.read(mob, held); } };
    const tracker = quietTracker((next) => { phase = next; });
    await withBlocks(subject, penBlocks(rig, arm, false), async () => {
      await stand(subject, penPoints(arm).lane);
      await withMob(subject, { name: "cow", at: [0.5, FLOOR, 2.5], baby: false }, async (mob) => {
        await leaveOnArrival(trialOf({ subject, probes }, arm, [mob], tracker), {});
      });
    });
    assert.deepEqual(reads, ["settle", "settle", "settle", "shut"]);
  });

  // F2 of the task review: "no wait" is the count of client ticks from the tick the bot is at the doorway (within the walk's stop-short of it) to the open call.
  test(`exit N opens within ${EXIT_N_OPEN_TICKS} client ticks of arriving at the doorway: no doorway wait, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    const { subject } = rig;
    using _installed = rig.harness.clock.install();
    const arm = PEN_EXIT_ARMS.N1;
    const doorX = subject.world(DOORWAY).x;
    let ticks = 0;
    let arrivedAt: number | null = null;
    let openedAt: number | null = null;
    const onTick = () => {
      ticks += 1;
      if (arrivedAt === null && openedAt === null && Math.abs(subject.bot.entity.position.x - doorX) <= 0.2) arrivedAt = ticks;
    };
    const tracker = { ...quietTracker(), opened: () => { openedAt = ticks; } };
    await withBlocks(subject, penBlocks(rig, arm, false), async () => {
      await stand(subject, penPoints(arm).lane);
      await withMob(subject, { name: "cow", at: [0.5, FLOOR, 2.5], baby: false }, async (mob) => {
        const trial = trialOf(rig, arm, [mob], tracker);
        subject.bot.on("physicsTick", onTick);
        try { await leaveOnArrival(trial, {}); } finally { subject.bot.off("physicsTick", onTick); }
      });
    });
    assert.ok(arrivedAt !== null && openedAt !== null, "the bot did not arrive at the doorway and open");
    const gap = openedAt - arrivedAt;
    assert.ok(gap >= 0 && gap <= EXIT_N_OPEN_TICKS, `the open came ${gap} client ticks after the arrival (bound ${EXIT_N_OPEN_TICKS})`);
  });

}

test("bodyMeetsGate: feet z -0.30 are clear of the gate cell, -0.29 meets it, and on the far side 1.29 meets it, 1.30 is clear", () => {
  const gate = { x: 0, y: FLOOR, z: 0 };
  assert.equal(bodyMeetsGate(gate, { x: 0.5, y: FLOOR, z: -0.30 }), false, "-0.30 is clear");
  assert.equal(bodyMeetsGate(gate, { x: 0.5, y: FLOOR, z: -0.29 }), true, "-0.29 meets");
  assert.equal(bodyMeetsGate(gate, { x: 0.5, y: FLOOR, z: 1.29 }), true, "1.29 meets");
  assert.equal(bodyMeetsGate(gate, { x: 0.5, y: FLOOR, z: 1.30 }), false, "1.30 is clear");
});

for (const ticksPerSecond of [20, 10]) {
  test(`shutFromOutside sends the shut from the exit cell with the body clear: the gate closes, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    const { subject } = rig;
    using _installed = rig.harness.clock.install();
    const arm = PEN_EXIT_ARMS.N1;
    await withBlocks(subject, penBlocks(rig, arm, true), async () => {
      await stand(subject, EXIT_CELL);
      const shut = await shutFromOutside(trialOf(rig, arm, []));
      assert.equal(shut.sent, true);
      assert.equal(shut.bodyInGate, false);
      assert.equal(await subject.blockIs(subject.world([0, FLOOR, 0]), "oak_fence_gate", { open: false }), true, "the gate closed");
    });
  });

  test(`shutFromOutside is not sent with the body in the gate cell: the gate stays open, at ${ticksPerSecond} tps`, async () => {
    const rig = rigOn(ticksPerSecond);
    const { subject } = rig;
    using _installed = rig.harness.clock.install();
    const arm = PEN_EXIT_ARMS.N1;
    await withBlocks(subject, penBlocks(rig, arm, true), async () => {
      await stand(subject, [0.5, FLOOR, -0.2]);
      const shut = await shutFromOutside(trialOf(rig, arm, []));
      assert.equal(shut.sent, false);
      assert.equal(shut.bodyInGate, true);
      assert.equal(await subject.blockIs(subject.world([0, FLOOR, 0]), "oak_fence_gate", { open: true }), true, "the gate stayed open");
    });
  });
}

test("inGateCell: z 0.00 and 0.99 are in the gate cell, -0.01 and 1.00 are not, x 0.5 inside", () => {
  const gate = { x: 0, y: FLOOR, z: 0 };
  assert.equal(inGateCell(gate, { x: 0.5, y: FLOOR, z: 0.00 }), true);
  assert.equal(inGateCell(gate, { x: 0.5, y: FLOOR, z: -0.01 }), false);
  assert.equal(inGateCell(gate, { x: 0.5, y: FLOOR, z: 0.99 }), true);
  assert.equal(inGateCell(gate, { x: 0.5, y: FLOOR, z: 1.00 }), false);
});

test("overGate: a cow 0.9 wide centred at z 1.40 reaches z 0.95 and is over the gate cell, centred at 1.46 it is not", () => {
  const gate = { x: 0, y: FLOOR, z: 0 };
  const cow = (z: number) => ({ position: { x: 0.5, y: FLOOR, z }, width: 0.9, height: 0.7 });
  assert.equal(overGate(gate, cow(1.40)), true);
  assert.equal(overGate(gate, cow(1.46)), false);
});

test("side: a cow nearer the doorway cell's centre than the bot is ahead of it, one farther is behind", () => {
  const centre = { x: 0.5, y: FLOOR, z: 1.5 };
  const bot = { x: 0.5, y: FLOOR, z: -2.5 };
  assert.equal(side(centre, bot, { x: 0.5, y: FLOOR, z: -1.5 }), "ahead");
  assert.equal(side(centre, bot, { x: 0.5, y: FLOOR, z: -5.5 }), "behind");
});

test("the constants equal the lead-constants row: LEAD_LEG 5, FOLLOW_NEAR 3.11, FOLLOW_WAIT 60", () => {
  assert.equal(LEAD_LEG, 5);
  assert.equal(FOLLOW_NEAR, 3.11);
  assert.equal(FOLLOW_WAIT, 60);
});

test("legTargets cuts a walk into legs of LEAD_LEG from the start, the last leg the remainder, ending at the target", () => {
  const legs = legTargets([0.5, FLOOR, -2.5], [0.5, FLOOR, 9.5], "z");
  assert.deepEqual(legs.map(({ to }) => to[2]), [2.5, 7.5, 9.5]);
  assert.deepEqual(legTargets([0.5, FLOOR, -2.5], [0.5, FLOOR, 2.5], "z").map(({ to }) => to[2]), [2.5]);
});
