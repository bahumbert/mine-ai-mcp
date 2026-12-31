// The `sleep` skill: one runtime sleep, its answer as the detail, the wait for the bed window after an evening day use,
// and the bed shelter on a night BED_NO_SAFE_ZONE.
import assert from "node:assert/strict";
import test from "node:test";
import { sleepOutcomes, type SleepEvidence } from "#src/actions/sleep/contract.js";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { dayPhase } from "../../../src/world/daylight.ts";
import { plotBox } from "../../../src/world/plots.ts";
import { SERVER_CLOCK_STOPPED_MS } from "../../../src/world/world-age.ts";
import { BodyDown } from "../body-down.ts";
import type { ShelterHole } from "../shelter/resume.ts";
import type { Step } from "../actions.ts";
import { BED_CELL, cellKey, cut, DOOR, homeRig, INNER, intercept, RECORD, ROOM, type RigOptions } from "../shelter/home-shelter-fixtures.test.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { homePlot, shelterRuntime } from "./dig-shelter-fixture.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";
import { standBedAtHome } from "./sleep.ts";

/** The runtime's refusal outside every safe zone (spec 2026-12-07-l4b-shelter-bed D2; part 2 sends it). */
const NO_SAFE_ZONE = "[BED_NO_SAFE_ZONE] A carried bed is placed only inside a safe zone (a protected region you may build in, not your own farm, pen or warehouse plot) or in a closed pocket underground.";

/** The step's detail when a refused `sleep` starts no shelter: the refusal, then what this step does at night. */
const NOT_DUG = `${NO_SAFE_ZONE} At night, sleep digs a pocket for your carried bed itself where the ground allows.`;

/** The shelter's flat ground with a bed carried, whose first `sleep` is refused: no safe zone here. */
function bedRuntime(timeOfDay: number): FakeRuntime {
  const runtime = shelterRuntime(timeOfDay);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 4 }, { name: "white_bed", count: 1 }] };
  runtime.failNext.sleep = { error: NO_SAFE_ZONE };
  return runtime;
}

// The sleep answer as the runtime sends it (`src/actions/sleep/contract.ts`): a night call returns when the bot is out of
// bed, so the skill reports what the action observed, not a fixed "slept" (plan 2026-11-08-p4-10-upkeep-purpose-a7 Task 3,
// report 2026-11-29-p410sc-sleep-answer-analysis: a daytime respawn call was reported as `slept`).
const sleepEvidence = (observation: string, morning: boolean) => ({ asleep: false, morning, respawnSet: true, timeOfDay: 6000, placedBed: false, observation });
const wokeAtNight = "[BED_WOKE_AT_NIGHT] You are out of bed and it is still night (time of day 18000). Your respawn point is set.";

for (const [name, observation, morning] of [
  ["by day reports the respawn point it set, not slept", sleepOutcomes.daytimeRespawnSet(6000), false],
  ["by day with the bed already the respawn point reports it, not slept", sleepOutcomes.respawnAlready(6000), false],
  ["through the night reports the morning it woke in", sleepOutcomes.sleptMorning, true],
  ["by day in a thunderstorm reports the weather and the bed it saw", sleepOutcomes.inBedByDay({ thunder: true, inBed: true, timeOfDay: 6000 }), false],
] as const) test(`sleep ${name}`, async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence(observation, morning) } };
  assert.deepEqual(await runStep({ skill: "sleep" }, contextFor(runtime)), { status: "done", detail: observation });
});

test("sleep that woke at night is failed with the runtime's error", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.sleep = { error: wokeAtNight, status: "partial", result: { status: "partial", error: wokeAtNight, sleep: sleepEvidence(wokeAtNight, false) } };
  assert.deepEqual(await runStep({ skill: "sleep" }, contextFor(runtime)), { status: "failed", detail: wokeAtNight });
});

// Plan 2026-12-20-goal-met-reads-done Task 5 (i): a sleep that answered before the stop is the step's answer; a sleep partial stays failed (D2b: no counted part of a goal).
test("a sleep that answered succeeded while the signal aborted is done with the observation, not stopped", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence(sleepOutcomes.sleptMorning, true) }, effect: () => controller.abort() };
  assert.deepEqual(await runStep({ skill: "sleep" }, contextFor(runtime, { signal: controller.signal })), { status: "done", detail: sleepOutcomes.sleptMorning });
  assert.deepEqual(tools(runtime), ["sleep"]);
});

test("a sleep partial that woke at night stays failed, also when the signal aborted after its answer", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  runtime.failNext.sleep = { error: wokeAtNight, status: "partial", result: { status: "partial", error: wokeAtNight, sleep: sleepEvidence(wokeAtNight, false) }, effect: () => controller.abort() };
  assert.deepEqual(await runStep({ skill: "sleep" }, contextFor(runtime, { signal: controller.signal })), { status: "failed", detail: wokeAtNight });
});

test("sleep with a result it cannot read keeps the old detail", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.sleep = { result: { status: "succeeded", nonsense: true } };
  assert.deepEqual(await runStep({ skill: "sleep" }, contextFor(runtime)), { status: "done", detail: "slept" });
});

/** Runs one `sleep` step on the mocked clock; nothing of it stays behind. `ended` gets the clock time it took. */
async function runSleep(runtime: FakeRuntime, extra: Partial<SkillContext> = {}, server?: { end(): void }, ended?: (ms: number) => void, step: Extract<Step, { skill: "sleep" }> = { skill: "sleep" }) {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const started = performance.now();
  const result = await clock.settle(runStep(step, contextFor(runtime, extra)), 120_000);
  ended?.(performance.now() - started);
  server?.end();
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer left behind");
  const calls = runtime.submitted.length;
  await clock.advance(60_000);
  assert.equal(runtime.submitted.length, calls, "an ended step calls nothing more");
  return result;
}

const tools = (runtime: FakeRuntime) => runtime.submitted.map((call) => call.tool);
const raw = (runtime: FakeRuntime, operation: string) => runtime.submitted.filter((call) => call.tool === "raw_action" && call.input.operation === operation).map((call) => call.input);

/** Runs a `sleep` step answered BED_NO_SAFE_ZONE and stops it at its first dig: the calls made, and the result. */
async function untilFirstDig(runtime: FakeRuntime, server?: { end(): void }, extra: Partial<SkillContext> = {}) {
  const controller = new AbortController();
  const dug = runtime.succeedEffects.raw_action!;
  runtime.succeedEffects.raw_action = (input) => { dug(input); controller.abort(); };
  return await runSleep(runtime, { ...extra, signal: controller.signal }, server);
}

