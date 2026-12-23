// The assay's own behaviour on the shared fake: what it leaves behind when a trial or its cleanup fails, and that its scene fits the guards.
// The fake has no animal AI, so no number of the game is asserted here: the master's real-server runs measure those.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import { listenersAddedSince } from "../../../../src/test-support/fake-bot/listener-counts.ts";
import { ZERO_ARENA, arenaFrame } from "../../arena/frame.ts";
import { fakeHarnessFor } from "../fake-harness.ts";
import { type ContractSubject, fakeContractSubject } from "../subject.ts";
import { AGE_STALE, STAND_OFF, STAND_OFF_BAND, longestStill } from "./animal-follow-analysis.ts";
import { type Probes, type ServerReading, traceMob, waitFor, withBlocks, withMob } from "./animal-follow-scene.ts";
import { animalTemptFollow, followTrials, holdParts, plannedHolds, worstCaseTicks } from "./animal-tempt-follow.ts";

const scene = readFileSync(new URL("../scenarios/animal-tempt-follow.yaml", import.meta.url), "utf8");
const sceneNumber = (key: string) => Number(new RegExp(`^\\s+${key}: (\\d+)`, "mu").exec(scene)?.[1]);

function rig(ticksPerSecond = 20, offset = ZERO_ARENA) {
  const frame = arenaFrame(offset);
  const harness = fakeHarnessFor(animalTemptFollow.fixture, frame, { ticksPerSecond }, 0, true, -61);
  const subject = fakeContractSubject(harness, frame);
  const probes: Probes = {
    async read(mob: Entity, held?: string): Promise<ServerReading> {
      const { x, y, z } = harness.bot.entity.position;
      return { tick: harness.server.gameTime, bot: { x, y, z }, mob: { x: mob.position.x, y: mob.position.y, z: mob.position.z },
        held: held === undefined ? null : harness.bot.heldItem?.name === held };
    },
    place(mob, at) { mob.position.set(at.x, at.y, at.z); harness.bot.emit("entityMoved", mob); },
  };
  return { harness, subject, probes };
}

const cowsOf = (harness: ReturnType<typeof rig>["harness"]) => Object.values(harness.bot.entities).filter(({ name }) => name === "cow");

test("the scene's stillness guard and game-time bound hold every trial's worst case, and trials move the bot between blocks", () => {
  const holds = plannedHolds();
  assert.ok(longestStill(holds) * 2 <= sceneNumber("stillTicks"), `${longestStill(holds)} ticks in one block against the scene's ${sceneNumber("stillTicks")}`);
  assert.ok(longestStill(holds) > 0);
  for (let i = 1; i < holds.length; i += 1) {
    if (holds[i]!.trial === "leg end" || holds[i - 1]!.trial === "leg end") continue;
    assert.notEqual(holds[i]!.block, holds[i - 1]!.block, `${holds[i - 1]!.trial} and ${holds[i]!.trial} stand in one block`);
  }
  assert.deepEqual(animalTemptFollow.fakeTickRates, [20, 10]);
  assert.equal(animalTemptFollow.waitsForFake, undefined, "the measured tempt fake of task b3 answers the check");
});

// the scene's goal timeout counts game ticks, and the trial is also cut at timeout + 120 s of wall time (tests/minecraft/README.md "watchdog"): at 10 tps the worst case must fit both
for (const ticksPerSecond of [20, 10]) {
  test(`the worst case of the whole assay fits the scene's timeout and wall backstop at ${ticksPerSecond} tps`, () => {
    const worst = worstCaseTicks();
    assert.ok(worst <= sceneNumber("timeout") * 20, `${worst} ticks against ${sceneNumber("timeout")} game seconds`);
    assert.ok(worst / ticksPerSecond <= sceneNumber("timeout") + 120, `${worst / ticksPerSecond} s of wall time at ${ticksPerSecond} tps against ${sceneNumber("timeout")} + 120`);
  });
}

