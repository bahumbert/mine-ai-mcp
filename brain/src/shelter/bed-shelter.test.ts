import assert from "node:assert/strict";
import test from "node:test";
import { sleepOutcomes, type SleepEvidence } from "#src/actions/sleep/contract.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { Body, INSTANT_TYPING, type ActOutcome } from "../body.ts";
import type { Position } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { bedShelterFlow } from "./bed-shelter.ts";
import type { ShelterContext, ShelterHole } from "./resume.ts";

/** Quick clocks for a night in the fake: the landing and the wait slices last milliseconds. */
const FAST = { landingMs: 60, landingPollMs: 5, waitSliceMs: 5 };
/** The middle of cell 0 64 0: the bot stands over its hole. */
const SURFACE = { x: 0.5, y: 64, z: 0.5 };
/** The shaft floor of the hole dug at 0 64 0, and its bed pocket east of it, in dig order. */
const FLOOR = { x: 0, y: 61, z: 0 };
const POCKET = [{ x: 1, y: 61, z: 0 }, { x: 1, y: 62, z: 0 }, { x: 2, y: 61, z: 0 }, { x: 2, y: 62, z: 0 }];
/** The game's bed window opens at this time of day (`BEDTIME_START_TICK`). */
const BEDTIME = 12_542;

const BED = { x: 1, y: 61, z: 0 };
const TAKEN = `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.taken("white_bed", BED)}`;

/** A `sleep` action result as the runtime's contract shapes it. */
function sleepEvidence(overrides: Partial<SleepEvidence>): SleepEvidence {
  return { asleep: false, morning: true, respawnSet: true, timeOfDay: 0, placedBed: true, bedPosition: BED, observation: TAKEN, ...overrides };
}

/**
 * A fake bot at night on flat dirt: a dig under its feet moves it down into the dug cell, a dig of a cell already air
 * fails (`raw-action.ts`: the block did not change), a placed block appears beside its support, a `navigate` puts it on
 * its target (a range-1 climb one cell under it, on its scaffold: facts `houses-night-shelter-end-state.md` "Mine
 * Labs"), and the day comes with the answer of a `sleep` that reaches the morning.
 */
function rig(options: { readonly timeOfDay?: number } = {}) {
  const runtime = new FakeRuntime();
  const night = { over: false };
  const controller = new AbortController();
  const moveTo = (x: number, y: number, z: number) => { runtime.snapshot = { ...runtime.snapshot, position: { x, y, z } }; };
  const setTime = (timeOfDay: number) => { runtime.snapshot = { ...runtime.snapshot, clock: { phase: "night", minutesUntilChange: null, timeOfDay } }; };
  runtime.snapshot = { ...runtime.snapshot, position: SURFACE, inventory: [{ name: "dirt", count: 4 }, { name: "white_bed", count: 1 }] };
  setTime(options.timeOfDay ?? BEDTIME);
  runtime.succeedEffects.raw_action = (input) => {
    const [x, y, z] = [Number(input.x), Number(input.y), Number(input.z)];
    const here = runtime.snapshot.position;
    if (input.operation === "dig") {
      runtime.world.set(`${x},${y},${z}`, "air");
      if (x === Math.floor(here.x) && z === Math.floor(here.z) && y < here.y) moveTo(x + 0.5, y, z + 0.5);
    }
    // The roof goes on the support's west face (the support is the hole's east neighbour).
    if (input.operation === "place") runtime.world.set(`${x - 1},${y},${z}`, String(input.block_name));
  };
  runtime.succeedEffects.navigate = (input) => {
    const [x, y, z] = [Number(input.x), Number(input.y), Number(input.z)];
    if (input.range === 0) return moveTo(x + 0.5, y, z + 0.5);
    for (const under of [y - 3, y - 2]) runtime.world.set(`${x},${under},${z}`, "dirt");
    moveTo(x + 0.5, y - 1, z + 0.5);
  };
  const body = new Body(runtime, () => undefined, INSTANT_TYPING);
  const act = body.act.bind(body);
  body.act = async (tool, input, reason, actOptions) => {
    const isAir = tool === "raw_action" && input.operation === "dig" && runtime.world.get(`${String(input.x)},${String(input.y)},${String(input.z)}`) === "air";
    return isAir ? NOT_OBSERVED : act(tool, input, reason, actOptions);
  };
  const context: ShelterContext = {
    runtime,
    body,
    signal: controller.signal,
    areas: [],
    dayCame: async () => night.over,
    timings: FAST,
  };
  /** The next `sleep` call settles as `status` with this evidence; the day comes with a morning answer. */
  const answerSleep = (evidence: SleepEvidence = sleepEvidence({})) => {
    runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: evidence }, effect: () => { night.over = evidence.morning; } };
  };
  /** A refusal after the bed went down carries the bed's evidence (`sleep.ts` `hostileSleepFailure`). */
  const refuseSleep = (error: string, effect?: () => void) => {
    runtime.failNext.sleep = { error, ...(effect !== undefined && { effect }), result: { status: "failed", error, sleep: sleepEvidence({ morning: false, respawnSet: false, observation: error }) } };
  };
  /** The two cells a placed bed takes in the pocket, with the game's `beds` tag. */
  const placeBed = () => {
    runtime.blockTags = { ...runtime.blockTags, white_bed: ["beds"] };
    for (const x of [1, 2]) runtime.world.set(`${x},61,0`, "white_bed");
  };
  const calls = (tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
  const raw = (operation: string) => calls("raw_action").filter((input) => input.operation === operation);
  const digs = () => raw("dig").map(({ x, y, z }) => ({ x, y, z }));
  /** Every body call as one word, in order. */
  const order = () => runtime.submitted.map((call) => (call.tool === "raw_action" ? String(call.input.operation) : call.tool));
  /** Runs `then` after the first body call `matches` names. */
  const after = (matches: (input: Readonly<Record<string, unknown>>) => boolean, then: () => void) => {
    const effect = runtime.succeedEffects.raw_action!;
    let done = false;
    runtime.succeedEffects.raw_action = (input) => { effect(input); if (!done && matches(input)) { done = true; then(); } };
  };
  return { runtime, context, controller, night, moveTo, setTime, answerSleep, refuseSleep, placeBed, calls, raw, digs, order, after };
}

