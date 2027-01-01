// The survey's wiring seen from the agent (plan 2026-12-21-land-plots-w2 Task 13): a step's end reaches the survey, the work
// call carries the room line without waiting for a judge, and a judge that never answers is replaced.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Step } from "../actions.ts";
import { landNear, ownPlots } from "../land/plots.ts";
import { LAND_JUDGE_MAX_MS } from "../land/survey.ts";
import type { HomeRecord, WorkInput } from "../mind.ts";
import type { PersonaOverrides } from "../testing-model.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { FETCH, ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import { newWork } from "./work.ts";

const DIM = "minecraft:overworld";
const DOOR = { x: 0, y: 64, z: 0 };
const HOME: HomeRecord = {
  name: "your home", door: DOOR, facing: "north", dimension: "overworld", min: { x: -2, y: 63, z: 0 }, max: { x: 2, y: 68, z: 4 },
  house: { size: "small", style: "medieval", door: DOOR, facing: "north", materials: {} },
};

/** The agent standing at its home, whose plot the store holds, so a farm and a pen are offered. */
function atHome(clock: FakeClock, persona: PersonaOverrides = {}, seeded?: FakeRuntime) {
  const runtime = seeded ?? new FakeRuntime();
  if (seeded === undefined) runtime.seedLand({ home: DOOR, owner: "Ayla" });
  const h = setup(clock, { persona: testPersona(persona) }, runtime);
  h.agent["memory"].setHome(HOME);
  h.runtime.snapshot = { ...h.runtime.snapshot, position: DOOR };
  h.runtime.durations.collect_block = 100;
  const survey = h.agent["runner"].landSurvey;
  /** What the model was sent at its `call`th work call, from 1. */
  const prompt = (call: number) => h.action.requests[call - 1]?.at(-1)?.content ?? "";
  const judged = () => !survey.busy("farm") && !survey.busy("pen");
  return { ...h, survey, prompt, judged };
}

const STEPS: readonly { readonly name: string; readonly step: Step; readonly again: boolean }[] = [
  { name: "a level_area that ends beside the land makes the next work call judge it again", step: { skill: "level_area", x1: 18, z1: 0, x2: 20, z2: 2, y: 64, radius: 5 }, again: true },
  { name: "a gather keeps the counts: the next work call reads no ground", step: FETCH.step, again: false },
];

for (const row of STEPS) {
  test(`${row.name} (plan 2026-12-21-land-plots-w2 Task 13)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = atHome(clock);
    const first = h.hold();
    h.hold();
    h.action.reply({ step: row.step }, { done: "carry on" });
    ordinary(h);
    try {
      await h.start();
      await reaches(clock, () => h.action.requests.length === 1 && h.runtime.viewReads.surface > 0 && h.judged());
      const before = h.runtime.viewReads.surface;
      first();
      await reaches(clock, () => h.action.requests.length === 2);
      await flush();
      await reaches(clock, h.judged);
      assert.equal(h.runtime.viewReads.surface > before, row.again, `ground reads: ${before} then ${h.runtime.viewReads.surface}`);
    } finally { await h.stop(); }
  });
}

const OFFERS: readonly { readonly name: string; readonly skills: PersonaOverrides["skills"]; readonly farm: boolean; readonly pen: boolean }[] = [
  { name: "a farm and a pen offered", skills: ["get_items", "farm", "pen"], farm: true, pen: true },
  { name: "a farm offered, no pen", skills: ["get_items", "farm"], farm: true, pen: false },
  { name: "a pen offered, no farm", skills: ["get_items", "pen"], farm: false, pen: true },
  { name: "neither offered", skills: ["get_items"], farm: false, pen: false },
];

for (const row of OFFERS) {
  test(`the work call's input carries the room of what it offers: ${row.name} (plan 2026-12-21-land-plots-w2 Task 13)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = atHome(clock, { skills: row.skills });
    // Both kinds judged before the run: what the line leaves out is left out by the offer, not for want of counts.
    const areas = await h.runtime.protectedRegions();
    const land = landNear(ownPlots(areas, "Ayla", DIM), DOOR);
    for (const kind of ["farm", "pen"] as const) await h.survey.judge(kind, h.runtime, land, areas, DOOR, "Ayla");
    h.action.reply({ done: "carry on" });
    ordinary(h);
    try {
      await h.start();
      await reaches(clock, () => h.action.requests.length === 1);
      assert.equal(/- Room: [^\n]*room for a farm: /u.test(h.prompt(1)), row.farm, h.prompt(1));
      assert.equal(/- Room: [^\n]*room for a pen: /u.test(h.prompt(1)), row.pen, h.prompt(1));
      assert.equal(h.prompt(1).includes("- Room: "), row.farm || row.pen);
    } finally { await h.stop(); }
  });
}

