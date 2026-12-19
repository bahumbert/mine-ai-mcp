// The pen exit's own behaviour on the shared fake: the reach of each gate use, the run order and bounds, the scene's numbers, the defects a run fails on, and what one trial leaves behind.
// The fake has no way to say whether two cows stay in a real pen (that is what the real-server batches measure), so no number of the game is asserted here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { listenersAddedSince } from "../../../../src/test-support/fake-bot/listener-counts.ts";
import { ZERO_ARENA, arenaFrame } from "../../arena/frame.ts";
import { fakeHarnessFor } from "../fake-harness.ts";
import { fakeContractSubject } from "../subject.ts";
import { longestStill } from "./animal-follow-analysis.ts";
import { FLOOR, type Probes, fakeProbes } from "./animal-follow-scene.ts";
import { penRing } from "./animal-pen-geometry.ts";
import {
  PEN_EXIT_ARMS, PEN_EXIT_ORDER, animalPenExit, inReach, penExitHolds, penExitSchedule, penExitTrial, problemsOf, reachToGate, worstCaseTicks,
} from "./animal-pen-exit.ts";
import { penSideOf } from "./animal-pen-walks.ts";

const scene = readFileSync(new URL("../scenarios/animal-pen-exit.yaml", import.meta.url), "utf8");
const sceneNumber = (key: string) => Number(new RegExp(`^\\s+${key}: (\\d+)`, "mu").exec(scene)?.[1]);

const gate1 = { x: 0, y: FLOOR, z: 0 };
const gate2 = { x: 1, y: FLOOR, z: 0 };

test("every gate use is within reach: a 5x5 lane cell to both gates and a 9x9 lane cell to both, eye 1.62 high", () => {
  for (const gate of [gate1, gate2]) {
    assert.ok(reachToGate({ x: 2.5, y: FLOOR, z: 1.5 }, gate) <= 4.5, `5x5 lane to ${gate.x}`);
  }
  for (const gate of [gate1, gate2]) {
    assert.ok(reachToGate({ x: 4.5, y: FLOOR, z: 1.5 }, gate) <= 4.5, `9x9 lane to ${gate.x}`);
  }
  assert.ok(Math.abs(reachToGate({ x: 4.5, y: FLOOR, z: 1.5 }, gate1) - 4.27) < 0.01, "the 9x9 shut from its lane is 4.27 from the eye");
});

test("a 9x9 with two gates has 40 ring cells, and a 5x5 with one gate has 24, one of them the gate", () => {
  assert.equal(penRing(4, 2).length, 40);
  assert.equal(penRing(2, 1).length, 24);
  assert.equal(penRing(2, 1).filter(({ gate }) => gate).length, 1);
});

test("a gate use is in reach at 4.5 blocks and not past it: 4.49 and 4.5 in, 4.51 out", () => {
  assert.equal(inReach(4.49), true);
  assert.equal(inReach(4.5), true);
  assert.equal(inReach(4.51), false);
});

test("inside the pen is the centre line of its ring, the doorway cell too: a cow past the gate plane (z 0.5) is inside, one before it is outside", () => {
  assert.equal(penSideOf(2, { x: 0.52, y: 0, z: 0.82 }), "inside", "behind the shut gate, in the doorway cell");
  assert.equal(penSideOf(2, { x: 0.51, y: 0, z: 0.5 }), "inside", "on the centre plane counts as inside, as everywhere on the centre line");
  assert.equal(penSideOf(2, { x: 0.51, y: 0, z: 0.49 }), "outside", "just before the plane");
  assert.equal(penSideOf(2, { x: 0.51, y: 0, z: 0.39 }), "outside", "a cow wedged in the shut gate from the outside side");
  assert.equal(penSideOf(2, { x: 1.5, y: 0, z: 0.82 }), "inside", "the second gate's cell");
  assert.equal(penSideOf(2, { x: 0.5, y: 0, z: 2.5 }), "inside");
  assert.equal(penSideOf(2, { x: 0.5, y: 0, z: -0.5 }), "outside");
  assert.equal(penSideOf(2, { x: 4.5, y: 0, z: 2.5 }), "outside", "past the east centre line of a 5x5");
  assert.equal(penSideOf(4, { x: 4.5, y: 0, z: 2.5 }), "inside", "the same point is inside a 9x9");
});

test("the arms run in the plan's order: P2 four trials, P9 two, P1 two, P1o one", () => {
  const count = (name: string) => PEN_EXIT_ORDER.filter((arm) => arm === name).length;
  assert.deepEqual(PEN_EXIT_ORDER, ["P2", "P9", "P1", "P2", "P1o", "P9", "P2", "P1", "P2"]);
  assert.deepEqual(["P2", "P9", "P1", "P1o"].map(count), [4, 2, 2, 1]);
  assert.deepEqual(penExitSchedule().map(({ name }) => name).slice(0, 3), ["P2#1", "P9#1", "P1#1"]);
});