type Rig = ReturnType<typeof rig>;
/** A slab floor under every hole the search reads: it holds a shaft but no bed. */
function slabFloors(r: Rig) {
  for (let x = -9; x <= 9; x += 1) for (let z = -9; z <= 9; z += 1) r.runtime.world.set(`${x},60,${z}`, "oak_slab");
}
const detailOf = (result: { readonly status: string; readonly detail?: string }) => result.detail ?? "";
const failure = (error: string): ActOutcome => ({ status: "failed", error, code: null, preempted: false });
const NOT_OBSERVED: ActOutcome = { status: "failed", error: "[RAW_DIG_NOT_OBSERVED] the target block did not change", code: "RAW_DIG_NOT_OBSERVED", preempted: false };
const BUSY: ActOutcome = { status: "refused", error: "ACTION_BUSY: a reflex holds the body", code: "ACTION_BUSY", preempted: false };
const isCell = (input: Readonly<Record<string, unknown>>, cell: Position) => input.x === cell.x && input.y === cell.y && input.z === cell.z;

/** Replaces the outcome of body calls the hook answers, as a reflex taking the body does. */
function intercept(r: Rig, hook: (tool: string, input: Readonly<Record<string, unknown>>) => ActOutcome | null) {
  const original = r.context.body.act.bind(r.context.body);
  r.context.body.act = async (tool, input, reason, options) => hook(tool, input) ?? original(tool, input, reason, options);
}

/** Runs one flow on the mocked clock. */
async function run(context: ShelterContext, shouldFinish?: () => boolean) {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const result = await clock.settle(bedShelterFlow(context, shouldFinish), 2_000, 5);
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer left behind");
  return result;
}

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

/** A `sleep` that settles as `status` with these words; `morning` is what the client's clock showed. */
function answerNoMorning(r: Rig, status: "succeeded" | "partial" | "failed", words: string, morning = false) {
  const sleep = sleepEvidence({ morning, observation: words });
  if (status === "succeeded") r.runtime.succeedNext.sleep = { result: { status, sleep } };
  else r.runtime.failNext.sleep = { status, error: words, result: { status, error: words, sleep } };
}

