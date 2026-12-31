// The hungry question in the decision host (plan 2026-12-16-l6-food-first Task 4, spec D5): its menu, when it is asked, what a chosen step does to the work.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { SKILL_NAMES } from "../actions.ts";
import { ModelUnavailable } from "../chat-model.ts";
import type { FoodSource } from "../gathering/food-source.ts";
import type { KnownPlace } from "../mind.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { shippedFoods, stackOf } from "../testing-foods.ts";
import { CARRY, FETCH, ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import { HUNGRY_READ_MS, hungerCause } from "./hunger-watch.ts";
import { situationView } from "./situation-options.ts";
import type { SituationInfo } from "./situations.ts";
import { newWork, type Work } from "./work.ts";

const base = new FakeRuntime().snapshot;
const info: SituationInfo = { kind: "hungry", cause: hungerCause({ food: 4 }), raisedAt: 0, food: 4 };
const HOME: KnownPlace = { name: "Home", detail: "", own: true, house: { size: "small", style: "medieval", door: { x: 30, y: 64, z: 0 }, facing: "north", materials: {} } };
const CHEST_FORM = '{"skill":"get_items","items":[{"item":"bread","count":5}]}';
const EXPLORE_FORM = '{"skill":"explore","toward":"<compass words>"}';
const FOOD_FORM = '{"skill":"get_items","items":[{"item":"food","count":5}]}';
const ROWS = [[40, 64, 0, "chest", "bread", 12]];

const stored = (held: number, distance = 40): FoodSource => ({ kind: "stored", item: "bread", held, mob: null, at: { x: distance, y: 64, z: 0 }, distance });
const pigs = (distance = 19): FoodSource => ({ kind: "animal", item: "cooked_porkchop", held: null, mob: "pig", at: { x: distance, y: 64, z: 0 }, distance });

function menu(foods: readonly FoodSource[] | undefined, extra: { snapshot?: Partial<BotSnapshot>; skills?: readonly (typeof SKILL_NAMES)[number][]; night?: boolean; timeOfDay?: number } = {}) {
  const snapshot: BotSnapshot = { ...base, food: 4, mobs: [{ name: "pig", kind: "animal", hostile: false, count: 9, distance: 19, position: { x: 19, y: 64, z: 0 } }], ...extra.snapshot };
  return situationView({ info, snapshot, places: [HOME], objective: null, ordinary: null, pushed: false, skills: extra.skills ?? SKILL_NAMES, boldness: "steady", deaths: { total: 0, atNight: 0 }, night: extra.night ?? false, timeOfDay: extra.timeOfDay ?? 6_000, ...(foods === undefined ? {} : { foods }) });
}

test("the hungry menu: carry on, the chest, the nearest food animal, new land, home; nothing else", () => {
  const view = menu([pigs(), stored(12)]);
  assert.deepEqual(view.options.map(({ label }) => label), [
    "go back to your own goals",
    "take 5 bread from a chest 40 blocks away (it holds 12)",
    "hunt the nearest food animal: 9 pig 19 blocks away (cooked_porkchop)",
    "look for food in new land",
    "go home",
  ]);
  assert.deepEqual(view.options.map(({ form }) => form).slice(1, 4), [CHEST_FORM, '{"skill":"get_items","items":[{"item":"cooked_porkchop","count":5}]}', EXPLORE_FORM]);
  assert.ok(view.weigh.some((entry) => entry.includes("no food carried")), "the Weigh line says no food is carried");
});

test("the hungry menu's food animal says how many of its group are in water, after its item (pf1)", () => {
  const wet = menu([pigs()], { snapshot: { mobs: [{ name: "pig", kind: "animal", hostile: false, count: 9, distance: 19, position: { x: 19, y: 64, z: 0 }, inWater: 9 }] } });
  assert.equal(wet.options[1]!.label, "hunt the nearest food animal: 9 pig 19 blocks away (cooked_porkchop; 9 in water)");
  assert.equal(wet.options[1]!.form, '{"skill":"get_items","items":[{"item":"cooked_porkchop","count":5}]}', "the step is unchanged");
});

const herd = (name: string, count: number, penned: number) => ({ name, kind: "animal" as const, hostile: false, count, distance: 5, position: { x: 5, y: 64, z: 0 }, inWater: 4, protected: penned, ...(penned < count ? { free: { distance: 19, position: { x: 19, y: 64, z: 0 } } } : {}) });

test("the hungry menu's food animal counts only the animals outside protected areas, with no water count that covers the penned ones", () => {
  const view = menu([pigs()], { snapshot: { mobs: [herd("pig", 9, 6)] } });
  assert.equal(view.options[1]!.label, "hunt the nearest food animal: 3 pig 19 blocks away (cooked_porkchop)");
});

test("an animal with every loaded one protected is not offered: the next food source is, else none", () => {
  const cows: FoodSource = { kind: "animal", item: "cooked_beef", held: null, mob: "cow", at: { x: 30, y: 64, z: 0 }, distance: 30 };
  const cow = { name: "cow", kind: "animal" as const, hostile: false, count: 2, distance: 30, position: { x: 30, y: 64, z: 0 } };
  const next = menu([pigs(), cows], { snapshot: { mobs: [herd("pig", 9, 9), cow] } });
  assert.equal(next.options[1]!.label, "hunt the nearest food animal: 2 cow 30 blocks away (cooked_beef)");
  const none = menu([pigs()], { snapshot: { mobs: [herd("pig", 9, 9)] } });
  assert.deepEqual(none.options.map(({ form }) => form).slice(1), [EXPLORE_FORM, '{"skill":"go_to","x":30,"y":64,"z":0}']);
});

test("a chest that holds less than 5 is asked for what it holds; a sighting names the kept place; no source leaves carry on, new land and home", () => {
  const few = menu([stored(3)]);
  assert.equal(few.options[1]!.label, "take 3 bread from a chest 40 blocks away (it holds 3)");
  assert.equal(few.options[1]!.form, '{"skill":"get_items","items":[{"item":"bread","count":3}]}');
  const kept = menu([{ kind: "sighting", item: "cooked_beef", held: null, mob: "cow", at: { x: 120.4, y: 70, z: -8.5 }, distance: 121 }], { snapshot: { mobs: [] } });
  assert.equal(kept.options[1]!.label, "hunt the nearest food animal: cow seen lately 121 blocks away at x=120 y=70 z=-9 (cooked_beef)");
  assert.equal(kept.options[1]!.form, FOOD_FORM, "a kept place is asked as food: the only form that walks to it");
  assert.deepEqual(menu([]).options.map(({ form }) => form).slice(1), [EXPLORE_FORM, '{"skill":"go_to","x":30,"y":64,"z":0}']);
  assert.deepEqual(menu(undefined).options.map(({ form }) => form).slice(1), [EXPLORE_FORM, '{"skill":"go_to","x":30,"y":64,"z":0}']);
  const without = menu([pigs(), stored(12)], { skills: SKILL_NAMES.filter((skill) => skill !== "get_items" && skill !== "explore") });
  assert.deepEqual(without.options.map(({ label }) => label), ["go back to your own goals", "go home"], "a persona with neither skill is offered neither option");
});

test("at night with a carried bed and a fight stance the hungry menu has no sleep, no shelter, no eat and no stance option", () => {
  const view = menu([pigs()], { night: true, timeOfDay: 14_000, snapshot: { inventory: [{ name: "white_bed", count: 1, durability: null, families: ["bed"] }] } });
  const forms = view.options.map(({ form }) => form);
  for (const skill of ["sleep", "dig_shelter", "eat", "combat_stance"]) assert.equal(forms.some((form) => form.includes(`"${skill}"`)), false, skill);
  assert.deepEqual(view.hidden, []);
  assert.equal(view.facts.some((fact) => fact.startsWith("beds work in")), false);
});

/** The decision host over the real Agent, the shipped foods and these chest rows; `see` is one status sample reaching the watch and the host. */
function hungryHost(clock: ReturnType<typeof createFakeClock>, options: Parameters<typeof setup>[1] = {}, rows: unknown[][] = [...ROWS]) {
  const h = setup(clock, options);
  h.runtime.food = shippedFoods();
  h.runtime.queryBotData = async () => rows as never;
  const decisions = h.agent["situations"];
  const see = async (change: Partial<BotSnapshot>) => {
    h.runtime.snapshot = { ...h.runtime.snapshot, ...change };
    decisions.observe(h.runtime.snapshot);
    await decisions.watch.observe(h.runtime.snapshot);
    await flush();
  };
  const raised = () => h.situations().filter((event) => event.event === "raised" && event.situation === "hungry");
  const finished = () => clock.settle(decisions.settled(), 30_000);
  return { h, decisions, see, raised, finished, rows };
}

const GETS_BREAD = { step: { skill: "get_items" as const, items: [{ item: "bread", count: 5 }] } };

test("hungry during a running step: raised with its cause, carry on keeps the step, and the same hunger is not asked twice", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, see, raised, finished } = hungryHost(clock);
  const work = ordinary(h);
  const controller = new AbortController();
  work.running = { step: FETCH.step, controller };
  h.action.reply(CARRY);
  try {
    await see({ food: 20 });
    await see({ food: 4 });
    await finished();
    assert.equal(raised().length, 1);
    assert.equal(raised()[0]!.text, "You are hungry (4/20) and carry no food");
    const requested = h.situations().find((event) => event.event === "requested" && event.situation === "hungry")!;
    assert.deepEqual([CHEST_FORM, EXPLORE_FORM].map((form) => requested.offeredForms?.includes(form)), [true, true]);
    assert.equal(h.situations().find((event) => event.event === "decided" && event.situation === "hungry")?.answer, "carried on");
    assert.equal(controller.signal.aborted, false, "carry on keeps the step running");
    await see({ food: 4 });
    await finished();
    assert.equal(raised().length, 1, "carry on is not asked again at the same hunger");
  } finally { h.agent["situations"].stopFor(null); await h.stop(); }
});