/** What a trial leaves behind on the fake: no animal, dirt in the hand, no fence cell, and none of the listeners and timers its traces added. */
function assertNothingLeft(harness: ReturnType<typeof rig>["harness"], subject: ContractSubject, cells: readonly Vec3[] = []) {
  assert.equal(Object.values(harness.bot.entities).filter(({ name }) => name === "cow" || name === "chicken").length, 0, "an animal was left");
  assert.equal(harness.bot.heldItem?.name, "dirt");
  for (const cell of cells) assert.equal(harness.bot.blockAt(cell)?.name, "air", `${cell} was left`);
  assert.ok(subject);
}

for (const ticksPerSecond of [20, 10]) {
  for (const offset of [ZERO_ARENA, { x: 1024, z: 1536 }]) {
    test(`a trial teleports with the body held only for the teleport, and walks a valid leg, at ${ticksPerSecond} tps and ${offset.x},${offset.z}`, async () => {
      const { harness, subject, probes } = rig(ticksPerSecond, offset);
      using _installed = harness.clock.install();
      const physics = harness.bot.physicsEnabled;
      let physicsAtSummon: boolean | undefined;
      const result = await followTrials.legTrial({
        subject: { ...subject, async summonMob(...args) { physicsAtSummon = harness.bot.physicsEnabled; return subject.summonMob(...args); } } as ContractSubject,
        probes,
      });
      assert.equal(physicsAtSummon, physics);
      assert.equal(result.invalid, undefined, "the fake bot's walk is the route");
      assert.ok(Math.abs(result.walked - 8) < 0.5);
      // the fake's cow follows the held wheat at its measured pace and stand-off: it is behind at the arrival and comes within the limit
      assert.equal(result.invalid, undefined);
      assert.ok(result.lagAtArrival > 3, `the cow is ${result.lagAtArrival.toFixed(1)} blocks behind at the arrival`);
      assert.equal(result.catchUp.kind === "censored", false);
      // measured (facts "Tempt and follow"): 21 to 25 ticks at 20 tps, 38 to 41 at 10
      const [least, most] = ticksPerSecond === 20 ? [21, 25] : [38, 41];
      assert.ok((result.catchUp.ticks ?? 0) >= least && (result.catchUp.ticks ?? 0) <= most, `${result.catchUp.ticks} ticks to catch up, measured ${least} to ${most}`);
      assert.ok(result.lagAtArrival >= (ticksPerSecond === 20 ? 5.4 : 7.7) - 0.1 && result.lagAtArrival <= (ticksPerSecond === 20 ? 5.7 : 7.9) + 0.1, `${result.lagAtArrival.toFixed(2)} blocks behind at the arrival`);
      assert.equal(cowsOf(harness).length, 0);
      assert.equal(harness.bot.heldItem?.name, "dirt");
    });
  }
}

for (const ticksPerSecond of [20, 10]) {
  test(`a range trial whose food cannot be put away still removes its animal and keeps both failures at ${ticksPerSecond} tps`, async (t) => {
    const { harness, subject } = rig(ticksPerSecond);
    using _installed = harness.clock.install();
    const equip = harness.bot.equip.bind(harness.bot);
    t.mock.method(harness.bot, "equip", async (item: { name: string }, destination: string) => {
      if (item.name === "dirt") throw new Error("cleanup equip failed");
      return equip(item as never, destination as never);
    });
    const failing: Probes = { async read() { throw new Error("server read failed"); }, place() {} };
    const trial = followTrials.temptTrial({ subject, probes: failing }, { name: "cow", baby: false, food: "wheat", distance: 6, bot: [-5.5, -60, -4.5], window: 200 });
    await assert.rejects(trial, (error: unknown) => error instanceof AggregateError &&
      error.errors.map(String).some((cause) => /server read failed/.test(cause)) && error.errors.map(String).some((cause) => /cleanup equip failed/.test(cause)));
    assert.equal(cowsOf(harness).length, 0, "an animal was left");
  });
}

/** A server that reads the cow `drift` blocks east of where it is in the reading before the food (the dirt reading), for the first `times` of them: the cow strolled off its start. */
function drifting(base: Probes, drift: number, times: number): { probes: Probes; placed: () => number } {
  let drifted = 0;
  let placed = 0;
  return {
    placed: () => placed,
    probes: {
      async read(mob, held) {
        const reading = await base.read(mob, held);
        if (held !== "dirt" || drifted >= times) return reading;
        drifted += 1;
        return { ...reading, mob: { ...reading.mob, x: reading.mob.x + drift } };
      },
      place(mob, at) { placed += 1; base.place(mob, at); },
    },
  };
}
const rangeSpec = { name: "cow", baby: false, food: "wheat", distance: 6, bot: [-5.5, -60, -4.5] as [number, number, number], window: 200 };

