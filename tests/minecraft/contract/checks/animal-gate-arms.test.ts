// The gate arms' own behaviour on the shared fake: the pure helpers at each side of their limits, the run order and bounds, and what each arm leaves behind.
// The fake has no way to say why a real cow stays outside (that is what the real-server runs measure), so no number of the game is asserted here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Entity } from "prismarine-entity";
import { listenersAddedSince } from "../../../../src/test-support/fake-bot/listener-counts.ts";
import { ZERO_ARENA, arenaFrame } from "../../arena/frame.ts";
import { fakeHarnessFor } from "../fake-harness.ts";
import { fakeContractSubject } from "../subject.ts";
import { longestStill } from "./animal-follow-analysis.ts";
import { type Probes, type ServerReading, fakeProbes } from "./animal-follow-scene.ts";
import { ARMS, animalGateArms, armTrial, bodyOverlapsGateCell, countArms, penEdits, plannedHolds, schedule, shutTrial, sideOfGate, worstCaseTicks } from "./animal-gate-arms.ts";
import { PEN_RING } from "./animal-pen-geometry.ts";
import { Vec3 } from "vec3";

const scene = readFileSync(new URL("../scenarios/animal-gate-arms.yaml", import.meta.url), "utf8");
const sceneNumber = (key: string) => Number(new RegExp(`^\\s+${key}: (\\d+)`, "mu").exec(scene)?.[1]);

const pen = { gate: new Vec3(0, -60, 0), centre: new Vec3(0, -60, 2) };
const at = (x: number, z: number) => ({ x, y: -60, z });

test("a cow in the gate cell is told from one inside the centre line and one outside, at each edge of the cell", () => {
  assert.equal(sideOfGate(at(0.5, 0.7), pen), "gate", "inside the centre line (z >= 0.5) and in the gate cell: the cell wins");
  assert.equal(sideOfGate(at(0.5, 1.0), pen), "inside", "the cell's far edge is the next cell");
  assert.equal(sideOfGate(at(0.5, 0.0), pen), "gate", "the cell's near edge is in it");
  assert.equal(sideOfGate(at(0.5, -0.001), pen), "outside");
  assert.equal(sideOfGate(at(1.001, 0.2), pen), "outside", "beside the aperture, outside the centre line");
  assert.equal(sideOfGate(at(1.001, 1.5), pen), "inside", "beside the gate cell but inside the pen");
});

test("a body 0.9 wide overlaps the gate cell when its edge passes the cell's edge, touching is not overlapping", () => {
  assert.equal(bodyOverlapsGateCell(at(0.5, 1.449), 0.9, pen), true);
  assert.equal(bodyOverlapsGateCell(at(0.5, 1.451), 0.9, pen), false);
  assert.equal(bodyOverlapsGateCell(at(-0.449, 0.5), 0.9, pen), true);
  assert.equal(bodyOverlapsGateCell(at(-0.451, 0.5), 0.9, pen), false);
});

test("gate arms never start twice in one block, and the one-cell steps stand where two would", () => {
  const holds = plannedHolds();
  for (let i = 1; i < holds.length; i += 1) assert.notEqual(holds[i]!.block, holds[i - 1]!.block, `${holds[i - 1]!.trial} and ${holds[i]!.trial} stand in one block`);
  const order = schedule();
  assert.deepEqual(order.map(({ arm }) => arm), ["A", "B", "A", "D", "A", "C", "E", "F"], "A three times a run, each other arm once");
  const stepped = order.filter(({ stepAside }) => stepAside !== null).map(({ arm }) => arm);
  assert.deepEqual(stepped, ["C", "E", "F"], "each starts where the arm before it ended");
  assert.equal(holds.filter(({ trial }) => trial === "step aside").length, stepped.length);
});

test("the arms' counts group each trial by its outcome, count a throw apart, and leave the one-cell steps out", () => {
  const counts = countArms({
    "A#1": { outcome: "entered" }, "A#2": { outcome: "entered" }, "A#3": { outcome: "missed" }, "B#1": { outcome: "invalid" },
    "D#1": { outcome: "kept" }, "step before C#1": { problems: [] }, "C#1": { threw: "the server stalled" },
  });
  assert.deepEqual(counts, { A: { n: 3, threw: 0, outcomes: { entered: 2, missed: 1 } }, B: { n: 1, threw: 0, outcomes: { invalid: 1 } }, D: { n: 1, threw: 0, outcomes: { kept: 1 } }, C: { n: 1, threw: 1, outcomes: {} } });
});

test("the scene's stillness guard and game-time bound hold the arms' worst case, also at 10 tps with the wall backstop", () => {
  const holds = plannedHolds();
  assert.ok(longestStill(holds) * 2 <= sceneNumber("stillTicks"), `${longestStill(holds)} ticks in one block against the scene's ${sceneNumber("stillTicks")}`);
  const worst = worstCaseTicks();
  assert.ok(worst <= sceneNumber("timeout") * 20, `${worst} ticks against ${sceneNumber("timeout")} game seconds`);
  for (const ticksPerSecond of [20, 10]) assert.ok(worst / ticksPerSecond <= sceneNumber("timeout") + 120, `${worst / ticksPerSecond} s at ${ticksPerSecond} tps against ${sceneNumber("timeout")} + 120`);
  assert.deepEqual(animalGateArms.fakeTickRates, [20, 10]);
});

