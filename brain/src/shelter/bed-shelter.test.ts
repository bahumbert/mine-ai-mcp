import assert from "node:assert/strict";
import test from "node:test";
import { sleepOutcomes } from "#src/actions/sleep/contract.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { bedShelterFlow } from "./bed-shelter.ts";
import {
  answerNoMorning,
  BEDTIME,
  BUSY,
  closeCellAround,
  detailOf,
  failure,
  FLOOR,
  intercept,
  isCell,
  POCKET,
  type Rig,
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
  assert.deepEqual(r.calls("navigate"), [{ x: 0, y: 64, z: 0, range: 1, open_own_plots: true }]);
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

test("no pocket, and the bot stands in a closed cell with its top closed: the plain shelter says it used that cell, not tried", async () => {
  const r = rig();
  slabFloors(r);
  closeCellAround(r, { x: 0, y: 64, z: 0 });
  let checks = 0;
  const result = await run({ ...r.context, dayCame: async () => { checks += 1; return checks > 3; } }, () => false);
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(detailOf(result).startsWith("no room for a bed beside a hole here: used the closed cell I stood in; waited in the closed cell I already stood in"), detailOf(result));
  assert.deepEqual(r.digs(), []);
  assert.deepEqual(r.calls("sleep"), []);
});

test("no pocket, a closed cell held and then left for a dug hole: the fallback says it dug, not that it used the cell", async () => {
  const r = rig();
  slabFloors(r);
  closeCellAround(r, { x: 0, y: 64, z: 0 });
  let checks = 0;
  const dayCame = async () => {
    checks += 1;
    if (checks === 3) r.moveTo(0.5, 64, 3.5);
    return checks > 30;
  };
  const result = await run({ ...r.context, dayCame }, () => false);
  assert.ok(detailOf(result).startsWith("no room for a bed beside a hole here: dug a plain shelter; "), detailOf(result));
});

test("the plain fallback reached at dawn stays done: no room for a bed, no night here, not refused", async () => {
  const r = rig();
  slabFloors(r);
  // The night is still on at the first check, then the day comes before the plain fallback runs.
  let checks = 0;
  const result = await run({ ...r.context, dayCame: async () => { checks += 1; return checks > 1; } }, () => false);
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(detailOf(result).startsWith("no room for a bed beside a hole here: tried a plain shelter; no night here"), detailOf(result));
  assert.doesNotMatch(detailOf(result), /SHELTER_NO_NIGHT/u);
  assert.deepEqual(r.calls("sleep"), []);
});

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

test("every dry spot lies in another bot's area: no ground for a shelter with a bed, nothing submitted", async () => {
  const r = rig();
  // Bruno's house covers everything the search reads (its box is 15 wide, 9 high around her); his row has no id of hers.
  r.runtime.peers = [{ regionId: -1, label: "house", owner: "Bruno", holder: "Bruno", min: { x: -30, y: 40, z: -30 }, max: { x: 30, y: 90, z: 30 } }];
  const result = await run(r.context);
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /^no ground for a shelter with a bed: /u);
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

// The shaft dig refused at depth 2 leaves the hole at depth 1: the memory is told it, open, once (plan T6: every exit tells).
test("a bed shelter's shaft dig refused at depth 2 tells the hole at depth 1, open, once", async () => {
  const r = rig();
  intercept(r, (tool, input) => (tool === "raw_action" && isCell(input, { x: 0, y: 62, z: 0 }) ? failure("the block is too hard to dig") : null));
  const holes: ShelterHole[] = [];
  const result = await run({ ...r.context, onHole: (hole) => holes.push(hole) });
  assert.equal(result.status, "failed", detailOf(result));
  assert.deepEqual(holes, [{ x: 0, y: 64, z: 0, depth: 1, roofed: false }]);
});

// A plain shelter whose dig stops at depth 1 is open, not dug: the detail says it was tried.
test("a plain shelter whose dig is refused at depth 2 says tried, not dug", async () => {
  const r = rig();
  slabFloors(r);
  intercept(r, (tool, input) => (tool === "raw_action" && isCell(input, { x: 0, y: 62, z: 0 }) ? failure("the block is too hard to dig") : null));
  const result = await run(r.context);
  assert.ok(detailOf(result).startsWith("no room for a bed beside a hole here: tried a plain shelter"), detailOf(result));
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

// A roof left open at the dig (run 54: a late fall, or a place answered "still air") is tried again from the floor.

const OPEN_WORDS = "not used: no sleep call, a carried bed is placed only in a closed pocket and this hole is open";
const PLACE_AT_DIG = ["dig", "dig", "dig", "place"];
const POCKET_DIGS = ["dig", "dig", "dig", "dig"];
/** The sleep, then the climb out through the roof. */
const SLEEP_AND_CLIMB = ["sleep", "dig", "navigate"];

/** One flow, with what `onHole` said of the roof each time. */
async function runNotingRoof(r: Rig, alive?: () => void) {
  const roofed: boolean[] = [];
  const result = await run({ ...r.context, ...(alive && { alive }), onHole: (hole) => roofed.push(hole.roofed) });
  return { result, roofed };
}

for (const [name, firstStepFails] of [
  ["the fall of the third dig seen late and still late after the pocket: navigate to the floor, roofed, slept", false],
  ["a step to the floor that fails after the pocket changes nothing: the step before the sleep roofs, no resume", true],
] as const) {
  test(name, async () => {
    const r = rig({ lateFallAt: 61 }); r.answerSleep();
    let walks = 0;
    intercept(r, (tool) => (firstStepFails && tool === "navigate" && ++walks === 1 ? failure("[NO_PATH] no route") : null));
    const { result, roofed } = await runNotingRoof(r);
    assert.deepEqual(r.order(), ["dig", "dig", "dig", ...POCKET_DIGS, "navigate", "place", ...SLEEP_AND_CLIMB]);
    assert.deepEqual(r.calls("navigate")[0], { ...FLOOR, range: 0 });
    assert.deepEqual(roofed, [false, true]);
    assert.equal(result.status, "done", detailOf(result));
    assert.match(detailOf(result), /^slept in my bed in a shelter at 0 61 0.*resumes: 0$/u);
  });
}

test("the fall of the third dig caught up during the pocket digs: roofed without a navigate, slept", async () => {
  const r = rig({ lateFallAt: 61 }); r.answerSleep();
  r.after((input) => isCell(input, POCKET[0]!), () => r.moveTo(0.5, 61, 0.5));
  const { result, roofed } = await runNotingRoof(r);
  assert.deepEqual(r.order(), ["dig", "dig", "dig", ...POCKET_DIGS, "place", ...SLEEP_AND_CLIMB]);
  assert.deepEqual(roofed, [false, true]);
  assert.equal(result.status, "done", detailOf(result));
});

for (const [name, placeFails, order] of [
  ["a roof place answered still air: placed again after the pocket, slept", 1, [...PLACE_AT_DIG, ...POCKET_DIGS, "place"]],
  ["the roof refused at the dig and after the pocket, placed at the window: slept", 2, [...PLACE_AT_DIG, ...POCKET_DIGS, "place", "place"]],
] as const) {
  test(name, async () => {
    const r = rig({ placeFails }); r.answerSleep();
    const { result, roofed } = await runNotingRoof(r);
    assert.deepEqual(r.order(), [...order, ...SLEEP_AND_CLIMB]);
    assert.deepEqual(roofed, [false, true]);
    assert.equal(result.status, "done", detailOf(result));
  });
}

/** A first night with a roof that is never placed: the day comes in the first wait after the third `place`. */
async function openHoleNight() {
  const r = rig({ placeFails: 9 }); r.answerSleep();
  const { result } = await runNotingRoof(r, () => { if (r.raw("place").length === 3) r.night.over = true; });
  return { r, result };
}

test("a roof that is never placed: no sleep call, waits for day, the words say why", async () => {
  const { r, result } = await openHoleNight();
  assert.deepEqual(r.calls("sleep"), []);
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(detailOf(result).includes(`the bed: ${OPEN_WORDS}`), detailOf(result));
  assert.ok(detailOf(result).includes("in an open hole (the roof was not placed)"), detailOf(result));
  assert.deepEqual(r.order(), [...PLACE_AT_DIG, ...POCKET_DIGS, "place", "place", "navigate"]);
});

test("next action: the night after one in an open hole, the carried bed is slept in", async () => {
  const { r } = await openHoleNight();
  const first = r.runtime.submitted.length;
  r.night.over = false; r.faults.placeFails = 0; r.answerSleep();
  const next = await run(r.context);
  assert.equal(next.status, "done", detailOf(next));
  const asked = r.runtime.submitted.slice(first);
  assert.equal(asked.filter((call) => call.tool === "sleep").length, 1);
  assert.ok(asked.some((call) => call.input.operation === "place"), "the roof is placed");
});

/** The roof open at the window, then in the first wait a push out of the hole, so that a later round roofs it. */
function pushedFromOpenHole() {
  const r = rig({ placeFails: 3 });
  let pushed = false;
  const push = () => { if (!pushed && r.raw("place").length === 3) { pushed = true; r.moveTo(0.5, 64, 3.5); } };
  return { r, push };
}

test("the roof open at the window, pushed out and back: the round's roof is placed and she sleeps", async () => {
  const { r, push } = pushedFromOpenHole(); r.answerSleep();
  const { result, roofed } = await runNotingRoof(r, push);
  assert.deepEqual(r.order(), [...PLACE_AT_DIG, ...POCKET_DIGS, "place", "place", "navigate", "place", ...SLEEP_AND_CLIMB]);
  assert.deepEqual(r.calls("navigate")[0], { ...FLOOR, range: 0 });
  assert.equal(roofed.at(-1), true);
  assert.ok(detailOf(result).startsWith("slept in my bed in a shelter at 0 61 0"), detailOf(result));
  assert.match(detailOf(result), /resumes: 1 \(left the hole at 0 64 3\)$/u);
});

for (const [name, dayWith, bed] of [
  ["a refused sleep", (r: Rig) => r.refuseSleep("[BED_HOSTILES_NEARBY] a zombie", () => { r.night.over = true; }), "[BED_HOSTILES_NEARBY] a zombie"],
  // The day right after the later round's roof: no answer, so the words rest on the open mark alone.
  ["no sleep call", (r: Rig) => r.after((input) => input.operation === "place", () => { r.night.over = true; }), "not used, the shelter ended before I slept"],
] as const) {
  test(`the roof placed by a later round, then the day with ${name}: the words do not say open`, async () => {
    const { r, push } = pushedFromOpenHole();
    dayWith(r);
    const { result } = await runNotingRoof(r, push);
    assert.doesNotMatch(detailOf(result), /this hole is open/u);
    assert.ok(detailOf(result).includes(`the bed: ${bed}; `), detailOf(result));
    assert.match(detailOf(result), /in a hole roofed with/u);
  });
}

test("a reflex takes the body at the window's roof try and moves her out: back to the floor, then the sleep", async () => {
  const r = rig({ placeFails: 2 }); r.answerSleep();
  let places = 0;
  const sleptFrom: unknown[] = [];
  intercept(r, (tool, input) => {
    if (tool === "sleep") sleptFrom.push(r.runtime.snapshot.position);
    if (input.operation !== "place" || ++places !== 3) return null;
    r.moveTo(0.5, 64, 3.5); return BUSY;
  });
  const { result } = await runNotingRoof(r);
  assert.deepEqual(sleptFrom, [{ x: 0.5, y: 61, z: 0.5 }]);
  assert.match(detailOf(result), /^slept in my bed .*resumes: 1 \(left the shaft floor, now at 0 64 3\)$/u);
});

test("a stop during the roof try before the sleep answers stopped: nothing asked after it", async () => {
  const r = rig({ placeFails: 2 }); r.answerSleep();
  r.after((input) => input.operation === "place", () => r.controller.abort());
  const { result } = await runNotingRoof(r);
  assert.equal(result.status, "stopped", detailOf(result));
  assert.deepEqual(r.order(), [...PLACE_AT_DIG, ...POCKET_DIGS, "place", "place"]);
  assert.equal(r.asked.length, r.order().length);
});

test("the day comes during the pocket digs with the roof open: no further roof try, no sleep call", async () => {
  const r = rig({ placeFails: 1 }); r.answerSleep();
  r.after((input) => isCell(input, POCKET[3]!), () => { r.night.over = true; });
  await runNotingRoof(r);
  assert.deepEqual([r.raw("place").length, r.calls("sleep")], [1, []]);
});

// (unverified: a defensive read-back; no run or contract check shows a `navigate` that succeeds without moving her)
test("a step to the floor answered succeeded while she is not on it: no roof from there, no sleep call", async () => {
  const r = rig({ lateFallAt: 61 }); r.answerSleep();
  intercept(r, (tool, input) => (tool === "navigate" && input.range === 0 ? { status: "succeeded", error: null, code: null, preempted: false } : null));
  const { result } = await runNotingRoof(r, () => { r.night.over = true; });
  assert.deepEqual([r.raw("place"), r.calls("sleep")], [[], []]);
  assert.ok(detailOf(result).includes(`the bed: ${OPEN_WORDS}`), detailOf(result));
});

test("a stop during the roof try after the pocket answers stopped: nothing asked after it", async () => {
  const r = rig({ placeFails: 1 }); r.answerSleep();
  r.after((input) => input.operation === "place", () => r.controller.abort());
  const { result } = await runNotingRoof(r);
  assert.equal(result.status, "stopped", detailOf(result));
  assert.deepEqual(r.order(), [...PLACE_AT_DIG, ...POCKET_DIGS, "place"]);
  assert.equal(r.asked.length, r.order().length);
});

/** A reflex's hide under the hole (run 64, Dara): four cells under the surface cell 0 64 0, shut in and capped at 62. */
function hideUnderTheHole(r: Rig) {
  closeCellAround(r, { x: 0, y: 60, z: 0 });
  r.runtime.world.set("0,60,0", "air");
  r.runtime.world.set("0,61,0", "air");
  r.moveTo(0.5, 60, 0.5);
}

/**
 * The hide comes at the dig of `cell`: it cuts the dig (`hit`), holds the body as the dig is sent (`busy`), or comes
 * just after the cell was dug (`dug`). Returns every dig asked of the body.
 */
function hideAtDig(r: Rig, cell: typeof FLOOR, fate: "hit" | "busy" | "dug") {
  const asked: unknown[] = [];
  let hidden = false;
  intercept(r, (tool, input) => {
    if (tool !== "raw_action" || input.operation !== "dig") return null;
    asked.push({ x: input.x, y: input.y, z: input.z });
    if (hidden || fate === "dug" || !isCell(input, cell)) return null;
    hidden = true; hideUnderTheHole(r);
    return fate === "busy" ? BUSY : failure("[HOSTILE_CONTACT] a zombie hit me");
  });
  if (fate === "dug") r.after((input) => isCell(input, cell), () => hideUnderTheHole(r));
  return asked;
}

const SHAFT_DIGS = [{ x: 0, y: 63, z: 0 }, { x: 0, y: 62, z: 0 }];

// The shaft's other fates run the plain shelter's `digIn` (`dig-in.test.ts`); here one, for the bed's words and no sleep.
for (const [where, cell, digs, fates] of [
  ["the shaft's second dig", SHAFT_DIGS[1]!, SHAFT_DIGS, ["hit"]],
  ["the pocket's second dig", POCKET[1]!, [...SHAFT_DIGS, FLOOR, POCKET[0]!, POCKET[1]!], ["hit", "busy", "dug"]],
] as const) {
  for (const fate of fates) {
    test(`hidden under the hole at ${where} (${fate}): no further dig, no walk, no sleep, she waits there`, async () => {
      const r = rig(); r.answerSleep();
      const asked = hideAtDig(r, cell, fate);
      let checks = 0;
      const result = await run({ ...r.context, dayCame: async () => ++checks >= 20 });
      assert.deepEqual(asked, digs);
      assert.deepEqual([r.calls("navigate"), r.calls("sleep")], [[], []]);
      assert.equal(result.status, "done", detailOf(result));
      assert.match(detailOf(result), /waited in the closed cell I already stood in at 0 60 0.*; the bed: not used: I held a closed cell instead of sleeping$/u);
    });
  }
}

// A reflex holding the body refuses the call as busy: what it hid her from is not sent again.
for (const [what, tool] of [["the walk down to the shaft floor", "navigate"], ["the sleep", "sleep"]] as const) {
  test(`hidden under the hole while ${what} meets a busy body: not sent again, she waits there`, async () => {
    const r = rig(); r.answerSleep();
    if (tool === "navigate") r.after((input) => isCell(input, POCKET[3]!), () => r.moveTo(1.5, 61, 0.5));
    let asked = 0;
    intercept(r, (called) => {
      if (called !== tool || ++asked > 1) return null;
      hideUnderTheHole(r);
      return BUSY;
    });
    let checks = 0;
    const result = await run({ ...r.context, dayCame: async () => ++checks >= 40 });
    assert.equal(asked, 1);
    assert.match(detailOf(result), /waited in the closed cell I already stood in at 0 60 0.*resumes: 1 \(left the shaft floor\)/u);
  });
}

// The roof retry before the sleep walks to the floor with the retrying act only after a step answered succeeded that did
// not move her (unverified: a defensive read-back, as in the next test but one).
test("hidden under the hole while the roof retry's walk meets a busy body: not sent again, no sleep call", async () => {
  const r = rig({ lateFallAt: 61 }); r.answerSleep();
  let walks = 0;
  // Walk 1 is the roof try after the pocket, walk 2 the step before the sleep, walk 3 the roof try inside it.
  intercept(r, (tool, input) => {
    if (tool !== "navigate" || input.range !== 0) return null;
    walks += 1;
    if (walks < 3) return { status: "succeeded", error: null, code: null, preempted: false };
    if (walks > 3) return null;
    hideUnderTheHole(r);
    return BUSY;
  });
  let checks = 0;
  const result = await run({ ...r.context, dayCame: async () => ++checks >= 40 });
  assert.equal(walks, 3, "the refused walk is not sent again");
  assert.deepEqual(r.calls("sleep"), []);
  assert.equal(result.status, "done", detailOf(result));
});

test("hidden under the hole during the wait for the bed window: no walk down, no sleep, she waits there", async () => {
  const r = rig({ timeOfDay: 12_100 }); r.answerSleep();
  let slices = 0;
  const result = await run({ ...r.context, alive: () => {
    slices += 1;
    if (slices === 2) { hideUnderTheHole(r); r.setTime(BEDTIME); }
    if (slices === 8) r.night.over = true;
  } });
  assert.deepEqual([r.calls("navigate"), r.calls("sleep")], [[], []]);
  assert.match(detailOf(result), /waited in the closed cell I already stood in at 0 60 0.*resumes: 1 \(left the shaft floor\); the bed: not used: I held a closed cell instead of sleeping$/u);
});

test("the day comes during the roof try before the sleep: no sleep call, the shelter ended", async () => {
  const r = rig({ placeFails: 2 }); r.answerSleep();
  r.after((input) => input.operation === "place", () => { r.night.over = true; });
  const { result } = await runNotingRoof(r);
  assert.deepEqual(r.calls("sleep"), []);
  assert.ok(detailOf(result).includes("the bed: not used, the shelter ended before I slept"), detailOf(result));
  assert.doesNotMatch(detailOf(result), /this hole is open/u);
});