// 11999 is the last day tick before the evening, 12000 its first, 13000 the game's night.
for (const [timeOfDay, digs] of [[11_999, false], [12_000, true], [13_000, true]] as const) {
  test(`a BED_NO_SAFE_ZONE answer at ${timeOfDay} ${digs ? "starts the bed shelter (first dig request seen)" : "fails with the refusal, no dig"}`, async () => {
    const runtime = bedRuntime(timeOfDay);
    const result = await untilFirstDig(runtime);
    assert.deepEqual(tools(runtime), digs ? ["sleep", "raw_action"] : ["sleep"]);
    assert.deepEqual(raw(runtime, "dig"), digs ? [{ operation: "dig", x: 0, y: 63, z: 0 }] : []);
    assert.deepEqual(result, digs ? { status: "stopped" } : { status: "failed", detail: NOT_DUG });
  });
}

// Off the overworld the runtime sends no phase: 12200 is no evening there (dig-shelter.test.ts, F19).
test("a BED_NO_SAFE_ZONE answer off the overworld fails with the refusal, no dig", async () => {
  const runtime = bedRuntime(13_000);
  runtime.snapshot = { ...runtime.snapshot, clock: { phase: null, timeOfDay: 12_200, minutesUntilChange: null } };
  assert.deepEqual(await runSleep(runtime), { status: "failed", detail: NOT_DUG });
  assert.deepEqual(tools(runtime), ["sleep"]);
});

test("a BED_HOSTILES_NEARBY answer at night fails as today, no dig", async () => {
  const runtime = bedRuntime(13_000);
  const hostiles = "[BED_HOSTILES_NEARBY] A zombie is near the bed.";
  runtime.failNext.sleep = { error: hostiles };
  assert.deepEqual(await runSleep(runtime), { status: "failed", detail: hostiles });
  assert.deepEqual(tools(runtime), ["sleep"]);
});

test("no bed carried: the free bed walk as today, one runtime sleep and nothing dug", async () => {
  const runtime = bedRuntime(13_000);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 4 }] };
  delete runtime.failNext.sleep;
  runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence(sleepOutcomes.sleptMorning, true) } };
  assert.deepEqual(await runSleep(runtime), { status: "done", detail: sleepOutcomes.sleptMorning });
  assert.deepEqual(runtime.submitted, [{ tool: "sleep", input: {} }]);
});

// By day with no bed carried and the nearest free bed out of reach, the runtime names that bed: the step's failure with its words, whatever
// the hour (dusk 12000 included: no bed is carried, so no bed shelter is dug for it), and one runtime call only. The runtime
// sends the code only before 12542, so 11999 (day) and 12000 (the evening, where a BED_NO_SAFE_ZONE digs) are the rows.
for (const timeOfDay of [11_999, 12_000]) {
  test(`a BED_OUT_OF_REACH_BY_DAY answer at ${timeOfDay} fails with its words: no dig, no second sleep`, async () => {
    const farBed = sleepOutcomes.farBedByDay({ x: 12, y: 64, z: 0 }, 12, 0);
    const runtime = shelterRuntime(timeOfDay);
    runtime.failNext.sleep = { error: farBed };
    assert.deepEqual(await runSleep(runtime), { status: "failed", detail: farBed });
    assert.deepEqual(tools(runtime), ["sleep"]);
  });
}

test("the bed shelter roofs with no block a trade is owed", async () => {
  const runtime = bedRuntime(12_100);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 4 }, { name: "cobblestone", count: 4 }, { name: "white_bed", count: 1 }] };
  const holes: ShelterHole[] = [];
  let asked = false;
  await runSleep(runtime, {
    owed: () => [{ item: "cobblestone", count: 4, partner: "Tom", tradeId: "t1" }],
    rememberShelter: (hole) => holes.push(hole),
    shelterExitRequested: () => asked,
    // Asked to leave once the hole is remembered: the roof stands by then.
    alive: () => { if (holes.length > 0) asked = true; },
  });
  assert.deepEqual(raw(runtime, "place").map((input) => input.block_name), ["dirt"]);
});

// A refusal that starts no shelter: only the skill's own look at the signal turns it into `stopped`.
test("a stop during a refused sleep answers stopped, not the refusal", async () => {
  const runtime = bedRuntime(13_000);
  const controller = new AbortController();
  runtime.failNext.sleep = { error: "[BED_HOSTILES_NEARBY] A zombie is near the bed.", effect: () => controller.abort() };
  assert.deepEqual(await runSleep(runtime, { signal: controller.signal }), { status: "stopped" });
  assert.deepEqual(tools(runtime), ["sleep"]);
});

for (const end of ["the cooperative exit", "the day"] as const) {
  test(`the bed shelter gets the step's needed items, hole memory, liveness and phase hook, and ends on ${end}`, async () => {
    const runtime = bedRuntime(12_100);
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 4 }, { name: "cobblestone", count: 4 }, { name: "white_bed", count: 1 }] };
    const holes: ShelterHole[] = [];
    const phases: boolean[] = [];
    let asked = false;
    const result = await runSleep(runtime, {
      needed: () => new Set(["dirt"]),
      rememberShelter: (hole) => holes.push(hole),
      shelterPhase: (on) => phases.push(on),
      shelterExitRequested: () => asked,
      // The wait in the hole shows life: the end under test comes then.
      alive: () => {
        if (holes.length === 0) return;
        if (end === "the day") runtime.snapshot = { ...runtime.snapshot, clock: { phase: "day", timeOfDay: 23_459, minutesUntilChange: null } };
        else asked = true;
      },
    });
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.match(result.status === "done" ? result.detail : "", /climbed out/u);
    assert.deepEqual(phases, [true, false]);
    assert.deepEqual(holes, [{ x: 0, y: 64, z: 0, depth: 3, roofed: true }]);
    assert.deepEqual(raw(runtime, "place").map((input) => input.block_name), ["cobblestone"], "the roof spares the needed dirt");
    assert.equal(tools(runtime).filter((tool) => tool === "sleep").length, 1);
  });
}