for (const [name, status, words, morning] of [
  ["BED_NO_SAFE_ZONE from inside the pocket", "failed", "[BED_NO_SAFE_ZONE] refused here", false],
  ["BED_HOSTILES_NEARBY", "failed", "[BED_HOSTILES_NEARBY] a zombie", false],
  ["a day use", "succeeded", sleepOutcomes.daytimeRespawnSet(100), false],
  ["a wake at night", "partial", sleepOutcomes.wokeAtNight(15_000), false],
  ["still in bed though the day came", "partial", sleepOutcomes.stillInBed(9_000, 100, sleepOutcomes.stillInBedWhy.dayCameNoWake), true],
] as const) {
  test(`a sleep answer that is no slept night (${name}): she waits for day and the detail says the answer`, async () => {
    const r = rig();
    answerNoMorning(r, status, words, morning);
    let waited = 0;
    const result = await run({ ...r.context, alive: () => { if (r.calls("sleep").length === 1 && ++waited === 3) r.night.over = true; } });
    assert.equal(result.status, "done", detailOf(result));
    assert.equal(r.calls("sleep").length, 1, "no second sleep");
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
  assert.match(detailOf(result), /^no ground for a shelter with a bed: no ground near here .*\(of 169 columns.*169 no room for a bed beside the hole/u);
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

for (const unreadable of [false, true]) {
  test(`pushed out after a refused sleep${unreadable ? ", the cells now unreadable" : ""}: the placed bed is not dug`, async () => {
    const r = rig();
    r.refuseSleep("[BED_HOSTILES_NEARBY] a zombie", () => {
      r.placeBed();
      if (unreadable) r.runtime.cellsAt = async () => { throw new Error("[MCP_CALL_FAILED] view_blocks: no answer"); };
    });
    let waits = 0;
    const result = await run({ ...r.context, alive: () => {
      if (r.calls("sleep").length === 0) return;
      waits += 1;
      if (waits === 1) r.moveTo(0.5, 64, 3.5); else if (waits > 2) r.night.over = true;
    } });
    assert.equal(result.status, "done", detailOf(result));
    assert.match(detailOf(result), /resumes: 1/u);
    assert.deepEqual(r.digs().slice(3, -1), POCKET, "each pocket cell is dug once, before the bed stood");
  });
}

test("a later shelter at a hole where a bed still stands sleeps without digging the bed", async () => {
  const r = rig();
  for (const x of [1, 2]) r.runtime.world.set(`${x},62,0`, "air");
  for (const y of [61, 62, 63]) r.runtime.world.set(`0,${y},0`, "air");
  r.placeBed();
  r.answerSleep();
  const result = await run(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(r.calls("sleep").length, 1);
  assert.deepEqual(r.digs().filter((cell) => cell.x !== 0), []);
});

test("a cooperative exit asked during the step to the shaft floor: no sleep call, she climbs out", async () => {
  const r = rig(); r.answerSleep();
  r.after((input) => isCell(input, POCKET[3]!), () => r.moveTo(1.5, 61, 0.5));
  let finish = false;
  const walk = r.runtime.succeedEffects.navigate!;
  r.runtime.succeedEffects.navigate = (input) => { walk(input); if (input.range === 0) finish = true; };
  const result = await run(r.context, () => finish);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(r.calls("sleep"), []);
  assert.match(detailOf(result), /the bed: not used, the shelter ended before I slept; .*climbed out/u);
});

test("a plain shelter reached by a new search keeps the resumes and the time already spent", async () => {
  const r = rig({ timeOfDay: 12_100 });
  for (let x = 20; x <= 40; x += 1) for (let z = -9; z <= 9; z += 1) r.runtime.world.set(`${x},60,${z}`, "oak_slab");
  let slices = 0;
  let now = 0;
  const result = await run({ ...r.context, now: () => now, alive: () => {
    slices += 1;
    now += 60_000;
    if (slices === 1) r.moveTo(30.5, 64, 0.5);
    else if (slices > 2) r.night.over = true;
  } });
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /^no room for a bed beside a hole here: dug a plain shelter; .* for 3 min; climbed out; resumes: 1 \(left the hole/u);
});

for (const [name, end, status, dug] of [
  ["the day coming between two digs", "day", "done", 2],
  ["a busy body until the day", "busy", "done", 0],
  ["a stop", "stop", "stopped", 1],
] as const) {
  test(`${name} during the pocket digs ends with no sleep call: ${status}`, async () => {
    const r = rig();
    if (end === "day") r.after((input) => isCell(input, POCKET[1]!), () => { r.night.over = true; });
    else intercept(r, (tool, input) => {
      if (tool !== "raw_action" || !isCell(input, POCKET[dug]!)) return null;
      if (end === "busy") return BUSY;
      r.controller.abort(); return { status: "cancelled", error: "stopped", code: null, preempted: false };
    });
    const result = await run({ ...r.context, alive: () => { r.night.over = true; } });
    assert.equal(result.status, status, detailOf(result));
    assert.deepEqual(r.raw("dig").filter((input) => input.x !== 0).length, dug);
    assert.deepEqual(r.calls("sleep"), []);
    if (status === "done") assert.match(detailOf(result), /climbed out; resumes: 0$/u);
  });
}

test("a stop during the step to the shaft floor answers stopped: no sleep call", async () => {
  const r = rig();
  r.after((input) => isCell(input, POCKET[3]!), () => r.moveTo(1.5, 61, 0.5));
  r.runtime.failNext.navigate = { error: "cancelled by caller", effect: () => r.controller.abort() };
  const result = await run(r.context);
  assert.equal(result.status, "stopped");
  assert.deepEqual(r.calls("sleep"), []);
});

test("a body busy at the sleep call until the day: the bed is told as not used", async () => {
  const r = rig();
  intercept(r, (tool) => (tool === "sleep" ? BUSY : null));
  const result = await run({ ...r.context, alive: () => { r.night.over = true; } });
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /^sheltered at 0 61 0; the bed: not used, the shelter ended before I slept; .*climbed out/u);
});
