// The `sleep` skill: one runtime sleep, its answer as the detail, and the bed shelter on a night BED_NO_SAFE_ZONE.
import assert from "node:assert/strict";
import test from "node:test";
import { sleepOutcomes } from "#src/actions/sleep/contract.js";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { ShelterHole } from "../shelter/resume.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { shelterRuntime } from "./dig-shelter.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** The runtime's refusal outside every safe zone (spec 2026-12-07-l4b-shelter-bed D2; part 2 sends it). */
const NO_SAFE_ZONE = "[BED_NO_SAFE_ZONE] A carried bed is placed only inside a protected region you may build in or in a closed pocket underground.";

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

test("sleep with a result it cannot read keeps the old detail", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.sleep = { result: { status: "succeeded", nonsense: true } };
  assert.deepEqual(await runStep({ skill: "sleep" }, contextFor(runtime)), { status: "done", detail: "slept" });
});

/** Runs one `sleep` step on the mocked clock; nothing of it stays behind. */
async function runSleep(runtime: FakeRuntime, extra: Partial<SkillContext> = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const result = await clock.settle(runStep({ skill: "sleep" }, contextFor(runtime, extra)), 120_000);
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer left behind");
  return result;
}

const tools = (runtime: FakeRuntime) => runtime.submitted.map((call) => call.tool);
const raw = (runtime: FakeRuntime, operation: string) => runtime.submitted.filter((call) => call.tool === "raw_action" && call.input.operation === operation).map((call) => call.input);

/** Runs a `sleep` step answered BED_NO_SAFE_ZONE and stops it at its first dig: the calls made, and the result. */
async function untilFirstDig(runtime: FakeRuntime) {
  const controller = new AbortController();
  const dug = runtime.succeedEffects.raw_action!;
  runtime.succeedEffects.raw_action = (input) => { dug(input); controller.abort(); };
  return await runSleep(runtime, { signal: controller.signal });
}

// 11999 is the last day tick before the evening, 12000 its first, 13000 the game's night.
for (const [timeOfDay, digs] of [[11_999, false], [12_000, true], [13_000, true]] as const) {
  test(`a BED_NO_SAFE_ZONE answer at ${timeOfDay} ${digs ? "starts the bed shelter (first dig request seen)" : "fails with the refusal, no dig"}`, async () => {
    const runtime = bedRuntime(timeOfDay);
    const result = await untilFirstDig(runtime);
    assert.deepEqual(tools(runtime), digs ? ["sleep", "raw_action"] : ["sleep"]);
    assert.deepEqual(raw(runtime, "dig"), digs ? [{ operation: "dig", x: 0, y: 63, z: 0 }] : []);
    assert.deepEqual(result, digs ? { status: "stopped" } : { status: "failed", detail: NO_SAFE_ZONE });
  });
}

// Off the overworld the runtime sends no phase: 12200 is no evening there (dig-shelter.test.ts, F19).
test("a BED_NO_SAFE_ZONE answer off the overworld fails with the refusal, no dig", async () => {
  const runtime = bedRuntime(13_000);
  runtime.snapshot = { ...runtime.snapshot, clock: { phase: null, timeOfDay: 12_200, minutesUntilChange: null } };
  assert.deepEqual(await runSleep(runtime), { status: "failed", detail: NO_SAFE_ZONE });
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