test("the bed shelter keeps out of the step's protected areas", async () => {
  const runtime = bedRuntime(13_000);
  const areas = [{ regionId: 1, label: "house", owner: "Ayla", min: { x: -20, y: 0, z: -20 }, max: { x: 20, y: 100, z: 20 } }];
  const result = await runSleep(runtime, { areas });
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /^no ground for a shelter with a bed: /u);
  assert.deepEqual(tools(runtime), ["sleep"]);
});

// The runtime answers the home plot as it does on level ground with no room (`bed-placement.ts`): a placement failure, the
// home rule's words, not BED_NO_SAFE_ZONE (review 2026-12-22 SF1: the fake answers what the runtime answers there).
const HOME_REFUSAL = "[BED_PLACEMENT_FAILED] No bed footprint within 4 blocks is allowed (of 9: 9 refused at home). At home a bed never goes by the door or where it would cut a room off: step further inside, or to another part of your home, and call sleep again.";
test("on her own home plot with no room the refusal is the placement failure: no shelter dig", async () => {
  const runtime = bedRuntime(13_000);
  runtime.failNext.sleep = { error: HOME_REFUSAL };
  assert.deepEqual(await runSleep(runtime, { self: "Ayla", areas: [homePlot("Ayla")] }), { status: "failed", detail: HOME_REFUSAL });
  assert.deepEqual(tools(runtime), ["sleep"]);
});

test("on her own farm plot the bed shelter is dug: the runtime refuses a bed there with BED_NO_SAFE_ZONE", async () => {
  const runtime = bedRuntime(13_000);
  const centre = { x: 0, y: 64, z: 0 };
  const farm = { regionId: 1, label: "farm", owner: "Ayla", plot: { kind: "farm" as const, centre }, ...plotBox("farm", centre) };
  assert.deepEqual(await untilFirstDig(runtime, undefined, { self: "Ayla", areas: [farm] }), { status: "stopped" });
  assert.deepEqual(tools(runtime), ["sleep", "raw_action"]);
});

// The evening wait (review shelter-2 S1, plan 2026-12-08-l4b-review-fixes R2): the night menu offers `sleep` from 12000,
// the runtime uses a bed by day until 12542, so the step waits for the bed window and calls once more.
const BED_AT = { x: 1, y: 64, z: 0 };
const BED_NAME = "white_bed";
const respawnSetByDay: SleepEvidence = { asleep: false, morning: false, respawnSet: true, timeOfDay: 12_000, placedBed: true, bedPosition: BED_AT, observation: sleepOutcomes.daytimeRespawnSet(12_000) };
/** A day use that took the bed back: `taken`, or a take-back that did not (its words follow the day sentence). */
const takeBackByDay = (outcome: "taken" | "failed" | "kept_occupied" | "gone", words: string): SleepEvidence => ({
  asleep: false, morning: false, respawnSet: false, timeOfDay: 12_000, placedBed: false, bedTakeBack: { outcome, position: BED_AT },
  observation: `${sleepOutcomes.takeBack.dayTakeBack} ${words}`,
});
const takenBackByDay = takeBackByDay("taken", sleepOutcomes.takeBack.taken(BED_NAME, BED_AT));
const answered = (sleep: object) => ({ status: "succeeded", sleep });
const timeOf = (runtime: FakeRuntime) => runtime.snapshot.clock!.timeOfDay!;
const setTime = (runtime: FakeRuntime, timeOfDay: number) => { runtime.snapshot = { ...runtime.snapshot, clock: { phase: dayPhase(timeOfDay), timeOfDay, minutesUntilChange: null } }; };

/**
 * The status clock as the client keeps it: 20 ticks per `update_time`, every second at 20 tps, every 2 s at 10 tps.
 * `later` schedules a test's event; `end` drops the clock and any event the step did not live to see.
 */
function serverClock(runtime: FakeRuntime) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let event: ReturnType<typeof setTimeout> | undefined;
  const stop = () => clearInterval(timer);
  return {
    stop,
    end: () => { stop(); clearTimeout(event); },
    start: (tps: number) => { timer = setInterval(() => setTime(runtime, timeOf(runtime) + 20), 20_000 / tps); },
    later: (ms: number, happens: () => void) => { event = setTimeout(happens, ms); },
  };
}
type ServerClock = ReturnType<typeof serverClock>;

/**
 * A bot whose first `sleep` answers `first` and the next one the morning (`then` may swap that). The server clock starts
 * with the first answer; `calledAt` holds the time of day of each call.
 */
function eveningRuntime(timeOfDay: number, { first = respawnSetByDay, tps = 20, then }: { first?: SleepEvidence; tps?: number; then?: (runtime: FakeRuntime, server: ServerClock) => void } = {}) {
  const runtime = bedRuntime(timeOfDay);
  delete runtime.failNext.sleep;
  const server = serverClock(runtime);
  const calledAt: number[] = [];
  const seen = () => { calledAt.push(timeOf(runtime)); };
  // A day answer carries the time of day at which the runtime chose the day use (`useReachedBed`).
  runtime.succeedNext.sleep = { result: answered({ ...first, timeOfDay }), effect: () => {
    seen();
    server.start(tps);
    runtime.succeedNext.sleep = { result: answered(sleepEvidence(sleepOutcomes.sleptMorning, true)), effect: seen };
    then?.(runtime, server);
  } };
  return { runtime, server, calledAt };
}

const sleepCalls = (runtime: FakeRuntime) => tools(runtime).filter((tool) => tool === "sleep").length;
const morningDone = { status: "done", detail: sleepOutcomes.sleptMorning };
const firstDone = { status: "done", detail: respawnSetByDay.observation };

/** The next status read fails, later ones answer again. */
function rejectNextStatus(runtime: FakeRuntime): void {
  const read = runtime.status.bind(runtime);
  runtime.status = async () => { runtime.status = read; throw new Error("the runtime did not answer"); };
}

for (const [use, first, tps] of [
  ["a respawn point set", respawnSetByDay, 20],
  ["a respawn point set", respawnSetByDay, 10],
  ["a bed taken back", takenBackByDay, 20],
] as const) {
  test(`${use} at 12000 waits for the bed window, then sleeps (${tps} tps)`, async () => {
    const { runtime, server, calledAt } = eveningRuntime(12_000, { first, tps });
    // A death already on record is not one of this wait.
    runtime.die("Zombie");
    const aliveAt: number[] = [];
    const phases: boolean[] = [];
    const result = await runSleep(runtime, { alive: () => { aliveAt.push(timeOf(runtime)); }, shelterPhase: (on) => phases.push(on) }, server);
    assert.deepEqual(result, morningDone);
    assert.deepEqual(tools(runtime), ["sleep", "sleep"]);
    assert.ok(calledAt[1]! >= 12_542 && calledAt[1]! < 12_582, `the second call comes as the window opens, not at ${calledAt[1]}`);
    assert.ok(aliveAt.length >= 20, `a moving clock shows the step alive, seen ${aliveAt.length} times`);
    assert.equal(new Set(aliveAt).size, aliveAt.length, "alive only when the time of day moved");
    assert.deepEqual(phases, [], "she stands in no hole");
  });
}

