import assert from "node:assert/strict";
import test from "node:test";
import { sleepOutcomes } from "#src/actions/sleep/contract.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { bedShelterFlow } from "./bed-shelter.ts";
import {
  answerNoMorning,
  BEDTIME,
  detailOf,
  failure,
  FLOOR,
  intercept,
  isCell,
  POCKET,
  rig,
  run,
  slabFloors,
  TAKEN,
} from "./bed-shelter-fixtures.test.ts";
import type { ShelterHole } from "./resume.ts";

test("a night bed shelter digs 3, roofs, digs the 4 pocket cells in order, waits for 12542, sleeps once, climbs out", async () => {
  const r = rig(); r.answerSleep();
  const holes: ShelterHole[] = [];
  const result = await run({ ...r.context, onHole: (hole) => holes.push(hole) });
  assert.deepEqual(r.order(), ["dig", "dig", "dig", "place", "dig", "dig", "dig", "dig", "sleep", "dig", "navigate"]);
  assert.deepEqual(r.digs(), [{ x: 0, y: 63, z: 0 }, { x: 0, y: 62, z: 0 }, FLOOR, ...POCKET, { x: 0, y: 63, z: 0 }]);
  assert.deepEqual(r.calls("navigate"), [{ x: 0, y: 64, z: 0, range: 1 }]);
  assert.deepEqual(holes, [{ x: 0, y: 64, z: 0, depth: 3, roofed: true }]);
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(detailOf(result).startsWith(`slept in my bed in a shelter at 0 61 0: ${TAKEN}; `), detailOf(result));
  assert.match(detailOf(result), /roofed with dirt at 0 61 0.*climbed out; resumes: 0$/u);
});

for (const [name, walkFails, words] of [
  ["runs and the detail says why", false, "dug a plain shelter; sheltered "],
  ["cannot be reached: the detail says it was tried, not dug", true, "tried a plain shelter; could not reach any of 3 spots"],
] as const) {
  test(`no pocket but a plain spot: the plain shelter ${name}`, async () => {
    const r = rig();
    slabFloors(r);
    if (walkFails) r.runtime.failures.navigate = "[NO_PATH] no route";
    // A protected own column makes every spot a walk away.
    const areas = walkFails ? [{ regionId: 1, label: "house", owner: "Ayla", min: { x: 0, y: 55, z: 0 }, max: { x: 0, y: 70, z: 0 } }] : [];
    const result = await run({ ...r.context, areas, onHole: () => { r.night.over = true; } });
    assert.equal(result.status, walkFails ? "failed" : "done", detailOf(result));
    assert.ok(detailOf(result).startsWith(`no room for a bed beside a hole here: ${words}`), detailOf(result));
    assert.deepEqual(r.digs().map((cell) => cell.y), walkFails ? [] : [63, 62, 61, 63]);
    assert.deepEqual(r.calls("sleep"), []);
  });
}

for (const [name, status, words, shown] of [
  ["BED_NO_SAFE_ZONE from inside the pocket", "failed", "[BED_NO_SAFE_ZONE] refused here", { bed: false }],
  ["BED_PLACEMENT_FAILED", "failed", "[BED_PLACEMENT_FAILED] no footprint", { bed: false }],
  ["BED_HOSTILES_NEARBY", "failed", "[BED_HOSTILES_NEARBY] a zombie", {}],
  ["BED_SLEEP_REJECTED", "failed", sleepOutcomes.sleepRejected("the bed is occupied"), {}],
  ["a day use", "succeeded", sleepOutcomes.daytimeRespawnSet(100), {}],
  ["a wake at night", "partial", sleepOutcomes.wokeAtNight(15_000), {}],
  ["still in bed though the day came", "partial", sleepOutcomes.stillInBed(9_000, 100, sleepOutcomes.stillInBedWhy.dayCameNoWake), { morning: true }],
] as const) {
  test(`a sleep answer that is no slept night (${name}): she waits for day and the detail says the answer`, async () => {
    const r = rig();
    answerNoMorning(r, status, words, shown);
    let waited = 0;
    const result = await run({ ...r.context, alive: () => { if (r.calls("sleep").length === 1 && ++waited === 3) r.night.over = true; } });
    assert.equal(result.status, "done", detailOf(result));
    assert.equal(r.calls("sleep").length, "bed" in shown ? 1 : 2, "one night sleep, then one by day only beside a bed");
    assert.ok(waited >= 3, "waited in the hole after the answer");
    assert.ok(detailOf(result).startsWith(`sheltered at 0 61 0; the bed: ${words}; `), detailOf(result));
    assert.match(detailOf(result), /climbed out/u);
  });
}