test("the arms' shapes: P1 and P1o are one cow (P1 two gates, P1o one), P2 and P9 two cows with two gates (P2 5x5, P9 9x9)", () => {
  assert.deepEqual([PEN_EXIT_ARMS.P1, PEN_EXIT_ARMS.P1o, PEN_EXIT_ARMS.P2, PEN_EXIT_ARMS.P9].map(({ half, gates, cows }) => [half, gates, cows]), [
    [2, 2, 1], [2, 1, 1], [2, 2, 2], [4, 2, 2],
  ]);
});

test("the holds cover every arm of the schedule: P1, P1o, P2 and P9 each stand somewhere", () => {
  const holds = penExitHolds().map(({ trial }) => trial);
  for (const { name } of penExitSchedule()) assert.ok(holds.some((trial) => trial.startsWith(`${name} `)), `${name} has no hold`);
});

test("pen exit trials never start twice in one block, also across the trial boundary", () => {
  const holds = penExitHolds();
  for (let i = 1; i < holds.length; i += 1) {
    assert.notEqual(holds[i]!.block, holds[i - 1]!.block, `${holds[i - 1]!.trial} and ${holds[i]!.trial} stand in one block`);
  }
});

test("the scene's stillness guard and game-time bound hold the arms' worst case, also at 10 tps with the wall backstop", () => {
  const holds = penExitHolds();
  assert.ok(longestStill(holds) * 2 <= sceneNumber("stillTicks"), `${longestStill(holds)} ticks in one block against the scene's ${sceneNumber("stillTicks")}`);
  const worst = worstCaseTicks();
  assert.ok(worst <= sceneNumber("timeout") * 20, `${worst} ticks against ${sceneNumber("timeout")} game seconds`);
  for (const ticksPerSecond of [20, 10]) assert.ok(worst / ticksPerSecond <= sceneNumber("timeout") + 120, `${worst / ticksPerSecond} s at ${ticksPerSecond} tps against ${sceneNumber("timeout")} + 120`);
  // The other side of each bound (T10): neither is looser than its stated rounding, so a shorter assay shows up as a bound to cut.
  assert.ok(sceneNumber("stillTicks") - longestStill(holds) * 2 < 20, "stillTicks is twice the worst hold rounded up to 20, no more");
  assert.ok(sceneNumber("timeout") + 120 - worst / 10 < 20, "timeout + the 120 s backstop holds the 10 tps worst case with under 20 s to spare");
  assert.deepEqual(animalPenExit.fakeTickRates, [20, 10]);
  assert.equal(animalPenExit.waitsForFake, "b1d", "the fake cannot yet answer two cows through the exit: b1d removes this");
});

// The arena is the contract's radius 6 (`setupCommands`). The 9x9 pen's ring reaches z 10, past the arena: it stands on the flat world's ground there: at 20 tps cows stood at pen z 7 to 9 (rows `end` of the 12 Q9 trials of batch g20, plan task b1e) and none fell, so the floor is not grown.
test("the scene's floor is the contract arena, radius 6, as setupCommands writes it", () => {
  assert.match(scene, /fill -6 -61 -6 6 -61 6 stone/);
  assert.match(scene, /fill -6 -60 -6 6 -55 6 air/);
});

function rig(ticksPerSecond: number, noGateAnswer = false) {
  const frame = arenaFrame(ZERO_ARENA);
  const harness = fakeHarnessFor(animalPenExit.fixture, frame, { ticksPerSecond }, 0, true, -61, noGateAnswer);
  const subject = fakeContractSubject(harness, frame);
  const probes: Probes = fakeProbes(subject);
  return { harness, subject, probes };
}

type Rig = ReturnType<typeof rig>;
const animalsOf = (harness: Rig["harness"]) => Object.values(harness.bot.entities).filter(({ name }) => name === "cow" || name === "chicken");

/** What a trial leaves behind on the fake: no animal, dirt in the hand, no fence or gate cell of the 9x9 ring. */
function assertNothingLeft({ harness, subject }: Rig) {
  assert.equal(animalsOf(harness).length, 0, "an animal was left");
  assert.equal(harness.bot.heldItem?.name, "dirt");
  for (const { x, z } of penRing(4, 2)) assert.equal(harness.bot.blockAt(subject.world([x, FLOOR, z]))?.name, "air", `${x},${z} was left`);
}