test("the chest form stops the running step at a safe point, and the situation's step waits on the stack", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, see, finished } = hungryHost(clock);
  const work = ordinary(h);
  const controller = new AbortController();
  work.running = { step: FETCH.step, controller };
  h.action.reply(GETS_BREAD);
  try {
    await see({ food: 20 });
    await see({ food: 3 });
    await finished();
    const decided = h.situations().find((event) => event.event === "decided" && event.situation === "hungry")!;
    assert.equal(decided.choiceForm, CHEST_FORM);
    await reaches(clock, () => controller.signal.aborted);
    assert.equal(h.stack.at(-1)?.situation?.info.kind, "hungry");
    assert.equal(h.stack.at(-1)?.planned?.step.skill, "get_items");
    assert.ok(h.stack.includes(work), "the set-aside work stays under the situation");
  } finally { h.agent["situations"].stopFor(null); await h.stop(); }
});

test("the agent loop: the chest form stops the running step, the situation's step runs, and then the set-aside work goes on", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, raised } = hungryHost(clock);
  const work = ordinary(h);
  h.hold()();
  const answer = h.hold();
  h.action.reply(FETCH, GETS_BREAD, FETCH);
  try {
    await h.start();
    await reaches(clock, () => work.running !== null);
    const first = work.running!.controller;
    await h.sample({ food: 4 });
    assert.equal(raised().length, 1);
    h.runtime.durations.collect_block = 1;
    answer();
    await reaches(clock, () => first.signal.aborted);
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "use_container"));
    await reaches(clock, () => h.situations().some((event) => event.event === "ended" && event.situation === "hungry"));
    await reaches(clock, () => h.runtime.submitted.filter((call) => call.tool === "collect_block").length >= 3);
    assert.ok(h.stack.includes(work), "the set-aside work is still on the stack");
    assert.equal(work.steps[0]?.outcome, "interrupted");
  } finally { await h.stop(); }
});

