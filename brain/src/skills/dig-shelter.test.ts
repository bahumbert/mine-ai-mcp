// The model's shelter contract and the context passed to the existing shelter flow.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { describeStep, skillUsage, stepSchema } from "../actions.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { ShelterHole } from "../shelter/dig-in.ts";
import { digShelterFlow } from "../shelter/dig-in.ts";
import { runStep } from "../skills.ts";
import { BEDTIME_START_TICK, DUSK_FROM_TICK, shelterNightOf, TICKS_PER_MINUTE } from "../agent/situations.ts";
import type { HomeRecord } from "../mind.ts";
import { HOME_NO_NIGHT } from "../shelter/home-shelter.ts";
import { digShelter, SHELTER_NO_NIGHT } from "../skills/dig-shelter.ts";
import { holding, homeRig, HOUSE, INNER, intercept, LOWER, LOWER_KEY, mocked, RECORD, run, said, UPPER_KEY, type HomeRig } from "../shelter/home-shelter-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { builtBox, homePlot, setShelterTime, shelterRuntime } from "./dig-shelter-fixture.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";
import { REGENERATION_HUNGER } from "../../../src/world/food.ts";

const HIDE_SENTENCE = ` Your food is 14/20: a hide heals nothing under ${REGENERATION_HUNGER}.`;
const MUTTON = { name: "cooked_mutton", count: 2, families: ["food"] };
const ROTTEN = { name: "rotten_flesh", count: 3, families: ["food", "avoided_food"] };
const UNKNOWN_STACK = { name: "dirt", count: 4 };

test("dig_shelter accepts optional whole minutes from 1 to 15 and describes both forms", () => {
  for (const minutes of [undefined, 1, 5, 15]) {
    const input = { skill: "dig_shelter", ...(minutes !== undefined && { minutes }) };
    const step = stepSchema.parse(input);
    assert.deepEqual(step, input);
    assert.equal(describeStep(step), minutes === undefined ? "dig in and wait for the day" : `dig in and wait for the day (${minutes} min if begun by day)`);
  }
  for (const minutes of [0, 16, 1.5]) assert.equal(stepSchema.safeParse({ skill: "dig_shelter", minutes }).success, false);
  const usage = skillUsage("dig_shelter", "rustic");
  const nightSoon = Math.floor(((BEDTIME_START_TICK - DUSK_FROM_TICK) / TICKS_PER_MINUTE) * 10) / 10;
  assert.equal(usage, `{"skill":"dig_shelter"}  dig a closed hole near you (about 20 s; not with a monster on you), roof it with a carried block and wait inside until day, then climb out of a dug hole; where you already stand in a closed cell you stay in it (inside, health comes back only while food is 18 or more); it needs "minutes":<1-15> unless night is under ${nightSoon} min away or here; in your own small home add "home":true to shut yourself in there`);
  assert.doesNotMatch(usage, /only to hide by day/u);
});

test("the sleep line names the carried bed and the respawn point", () => {
  assert.equal(skillUsage("sleep", "europe"), '{"skill":"sleep"}  sleep in a bed, which makes it your respawn point: a free bed nearby, else the one you carry, placed and left in a protected region; elsewhere at night it digs a shelter for it and leaves with it at dawn (sleeps at night or in thunder; by day sets respawn, but takes back a bed it put outside a region)');
  assert.equal(stepSchema.safeParse({ skill: "sleep" }).success, true);
});

test("sleep takes home: true and nothing else, and its step says it is at home", () => {
  assert.equal(describeStep(stepSchema.parse({ skill: "sleep", home: true })), "sleep at home");
  assert.equal(describeStep(stepSchema.parse({ skill: "sleep" })), "sleep");
  for (const input of [{ skill: "sleep", home: false }, { skill: "sleep", home: "yes" }, { skill: "sleep", minutes: 1 }]) assert.equal(stepSchema.safeParse(input).success, false, JSON.stringify(input));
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

test("dig_shelter from inside the remembered hole: the skill passes the hole, so it digs nothing below the roof", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  // A day start: `minutes` counts only then (digShelterFlow's deadline), so the stay ends after its minute.
  const runtime = shelterRuntime(6_000);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 61, z: 0.5 } };
  runtime.world.set("0,63,0", "dirt");
  runtime.world.set("0,62,0", "air");
  runtime.world.set("0,61,0", "air");
  const hole: ShelterHole = { x: 0, y: 64, z: 0, depth: 3, roofed: true };
  const context = contextFor(runtime, { body: new Body(runtime, () => undefined, INSTANT_TYPING), shelter: () => hole });
  const result = await clock.settle(digShelter(context, { skill: "dig_shelter", minutes: 1 }), 120_000, 1_000);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match("detail" in result ? result.detail : "", /^sheltered in a hole roofed with dirt at 0 61 0 for \d+ min; climbed out/u);
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "raw_action" && call.input.operation === "dig").map((call) => call.input.y), [63]);
});