function rig(ticksPerSecond: number) {
  const frame = arenaFrame(ZERO_ARENA);
  const harness = fakeHarnessFor(animalGateArms.fixture, frame, { ticksPerSecond }, 0, true, -61);
  const subject = fakeContractSubject(harness, frame);
  const probes: Probes = fakeProbes(subject);
  return { harness, subject, probes };
}

type Rig = ReturnType<typeof rig>;
const animalsOf = (harness: Rig["harness"]) => Object.values(harness.bot.entities).filter(({ name }) => name === "cow" || name === "chicken");

/** What a trial leaves behind on the fake: no animal, dirt in the hand, no fence or gate cell. */
function assertNothingLeft({ harness, subject }: Rig) {
  assert.equal(animalsOf(harness).length, 0, "an animal was left");
  assert.equal(harness.bot.heldItem?.name, "dirt");
  for (const [x, z] of PEN_RING) assert.equal(harness.bot.blockAt(subject.world([x, -60, z + 2]))?.name, "air", `${x},${z} was left`);
}

for (const ticksPerSecond of [20, 10]) {
  test(`arm A is asserted and passes on the fake, B to F push no problem whatever the cow does, and each leaves nothing behind at ${ticksPerSecond} tps`, async () => {
    const parts = rig(ticksPerSecond);
    const { harness, subject, probes } = parts;
    using _installed = harness.clock.install();
    const added = listenersAddedSince(harness.bot);
    const asserted = await armTrial({ subject, probes }, ARMS.A);
    assert.deepEqual(asserted.problems, []);
    assert.equal(asserted.outcome, "entered", "the fake's cow enters by the open gate when the bot stands 3 blocks inside it");
    assert.equal(asserted.side, "inside");
    assertNothingLeft(parts);
    const centre = await armTrial({ subject, probes }, ARMS.B);
    assert.equal(centre.outcome, "missed", "the fake keeps a cow at its stand-off outside the doorway with the bot 2 blocks inside");
    assert.equal(centre.side, "gate", "it stands in the gate cell");
    assert.match(centre.cows[0]!.problems.join("|"), /did not enter by the doorway/, "the row says the miss");
    assert.deepEqual(centre.problems, [], "and a discovery arm turns none of it into a failure");
    assertNothingLeft(parts);
    for (const arm of [ARMS.C, ARMS.E, ARMS.F]) {
      const row = await armTrial({ subject, probes }, arm);
      assert.deepEqual(row.problems, [], `arm ${arm.name}`);
      assert.equal(row.arm, arm.name);
      assert.equal(row.cows.length, arm.name === "E" ? 2 : 1, `arm ${arm.name}: E has two cows, the others one`);
      assert.equal(row.gate, arm.name === "C" ? "none" : "open", "only arm C has no gate block in the doorway");
      if (arm.name === "F") assert.equal(row.cows[0]!.name, "chicken");
      if (arm.name === "F") assert.equal(row.tempted, true, "the chicken is tempted by the seeds (a wrong food would leave it untempted)");
      assertNothingLeft(parts);
    }
    for (const event of ["entityMoved", "physicsTick"]) assert.equal(added(event), 0, `${event} listeners were left`);
    assert.equal(harness.clock.pendingGlobalTimers(), 0);
  });

  test(`arm D walks in with the cow behind, out through the gate and shuts it, and records the cow against the gate cell at ${ticksPerSecond} tps`, async () => {
    const parts = rig(ticksPerSecond);
    const { harness, subject, probes } = parts;
    using _installed = harness.clock.install();
    const row = await shutTrial({ subject, probes });
    assert.deepEqual(row.problems, []);
    assert.equal(row.cameToStandOff, true);
    assert.equal(row.walkedIn, true);
    assert.equal(row.nearInPen, true);
    assert.equal(row.cowsInside + row.cowsOutside, 1);
    assert.equal(row.gateShut, true, "the use after the walk out shuts the gate (the fake answers a use on a gate: contract check gate-open-shut)");
    assert.equal(row.useError, undefined);
    assert.equal(row.outcome, row.cowsOutside === 0 ? "kept" : "cow outside", "a shut gate: the row says whether the cow stayed in");
    assert.equal(typeof row.atFar.bodyOverlapsGateCell, "boolean");
    assert.equal(typeof row.bodyWidth, "number");
    assertNothingLeft(parts);
  });
}

test("an asserted arm turns a miss into the check's problem, a discovery arm does not, and arm C has no gate block in the doorway", async () => {
  const parts = rig(20);
  using _installed = parts.harness.clock.install();
  const missed = await armTrial({ subject: parts.subject, probes: parts.probes }, { ...ARMS.B, asserted: true });
  assert.match(missed.problems.join("|"), /did not enter by the doorway/, "B's cow stays outside the doorway on the fake; asserted, that is the check's problem");
  assertNothingLeft(parts);
  assert.equal(penEdits(parts.subject, "open").length - penEdits(parts.subject, "none").length, 1, "the doorway: one gate block, or none");
  assert.equal(penEdits(parts.subject, "none").some(({ block }) => typeof block === "object"), false);
});

test("a probe that throws is a throw of the trial, not a row, and the trial leaves nothing behind", async () => {
  const { harness, subject } = rig(20);
  using _installed = harness.clock.install();
  const lost: Probes = { async read(_mob: Entity): Promise<ServerReading> { throw new Error("server read failed"); }, place() {} };
  await assert.rejects(armTrial({ subject, probes: lost }, ARMS.A), /server read failed/);
  assertNothingLeft({ harness, subject, probes: lost });
});