test("begun at 12100: no sleep call at 12541, one at 12542", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const r = rig({ timeOfDay: 12_100 }); r.answerSleep();
  let slices = 0;
  const running = bedShelterFlow({ ...r.context, alive: () => { slices += 1; } });
  await clock.advance(60, 5);
  r.setTime(BEDTIME - 1);
  const before = slices;
  await clock.advance(60, 5);
  assert.ok(slices > before, "still waiting in the hole");
  assert.deepEqual(r.calls("sleep"), []);
  r.setTime(BEDTIME);
  const result = await clock.settle(running, 200, 5);
  assert.equal(r.calls("sleep").length, 1);
  assert.equal(result.status, "done", detailOf(result));
});

test("the bot standing in a pocket cell at bedtime steps onto the shaft floor before the sleep call", async () => {
  const r = rig(); r.answerSleep();
  r.after((input) => isCell(input, POCKET[3]!), () => r.moveTo(1.5, 61, 0.5));
  const result = await run(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(r.calls("navigate")[0], { ...FLOOR, range: 0 });
  assert.ok(r.order().indexOf("navigate") < r.order().indexOf("sleep"), r.order().join(" "));
});

test("a step to the shaft floor that fails is retried after a return, never skipped into the sleep", async () => {
  const r = rig(); r.answerSleep();
  r.after((input) => isCell(input, POCKET[3]!), () => r.moveTo(1.5, 61, 0.5));
  let walks = 0;
  intercept(r, (tool) => (tool === "navigate" && ++walks === 1 ? failure("[HOSTILE_CONTACT] a zombie hit me") : null));
  const result = await run(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(r.calls("sleep").length, 1);
  assert.ok(r.order().indexOf("navigate") < r.order().indexOf("sleep"), r.order().join(" "));
  assert.match(detailOf(result), /resumes: 1 \(\[HOSTILE_CONTACT\]/u);
});

for (const [name, open, unreadable, dug] of [
  ["one cell already open is not dug", "1,62,0", false, [POCKET[0], POCKET[2], POCKET[3]]],
  ["unreadable: each dig's result tells what the cell is", null, true, POCKET],
  ["unreadable with one cell already open: that dig changes nothing and the next ones are dug", "1,61,0", true, POCKET.slice(1)],
] as const) {
  test(`the pocket, ${name}`, async () => {
    const r = rig(); r.answerSleep();
    if (open !== null) r.runtime.world.set(open, "air");
    if (unreadable) r.runtime.cellsAt = async () => { throw new Error("[MCP_CALL_FAILED] view_blocks: no answer"); };
    const result = await run(r.context);
    assert.equal(result.status, "done", detailOf(result));
    assert.deepEqual(r.digs().slice(3, -1), dug);
    assert.match(detailOf(result), /resumes: 0$/u);
  });
}

test("a reflex during a pocket dig: return to the floor, dig what is left, sleep", async () => {
  const r = rig(); r.answerSleep();
  let once = true;
  intercept(r, (tool, input) => {
    if (!once || tool !== "raw_action" || !isCell(input, POCKET[2]!)) return null;
    once = false; r.moveTo(2.5, 64, 0.5); return failure("[HOSTILE_CONTACT] a zombie hit me");
  });
  const result = await run(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(r.digs().slice(3, 7), POCKET);
  assert.deepEqual(r.calls("navigate")[0], { ...FLOOR, range: 0 });
  assert.equal(r.raw("place").length, 1, "the roof that stands is kept");
  assert.equal(r.calls("sleep").length, 1);
  assert.match(detailOf(result), /resumes: 1/u);
});

test("a pocket dig that keeps failing gives up after four resumes, naming the cell; the next shelter from there finishes", async () => {
  const r = rig();
  let broken = true;
  intercept(r, (tool, input) => (broken && tool === "raw_action" && isCell(input, POCKET[0]!) ? failure("tool broke") : null));
  const result = await run(r.context);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /^could not dig the bed pocket at 1 61 0: tool broke; gave up after 4 resumes/u);
  assert.deepEqual(r.calls("sleep"), []);
  // Next action from the end state: in the roofed shaft, the pocket not dug.
  broken = false; r.answerSleep();
  const next = await run(r.context);
  assert.equal(next.status, "done", detailOf(next));
  assert.equal(r.calls("sleep").length, 1);
});

test("displaced far while waiting for bedtime: a new pocket is searched where she is", async () => {
  const r = rig({ timeOfDay: 12_100 }); r.answerSleep();
  let slices = 0;
  const result = await run({ ...r.context, alive: () => {
    slices += 1;
    if (slices === 1) r.moveTo(30.5, 64, 0.5);
    else if (r.raw("dig").some((dig) => dig.x === 32)) r.setTime(BEDTIME);
  } });
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(r.raw("dig").some((dig) => dig.x === 30 && dig.y === 61), "a second shaft");
  assert.equal(r.calls("sleep").length, 1);
  assert.match(detailOf(result), /slept in my bed in a shelter at 30 61 0.*resumes: 1/u);
});

for (const [name, shouldFinishAt] of [["the day comes", false], ["a cooperative exit is asked", true]] as const) {
  test(`${name} before bedtime: no sleep call, she climbs out`, async () => {
    const r = rig({ timeOfDay: 12_100 });
    let finish = false;
    const result = await run({ ...r.context, alive: () => { if (shouldFinishAt) finish = true; else r.night.over = true; } }, () => finish);
    assert.equal(result.status, "done", detailOf(result));
    assert.deepEqual(r.calls("sleep"), []);
    assert.ok(detailOf(result).startsWith("sheltered at 0 61 0; the bed: not used, the shelter ended before I slept; "), detailOf(result));
    assert.match(detailOf(result), /climbed out/u);
  });
}

test("by day nothing is submitted", async () => {
  const r = rig(); r.night.over = true;
  const result = await run(r.context);
  assert.equal(result.status, "done");
  assert.match(detailOf(result), /^no night here: nothing to shelter from/u);
  assert.deepEqual(r.runtime.submitted, []);
});

test("no column with a pocket nor a plain one: failed with the bed search's own counts, nothing submitted", async () => {
  const r = rig();
  slabFloors(r);
  const blocksIn = r.runtime.blocksIn.bind(r.runtime);
  let reads = 0;
  // The ground goes between the bed search and the plain one, so both find nothing and their counts differ.
  r.runtime.blocksIn = async (min, max) => { if (++reads === 2) r.runtime.groundTop = 0; return blocksIn(min, max); };
  const result = await run(r.context);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /^no ground for a shelter with a bed: no ground near here .*\(of 169 columns.*169 no room for a bed beside the hole\): go_to another patch of dry, solid ground and call sleep there; resumes: 0$/u);
  assert.deepEqual(r.runtime.submitted, []);
});

test("shelterPhase is called true then false, the false also on a stop", async () => {
  for (const stop of [false, true]) {
    const r = rig({ timeOfDay: 12_100 });
    const phases: boolean[] = [];
    const result = await run({ ...r.context, shelterPhase: (on) => phases.push(on), alive: () => {
      assert.deepEqual(phases, [true], "on while she shelters");
      if (stop) r.controller.abort(); else r.night.over = true;
    } });
    assert.equal(result.status, stop ? "stopped" : "done", detailOf(result));
    assert.deepEqual(phases, [true, false]);
  }
});

test("a stop during the sleep answers stopped: no climb", async () => {
  const r = rig();
  r.runtime.failNext.sleep = { error: "cancelled by caller", effect: () => r.controller.abort() };
  const result = await run(r.context);
  assert.equal(result.status, "stopped");
  assert.equal(r.order().at(-1), "sleep");
});

test("next action: after a done bed shelter, a second one from where the climb ended and a third farther away both finish", async () => {
  const r = rig(); r.answerSleep();
  assert.equal((await run(r.context)).status, "done");
  for (const farther of [false, true]) {
    if (farther) r.moveTo(20.5, 64, 0.5);
    const first = r.runtime.submitted.length;
    r.night.over = false; r.answerSleep();
    const result = await run(r.context);
    assert.equal(result.status, "done", detailOf(result));
    assert.match(detailOf(result), /^slept in my bed in a shelter at /u);
    assert.equal(r.runtime.submitted.slice(first).filter((call) => call.tool === "sleep").length, 1);
  }
});
