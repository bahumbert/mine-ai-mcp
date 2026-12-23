// The model's shelter contract and the context passed to the existing shelter flow.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { describeStep, skillUsage, stepSchema } from "../actions.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { ShelterHole } from "../shelter/dig-in.ts";
import { digShelterFlow } from "../shelter/dig-in.ts";
import { runStep } from "../skills.ts";
import { shelterNightOf } from "../agent/situations.ts";
import { SHELTER_NO_NIGHT } from "../skills/dig-shelter.ts";
import { FakeRuntime } from "../testing.ts";
import { builtBox, homePlot, setShelterTime, shelterRuntime } from "./dig-shelter-fixture.test.ts";

test("dig_shelter accepts optional whole minutes from 1 to 15 and describes both forms", () => {
  for (const minutes of [undefined, 1, 5, 15]) {
    const input = { skill: "dig_shelter", ...(minutes !== undefined && { minutes }) };
    const step = stepSchema.parse(input);
    assert.deepEqual(step, input);
    assert.equal(describeStep(step), minutes === undefined ? "dig in and wait for the day" : `dig in and wait for the day (${minutes} min if begun by day)`);
  }
  for (const minutes of [0, 16, 1.5]) assert.equal(stepSchema.safeParse({ skill: "dig_shelter", minutes }).success, false);
  assert.equal(skillUsage("dig_shelter", "europe"), '{"skill":"dig_shelter"}  dig a closed hole near you (about 20 s; not with a monster on you), roof it with a carried block and wait inside until day, then climb out of a dug hole; where you already stand in a closed cell you stay in it (inside, health comes back only while food is 18 or more); add "minutes":<1-15> only to hide by day');
});

test("the sleep line names the carried bed and the respawn point", () => {
  assert.equal(skillUsage("sleep", "europe"), '{"skill":"sleep"}  sleep in a bed, which makes it your respawn point: a free bed nearby, else the one you carry, placed and left in a protected region; elsewhere at night it digs a shelter for it and leaves with it at dawn (sleeps at night or in thunder; by day sets respawn, but takes back a bed it put outside a region)');
  assert.equal(stepSchema.safeParse({ skill: "sleep" }).success, true);
});

test("a dig begun by day without minutes is refused [SHELTER_NO_NIGHT]; older statuses and the Nether at 12200 keep that behaviour", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const setups: readonly ((runtime: FakeRuntime) => void)[] = [
    (runtime) => setShelterTime(runtime, 6_000),
    (runtime) => setShelterTime(runtime, 11_999),
    (runtime) => setShelterTime(runtime, 23_459),
    (runtime) => { runtime.snapshot = { ...runtime.snapshot, clock: { phase: "day", minutesUntilChange: 5 } }; },
    // Off the overworld the runtime sends no phase (view-status.ts:75), so 12200 is not an evening there (2026-11-16, F19).
    (runtime) => { runtime.snapshot = { ...runtime.snapshot, clock: { phase: null, timeOfDay: 12_200, minutesUntilChange: null } }; },
  ];
  for (const setup of setups) {
    const runtime = new FakeRuntime();
    setup(runtime);
    const begun: boolean[] = [];
    const result = await clock.settle(runStep({ skill: "dig_shelter" }, {
      runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: new AbortController().signal,
      shelterBegunByDay: (byDay) => { begun.push(byDay); },
    }), 15_000);
    assert.equal(result.status, "failed");
    assert.equal(result.detail, `${SHELTER_NO_NIGHT}; resumes: 0`);
    assert.deepEqual(runtime.submitted, []);
    assert.deepEqual(begun, [], "a daytime no-op never reports a shelter beginning");
  }
});

test("the evening counts as the shelter night from tick 12 000 to 12 541 (phase day); 11 999 and 12 542 are not", () => {
  const at = (timeOfDay: number) => shelterNightOf({ clock: { phase: "day", timeOfDay, minutesUntilChange: 5 } });
  assert.deepEqual([11_999, 12_000, 12_541, 12_542].map(at), [false, true, true, false]);
});