// a start that drifted once is put back and retaken (the red case: today's row is invalid); one still off after two retakes is invalid and gets no food
const startCases = [
  { label: "put back or retaken", drifts: 1, retakes: 1, placed: 2, invalid: undefined, came: true },
  { label: "invalid after two retakes", drifts: 99, retakes: 2, placed: 3, invalid: /start gap 7\.00 is not the requested 6/, came: false },
] as const;
for (const ticksPerSecond of [20, 10]) {
  for (const expected of startCases) {
    test(`a range trial whose start drifted is ${expected.label} at ${ticksPerSecond} tps`, async () => {
      const { harness, subject, probes } = rig(ticksPerSecond);
      using _installed = harness.clock.install();
      const { probes: drift, placed } = drifting(probes, 1, expected.drifts);
      const trial = await followTrials.temptTrial({ subject, probes: drift }, rangeSpec);
      if (expected.invalid === undefined) assert.equal(trial.invalid, undefined, "the cow was put back and the start read again");
      else assert.match(trial.invalid!, expected.invalid);
      assert.equal(trial.retakes, expected.retakes);
      assert.equal(placed(), expected.placed, "the first put-back, then one per retake, never a fourth");
      assert.equal(trial.came, expected.came);
      assert.equal(trial.attributed, expected.came);
      assert.equal(cowsOf(harness).length, 0);
    });
  }
}

test("the range holds count the put-backs and the discovery rows of 10 and 11 blocks", () => {
  const ranges = plannedHolds().filter((hold) => hold.trial === "range");
  assert.equal(ranges.length, 5, "6, 9, 10, 11 and 12 blocks");
  const { CONTROL_TICKS, RANGE_WINDOW, CLEANUP_TICKS, PUT_BACK_TICKS, RANGE_RETAKES } = holdParts;
  assert.equal(RANGE_RETAKES, 2);
  for (const hold of ranges) assert.equal(hold.ticks, CONTROL_TICKS + AGE_STALE + (RANGE_RETAKES + 1) * PUT_BACK_TICKS + RANGE_WINDOW + AGE_STALE + CLEANUP_TICKS);
});

test("a summon whose answer was lost does not leave the animal it spawned behind", async () => {
  const { harness, subject } = rig();
  using _installed = harness.clock.install();
  const lost = { ...subject, async summonMob(...args: Parameters<ContractSubject["summonMob"]>) {
    await subject.summonMob(...args);
    throw new Error("summon answer lost");
  } } as ContractSubject;
  await assert.rejects(withMob(lost, { name: "cow", at: [2.5, -60, 0.5], baby: false }, async () => "never run"), /summon answer lost/);
  assert.equal(cowsOf(harness).length, 0);
});

test("a removal that fails does not skip putting the food away, and both errors are kept", async () => {
  const { harness, subject } = rig();
  using _installed = harness.clock.install();
  const failing = { ...subject, async removeMob() { throw new Error("kill not heard"); } } as ContractSubject;
  await assert.rejects(withMob(failing, { name: "cow", at: [2.5, -60, 0.5], baby: false }, async () => { throw new Error("trial failed"); }),
    (error: unknown) => error instanceof AggregateError && error.errors.map(String).join("|").includes("trial failed") && error.errors.map(String).join("|").includes("kill not heard"));
  assert.equal(harness.bot.heldItem?.name, "dirt");
});

