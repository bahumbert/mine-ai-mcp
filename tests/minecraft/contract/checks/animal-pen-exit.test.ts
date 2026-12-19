// The pen exit's own behaviour on the shared fake: the reach of each gate use, the run order and bounds, the scene's numbers, the defects a run fails on, the trace of one trial, and what one trial leaves behind.
// The fake has no way to say whether two cows stay in a real pen (that is what the real-server batches measure), so no number of the game is asserted here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { listenersAddedSince } from "../../../../src/test-support/fake-bot/listener-counts.ts";
import { ZERO_ARENA, arenaFrame } from "../../arena/frame.ts";
import { fakeHarnessFor } from "../fake-harness.ts";
import { fakeContractSubject } from "../subject.ts";
import { AGE_STALE, longestStill } from "./animal-follow-analysis.ts";
import { FLOOR, type Probes, fakeProbes } from "./animal-follow-scene.ts";
import { penRing } from "./animal-pen-geometry.ts";
import {
  PEN_EXIT_ARMS, PEN_EXIT_ORDER, animalPenExit, inReach, penExitHolds, penExitSchedule, penExitTrial, problemsOf, reachToGate, worstCaseTicks,
} from "./animal-pen-exit.ts";
import { DOOR_WAIT, LEG_TICKS, penSideOf } from "./animal-pen-walks.ts";

const scene = readFileSync(new URL("../scenarios/animal-pen-exit.yaml", import.meta.url), "utf8");
const sceneNumber = (key: string) => Number(new RegExp(`^\\s+${key}: (\\d+)`, "mu").exec(scene)?.[1]);

const gate1 = { x: 0, y: FLOOR, z: 0 };
const gate2 = { x: 1, y: FLOOR, z: 0 };
const ARM_NAMES = ["A2", "N1", "N1o", "N2", "N9"] as const;
const FULL_FEET = { far: {}, corner: {}, lane: {}, door: {}, shut: {} };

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

test("the arms run in the plan's order: N2 three trials, A2 two, N9 two, N1 one, N1o one", () => {
  const count = (name: string) => PEN_EXIT_ORDER.filter((arm) => arm === name).length;
  assert.deepEqual(PEN_EXIT_ORDER, ["N2", "A2", "N9", "N1", "N2", "N1o", "N9", "A2", "N2"]);
  assert.deepEqual(["N2", "A2", "N9", "N1", "N1o"].map(count), [3, 2, 2, 1, 1]);
  assert.deepEqual(penExitSchedule().map(({ name }) => name).slice(0, 3), ["N2#1", "A2#1", "N9#1"]);
});

test("the arms' shapes: A2 is the control (exit A, two gates, two cows), N1 one cow, N1o one gate and one cow, N2 and N9 two cows with two gates (N9 9x9)", () => {
  assert.deepEqual(ARM_NAMES.map((name) => {
    const { name: armName, half, gates, cows, exit } = PEN_EXIT_ARMS[name];
    assert.equal(armName, name);
    return [half, gates, cows, exit];
  }), [
    [2, 2, 2, "A"], [2, 2, 1, "N"], [2, 1, 1, "N"], [2, 2, 2, "N"], [4, 2, 2, "N"],
  ]);
});

test("the holds cover every arm of the schedule: each trial stands somewhere", () => {
  const holds = penExitHolds().map(({ trial }) => trial);
  for (const { name } of penExitSchedule()) assert.ok(holds.some((trial) => trial.startsWith(`${name} `)), `${name} has no hold`);
});