// 11999 is no evening; 12541 is the last tick before the window, 12542 its first. A second day use brings no third call.
const dayUseAgain = { ...respawnSetByDay, observation: sleepOutcomes.respawnAlready(12_560) };
for (const [timeOfDay, calls, second] of [[11_999, 1], [12_541, 2], [12_542, 1], [12_000, 2, dayUseAgain]] as const) {
  test(`a day answer at ${timeOfDay} makes ${calls} sleep call(s)${second ? ", the second a day use again" : ""}`, async () => {
    const { runtime, server } = eveningRuntime(timeOfDay, { then: (bot) => { if (second) bot.succeedNext.sleep = { result: answered(second) }; } });
    const last = second ? { status: "done", detail: second.observation } : calls === 2 ? morningDone : firstDone;
    assert.deepEqual(await runSleep(runtime, {}, server), last);
    assert.equal(sleepCalls(runtime), calls);
  });
}

test("a failed answer at 12000 is the step's result, with no wait", async () => {
  const { runtime, server } = eveningRuntime(12_000);
  const error = "[BED_HOSTILES_NEARBY] A zombie is near the bed.";
  runtime.failNext.sleep = { error, result: { status: "failed", error, sleep: respawnSetByDay } };
  let took = 0;
  assert.deepEqual(await runSleep(runtime, {}, server, (ms) => { took = ms; }), { status: "failed", detail: error });
  assert.equal(sleepCalls(runtime), 1);
  assert.ok(took < 1_000, `no wait, not ${took} ms`);
});

for (const [name, first] of [
  ["a bot still in bed", { ...respawnSetByDay, asleep: true }],
  ["a morning", { ...respawnSetByDay, morning: true }],
  ["neither a respawn point nor a take-back", { ...respawnSetByDay, respawnSet: false }],
] as const) test(`an answer at 12000 with ${name} is the step's result, with no wait`, async () => {
  const { runtime, server } = eveningRuntime(12_000, { first });
  assert.deepEqual(await runSleep(runtime, {}, server), firstDone);
  assert.equal(sleepCalls(runtime), 1);
});

for (const during of ["its pause", "a status read"] as const) {
  test(`a stop during ${during} of the wait answers stopped`, async () => {
    const controller = new AbortController();
    const phases: boolean[] = [];
    const { runtime, server } = eveningRuntime(12_000, { then: (bot, clock) => clock.later(5_500, () => {
      if (during === "its pause") return controller.abort();
      const read = bot.status.bind(bot);
      bot.status = async () => { controller.abort(); return await read(); };
    }) });
    let took = 0;
    const result = await runSleep(runtime, { signal: controller.signal, shelterPhase: (on) => phases.push(on) }, server, (ms) => { took = ms; });
    assert.deepEqual(result, { status: "stopped" });
    assert.equal(sleepCalls(runtime), 1);
    assert.deepEqual(phases, []);
    assert.ok(took >= 5_500 && took <= 7_000, `the stop ends the wait at once, not after ${took} ms`);
  });
}

// An event at 0 ms comes before the wait; one 5.5 s into it ends it by the next read, long before the stopped-clock bound.
for (const [name, atMs, event] of [
  ["a status clock with no phase (another dimension) mid-wait", 5_500, (bot: FakeRuntime) => { bot.snapshot = { ...bot.snapshot, clock: { phase: null, timeOfDay: 12_100, minutesUntilChange: null } }; }],
  ["a skipped night mid-wait", 5_500, (bot: FakeRuntime) => setTime(bot, 0)],
  ["a rejected status read mid-wait", 5_500, rejectNextStatus],
  ["a rejected status read before the wait", 0, rejectNextStatus],
] as const) test(`${name} keeps the first answer`, async () => {
  const { runtime, server } = eveningRuntime(12_000, { then: (bot, clock) => {
    const happens = () => { clock.stop(); event(bot); };
    if (atMs === 0) happens();
    else clock.later(atMs, happens);
  } });
  let took = 0;
  assert.deepEqual(await runSleep(runtime, {}, server, (ms) => { took = ms; }), firstDone);
  assert.equal(sleepCalls(runtime), 1);
  assert.ok(took >= atMs && took <= atMs + 1_500, `ended by the read after the event, not after ${took} ms`);
});

// The server stops at once, or after 5.5 s (the client's time last moved at 5 s): the bound starts again at each move.
for (const [stopsAfterMs, lastMoveMs, aliveCalls] of [[0, 0, 0], [5_500, 5_000, 4]] as const) {
  test(`a status clock that stands still from ${stopsAfterMs} ms ends the wait at the stopped-clock bound`, async () => {
    const { runtime, server } = eveningRuntime(12_100, { then: (_bot, clock) => {
      if (stopsAfterMs === 0) clock.stop();
      else clock.later(stopsAfterMs, clock.stop);
    } });
    let alive = 0;
    let took = 0;
    assert.deepEqual(await runSleep(runtime, { alive: () => { alive++; } }, server, (ms) => { took = ms; }), firstDone);
    assert.equal(sleepCalls(runtime), 1);
    assert.ok(took >= lastMoveMs + SERVER_CLOCK_STOPPED_MS && took <= lastMoveMs + SERVER_CLOCK_STOPPED_MS + 1_500, `ended at the bound from the last move, not at ${took} ms`);
    assert.equal(alive, aliveCalls, "a stopped clock never shows the step alive");
  });
}