const GUARDS: readonly { readonly name: string; readonly night: boolean; readonly home: boolean; readonly room: RegExp | undefined }[] = [
  { name: "a situation's work call: the farm place, no pen", night: true, home: true, room: /^room for a farm: (?!.*room for a pen)/u },
  { name: "no house and no farm of her own: no farm is offered, so no room", night: false, home: false, room: undefined },
];

for (const row of GUARDS) {
  test(`the room follows what the prompt offers: ${row.name} (plan 2026-12-21-land-plots-w2 Task 13)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const inputs: WorkInput[] = [];
    const mind = scriptedMind().mind;
    mind.next = async (input) => { inputs.push(input); return { kind: "done", summary: "carry on" }; };
    const runtime = new FakeRuntime();
    runtime.seedLand({ home: DOOR, owner: "Ayla" });
    const h = setup(clock, { mind }, runtime);
    if (row.home) h.agent["memory"].setHome(HOME);
    h.runtime.snapshot = { ...h.runtime.snapshot, position: DOOR, ...(row.night ? { clock: { timeOfDay: 13_000, phase: "night" as const, minutesUntilChange: 1, sleeping: false } } : {}) };
    const areas = await runtime.protectedRegions();
    const land = landNear(ownPlots(areas, "Ayla", DIM), DOOR);
    for (const kind of ["farm", "pen"] as const) await h.agent["runner"].landSurvey.judge(kind, runtime, land, areas, DOOR, "Ayla");
    if (row.night) h.stack.push(newWork({ text: "the night", requester: null, purpose: null }, null, { info: { kind: "night", cause: "Night", raisedAt: 0 }, order: null, told: true }));
    else ordinary(h);
    try {
      await h.start();
      await reaches(clock, () => inputs.length > 0);
      if (row.room === undefined) assert.equal(inputs[0]!.room, undefined);
      else assert.match(inputs[0]!.room ?? "no room", row.room);
    } finally { await h.stop(); }
  });
}

const KEPT: readonly { readonly name: string; readonly farms: number; readonly x: number; readonly farm: boolean }[] = [
  { name: "four farms kept on this land: no farm place", farms: 4, x: 0, farm: false },
  { name: "three farms kept on this land", farms: 3, x: 0, farm: true },
  { name: "four farms kept on another land", farms: 4, x: 600, farm: true },
];

for (const row of KEPT) {
  test(`no farm place is offered once as many farms are kept as can be: ${row.name} (s11 B1)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const centres = [17, -17, 34, -34].slice(0, row.farms).map((x) => ({ x: row.x + x, y: 63, z: 0 }));
    const runtime = new FakeRuntime();
    // The farms on the home's own land, or with a home of their own far off.
    if (row.x === 0) runtime.seedLand({ home: DOOR, farms: centres, owner: "Ayla" });
    else {
      runtime.seedLand({ home: DOOR, owner: "Ayla" });
      runtime.seedLand({ home: { x: row.x, y: 64, z: 0 }, farms: centres, owner: "Ayla" });
    }
    const h = atHome(clock, {}, runtime);
    // Pushed, not learned: a learned farm saves a note that the start then recalls a second time.
    h.agent["memory"].farms.push(...centres.map((centre) => ({ crop: "wheat_seeds", size: 3, centre, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 }, dimension: DIM })));
    const areas = await h.runtime.protectedRegions();
    await h.survey.judge("farm", h.runtime, landNear(ownPlots(areas, "Ayla", DIM), DOOR), areas, DOOR, "Ayla");
    h.action.reply({ done: "carry on" });
    ordinary(h);
    try {
      await h.start();
      await reaches(clock, () => h.action.requests.length === 1);
      assert.equal(/- Room: [^\n]*room for a farm: /u.test(h.prompt(1)), row.farm, h.prompt(1));
    } finally { await h.stop(); }
  });
}