/** Her small home with its door hung and shut at night: the record says hung, the doorway holds the door. */
function hungHome(options: Parameters<typeof homeRig>[0] = {}) {
  const r = homeRig(options);
  for (const key of [LOWER_KEY, UPPER_KEY]) {
    r.runtime.world.set(key, "oak_door");
    r.runtime.openCells.set(key, false);
  }
  const kept: { home: HomeRecord } = { home: { ...RECORD, house: { ...HOUSE, hung: true } } };
  const context = contextFor(r.runtime, { body: r.context.body, home: () => kept.home, setHome: (home) => { kept.home = home; }, ownHouses: () => [] });
  return { r, kept, context };
}

const STAY: Parameters<typeof digShelter>[1] = { skill: "dig_shelter", home: true };
const toDay = (r: HomeRig) => { r.runtime.snapshot = { ...r.runtime.snapshot, clock: { phase: "day", minutesUntilChange: 5, timeOfDay: 1_000 } }; };
const dayAfter = (r: HomeRig, ms: number) => { setTimeout(() => toDay(r), ms); };

test("home:true in a hung small home walks inside and waits for day behind the door", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const { r, kept, context } = hungHome({ outside: true });
  dayAfter(r, 40_000);
  const result = await run(clock, r, digShelter(context, STAY), 120_000, 1_000);
  assert.equal(result.status, "done", said(result));
  assert.equal(said(result), "the day came; I stayed behind my shut door; resumes: 0");
  assert.deepEqual(r.runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input), [{ ...INNER, range: 0 }]);
  assert.deepEqual(r.runtime.submitted.filter((call) => call.tool === "raw_action"), []);
  assert.equal(kept.home.house.hung, true, "a home with its door stays recorded hung");
  // The next action from inside: a walk out succeeds and digs nothing.
  const walked = await run(clock, r, runStep({ skill: "go_to", x: 20, y: 64, z: 0 }, context), 120_000, 1_000);
  assert.equal(walked.status, "done", said(walked));
  assert.deepEqual(r.digs(), []);
});

test("the door removed during the wait: the home is written doorless, she shuts it with blocks and digs out at day", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const { r, kept, context } = hungHome();
  clock.after(5_000, () => { for (const key of [LOWER_KEY, UPPER_KEY]) { r.runtime.world.set(key, "air"); r.runtime.openCells.delete(key); } });
  dayAfter(r, 40_000);
  const result = await run(clock, r, digShelter(context, STAY), 120_000, 1_000);
  assert.equal(result.status, "done", said(result));
  assert.equal(said(result), "the day came and my doorway is open; resumes: 1 (my door was gone)");
  assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY]);
  assert.equal(kept.home.house.hung, undefined);
  assert.equal(r.blockAt(LOWER), "air");
});

// The night succeeded: nothing answers `failed` or names a dig (plan 2026-12-25-vg1-review-fixes RF1a, review r2 #5).
test("a stay the day ends with the door or a wall open, or a door not loaded, is done and names no dig", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const fill = '{"skill":"build","template":"small-home-europe","own":true,"x":0,"y":64,"z":0} fills the wall';
  for (const [name, spoil, detail] of [
    ["door open", (r: HomeRig) => { r.runtime.openCells.set(LOWER_KEY, true); }, "the day came; my door stands open"],
    ["wall open", (r: HomeRig) => { r.runtime.world.set("-1,64,0", "air"); }, `the day came; the wall at -1 64 0 is open; ${fill}`],
    ["doorway not loaded", (r: HomeRig) => { for (const key of [LOWER_KEY, UPPER_KEY]) r.runtime.unloadedCells.add(key); }, "the day came; I cannot tell whether my door is shut"],
    ["door gone", (r: HomeRig) => { for (const key of [LOWER_KEY, UPPER_KEY]) { r.runtime.world.set(key, "air"); r.runtime.openCells.delete(key); } }, "the day came and my doorway is open"],
  ] as const) {
    const { r, kept, context } = hungHome();
    clock.after(20, () => { spoil(r); toDay(r); });
    const result = await run(clock, r, digShelter(context, STAY), 120_000, 1_000);
    assert.equal(result.status, "done", `${name}: ${said(result)}`);
    assert.equal(said(result), `${detail}; resumes: 0`, name);
    assert.deepEqual([r.places(), r.digs()], [[], []], name);
    assert.equal(kept.home.house.hung, name === "door gone" ? undefined : true, name);
    // The next action from there: a walk out succeeds and digs nothing.
    const walked = await run(clock, r, runStep({ skill: "go_to", x: 20, y: 64, z: 0 }, context), 120_000, 1_000);
    assert.equal(walked.status, "done", `${name}: ${said(walked)}`);
    assert.deepEqual(r.digs(), [], name);
  }
});