// No action runs during the wait, so nothing else tells the step of a death in time.
for (const [name, dies] of [
  ["a death and respawn", (bot: FakeRuntime) => bot.die("Zombie")],
  ["a read of a dead bot", (bot: FakeRuntime) => { bot.snapshot = { ...bot.snapshot, health: 0 }; }],
] as const) test(`${name} mid-wait stops the step: no second sleep`, async () => {
  const { runtime, server } = eveningRuntime(12_000, { then: (bot, clock) => clock.later(5_500, () => dies(bot)) });
  let took = 0;
  assert.deepEqual(await runSleep(runtime, {}, server, (ms) => { took = ms; }), { status: "stopped" });
  assert.equal(sleepCalls(runtime), 1);
  assert.ok(took >= 5_500 && took <= 7_000, `stopped by the read after the death, not after ${took} ms`);
});

test("a day use that ends after the window opened still sleeps", async () => {
  const { runtime, server } = eveningRuntime(12_530, { then: (bot) => setTime(bot, 12_560) });
  assert.deepEqual(await runSleep(runtime, {}, server), morningDone);
  assert.equal(sleepCalls(runtime), 2);
});

test("a reflex holding the body as the window opens delays the second sleep, and is not cancelled", async () => {
  const { runtime, server } = eveningRuntime(12_000, { then: (bot) => {
    bot.refuseNext = { state: "refused", code: "ACTION_BUSY", error: "a reflex holds the body", activeActionId: null, unretrievedActionId: null };
  } });
  assert.deepEqual(await runSleep(runtime, {}, server), morningDone);
  assert.equal(runtime.refuseNext, null, "the second call met the reflex");
  assert.equal(sleepCalls(runtime), 2);
  assert.deepEqual(runtime.cancelled, []);
});

test("a BED_NO_SAFE_ZONE answer to the second call digs the bed shelter", async () => {
  const calledAt: number[] = [];
  const { runtime, server } = eveningRuntime(12_000, { first: takenBackByDay, then: (bot, clock) => {
    bot.failNext.sleep = { error: NO_SAFE_ZONE, effect: () => { calledAt.push(timeOf(bot)); clock.stop(); } };
  } });
  assert.deepEqual(await untilFirstDig(runtime, server), { status: "stopped" });
  assert.deepEqual(tools(runtime), ["sleep", "sleep", "raw_action"]);
  assert.ok(calledAt[0]! >= 12_542, `refused inside the window, not at ${calledAt[0]}`);
});

// A take-back other than `taken` that the day answer carried stays ahead of the second answer's words (review R2 note N2,
// plan 2026-12-08-l4b-review-fixes R2b). The take-back's observation is the day sentence and the outcome's own sentence.
const brokenLeft = takeBackByDay("failed", sleepOutcomes.takeBack.failedBroken(BED_NAME, BED_AT, "the bed was broken"));

for (const tps of [20, 10] as const) test(`a take-back that failed (broken) stays ahead of the morning answer (${tps} tps)`, async () => {
  const { runtime, server, calledAt } = eveningRuntime(12_000, { first: brokenLeft, tps });
  assert.deepEqual(await runSleep(runtime, {}, server), { status: "done", detail: `${brokenLeft.observation} ${sleepOutcomes.sleptMorning}` });
  assert.equal(sleepCalls(runtime), 2);
  assert.ok(calledAt[1]! >= 12_542, `the second call comes inside the window, not at ${calledAt[1]}`);
});

test("a take-back that kept the bed stays ahead of a second answer that fails", async () => {
  const left = takeBackByDay("kept_occupied", sleepOutcomes.takeBack.keptOccupied(BED_NAME, BED_AT, "Ayla"));
  const { runtime, server } = eveningRuntime(12_000, { first: left, then: (bot) => { bot.failNext.sleep = { error: sleepOutcomes.noBedFound }; } });
  assert.deepEqual(await runSleep(runtime, {}, server), { status: "failed", detail: `${left.observation} ${sleepOutcomes.noBedFound}` });
  assert.equal(sleepCalls(runtime), 2);
});

test("a take-back that found the bed gone stays ahead of a second answer that is no safe zone", async () => {
  const left = takeBackByDay("gone", sleepOutcomes.takeBack.gone(BED_NAME, BED_AT));
  const areas = [{ regionId: 1, label: "house", owner: "Ayla", min: { x: -20, y: 0, z: -20 }, max: { x: 20, y: 100, z: 20 } }];
  const { runtime, server } = eveningRuntime(12_000, { first: left, then: (bot) => { bot.failNext.sleep = { error: NO_SAFE_ZONE }; } });
  const result = await runSleep(runtime, { areas }, server);
  assert.equal(result.status, "failed");
  assert.ok(result.status === "failed" && result.detail.startsWith(`${left.observation} no ground for a shelter with a bed: `), JSON.stringify(result));
});

test("a take-back other than taken with no second call is the first answer's words once", async () => {
  const { runtime, server } = eveningRuntime(12_000, { first: brokenLeft, then: (_bot, clock) => clock.stop() });
  assert.deepEqual(await runSleep(runtime, {}, server), { status: "done", detail: brokenLeft.observation });
  assert.equal(sleepCalls(runtime), 1);
});

test("a stop during the second call answers stopped, with no take-back words", async () => {
  const controller = new AbortController();
  const { runtime, server } = eveningRuntime(12_000, { first: brokenLeft, then: (bot) => {
    bot.failNext.sleep = { error: "[BED_HOSTILES_NEARBY] A zombie is near the bed.", effect: () => controller.abort() };
  } });
  assert.deepEqual(await runSleep(runtime, { signal: controller.signal }, server), { status: "stopped" });
  assert.equal(sleepCalls(runtime), 2);
});

// T3 of plan 2026-12-26-l7-homes (H2): `sleep` with `home` walks to the bot's own home first, and leaves its bed standing there.
type Rig = ReturnType<typeof homeRig>;
const CARRIED_BED = [{ name: "white_bed", count: 1, families: ["bed"] }];
const DAY_CLOCK = { phase: "day", minutesUntilChange: 5, timeOfDay: 1_000 } as const;
const HUNG_RECORD = { ...RECORD, house: { ...RECORD.house, hung: true } };
const IN_ROOM = { ...INNER, range: 0 };
const HOME_DOOR_WALK = { ...DOOR, range: 1 };
const DAY_SET = sleepOutcomes.daytimeRespawnSet(1_000);
const NO_HOME_YET = 'you have no home of your own yet: {"skill":"sleep"} uses a bed where you are';
const NO_BED_HERE = 'you carry no bed and none stands in your home: get a bed with get_items, then {"skill":"sleep","home":true}';