for (const start of [11_999, 12_100]) test(`a cooperative exit after the actual-clock check ends a shelter started at ${start}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = shelterRuntime(start);
  const controller = new AbortController();
  let requested = false;
  let reads = 0;
  let finished = false;
  const running = digShelterFlow({
    runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: controller.signal, areas: [],
    dayCame: async () => {
      reads++;
      const time = (await runtime.status()).clock!.timeOfDay!;
      return time < 12_000 || time > 23_458 || requested;
    },
    onHole: () => { requested = true; setShelterTime(runtime, 13_000); },
  }, { minutes: 1 }, () => requested).then((result) => { finished = true; return result; });
  try {
    await clock.advance(0);
    assert.equal(requested, true, "the measured shelter fixture reached its roof before requesting exit");
    assert.equal(finished, true, `the later termination callback must end the shelter; reads=${reads}`);
    const result = await running;
    assert.equal(result.status, "done");
    assert.match(result.detail, /climbed out/u);
    assert.doesNotMatch(result.detail, /minutes ignored/u, "a requested exit does not claim it waited for day");
    assert.equal(controller.signal.aborted, false, "the cooperative exit keeps the action signal live");
  } finally { controller.abort(); await clock.settle(running, 15_000); }
});

for (const row of [
  { start: 11_000, minutes: 5, byDay: true },
  { start: 13_000, minutes: 9, byDay: false },
]) test(`a shelter begun at ${row.start} reports its finite daytime start once before roofing`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = shelterRuntime(row.start), controller = new AbortController();
  if (row.byDay) runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 64 }, { name: "cobblestone", count: 4 }] };
  const begun: boolean[] = [];
  const holes: ShelterHole[] = [];
  const result = await clock.settle(runStep({ skill: "dig_shelter", minutes: row.minutes }, {
    runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: controller.signal,
    shelterBegunByDay: (byDay) => { begun.push(byDay); },
    needed: () => new Set(row.byDay ? ["dirt"] : []),
    rememberShelter: (hole) => {
      assert.deepEqual(begun, [row.byDay], "the initial clock answer reaches the caller before the roof");
      holes.push(hole);
      controller.abort();
    },
  }), 15_000);
  assert.equal(result.status, "stopped");
  assert.deepEqual(begun, [row.byDay]);
  assert.deepEqual(holes, [{ x: 0, y: 64, z: 0, depth: 3, roofed: true }]);
  if (row.byDay) assert.equal(runtime.submitted.find((call) => call.tool === "raw_action" && call.input.operation === "place")?.input.block_name, "cobblestone", "the daytime roof spares the objective's needed dirt");
  const calls = runtime.submitted.length;
  await clock.advance(60_000);
  assert.equal(runtime.submitted.length, calls);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

for (const row of [
  { name: "a dig begun at 12100 waits until day and climbs out", start: 12_100, end: 23_459 },
  { name: "a sleep skip ends that shelter", start: 12_300, end: 0 },
  { name: "shelter waits at the evening and bedtime boundaries", start: 12_000, end: 23_459 },
  { name: "shelter waits through the final evening tick", start: 12_541, end: 23_459 },
  { name: "shelter still waits from the first night tick", start: 12_542, end: 23_459 },
]) {
  test(row.name, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = shelterRuntime(row.start);
    const body = new Body(runtime, () => undefined, INSTANT_TYPING);
    let finished = false;
    const running = runStep({ skill: "dig_shelter" }, { runtime, body, signal: new AbortController().signal }).then((result) => { finished = true; return result; });
    await clock.advance(0);
    assert.equal(runtime.snapshot.position.y, 61, "the evening call digs down into shelter");
    assert.equal(finished, false);
    setShelterTime(runtime, 13_000);
    await clock.advance(15_000);
    assert.equal(finished, false, "night does not end the shelter");
    assert.equal(runtime.snapshot.position.y, 61);
    setShelterTime(runtime, 23_458);
    await clock.advance(15_000);
    assert.equal(finished, false, "the last night tick still shelters");
    setShelterTime(runtime, row.end);
    const result = await clock.settle(running, 15_000);
    assert.equal(result.status, "done");
    assert.match(result.detail, /climbed out/u);
    assert.equal(runtime.snapshot.position.y, 63);
    const next = await body.act("navigate", { x: 2, y: 64, z: 0, range: 0 }, "the next order after shelter");
    assert.equal(next.status, "succeeded");
    assert.equal(runtime.snapshot.position.x, 2.5);
    assert.equal(runtime.snapshot.position.y, 64);
  });
}

test("a dig begun by day at 6000 with nine minutes ends at its deadline", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = shelterRuntime(6_000);
  let finished = false;
  const running = runStep({ skill: "dig_shelter", minutes: 9 }, {
    runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: new AbortController().signal,
  }).then((result) => { finished = true; return result; });
  await clock.advance(0);
  assert.equal(runtime.snapshot.position.y, 61);
  await clock.advance(539_999, 15_000);
  assert.equal(finished, false, "daytime minutes do not end before their deadline");
  const result = await clock.settle(running, 1, 1);
  assert.equal(result.status, "done");
  assert.match(result.detail, /climbed out/u);
  assert.equal(runtime.snapshot.position.y, 63);
});

test("an older status without timeOfDay keeps sheltering at night", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = shelterRuntime(13_000);
  runtime.snapshot = { ...runtime.snapshot, clock: { phase: "night", minutesUntilChange: 5 } };
  const running = runStep({ skill: "dig_shelter" }, {
    runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: new AbortController().signal,
  });
  await clock.advance(0);
  assert.equal(runtime.snapshot.position.y, 61);
  runtime.snapshot = { ...runtime.snapshot, clock: { phase: "day", minutesUntilChange: 5 } };
  assert.equal((await clock.settle(running, 15_000)).status, "done");
  assert.equal(runtime.snapshot.position.y, 63);
});

test("dig_shelter at dusk on her own home plot digs in, waits and climbs out: her own plot is no protection", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = shelterRuntime(12_100);
  const running = runStep({ skill: "dig_shelter" }, {
    runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: new AbortController().signal, self: "Ayla", areas: [homePlot("Ayla")],
  });
  await clock.advance(0);
  setShelterTime(runtime, 23_459);
  const result = await clock.settle(running, 15_000);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.detail, /climbed out/u);
  assert.equal(runtime.snapshot.position.y, 63);
});

test("dig_shelter on her own home plot, standing in her house, digs outside the house", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = shelterRuntime(13_000), controller = new AbortController();
  const dug = runtime.succeedEffects.raw_action!;
  runtime.succeedEffects.raw_action = (input) => { dug(input); controller.abort(); };
  await clock.settle(runStep({ skill: "dig_shelter" }, {
    runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: controller.signal, self: "Ayla", areas: [homePlot("Ayla"), builtBox(2, "house", "Ayla", -1, 1, 1)],
  }), 15_000);
  const cell = runtime.submitted.find((call) => call.tool === "raw_action")?.input;
  assert.ok(cell !== undefined && (Math.abs(Number(cell.x)) > 1 || Math.abs(Number(cell.z)) > 1), JSON.stringify(cell ?? "no dig"));
});

// The plot is her land to dig in; what stands on it and what others hold is not (plan 2026-12-21-land-plots-w2 Task 13b).
for (const [name, areas] of [
  ["the boxes built on her plot (farm, house, pen) still protect", [homePlot("Ayla"), builtBox(2, "farm", "Ayla", -8, -3), builtBox(3, "house", "Ayla", -2, 2), builtBox(4, "pen", "Ayla", 3, 8)]],
  ["another owner's area on her plot protects", [homePlot("Ayla"), builtBox(2, "house", "Tom", -8, 8)]],
] as const) test(`dig_shelter digs nothing where ${name}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = shelterRuntime(13_000);
  const result = await clock.settle(runStep({ skill: "dig_shelter" }, { runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: new AbortController().signal, self: "Ayla", areas: [...areas] }), 15_000);
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /^no ground /u);
  assert.deepEqual(runtime.submitted, []);
});