test("after a move, the farms left on the old land are not counted to the farms kept: a farm place is offered (move-in Task 7)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const old = [-17, -34, -51, -68].map((x) => ({ x, y: 63, z: 0 }));
  const door = { x: 40, y: 64, z: 0 };
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: DOOR, farms: old, owner: "Ayla" });
  runtime.seedLand({ home: door, owner: "Ayla" });
  const h = atHome(clock, {}, runtime);
  h.agent["memory"].setHome({ ...HOME, door, house: { ...HOME.house, door }, min: { x: 38, y: 63, z: 0 }, max: { x: 42, y: 68, z: 4 }, moved: true });
  h.agent["memory"].farms.push(...old.map((centre) => ({ crop: "wheat_seeds", size: 3, centre, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 }, dimension: DIM })));
  // Nearer the old home than the new door, within the new land's reach: the old farms are still on their soil.
  h.runtime.snapshot = { ...h.runtime.snapshot, position: { x: 4, y: 64, z: 0 } };
  const areas = await h.runtime.protectedRegions();
  const newLand = ownPlots(areas, "Ayla", DIM).filter((plot) => plot.centre.x === door.x);
  await h.survey.judge("farm", h.runtime, newLand, areas, { x: 4, y: 64, z: 0 }, "Ayla");
  h.action.reply({ done: "carry on" });
  ordinary(h);
  try {
    await h.start();
    await reaches(clock, () => h.action.requests.length === 1);
    assert.match(h.prompt(1), /- Room: [^\n]*room for a farm: /u);
  } finally { await h.stop(); }
});

test("a work call made while the survey's reads are held still answers, and its step runs (plan 2026-12-21-land-plots-w2 Task 13)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = atHome(clock);
  h.runtime.surfaceIn = () => new Promise<never>(() => {});
  h.action.reply(FETCH, { done: "carry on" });
  const work = ordinary(h);
  try {
    await h.start();
    await reaches(clock, () => work.steps.length > 0);
    assert.equal(h.survey.busy("farm"), true, "the judge is still under way");
    assert.equal(h.prompt(1).includes("- Room: "), false);
  } finally { await h.stop(); }
});

test("after a judge whose ground never loads passes its time limit, the next work call starts another and the room line appears once the ground loads (plan 2026-12-21-land-plots-w2 Task 13)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = atHome(clock);
  const surfaceIn = h.runtime.surfaceIn.bind(h.runtime);
  let loaded = false;
  h.runtime.surfaceIn = (min, max) => (loaded ? surfaceIn(min, max) : new Promise<never>(() => {}));
  const first = h.hold();
  const second = h.hold();
  // A second count: the same step twice in a row is sent back, which would be no new work call.
  h.action.reply(FETCH, { step: { skill: "get_items" as const, items: [{ item: "oak_log", count: 3 }] } }, { done: "carry on" });
  ordinary(h);
  try {
    await h.start();
    await reaches(clock, () => h.action.requests.length === 1);
    assert.equal(h.survey.busy("farm"), true);
    loaded = true;
    await clock.advance(LAND_JUDGE_MAX_MS, LAND_JUDGE_MAX_MS);
    first();
    await reaches(clock, () => h.action.requests.length === 2);
    assert.equal(h.prompt(2).includes("- Room: "), false, "the new judge has not answered when this call is made");
    await flush();
    await reaches(clock, h.judged);
    second();
    await reaches(clock, () => h.action.requests.length === 3);
    assert.match(h.prompt(3), /- Room: room for a farm: /u);
  } finally { await h.stop(); }
});

test("a situation's work call builds its question after the call's own reads: a home moved while they were under way is the one asked about (plan 2026-12-21-land-plots-w2 Task 13)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const inputs: WorkInput[] = [];
  const mind = scriptedMind().mind;
  mind.next = async (input) => { inputs.push(input); return { kind: "done", summary: "carry on" }; };
  const runtime = new FakeRuntime();
  const blockKinds = runtime.blockKinds.bind(runtime);
  let reading = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  runtime.blockKinds = async (names) => {
    reading = true;
    await held;
    return blockKinds(names);
  };
  const h = setup(clock, { mind }, runtime);
  h.agent["memory"].setHome(HOME);
  // At night, at home, carrying a block the pen bill asks the kind of: the work call's last read.
  h.runtime.snapshot = { ...h.runtime.snapshot, position: DOOR, inventory: [{ name: "oak_fence", count: 4 }], clock: { timeOfDay: 13_000, phase: "night", minutesUntilChange: 1, sleeping: false } };
  h.stack.push(newWork({ text: "the night", requester: null, purpose: null }, null, { info: { kind: "night", cause: "Night", raisedAt: 0 }, order: null, told: true }));
  try {
    await h.start();
    await reaches(clock, () => reading);
    const door = { x: 9, y: 64, z: 0 };
    h.agent["memory"].setHome({ ...HOME, door, house: { ...HOME.house, door } });
    release();
    await reaches(clock, () => inputs.length > 0);
    assert.match(inputs[0]!.situation?.view.facts.join("; ") ?? "", /door at 9 64 0/u);
  } finally { release(); await h.stop(); }
});