/** The rig of a small home, the bot in front of its door by day with a bed carried; a `sleep` that succeeds stands the bed in the room. */
function homeSleepRig(options: RigOptions = {}, standsBed = true): Rig {
  const r = homeRig({ outside: true, inventory: CARRIED_BED, clock: DAY_CLOCK, ...options });
  r.runtime.itemFamilies = { bed: ["white_bed"] };
  r.runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence(DAY_SET, false) }, effect: () => { if (standsBed) r.runtime.world.set(cellKey(BED_CELL), "white_bed"); } };
  return r;
}

const sleepHome = (r: Rig, extra: Partial<SkillContext> = {}) =>
  runSleep(r.runtime, { body: r.context.body, home: () => RECORD, ...extra }, undefined, undefined, { skill: "sleep", home: true });
const walkInputs = (r: Rig) => r.runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input);
const detailOf = (result: Awaited<ReturnType<typeof sleepHome>>) => (result.status === "stopped" ? "" : result.detail);

test("sleep home with no home, another dimension or an unreadable status fails with no body call", async () => {
  const none = homeSleepRig();
  assert.deepEqual(await sleepHome(none, { home: () => null }), { status: "failed", detail: NO_HOME_YET });
  assert.deepEqual(none.runtime.submitted, []);
  const nether = homeSleepRig();
  nether.runtime.snapshot = { ...nether.runtime.snapshot, dimension: "minecraft:the_nether" };
  assert.deepEqual(await sleepHome(nether), { status: "failed", detail: "your home is in minecraft:overworld: go there first" });
  assert.deepEqual(nether.runtime.submitted, []);
  const unread = homeSleepRig();
  unread.runtime.status = async () => { throw new Error("transport closed"); };
  assert.deepEqual(await sleepHome(unread), { status: "failed", detail: "could not read where you stand: send it again" });
  assert.deepEqual(unread.runtime.submitted, []);
});

const SLEPT = ["navigate", "sleep"];
const WALKED_ONLY = ["navigate"];
const fillRoom = (r: Rig) => { for (const cell of ROOM) r.runtime.world.set(cellKey(cell), "cobblestone"); };
/** Each way a walk home ends at a home: the home and the bag, then the calls sent and the step's answer. */
const AT_HOME: readonly { readonly name: string; readonly rig: () => Rig; readonly record?: typeof RECORD; readonly walk?: typeof IN_ROOM; readonly sent: readonly string[]; readonly result: { readonly status: string; readonly detail: string } }[] = [
  { name: "my hung home: walks to its inner cell and says the bed stands", rig: () => homeSleepRig(), record: HUNG_RECORD, sent: SLEPT, result: { status: "done", detail: `${DAY_SET}; a bed stands in my room` } },
  { name: "my unhung home: the same inner cell", rig: () => homeSleepRig(), sent: SLEPT, result: { status: "done", detail: `${DAY_SET}; a bed stands in my room` } },
  { name: "a sleep that leaves no bed says so", rig: () => homeSleepRig({}, false), sent: SLEPT, result: { status: "done", detail: `${DAY_SET}; no bed stands in my room` } },
  { name: "a bed already in the room and none carried", rig: () => { const r = homeSleepRig({ inventory: [] }, false); r.runtime.world.set(cellKey(BED_CELL), "white_bed"); return r; }, sent: SLEPT, result: { status: "done", detail: `${DAY_SET}; a bed stands in my room` } },
  { name: "a full room sends no sleep", rig: () => { const r = homeSleepRig(); fillRoom(r); return r; }, sent: WALKED_ONLY, result: { status: "failed", detail: 'my room has no two free cells side by side for a bed: {"skill":"sleep"} uses a bed where you are' } },
  { name: "no bed carried and none standing sends no sleep", rig: () => homeSleepRig({ inventory: [] }), sent: WALKED_ONLY, result: { status: "failed", detail: NO_BED_HERE } },
  { name: "a house that is no starter: its door, and no word about a room", rig: () => homeSleepRig(), record: { ...RECORD, house: { ...RECORD.house, starter: false } }, walk: HOME_DOOR_WALK, sent: SLEPT, result: { status: "done", detail: DAY_SET } },
];
for (const c of AT_HOME) test(`sleep home, ${c.name}`, async () => {
  const r = c.rig();
  const reached = `reached x=0 y=64 z=${(c.walk ?? IN_ROOM).z}`;
  assert.deepEqual(await sleepHome(r, { home: () => c.record ?? RECORD }), { ...c.result, detail: `${reached}; ${c.result.detail}` });
  assert.deepEqual(walkInputs(r), [c.walk ?? IN_ROOM]);
  assert.deepEqual(tools(r.runtime), c.sent);
});

test("sleep home whose inner walk is refused and door walk done sends no sleep", async () => {
  const r = homeSleepRig();
  r.runtime.failNext.navigate = { error: "[NAVIGATION_FAILED] inner" };
  assert.deepEqual(await sleepHome(r), { status: "failed", detail: 'reached x=0 y=64 z=0; the walk to the cell inside failed first, this result is the walk to the door; I did not get inside my home: {"skill":"sleep","home":true} tries again' });
  assert.deepEqual(walkInputs(r), [IN_ROOM, HOME_DOOR_WALK]);
  assert.deepEqual(tools(r.runtime), ["navigate", "navigate"]);
});

test("sleep home says what its walk left behind, before the sleep's words", async () => {
  const r = homeSleepRig();
  r.runtime.succeedNext.navigate = { result: { status: "succeeded", navigation: { openDoorways: "the door at 0 64 0." } }, effect: () => r.moveTo(INNER) };
  assert.match(detailOf(await sleepHome(r)), new RegExp(`^reached x=0 y=64 z=1.*the door at 0 64 0.*; ${DAY_SET.replace(/[()]/gu, "\\$&")}; a bed stands in my room$`, "u"));
});

test("sleep home stopped at a read or as the walk answers is stopped, with nothing more sent", async () => {
  const stoppedAt = async (arrange: (r: Rig, stop: () => void) => void) => {
    const r = homeSleepRig();
    const controller = new AbortController();
    arrange(r, () => controller.abort());
    assert.deepEqual(await sleepHome(r, { signal: controller.signal }), { status: "stopped" });
    return tools(r.runtime);
  };
  assert.deepEqual(await stoppedAt((r, stop) => { const read = r.runtime.status.bind(r.runtime); r.runtime.status = async () => { stop(); return read(); }; }), []);
  assert.deepEqual(await stoppedAt((r, stop) => {
    const act = r.context.body.act.bind(r.context.body);
    r.context.body.act = async (tool, input, reason, options) => { const outcome = await act(tool, input, reason, options); if (tool === "navigate") stop(); return outcome; };
  }), WALKED_ONLY);
  assert.deepEqual(await stoppedAt((r, stop) => { fillRoom(r); const read = r.runtime.cellsAt.bind(r.runtime); r.runtime.cellsAt = async (cells) => { stop(); return read(cells); }; }), WALKED_ONLY);
});