test("a stay whose doorway is not loaded does not call the door shut: failed naming the dig", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const { r, context } = hungHome();
  for (const key of [LOWER_KEY, UPPER_KEY]) r.runtime.unloadedCells.add(key);
  const result = await run(clock, r, digShelter(context, STAY), 120_000, 1_000);
  assert.equal(said(result), 'my door at 0 64 0 is not in a loaded chunk: I cannot tell that it is shut; dig in with {"skill":"dig_shelter"} instead; resumes: 0');
});

test("a stay begun by day ends at its minutes; a walk in a held body refuses is sent again", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const { r, context } = hungHome();
  toDay(r);
  let held = 1;
  intercept(r, (tool) => (tool === "navigate" && held-- > 0 ? holding() : null));
  const result = await run(clock, r, digShelter(context, { ...STAY, minutes: 1 }), 180_000, 1_000);
  assert.equal(said(result), "the time in my small home ended; I am inside behind my shut door; resumes: 0");
});

// Day can break between the step's own night check and the flow's: the end by day is then asked of nothing (review 2026-12-26).
for (const [name, rig, step] of [
  ["a doorless home", () => { const r = homeRig(); return { r, context: contextFor(r.runtime, { body: r.context.body, home: () => RECORD, ownHouses: () => [] }) }; }, STAY],
  ["a hung home", () => hungHome(), STAY],
  ["the plain step", () => { const r = homeRig(); return { r, context: contextFor(r.runtime, { body: r.context.body }) }; }, { skill: "dig_shelter" }],
] as const) test(`day breaks right after the step's own night check, ${name}: the step ends and touches nothing`, async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const { r, context } = rig();
  // Hungry with no food carried: the race path's home refusal adds the hide sentence (homeRig holds cobblestone only).
  if (step === STAY) r.runtime.snapshot = { ...r.runtime.snapshot, food: 14 };
  const status = r.runtime.status.bind(r.runtime);
  let reads = 0;
  r.runtime.status = async () => {
    reads += 1;
    if (reads === 2) toDay(r);
    return status();
  };
  const result = await run(clock, r, digShelter(context, step), 60_000, 1_000);
  assert.equal(said(result), step === STAY
    ? `no night here: shutting myself in my small home by day needs minutes: {"skill":"dig_shelter","home":true,"minutes":<1-15>}.${HIDE_SENTENCE}; resumes: 0`
    : "no night here: nothing to shelter from; give minutes to stay in a while; resumes: 0");
  assert.equal(result.status, step === STAY ? "failed" : "done");
  assert.deepEqual([r.places(), r.digs(), r.walks()], [[], [], []]);
});

test("a daytime refusal says a hide heals nothing only at food under 18 with no food carried and the stacks' families known", async () => {
  const rows = [
    { food: 14, inventory: [], sentence: true, home: false },
    { food: 14, inventory: [MUTTON], sentence: false, home: false },
    { food: 18, inventory: [], sentence: false, home: false },
    { food: 14, inventory: [ROTTEN], sentence: true, home: false },
    { food: 14, inventory: [UNKNOWN_STACK], sentence: false, home: false },
    { food: 14, inventory: [], sentence: true, home: true },
  ];
  for (const row of rows) {
    const runtime = new FakeRuntime();
    setShelterTime(runtime, 6_000);
    // The fake fills in families for unlabelled stacks, as the real runtime does; an older runtime sends none, so every row's status is read as is.
    const snapshot = { ...runtime.snapshot, food: row.food, inventory: row.inventory };
    runtime.status = async () => snapshot;
    const context = contextFor(runtime, row.home ? { home: () => RECORD } : {});
    const result = await digShelter(context, row.home ? { skill: "dig_shelter", home: true } : { skill: "dig_shelter" });
    assert.equal(result.status, "failed");
    assert.equal(result.detail, `${row.home ? HOME_NO_NIGHT : SHELTER_NO_NIGHT}${row.sentence ? HIDE_SENTENCE : ""}; resumes: 0`, JSON.stringify(row));
    assert.deepEqual(runtime.submitted, []);
  }
});