test("blocks placed for a trial are all taken away when a later edit or the trial fails", async () => {
  const { harness, subject } = rig();
  using _installed = harness.clock.install();
  const cells = [0, 1, 2].map((x) => subject.world([x, -60, 5]));
  let edits = 0;
  const failing = { ...subject, async setBlock(...args: Parameters<ContractSubject["setBlock"]>) {
    edits += 1;
    if (edits === 3) throw new Error("third edit failed");
    return subject.setBlock(...args);
  } } as ContractSubject;
  await assert.rejects(withBlocks(failing, cells.map((cell) => ({ cell, block: "oak_fence" })), async () => "never run"), /third edit failed/);
  for (const cell of cells) assert.equal(harness.bot.blockAt(cell)?.name, "air");
  await assert.rejects(withBlocks(subject, cells.map((cell) => ({ cell, block: "oak_fence" })), async () => { throw new Error("trial failed"); }), /trial failed/);
  for (const cell of cells) assert.equal(harness.bot.blockAt(cell)?.name, "air");
});

// the trials the leg and range tests do not run (the gate trial is arm A: `animal-gate-arms.test.ts`): each leaves nothing behind
const wallCells = (subject: ContractSubject) => [-3, -2, -1, 0, 1].map((z) => subject.world([0, -60, z]));
for (const ticksPerSecond of [20, 10]) {
  for (const offset of [ZERO_ARENA, { x: 1024, z: 1536 }]) {
    test(`the stop, corner and young trials end cleanly on the fake at ${ticksPerSecond} tps and ${offset.x},${offset.z}`, async () => {
      const { harness, subject, probes } = rig(ticksPerSecond, offset);
      using _installed = harness.clock.install();
      const added = listenersAddedSince(harness.bot);
      const rigged = { subject, probes };
      const stop = await followTrials.stopTrial(rigged, { mode: "dirt", z: -2.5 });
      assert.deepEqual(stop.problems, [], "the fake's cow closes on the wheat and stops at once when it is dirt");
      assertNothingLeft(harness, subject);
      // plan b1c item 5: the second switch at the stand-off and the cow that never saw food are rows, never problems
      const settled = await followTrials.stopTrial(rigged, { mode: "settled", z: -0.5 });
      assert.deepEqual(settled.problems, []);
      assert.ok(Math.abs(settled.standOffBeforeSwitch! - STAND_OFF) <= STAND_OFF_BAND, `settled at ${settled.standOffBeforeSwitch}`);
      assertNothingLeft(harness, subject);
      const control = await followTrials.stopTrial(rigged, { mode: "control", z: 4.5 });
      assert.deepEqual(control.problems, []);
      assert.equal(control.nearerBy, 0, "the fake's cow has no stroll");
      assert.equal(control.mode, "control");
      assertNothingLeft(harness, subject);
      const corner = await followTrials.cornerTrial(rigged);
      assert.deepEqual(corner.problems, [], "the fake's cow goes round the end of the wall");
      assertNothingLeft(harness, subject, wallCells(subject));
      const young = await followTrials.temptTrial(rigged, { name: "chicken", baby: true, food: "wheat_seeds", distance: 6, bot: [-5.5, -60, 5.5], window: 400 });
      assert.equal(young.came, true);
      assert.equal(young.invalid, undefined, "the start of the control is as asked");
      assertNothingLeft(harness, subject);
      for (const event of ["entityMoved", "physicsTick"]) assert.equal(added(event), 0, `${event} listeners were left`);
      assert.equal(harness.clock.pendingGlobalTimers(), 0);
    });
  }
}

test("waitFor fails naming its wait when the server stops ticking", async () => {
  const { harness, subject } = rig();
  using _installed = harness.clock.install();
  await subject.wait(1_500);
  harness.server.stop();
  await assert.rejects(waitFor(subject, () => false, 100, "cow coming"), /cow coming: no change for/);
});

test("a trace counts a head turn apart and records a sample only where the follower's position changed", async () => {
  const { harness, subject } = rig();
  using _installed = harness.clock.install();
  const mob = await subject.summonMob("cow", subject.world([2.5, -60, 0.5]));
  const trace = traceMob(subject, mob);
  harness.bot.emit("entityMoved", mob);
  harness.bot.emit("entityMoved", mob);
  assert.equal(trace.lookOnly(), 2);
  assert.equal(trace.samples.length, 1);
  mob.position.x += 0.2;
  harness.bot.emit("entityMoved", mob);
  assert.equal(trace.samples.length, 2);
  trace.stop();
  await subject.removeMob(mob);
});