test("sleep home whose walk fails, is taken by a reflex or is aborted under way sends no sleep", async () => {
  const failing = homeSleepRig();
  failing.runtime.failures.navigate = "[NAVIGATION_FAILED] no path";
  const failed = await sleepHome(failing);
  assert.equal(failed.status, "failed");
  assert.match(detailOf(failed), /\[NAVIGATION_FAILED\] no path/u);
  assert.deepEqual(tools(failing.runtime), ["navigate", "navigate"]);

  const taken = homeSleepRig();
  const sent: string[] = [];
  intercept(taken, (tool) => { sent.push(tool); return tool === "navigate" ? cut() : null; });
  const cutShort = await sleepHome(taken);
  assert.equal(cutShort.status, "failed");
  assert.match(detailOf(cutShort), /a reflex took the body/u);
  assert.deepEqual(sent, ["navigate"], "no second walk");

  const stopped = homeSleepRig();
  const controller = new AbortController();
  stopped.runtime.durations.navigate = 5;
  const submit = stopped.runtime.submit.bind(stopped.runtime);
  // The walk is under way (the call answers pending) when the step is aborted.
  stopped.runtime.submit = async (tool, input) => { const state = await submit(tool, input); if (tool === "navigate") controller.abort(); return state; };
  assert.deepEqual(await sleepHome(stopped, { signal: controller.signal }), { status: "stopped" });
  assert.deepEqual(tools(stopped.runtime), ["navigate"]);
});

test("after a done sleep home by day, a plain sleep at night sends one sleep and no walk", async () => {
  const r = homeSleepRig();
  assert.equal((await sleepHome(r)).status, "done");
  r.runtime.snapshot = { ...r.runtime.snapshot, clock: { phase: "night", minutesUntilChange: 5, timeOfDay: 13_000 } };
  r.runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence(sleepOutcomes.sleptMorning, true) } };
  const before = r.runtime.submitted.length;
  assert.deepEqual(await runSleep(r.runtime, { body: r.context.body, home: () => RECORD }), { status: "done", detail: sleepOutcomes.sleptMorning });
  assert.deepEqual(r.runtime.submitted.slice(before).map((call) => call.tool), ["sleep"]);
});

// Plan 2026-12-28-fix-missing-words Task 2 (spec design 1): `standBedAtHome` stands the only bed carried at home by one
// `sleep`, as `store_items` calls it for a bed it keeps. Each test names the mutant it stops.
const NIGHT_CLOCK = { phase: "night", minutesUntilChange: 5, timeOfDay: 13_000 } as const;
const NIGHT_STAYS = 'your bed stays in your bag: at night {"skill":"sleep","home":true} stands it at home and sleeps';
const STILL_IN_BAG = "your bed is still in your bag";
const OUT_AT_HOME = "your bed is out of your bag, at your home";
const WALKED_IN = "reached x=0 y=64 z=1";
const NO_PAIR_IN_ROOM = 'my room has no two free cells side by side for a bed: {"skill":"sleep"} uses a bed where you are';

/** A small home by day with the only bed carried; a `sleep` that succeeds stands the bed in the room and takes it from the bag. */
function standRig(options: RigOptions = {}): Rig {
  const r = homeSleepRig(options, false);
  r.runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence(DAY_SET, false) }, effect: () => { r.runtime.world.set(cellKey(BED_CELL), "white_bed"); r.runtime.addItem("white_bed", -1); } };
  return r;
}

/** Runs `standBedAtHome` on the mocked clock, as the store step calls it; no timer is left behind. */
async function standHome(r: Rig, extra: Partial<SkillContext> = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const result = await clock.settle(standBedAtHome(contextFor(r.runtime, { body: r.context.body, home: () => RECORD, ...extra }), "store the bed"), 120_000);
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer left behind");
  return result;
}

test("standing the only bed at home by day: walk, one sleep, done with the bed out of the bag", async () => {
  const r = standRig();
  assert.deepEqual(await standHome(r), { status: "done", detail: `${WALKED_IN}; ${DAY_SET}; ${OUT_AT_HOME}` });
  assert.deepEqual(tools(r.runtime), ["navigate", "sleep"]);
});

test("a sleep that leaves the bed in the bag is failed with the bag's words, and no dig (mutant: answerOf instead of stepOf)", async () => {
  const r = standRig();
  delete r.runtime.succeedNext.sleep;
  r.runtime.failNext.sleep = { error: NO_SAFE_ZONE };
  assert.deepEqual(await standHome(r), { status: "failed", detail: `${WALKED_IN}; ${NO_SAFE_ZONE}; ${STILL_IN_BAG}` });
  assert.deepEqual(raw(r.runtime, "dig"), []);
  assert.deepEqual(tools(r.runtime), ["navigate", "sleep"]);
});

/** A night that falls while the bot walks: the clock is day when the walk starts and night where it ends (mutant: read the clock before the walk). */
function nightOnTheWayRig(): Rig {
  const r = standRig();
  r.runtime.succeedNext.navigate = { result: { status: "succeeded" }, effect: () => { r.moveTo(INNER); r.runtime.snapshot = { ...r.runtime.snapshot, clock: NIGHT_CLOCK }; } };
  return r;
}