for (const ticksPerSecond of [20, 10]) {
  test(`a P1 trial leaves nothing behind and its row names the cow's reading at ${ticksPerSecond} tps`, async () => {
    const parts = rig(ticksPerSecond);
    const { harness, subject, probes } = parts;
    using _installed = harness.clock.install();
    const added = listenersAddedSince(harness.bot);
    const row = await penExitTrial({ subject, probes }, PEN_EXIT_ARMS.P1);
    assert.equal(row.arm, "P1");
    assert.equal(row.restsOn, "b5b (exit A)", "the row names the task that rests on it");
    assert.equal(typeof row.ticks, "number");
    assert.ok(row.reach.length >= 1, "every gate use is recorded with its reach");
    assertNothingLeft(parts);
    for (const event of ["entityMoved", "physicsTick"]) assert.equal(added(event), 0, `${event} listeners were left`);
    assert.equal(harness.clock.pendingGlobalTimers(), 0);
  });
}

// The server stops when the first cow moves: the next wait that ends is the food swap's hold ("held dirt"), and its failure is the server answer's bounded stall.
// The cows and fence cannot be taken away on a dead server (their own answers time out and are part of the failure), so the listeners and the timers are asserted gone.
test("a trial on a server that stops at the first cow step fails with a bounded stall, and leaves no listener or timer behind", async () => {
  const { harness, subject, probes } = rig(20);
  using _installed = harness.clock.install();
  const added = listenersAddedSince(harness.bot);
  await subject.wait(1_500);
  harness.bot.once("entityMoved", () => harness.server.stop());
  const failure = await penExitTrial({ subject, probes }, PEN_EXIT_ARMS.P1).then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof AggregateError, "the trial and its cleanup both fail on a dead server");
  const messages = (function flat(error: unknown): string[] { return error instanceof AggregateError ? error.errors.flatMap(flat) : [(error as Error).message]; })(failure);
  assert.ok(messages.includes("held dirt: the world age stood still for 10000 ms before it moved 40 ticks: the server is stalled"), `the food swap's wait is the bounded stall: ${[...new Set(messages)].join(" | ")}`);
  for (const event of ["entityMoved", "physicsTick"]) assert.equal(added(event), 0, `${event} listeners were left`);
  assert.equal(harness.clock.pendingGlobalTimers(), 0, "a timer was left after the failure");
  await harness.clock.advance(60_000);
  assert.equal(harness.clock.pendingGlobalTimers(), 0, "a timer fired late after the failure");
});

for (const ticksPerSecond of [20, 10]) {
  test(`an unanswered gate use fails its trial, so the run fails: the first use, from inside, names the answer it did not get, at ${ticksPerSecond} tps`, async () => {
    const parts = rig(ticksPerSecond, true);
    const { harness, subject, probes } = parts;
    using _installed = harness.clock.install();
    const failure = await penExitTrial({ subject, probes }, PEN_EXIT_ARMS.P1).then(() => null, (error: unknown) => error);
    const messages = (function flat(error: unknown): string[] { return error instanceof AggregateError ? error.errors.flatMap(flat) : [(error as Error).message]; })(failure);
    assert.ok(messages.some((message) => /gate use failed: not answered/.test(message)), `the failure names the gate use: ${messages.join(" | ")}`);
  });
}

// Planted fault: a problem added for `outcome !== "kept"` turns this red; the summary counts those rows as losses (animal-pen-summary.test.ts).
test("a cow outside at the end and a gate left open are outcomes, not problems, whatever the rest of the row says", () => {
  const feet = { far: {}, corner: {}, lane: {}, door: {}, shut: {} };
  for (const outcome of ["kept", "cow outside", "gate open"]) assert.deepEqual(problemsOf({ outcome, reach: [1.5, 4.5], shutInside: true, feet }), [], outcome);
});

test("a gate use past GATE_REACH is a problem: 4.5 is in, 4.51 out", () => {
  assert.deepEqual(problemsOf({ outcome: "kept", reach: [4.51], shutInside: true, feet: { far: {}, corner: {}, lane: {}, door: {}, shut: {} } }), ["gate use out of reach"]);
});

test("an inside shut that does not read shut is a problem", () => {
  assert.deepEqual(problemsOf({ outcome: "kept", reach: [4], shutInside: false, feet: { far: {}, corner: {}, lane: {}, door: {}, shut: {} } }), ["inside shut not read shut"]);
});

test("a row without one of its stops is a problem", () => {
  assert.deepEqual(problemsOf({ outcome: "kept", reach: [4], shutInside: true, feet: { far: {}, corner: {}, lane: {}, door: {} } }), ["missing stop shut"]);
});