test("an exit N arm's door hold has no DOOR_WAIT (one leg, the walk alone), and exit A's keeps it", () => {
  const holds = penExitHolds();
  for (const { name, arm } of penExitSchedule().map(({ name, arm }) => ({ name, arm: PEN_EXIT_ARMS[arm] }))) {
    const door = holds.find((hold) => hold.trial === `${name} door leg 1`);
    assert.ok(door, `${name} has one door leg`);
    const walk = LEG_TICKS + AGE_STALE;
    assert.equal(door.ticks, arm.exit === "A" ? walk + DOOR_WAIT + AGE_STALE : walk, `${name} door hold`);
  }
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
  assert.equal(animalPenExit.waitsForFake, undefined, "the fake answers the exit check: b1d added the answers, c2 removes the skip");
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
  test(`an N1 trial leaves nothing behind and its row names exit N and the client's door stop at ${ticksPerSecond} tps`, async () => {
    const parts = rig(ticksPerSecond);
    const { harness, subject, probes } = parts;
    using _installed = harness.clock.install();
    const added = listenersAddedSince(harness.bot);
    const row = await penExitTrial({ subject, probes }, PEN_EXIT_ARMS.N1);
    assert.equal(row.arm, "N1");
    assert.equal(row.restsOn, "b5b (exit N)", "the row names the task that rests on it");
    assert.equal(row.openSource, "client", "exit N's door stop is read from the client, not the server");
    assert.ok(row.feet.door !== undefined, "the door stop is set");
    assert.deepEqual(problemsOf({ outcome: row.outcome, reach: row.reach, shutInside: row.shutInside, feet: row.feet, bodyInGate: row.bodyInGate }), [], "no defect");
    assert.ok(row.reach.length >= 1, "every gate use is recorded with its reach");
    assert.deepEqual(row.held, [[false], [false], [false], [false]], "the row keeps the four server reads, each asking for the food: dirt is in hand, so false");
    assertNothingLeft(parts);
    for (const event of ["entityMoved", "physicsTick"]) assert.equal(added(event), 0, `${event} listeners were left`);
    assert.equal(harness.clock.pendingGlobalTimers(), 0);
  });

  test(`an A2 trial keeps its server door read as the opening source, its row names the control at ${ticksPerSecond} tps`, async () => {
    const parts = rig(ticksPerSecond);
    const { harness, subject, probes } = parts;
    using _installed = harness.clock.install();
    const row = await penExitTrial({ subject, probes }, PEN_EXIT_ARMS.A2);
    assert.equal(row.arm, "A2");
    assert.equal(row.restsOn, "-a4 (control)");
    assert.equal(row.openSource, "server");
    assert.equal(row.held.length, 6, "exit A's row keeps its six server reads");
    assert.ok(row.held.every((reads) => reads.every((held) => held === false)), "every server read of exit A asks for the food and gets false");
    assertNothingLeft(parts);
    assert.equal(harness.clock.pendingGlobalTimers(), 0);
  });

  test(`the trace keeps every 5th client tick from the swap: floor(n / 5) + 1 samples after n ticks, at ${ticksPerSecond} tps`, async () => {
    const parts = rig(ticksPerSecond);
    const { harness, subject, probes } = parts;
    using _installed = harness.clock.install();
    const row = await penExitTrial({ subject, probes }, PEN_EXIT_ARMS.N1);
    assert.equal(row.trace[0]!.tick, 0, "the first sample is the swap");
    assert.equal(row.trace[1]!.tick, 5, "the next is 5 client ticks on");
    assert.equal(row.trace.length, Math.floor(row.clientTicks / 5) + 1, `${row.clientTicks} client ticks`);
  });
}

test("openClientTicks counts the physics ticks from the open send to the shut send, the same count at 20 and 10 tps for the same walk", async () => {
  const counts: (number | null)[] = [];
  for (const ticksPerSecond of [20, 10]) {
    const parts = rig(ticksPerSecond);
    const { harness, subject, probes } = parts;
    using _installed = harness.clock.install();
    const row = await penExitTrial({ subject, probes }, PEN_EXIT_ARMS.N1);
    counts.push(row.openClientTicks);
  }
  assert.equal(typeof counts[0], "number", "the open and the shut are both on the trace");
  assert.equal(counts[1], counts[0], "a client tick is 50 ms at either server rate, so the walk counts the same");
});

// The server stops when the first cow moves: the next wait that ends is the food swap's hold ("held dirt"), and its failure is the server answer's bounded stall.
// The cows and fence cannot be taken away on a dead server (their own answers time out and are part of the failure), so the listeners and the timers are asserted gone.
test("a trial on a server that stops at the first cow step fails with a bounded stall, and leaves no listener or timer behind", async () => {
  const { harness, subject, probes } = rig(20);
  using _installed = harness.clock.install();
  const added = listenersAddedSince(harness.bot);
  await subject.wait(1_500);
  harness.bot.once("entityMoved", () => harness.server.stop());
  const failure = await penExitTrial({ subject, probes }, PEN_EXIT_ARMS.N1).then(() => null, (error: unknown) => error);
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
    const failure = await penExitTrial({ subject, probes }, PEN_EXIT_ARMS.N1).then(() => null, (error: unknown) => error);
    const messages = (function flat(error: unknown): string[] { return error instanceof AggregateError ? error.errors.flatMap(flat) : [(error as Error).message]; })(failure);
    assert.ok(messages.some((message) => /gate use failed: not answered/.test(message)), `the failure names the gate use: ${messages.join(" | ")}`);
  });
}

// Planted fault: a problem added for `outcome !== "kept"` turns this red; the summary counts those rows as losses (animal-pen-summary.test.ts).
test("a cow outside at the end and a gate left open are outcomes, not problems, whatever the rest of the row says", () => {
  for (const outcome of ["kept", "cow outside", "gate open"]) assert.deepEqual(problemsOf({ outcome, reach: [1.5, 4.5], shutInside: true, feet: FULL_FEET }), [], outcome);
});

test("a cow outside with the body clear is a loss that passes: one outcome, no problem", () => {
  assert.deepEqual(problemsOf({ outcome: "cow outside", reach: [4], shutInside: true, feet: FULL_FEET, bodyInGate: false }), []);
});

test("a shut with the body in the gate cell is a problem, whatever the outcome says", () => {
  assert.deepEqual(problemsOf({ outcome: "gate open", reach: [4], shutInside: true, feet: FULL_FEET, bodyInGate: true }), ["shut with the body in the gate cell"]);
});

test("a gate use past GATE_REACH is a problem: 4.5 is in, 4.51 out", () => {
  assert.deepEqual(problemsOf({ outcome: "kept", reach: [4.51], shutInside: true, feet: FULL_FEET }), ["gate use out of reach"]);
});

test("an inside shut that does not read shut is a problem", () => {
  assert.deepEqual(problemsOf({ outcome: "kept", reach: [4], shutInside: false, feet: FULL_FEET }), ["inside shut not read shut"]);
});

test("a row without one of its stops is a problem", () => {
  assert.deepEqual(problemsOf({ outcome: "kept", reach: [4], shutInside: true, feet: { far: {}, corner: {}, lane: {}, door: {} } }), ["missing stop shut"]);
});