/** Each refusal after the walk: no `sleep` is sent, and the words say why the bed stays in the bag (mutant: sleep anyway). */
const NO_SLEEP: readonly { readonly name: string; readonly rig: () => Rig; readonly walked?: string; readonly sent?: readonly string[]; readonly detail: string }[] = [
  { name: "a walk that ends at the door, not inside the room", rig: () => { const r = standRig(); r.runtime.failNext.navigate = { error: "[NAVIGATION_FAILED] inner" }; return r; }, walked: "reached x=0 y=64 z=0", sent: ["navigate", "navigate"], detail: 'the walk to the cell inside failed first, this result is the walk to the door; I did not get inside my home: {"skill":"sleep","home":true} tries again' },
  { name: "night on arrival", rig: () => standRig({ clock: NIGHT_CLOCK }), detail: NIGHT_STAYS },
  { name: "dusk on arrival", rig: () => standRig({ clock: { phase: dayPhase(12_100), timeOfDay: 12_100, minutesUntilChange: 1 } }), detail: NIGHT_STAYS },
  { name: "night falling during the walk", rig: nightOnTheWayRig, detail: NIGHT_STAYS },
  { name: "a bed already standing in the room", rig: () => { const r = standRig(); r.runtime.world.set(cellKey(BED_CELL), "white_bed"); return r; }, detail: "your home already has a bed; the one you carry stays in your bag" },
  { name: "a room with no two free cells for the bed", rig: () => { const r = standRig(); fillRoom(r); return r; }, detail: NO_PAIR_IN_ROOM },
];
for (const c of NO_SLEEP) test(`${c.name}: no sleep, the bed stays in the bag`, async () => {
  const r = c.rig();
  assert.deepEqual(await standHome(r), { status: "failed", detail: `${c.walked ?? WALKED_IN}; ${c.detail}` });
  assert.deepEqual(tools(r.runtime), c.sent ?? WALKED_ONLY);
});

/** A reflex that takes the walk or the sleep: the step fails with the cut, and nothing is sent after it. */
const CUT_BY_REFLEX: readonly { readonly name: string; readonly on: string; readonly record?: typeof RECORD; readonly sent: readonly string[]; readonly detail: RegExp }[] = [
  { name: "walk into a room", on: "navigate", sent: WALKED_ONLY, detail: /a reflex took the body/u },
  // With no room to check after it, only the walk's own answer keeps the `sleep` from being sent where the walk was cut.
  { name: "walk to a home with no room", on: "navigate", record: { ...RECORD, house: { ...RECORD.house, starter: false } }, sent: WALKED_ONLY, detail: /a reflex took the body/u },
  { name: "sleep", on: "sleep", sent: SLEPT, detail: new RegExp(`^${WALKED_IN}; .*a reflex took the body.*; ${STILL_IN_BAG}$`, "u") },
];
for (const c of CUT_BY_REFLEX) test(`a reflex that takes the ${c.name}: failed with the cut, nothing more sent`, async () => {
  const r = standRig();
  const sent: string[] = [];
  intercept(r, (tool) => { sent.push(tool); return tool === c.on ? cut() : null; });
  const result = await standHome(r, { home: () => c.record ?? RECORD });
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), c.detail);
  assert.deepEqual(sent, c.sent);
});

/** Runs `then` once a call of `tool` is answered. */
function afterCall(r: Rig, tool: string, then: () => void): void {
  const submit = r.runtime.submit.bind(r.runtime);
  r.runtime.submit = async (name, input) => { const state = await submit(name, input); if (name === tool) then(); return state; };
}

/** From the answered `tool` call on, the status read number `nth` runs `failure`, which throws. */
function failStatusRead(r: Rig, tool: string, nth: number, failure: () => never): void {
  afterCall(r, tool, () => {
    const read = r.runtime.status.bind(r.runtime);
    let reads = 0;
    r.runtime.status = async () => (++reads === nth ? failure() : read());
  });
}

/** Each read `standBedAtHome` makes after the walk: how to make it fail, the calls sent by then, and the true answer. */
const BED_READS: readonly { readonly name: string; readonly fail: (r: Rig, failure: () => never) => void; readonly sent: readonly string[]; readonly detail: string }[] = [
  { name: "the room check's status", fail: (r, failure) => failStatusRead(r, "navigate", 1, failure), sent: WALKED_ONLY, detail: `${WALKED_IN}; could not read your room: send it again; ${STILL_IN_BAG}` },
  { name: "the room's cells", fail: (r, failure) => afterCall(r, "navigate", () => { r.runtime.cellsAt = async () => failure(); }), sent: WALKED_ONLY, detail: `${WALKED_IN}; could not read your room: send it again; ${STILL_IN_BAG}` },
  { name: "the clock", fail: (r, failure) => failStatusRead(r, "navigate", 2, failure), sent: WALKED_ONLY, detail: `${WALKED_IN}; could not read the time of day: send it again; ${STILL_IN_BAG}` },
  { name: "the bag after the sleep", fail: (r, failure) => failStatusRead(r, "sleep", 1, failure), sent: SLEPT, detail: `${WALKED_IN}; ${DAY_SET}; could not read your bag: send it again` },
];
for (const c of BED_READS) {
  test(`a failed read of ${c.name} fails the step with what could not be read, and sends nothing more`, async () => {
    const r = standRig();
    c.fail(r, () => { throw new Error("transport closed"); });
    assert.deepEqual(await standHome(r), { status: "failed", detail: c.detail });
    assert.deepEqual(tools(r.runtime), c.sent);
  });

  test(`a body kept down at the read of ${c.name} is passed on, not answered`, async () => {
    const r = standRig();
    const down = new BodyDown(null, new Error("the runtime is stopped"));
    c.fail(r, () => { throw down; });
    await assert.rejects(standHome(r), (error) => error === down);
    assert.deepEqual(tools(r.runtime), c.sent);
  });
}

for (const c of BED_READS.filter((read) => read.sent === WALKED_ONLY)) test(`a stop during a failed read of ${c.name} is stopped, and no sleep is sent`, async () => {
  const r = standRig();
  const controller = new AbortController();
  c.fail(r, () => { controller.abort(); throw new Error("transport closed"); });
  assert.deepEqual(await standHome(r, { signal: controller.signal }), { status: "stopped" });
  assert.deepEqual(tools(r.runtime), c.sent);
});

test("next action: after the bed stands at home, a night sleep at home with no bed carried uses the room's bed", async () => {
  const r = standRig();
  assert.equal((await standHome(r)).status, "done");
  r.runtime.snapshot = { ...r.runtime.snapshot, clock: NIGHT_CLOCK, inventory: [] };
  r.runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence(sleepOutcomes.sleptMorning, true) } };
  const before = r.runtime.submitted.length;
  assert.match(detailOf(await sleepHome(r)), new RegExp(sleepOutcomes.sleptMorning.replace(/[()]/gu, "\\$&"), "u"));
  assert.deepEqual(r.runtime.submitted.slice(before).map((call) => call.tool), SLEPT);
});