const DAY = { phase: "day", timeOfDay: 6_000, minutesUntilChange: null, sleeping: false } as const;
const NIGHT_ASLEEP = { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1, sleeping: true } as const;
const BED_TAKE_BACK = { phase: "day", timeOfDay: 23_600, minutesUntilChange: 1, sleeping: false, takingBackBed: true } as const;

/** The step running when the bot is hungry, what the snapshot says meanwhile, and whether the question waits for the step to be over. */
const RUNNING_WHEN_HUNGRY: readonly (readonly [string, NonNullable<Work["running"]>["step"], Partial<NonNullable<Work["running"]>>, Partial<BotSnapshot>, boolean])[] = [
  ["get_items cooked_beef", { skill: "get_items", items: [{ item: "cooked_beef", count: 3 }] }, {}, {}, true],
  ["get_items food", { skill: "get_items", items: [{ item: "oak_log", count: 2 }, { item: "food", count: 3 }] }, {}, {}, true],
  ["hunt for porkchop", { skill: "hunt", mob: "pig", drop: "porkchop", count: 2 }, {}, {}, true],
  ["eat", { skill: "eat", food: "bread" }, {}, {}, true],
  ["farm", { skill: "farm", size: 9 }, {}, {}, true],
  ["a sleep: the walk to the bed", { skill: "sleep" }, {}, {}, true],
  ["a sleep: the bed shelter", { skill: "sleep" }, { shelterPhase: true }, {}, true],
  ["a sleep: asleep", { skill: "sleep" }, { shelterPhase: true }, { clock: NIGHT_ASLEEP }, true],
  ["a sleep: taking the bed back", { skill: "sleep" }, {}, { clock: BED_TAKE_BACK }, true],
  ["a dug shelter", { skill: "dig_shelter" }, {}, {}, true],
  ["a step that gathers something else", FETCH.step, {}, {}, false],
];

for (const [name, step, running, change, waits] of RUNNING_WHEN_HUNGRY) test(`${name} running: the hungry question ${waits ? "is not raised; it is raised once the step is over" : "is raised at once"}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, see, raised, finished } = hungryHost(clock);
  const work = ordinary(h);
  work.running = { step, controller: new AbortController(), ...running };
  h.action.reply(CARRY);
  try {
    await see({ food: 20 });
    await see({ food: 4, ...change });
    assert.equal(raised().length, waits ? 0 : 1);
    work.running = null;
    await see({ food: 4, clock: DAY });
    await finished();
    assert.equal(raised().length, 1);
  } finally { h.agent["situations"].stopFor(null); await h.stop(); }
});

/** A low-health situation on a work: its decision is made, and its step `planned` or `running` as the test sets them. */
function lowHealthWork(work: Work, running: boolean, planned: boolean): void {
  work.situation = { info: { kind: "low_health", cause: "health is low", raisedAt: 0, health: 6 }, order: null, told: true };
  const WALK = { skill: "go_to" as const, x: 100, y: 64, z: 0 };
  work.planned = planned ? { kind: "step", thought: "", step: WALK } : null;
  work.running = running ? { step: WALK, controller: new AbortController() } : null;
}

test("a low-health question queued or being asked holds the hungry question back", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, decisions, see, raised } = hungryHost(clock);
  ordinary(h);
  decisions.underCover = async () => false;
  h.hold();
  try {
    await see({ food: 20 });
    await see({ health: 6 });
    await flush();
    assert.ok(h.situations().some((event) => event.situation === "low_health" && event.event === "requested"), "the low-health question is being asked");
    await see({ food: 4 });
    await flush();
    assert.equal(raised().length, 0, "the hungry question waits for the low-health answer");
  } finally { decisions.stopFor(null); await h.stop(); }
});

test("an answered low-health question whose step is running does not hold the hungry question back", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, see, raised, finished } = hungryHost(clock);
  const work = ordinary(h);
  lowHealthWork(work, true, false);
  try {
    await see({ food: 20, health: 6 });
    await see({ food: 6, health: 6 });
    await finished();
    assert.equal(work.situation?.info.kind, "low_health", "the answered low-health work is still open");
    assert.equal(raised().length, 1,"the hungry question is raised while the answered step runs");
  } finally { h.agent["situations"].stopFor(null); await h.stop(); }
});

test("an answered low-health question whose decided step has not started holds the hungry question back", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, see, raised, finished } = hungryHost(clock);
  const work = ordinary(h);
  lowHealthWork(work, false, true);
  try {
    // The health is low from the first sample: a health at 20 would end the seeded low-health work and prove nothing.
    await see({ food: 6, health: 6 });
    await finished();
    assert.equal(work.situation?.info.kind, "low_health", "the answered low-health work is still open");
    assert.ok(work.planned !== null && work.running === null, "its decided step has not started");
    assert.equal(raised().length, 0, "the hungry question waits while the decided step has not started");
  } finally { h.agent["situations"].stopFor(null); await h.stop(); }
});

const RUNNING_UNDER_LOW_HEALTH:[string, NonNullable<Work["running"]>["step"]][] = [
  ["get_items food", { skill: "get_items", items: [{ item: "oak_log", count: 2 }, { item: "food", count: 3 }] }],
  ["a dug shelter", { skill: "dig_shelter" }],
];
for (const [name, step] of RUNNING_UNDER_LOW_HEALTH) test(`${name} running under an answered low-health work: the hungry question is not raised`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, see, raised } = hungryHost(clock);
  const work = ordinary(h);
  lowHealthWork(work, true, false);
  work.running = { step, controller: new AbortController() };
  try {
    await see({ food: 20, health: 6 });
    await see({ food: 4, health: 6 });
    assert.equal(work.situation?.info.kind, "low_health", "the answered low-health work is still open");
    assert.equal(raised().length, 0, "the step's own food or shelter waits, not the low-health work");
  } finally { h.agent["situations"].stopFor(null); await h.stop(); }
});

const LOW_WALK = { step: { skill: "go_to" as const, x: 100, y: 64, z: 0 } };

test("a hungry answer over a running low-health step stops that step; when health is back the low-health work ends and the next action runs", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, raised } = hungryHost(clock);
  const work = ordinary(h);
  h.action.reply(FETCH, LOW_WALK, GETS_BREAD);
  try {
    await h.start();
    await reaches(clock, () => work.running !== null);
    await h.sample({ health: 6 });
    await reaches(clock, () => h.stack.at(-1)?.situation?.info.kind === "low_health" && h.stack.at(-1)?.running != null);
    const low = h.stack.at(-1)!;
    const lowController = low.running!.controller;
    await h.sample({ food: 4 });
    await reaches(clock, () => h.stack.at(-1)?.situation?.info.kind === "hungry");
    assert.equal(raised().length, 1, "the hungry question is raised over the running low-health step");
    await reaches(clock, () => lowController.signal.aborted);
    assert.ok(h.stack.includes(low), "the set-aside low-health work stays under the hungry one");
    await h.sample({ health: 20 });
    await reaches(clock, () => !h.stack.includes(low));
    assert.ok(h.situations().some((event) => event.event === "ended" && event.situation === "low_health" && event.detail === "health back to 20"));
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "use_container"));
  } finally { await h.stop(); }
});

test("a hungry question raised between two steps of a low-health work: the late answer of its next call starts no step, and both works end", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, decisions, raised } = hungryHost(clock);
  const work = ordinary(h);
  const LATE = { step: { skill: "go_to" as const, x: 200, y: 64, z: 0 } };
  // Calls 1 and 2 (the work's first call, the low-health question) pass at once; call 3, the low-health work's next call after its walk, waits.
  h.hold()();
  h.hold()();
  const late = h.hold();
  h.action.reply(FETCH, LOW_WALK, GETS_BREAD, LATE, CARRY);
  try {
    await h.start();
    await reaches(clock, () => work.running !== null);
    h.runtime.durations.navigate = 1;
    await h.sample({ health: 6 });
    await reaches(clock, () => h.action.requests.length === 3);
    const low = h.stack.at(-1)!;
    assert.equal(low.situation?.info.kind, "low_health");
    assert.equal(low.running, null, "the low-health walk has ended");
    assert.equal(low.planned, null, "and its next call is in flight");
    const steps = low.steps.length;
    // The fixture stalls collect_block for 100 000 reads; the hungry step's own collect_block must end, so it is set before that step starts.
    h.runtime.durations.collect_block = 1;
    await h.sample({ food: 4 });
    assert.equal(raised().length, 1, "the hungry question is raised between the two steps");
    await reaches(clock, () => h.action.requests.length === 4 && h.stack.at(-1)?.situation?.info.kind === "hungry");
    const hungry = h.stack.at(-1)!;
    late();
    await clock.settle(decisions.settled(), 20_000);
    await flush();
    assert.equal(low.steps.length, steps, "the late answer starts no step");
    assert.equal(low.running, null);
    assert.equal(low.planned, null, "and plans none: the set-aside work keeps no step from the late answer");
    assert.equal(h.stack.at(-1), hungry, "the hungry work is still on top");
    await h.sample({ health: 20, food: 20 });
    await reaches(clock, () => !h.stack.some((work) => work.situation !== null));
    assert.ok(h.situations().some((event) => event.event === "ended" && event.situation === "low_health"));
    assert.ok(h.situations().some((event) => event.event === "ended" && event.situation === "hungry"));
  } finally { await h.stop(); }
});

test("low health and hunger in one snapshot: low health is asked first, the hungry question after it was answered", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, see, raised, finished } = hungryHost(clock);
  ordinary(h);
  h.action.reply(CARRY, CARRY);
  try {
    await see({ food: 20, health: 20 });
    await see({ food: 4, health: 6 });
    assert.deepEqual(h.situations().filter((event) => event.event === "raised").map((event) => event.situation), ["low_health"]);
    await finished();
    await see({ food: 4, health: 6 });
    await finished();
    assert.deepEqual(h.situations().filter((event) => event.event === "raised").map((event) => event.situation), ["low_health", "hungry"]);
    assert.equal(raised().length, 1);
  } finally { h.agent["situations"].stopFor(null); await h.stop(); }
});

test("a night due in the same snapshot as the hunger is asked first", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, decisions, see, finished } = hungryHost(clock);
  ordinary(h);
  decisions.underCover = async () => false;
  h.action.reply(CARRY, CARRY);
  try {
    await see({ food: 20 });
    await see({ food: 4, clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1, sleeping: false } });
    await finished();
    await see({ food: 4 });
    await finished();
    const kinds = h.situations().filter((event) => event.event === "raised" || event.event === "skipped").map((event) => event.situation);
    assert.deepEqual(kinds.filter((kind) => kind === "night" || kind === "hungry"), ["night", "hungry"]);
  } finally { decisions.stopFor(null); await h.stop(); }
});

test("a food read that never answers goes out without sources after the bound, and holds up nothing sooner", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, decisions, see, finished } = hungryHost(clock);
  h.runtime.queryBotData = () => new Promise<never>(() => {});
  ordinary(h);
  h.action.reply(CARRY);
  try {
    await see({ food: 20 });
    await see({ food: 4 });
    await flush();
    assert.equal(h.situations().some((event) => event.event === "requested" && event.situation === "hungry"), false, "the read is still open");
    await clock.advance(HUNGRY_READ_MS + 1_000);
    await finished();
    const requested = h.situations().find((event) => event.event === "requested" && event.situation === "hungry")!;
    assert.equal(requested.offeredForms?.includes(CHEST_FORM), false);
    assert.equal(requested.offeredForms?.includes(EXPLORE_FORM), true);
  } finally {
    decisions.stopFor(null);
    await h.stop();
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

for (const second of ["low_health", "night"] as const) test(`a food read that never answers gives way at once to a ${second} question: the hungry question is asked without sources, before the bound`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, decisions, see, finished } = hungryHost(clock);
  h.runtime.queryBotData = () => new Promise<never>(() => {});
  ordinary(h);
  decisions.underCover = async () => false;
  h.action.reply(CARRY, CARRY);
  try {
    await see({ food: 20 });
    await see({ food: 4 });
    await flush();
    await see(second === "low_health" ? { health: 6 } : { clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1, sleeping: false } });
    await flush();
    const mine = h.situations().filter((event) => event.situation === second);
    assert.ok(mine.some((event) => event.event === "raised" || event.event === "skipped"), `${second} is raised while the read is open`);
    const hungry = h.situations().find((event) => event.event === "requested" && event.situation === "hungry");
    assert.ok(hungry !== undefined, "the hungry question goes out when the read gives way, without a chest");
    assert.equal(hungry.offeredForms?.includes(CHEST_FORM), false);
    // The hurt bot has no food at food 4: its question reads the sources too, for the same bound.
    await clock.advance(HUNGRY_READ_MS + 1_000);
    await flush();
    if (second === "low_health") assert.ok(h.situations().some((event) => event.event === "requested" && event.situation === "low_health"), "the hurt bot's question is asked once its own read's bound is over");
    await finished();
  } finally {
    decisions.stopFor(null);
    await h.stop();
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

test("a hurt bot at food 14 whose food read never answers is asked after the bound, without the chest, with the explore option", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, decisions, see, finished } = hungryHost(clock);
  h.runtime.queryBotData = () => new Promise<never>(() => {});
  ordinary(h);
  decisions.underCover = async () => false;
  h.action.reply(CARRY);
  try {
    await see({ food: 14, health: 6 });
    await flush();
    assert.equal(h.situations().some((event) => event.event === "requested" && event.situation === "low_health"), false, "the read is still open");
    await clock.advance(HUNGRY_READ_MS + 1_000);
    await finished();
    const requested = h.situations().find((event) => event.event === "requested" && event.situation === "low_health");
    assert.ok(requested !== undefined, "the low-health question is asked once the read gives way");
    assert.equal(requested.offeredForms?.includes(CHEST_FORM), false);
    assert.equal(requested.offeredForms?.includes(EXPLORE_FORM), true);
  } finally {
    decisions.stopFor(null);
    await h.stop();
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

test("a hurt bot at food 14 with food sources: the chosen get_items step runs and the low-health question ends", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, see } = hungryHost(clock);
  const work = ordinary(h);
  h.hold()();
  h.action.reply(FETCH, GETS_BREAD, FETCH);
  try {
    await h.start();
    await reaches(clock, () => work.running !== null);
    await see({ food: 14, health: 20 });
    await see({ health: 6 });
    await reaches(clock, () => h.situations().some((event) => event.event === "requested" && event.situation === "low_health"));
    h.runtime.durations.collect_block = 1;
    await reaches(clock, () => h.runtime.submitted.filter((call) => call.tool === "collect_block").length >= 1);
    await reaches(clock, () => h.situations().some((event) => event.event === "ended" && event.situation === "low_health"));
  } finally { await h.stop(); }
});

test("a hurt bot at food 14 whose food read rejects is asked without the chest, with the explore option", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, decisions, see, finished } = hungryHost(clock);
  h.runtime.queryBotData = () => Promise.reject(new Error("no food read"));
  ordinary(h);
  decisions.underCover = async () => false;
  h.action.reply(CARRY);
  try {
    await see({ food: 14, health: 6 });
    await flush();
    await finished();
    const requested = h.situations().find((event) => event.event === "requested" && event.situation === "low_health");
    assert.ok(requested !== undefined, "the low-health question is asked at once when the read fails");
    assert.equal(requested.offeredForms?.includes(CHEST_FORM), false);
    assert.equal(requested.offeredForms?.includes(EXPLORE_FORM), true);
  } finally {
    decisions.stopFor(null);
    await h.stop();
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

test("a hurt bot's open food read gives way at once to a night decision behind it: its question is asked without the chest, before the bound", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, decisions, see } = hungryHost(clock);
  h.runtime.queryBotData = () => new Promise<never>(() => {});
  ordinary(h);
  decisions.underCover = async () => false;
  h.action.reply(CARRY, CARRY);
  try {
    await see({ food: 14, health: 6 });
    await flush();
    const asked = () => h.situations().find((event) => event.event === "requested" && event.situation === "low_health");
    assert.equal(asked(), undefined, "the read is still open");
    await see({ clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1, sleeping: false } });
    await flush();
    assert.equal(asked()?.offeredForms?.includes(CHEST_FORM), false, "asked with no clock moved, without a chest");
  } finally {
    decisions.stopFor(null);
    await h.stop();
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

test("the hungry work's later menu names what is there now, not what the question read", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const rows: unknown[][] = [...ROWS];
  const { h, decisions, see, finished } = hungryHost(clock, {}, rows);
  ordinary(h);
  h.action.reply(GETS_BREAD);
  try {
    await see({ food: 20 });
    await see({ food: 4 });
    await finished();
    const work = h.stack.at(-1)!;
    assert.equal((await decisions.laterInput(work, h.runtime.snapshot))?.view.options.some(({ form }) => form === CHEST_FORM), true, "the chest is there");
    rows.length = 0;
    assert.equal((await decisions.laterInput(work, h.runtime.snapshot))?.view.options.some(({ form }) => form === CHEST_FORM), false, "emptied: gone from the later menu");
  } finally { decisions.stopFor(null); await h.stop(); }
});

test("a hungry question stopped before its answer, or whose work changed, is asked again at the next observation", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const tiers = (await import("../testing.ts")).scriptedMind();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  tiers.mind.next = async (_input, signal) => {
    await Promise.race([held, new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))]);
    return { kind: "step", step: GETS_BREAD.step, thought: "" };
  };
  const { h, decisions, see, raised } = hungryHost(clock, { mind: tiers.mind });
  ordinary(h);
  try {
    await see({ food: 20 });
    await see({ food: 4 });
    assert.equal(raised().length, 1);
    decisions.stopFor("owner");
    await see({ food: 4 });
    assert.equal(raised().length, 2, "stopped: asked again");
    h.stack.splice(0, h.stack.length, newWork({ text: "another goal", requester: null, purpose: null }));
    release();
    await clock.settle(decisions.settled(), 20_000);
    assert.ok(h.situations().some((event) => event.event === "ended" && event.situation === "hungry" && event.detail === "the work changed"));
    await see({ food: 4 });
    assert.equal(raised().length, 3, "the work changed under it: asked again");
  } finally { decisions.stopFor(null); await h.stop(); }
});

test("a chest emptied before the second request: its option is gone from that request", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const tiers = (await import("../testing.ts")).scriptedMind();
  let calls = 0;
  const rows: unknown[][] = [...ROWS];
  tiers.mind.next = async (input) => {
    if (input.situation?.info.kind === "hungry" && ++calls === 1) throw new ModelUnavailable("away");
    return { kind: "done", summary: "carry on" };
  };
  const { h, see, finished } = hungryHost(clock, { mind: tiers.mind }, rows);
  ordinary(h);
  try {
    await see({ food: 20 });
    await see({ food: 4 });
    await reaches(clock, () => calls === 1);
    rows.length = 0;
    await finished();
    const requests = h.situations().filter((event) => event.event === "requested" && event.situation === "hungry");
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map((event) => event.offeredForms?.includes(CHEST_FORM)), [true, false]);
  } finally { h.agent["situations"].stopFor(null); await h.stop(); }
});

test("food picked up before the answer: the question is dropped and the late answer starts nothing", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const tiers = (await import("../testing.ts")).scriptedMind();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  tiers.mind.next = async () => { await held; return { kind: "step", step: GETS_BREAD.step, thought: "" }; };
  const { h, see, raised, finished } = hungryHost(clock, { mind: tiers.mind });
  const work = ordinary(h);
  try {
    await see({ food: 20 });
    await see({ food: 4 });
    assert.equal(raised().length, 1);
    await see({ food: 4, inventory: [stackOf("bread", 2)] });
    assert.ok(h.situations().some((event) => event.event === "ended" && event.situation === "hungry" && event.detail === "food carried again"));
    release();
    await finished();
    await flush();
    assert.deepEqual(h.stack, [work], "nothing was pushed by the late answer");
    assert.equal(h.situations().some((event) => event.event === "decided" && event.situation === "hungry"), false);
  } finally { h.agent["situations"].stopFor(null); await h.stop(); }
});

test("food picked up while the chosen get_items runs: it runs on, and the situation leaves once the step has returned", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, see, finished } = hungryHost(clock);
  ordinary(h);
  h.action.reply(GETS_BREAD);
  try {
    await see({ food: 20 });
    await see({ food: 4 });
    await finished();
    const situation = h.stack.at(-1)!;
    assert.equal(situation.situation?.info.kind, "hungry");
    const controller = new AbortController();
    situation.planned = null;
    situation.running = { step: GETS_BREAD.step, controller };
    await see({ food: 4, inventory: [stackOf("bread", 5)] });
    await flush();
    assert.equal(controller.signal.aborted, false, "the step that gets the food is not cut by the food");
    assert.ok(h.stack.includes(situation));
    situation.running = null;
    await see({ food: 4, inventory: [stackOf("bread", 5)] });
    await flush();
    assert.equal(h.stack.includes(situation), false);
    assert.ok(h.situations().some((event) => event.event === "ended" && event.situation === "hungry" && event.detail === "food carried again"));
  } finally { h.agent["situations"].stopFor(null); await h.stop(); }
});

test("a death while the question is queued drops it; a death while the chosen step runs stops that step", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const tiers = (await import("../testing.ts")).scriptedMind();
  tiers.mind.next = async (_input, signal) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
  const queued = hungryHost(clock, { mind: tiers.mind });
  ordinary(queued.h);
  try {
    await queued.see({ food: 20 });
    await queued.see({ food: 4 });
    assert.equal(queued.raised().length, 1);
    await queued.see({ health: 0 });
    assert.ok(queued.h.situations().some((event) => event.event === "ended" && event.situation === "hungry" && event.detail === "died"));
  } finally { queued.decisions.stopFor(null); await queued.h.stop(); }
  const running = hungryHost(clock);
  ordinary(running.h);
  running.h.action.reply(GETS_BREAD);
  try {
    await running.see({ food: 20 });
    await running.see({ food: 4 });
    await running.finished();
    const situation = running.h.stack.at(-1)!;
    const controller = new AbortController();
    situation.planned = null;
    situation.running = { step: GETS_BREAD.step, controller };
    await running.see({ health: 0 });
    await reaches(clock, () => controller.signal.aborted);
  } finally { running.decisions.stopFor(null); await running.h.stop(); }
});

const UNSAFE: readonly (readonly [string, Partial<BotSnapshot>])[] = [
  ["in a boat", { vehicle: { name: "oak_boat" } }],
  ["while swimming", { footing: { onGround: true, inWater: true, inLava: false } }],
];

for (const [where, change] of UNSAFE) test(`a chosen step ${where} waits for land, then stops the running one`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, see, finished } = hungryHost(clock);
  const work = ordinary(h);
  const controller = new AbortController();
  work.running = { step: FETCH.step, controller };
  h.action.reply(GETS_BREAD);
  try {
    await see({ food: 20 });
    await see({ food: 4, ...change });
    await finished();
    await flush();
    assert.equal(controller.signal.aborted, false, `${where}: a stale land sample cannot authorize a stop`);
    await see({ food: 4, vehicle: null, footing: { onGround: true, inWater: false, inLava: false } });
    await reaches(clock, () => controller.signal.aborted);
  } finally { h.agent["situations"].stopFor(null); await h.stop(); }
});

test("an order: the question is raised over it, and the requester hears the answer", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, see, raised, finished } = hungryHost(clock);
  ordinary(h, "Bob");
  h.action.reply(CARRY);
  try {
    await see({ food: 20 });
    await see({ food: 4 });
    await finished();
    assert.equal(raised().length, 1);
    assert.match(raised()[0]!.options?.[0] ?? "", /Bob hears what you decide/u);
    assert.equal(h.chat.requests.length, 1, "the answer is narrated to the requester");
  } finally { h.agent["situations"].stopFor(null); await h.stop(); }
});

const sighting = (distance: number, species = "cow", item = "cooked_beef"): FoodSource => ({ kind: "sighting", item, held: null, mob: species, at: { x: distance, y: 64, z: 0 }, distance });

test("a loaded animal keeps its named item; a kept place is asked as food, whichever comes first", () => {
  const loaded = menu([pigs(), sighting(121)]);
  assert.equal(loaded.options[1]!.label, "hunt the nearest food animal: 9 pig 19 blocks away (cooked_porkchop)");
  assert.equal(loaded.options[1]!.form, '{"skill":"get_items","items":[{"item":"cooked_porkchop","count":5}]}');
  const near = menu([sighting(30), pigs(80)], { snapshot: { mobs: [{ name: "pig", kind: "animal", hostile: false, count: 9, distance: 80, position: { x: 80, y: 64, z: 0 } }] } });
  assert.deepEqual(near.options.map(({ label }) => label).slice(1, 3), ["hunt the nearest food animal: cow seen lately 30 blocks away at x=30 y=64 z=0 (cooked_beef)", "look for food in new land"], "one living option: the pigs get none");
  assert.equal(near.options[1]!.form, FOOD_FORM);
  const chest = menu([stored(12), sighting(121)], { snapshot: { mobs: [] } });
  assert.equal(chest.options[1]!.form, CHEST_FORM, "the chest keeps its named item");
  assert.equal(chest.options[2]!.form, FOOD_FORM, "the kept place is asked as food");
});
