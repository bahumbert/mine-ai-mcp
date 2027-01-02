// Tests of the no-gain watch: its sampling hooks (plan 2026-11-07-p4-02c T2) and what counts as progress for a step with
// item targets (plan 2027-01-01-p5-orders Task 4), through the skills' own steps; the stop in the agent is held by
// agent/work-loop.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "./actions.ts";
import { createFakeClock } from "../../src/test-support/fake-bot/fake-clock.js";
import { GAIN_SAMPLE_MS, watchGain } from "./gain-watch.ts";
import type { BotSnapshot } from "./runtime-client.ts";
import { runStep } from "./skills.ts";
import { contextFor, GLASS_RECIPES, HOUSE_RECIPES } from "./skills/skill-fixtures.test.ts";
import { FakeRuntime, steppedClocks, until } from "./testing.ts";
import { stackOf } from "./testing-foods.ts";

const HUNT: Step = { skill: "hunt", mob: "glow_squid", drop: "ink_sac", count: 8 };

function watched(extra: { readonly onSnapshot?: readonly ((snapshot: BotSnapshot) => void)[] } = {}) {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  const logs: string[] = [];
  const watch = watchGain(HUNT, runtime.snapshot, controller, { runtime, log: (line) => logs.push(line), minutes: 5, sampleMs: 5, ...extra });
  return { runtime, controller, logs, watch };
}

test("each sampled snapshot reaches every onSnapshot listener", async (t) => {
  const first: BotSnapshot[] = [];
  const second: BotSnapshot[] = [];
  const { watch } = watched({ onSnapshot: [(snapshot) => first.push(snapshot), (snapshot) => second.push(snapshot)] });
  t.after(watch.stop);
  await until(() => first.length >= 2 && second.length >= 2);
  assert.deepEqual(first.slice(0, 2), second.slice(0, 2));
  assert.equal(first[0]?.health, 20);
});

test("a throwing listener is logged and the others still run", async (t) => {
  const seen: BotSnapshot[] = [];
  const { watch, logs } = watched({ onSnapshot: [() => { throw new Error("listener broke"); }, (snapshot) => seen.push(snapshot)] });
  t.after(watch.stop);
  await until(() => seen.length >= 1 && logs.length >= 1);
  assert.match(logs[0] ?? "", /listener broke/u);
});

test("a controller aborted by another silences it: no stall text, no relabelled reason, no more listeners", async (t) => {
  const clocks = steppedClocks(t);
  const seen: BotSnapshot[] = [];
  const { watch, controller } = watched({ onSnapshot: [(snapshot) => seen.push(snapshot)] });
  t.after(watch.stop);
  await until(() => seen.length >= 1);
  controller.abort(new Error("you died during this step at 1 2 3"));
  const sampled = seen.length;
  clocks.monotonic(6 * 60_000);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(watch.stalled(), null, "6 minutes with nothing gained after another abort is not a stall");
  assert.match((controller.signal.reason as Error).message, /you died/u);
  assert.equal(seen.length, sampled, "the sampler stops reading once the step is aborted");
});

// A `sleep` step answers only when the bot is out of bed, minutes later: a sleeper whose clock advances is alive
// (plan 2026-11-08-p4-10-upkeep-purpose-a7 Task 3, report 2026-11-29-p410sc-sleep-answer-analysis; the 5-minute stop
// of every other step is held by `work-loop.test.ts`). The fake clock is installed: a sample every GAIN_SAMPLE_MS (30 s),
// the stop at 5 minutes after the last sign of life.
const SLEEP: Step = { skill: "sleep" };
type Clock = NonNullable<BotSnapshot["clock"]>;
const SAMPLES_PER_MINUTE = 60_000 / GAIN_SAMPLE_MS;

/** A step watched from the `start` snapshot fields on the installed fake clock; `show` is what the next status sample reads, `sample` moves one sample on. */
function clockedWatch(step: Step, start: Partial<BotSnapshot>) {
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, ...start };
  const controller = new AbortController();
  const watch = watchGain(step, runtime.snapshot, controller, { runtime, log: () => {}, minutes: 5, sampleMs: GAIN_SAMPLE_MS });
  return {
    watch,
    controller,
    [Symbol.dispose]: () => { watch.stop(); timers[Symbol.dispose](); },
    show: (patch: Partial<BotSnapshot>) => { runtime.snapshot = { ...runtime.snapshot, ...patch }; },
    sample: (count = 1) => clock.advance(count * GAIN_SAMPLE_MS),
  };
}

/** A sleep step watched by {@link clockedWatch}; `show` takes the clock fields only. */
function sleepWatched(step: Step, start: Partial<Clock>) {
  const clockOf = (patch: Partial<Clock>): Clock => ({ phase: "night", minutesUntilChange: 10, ...patch });
  const watched = clockedWatch(step, { clock: clockOf(start) });
  return { ...watched, show: (patch: Partial<Clock>) => watched.show({ clock: clockOf(patch) }) };
}

test("a sleeping step whose time of day advances is never stalled, over three limits", async () => {
  using sleeper = sleepWatched(SLEEP, { sleeping: true, timeOfDay: 14_000 });
  const { watch, show, sample } = sleeper;
  for (let step = 1; step <= 15 * SAMPLES_PER_MINUTE; step += 1) {
    show({ sleeping: true, timeOfDay: 14_000 + step * 300 });
    await sample();
    assert.equal(watch.stalled(), null, `sample ${step} (${step / SAMPLES_PER_MINUTE} minutes): a sleeper whose clock advances is alive`);
  }
});

// A home shut-in that sleeps waits for the bed's answer the same way (plan 2026-12-24-small-homes-w2 Task 2e): alive while its clock advances.
test("a home shut-in asleep with an advancing clock is never stalled", async () => {
  using sleeper = sleepWatched({ skill: "dig_shelter", home: true }, { sleeping: true, timeOfDay: 14_000 });
  const { watch, show, sample } = sleeper;
  for (let step = 1; step <= 15 * SAMPLES_PER_MINUTE; step += 1) {
    show({ sleeping: true, timeOfDay: 14_000 + step * 300 });
    await sample();
    assert.equal(watch.stalled(), null, `sample ${step}: a sleeping home shut-in whose clock advances is alive`);
  }
});

test("a sleeping step stalls one full limit after its last advancing sample", async () => {
  using sleeper = sleepWatched(SLEEP, { sleeping: true, timeOfDay: 14_000 });
  const { watch, show, sample } = sleeper;
  for (let step = 1; step <= 6; step += 1) {
    show({ sleeping: true, timeOfDay: 14_000 + step * 600 });
    await sample();
  }
  await sample(5 * SAMPLES_PER_MINUTE - 1);
  assert.equal(watch.stalled(), null, "4.5 minutes after the last advancing sample");
  await sample();
  assert.notEqual(watch.stalled(), null, "5 minutes after the last advancing sample is the limit");
});

for (const [name, step, start, show] of [
  ["a frozen time of day (a stopped server)", SLEEP, { sleeping: true, timeOfDay: 14_000 }, () => ({ sleeping: true, timeOfDay: 14_000 })],
  ["out of bed with the time advancing", SLEEP, { sleeping: true, timeOfDay: 14_000 }, (n: number) => ({ sleeping: false, timeOfDay: 14_000 + n * 600 })],
  ["the time of day absent", SLEEP, { sleeping: true, timeOfDay: 14_000 }, () => ({ sleeping: true })],
  ["a go_to step with a sleeping, advancing clock", { skill: "go_to", x: 1, y: 64, z: 1 } as Step, { sleeping: true, timeOfDay: 14_000 }, (n: number) => ({ sleeping: true, timeOfDay: 14_000 + n * 600 })],
] as const) test(`${name} is no sign of life: stalled at the limit`, async () => {
  using sleeper = sleepWatched(step, start);
  const { watch, controller, show: set, sample } = sleeper;
  for (let n = 1; n < 5 * SAMPLES_PER_MINUTE; n += 1) {
    set(show(n));
    await sample();
  }
  assert.equal(watch.stalled(), null, "4.5 minutes is under the limit");
  set(show(5 * SAMPLES_PER_MINUTE));
  await sample();
  assert.notEqual(watch.stalled(), null, "5 minutes is the limit");
  assert.match((controller.signal.reason as Error).message, /the action gave no sign of life for 5 minutes/u);
});

test("a get_items food counts the foods carried by family, so the stop text counts food and an avoided food is not one", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [stackOf("bread", 1), stackOf("rotten_flesh", 4)] };
  const controller = new AbortController();
  const step: Step = { skill: "get_items", items: [{ item: "food", count: 5 }] };
  const watch = watchGain(step, runtime.snapshot, controller, { runtime, log: () => {}, minutes: 5, sampleMs: GAIN_SAMPLE_MS });
  try {
    runtime.snapshot = { ...runtime.snapshot, inventory: [stackOf("bread", 3), stackOf("rotten_flesh", 9)] };
    await clock.advance(11 * GAIN_SAMPLE_MS);
    assert.notEqual(watch.stalled(), null, "5 minutes after the last gain");
    assert.match((controller.signal.reason as Error).message, /nothing gained in 5 minutes: 2 of 5 food so far/u);
  } finally {
    watch.stop();
    timers[Symbol.dispose]();
  }
});

test("the same silence with no abort still stalls (the control of the case above)", async (t) => {
  const clocks = steppedClocks(t);
  const { watch, controller } = watched();
  t.after(watch.stop);
  clocks.monotonic(6 * 60_000);
  await until(() => watch.stalled() !== null);
  assert.match((controller.signal.reason as Error).message, /nothing gained in 5 minutes/u);
});

// A step with no item target is alive while the bot moves 4 blocks or more from the place last counted (plan
// 2026-12-27-l7-small-bugs-brain Task 3: a dig down to a death pile moved 14 to 15 blocks and was stopped as silent).
// The fake clock is installed: a sample every GAIN_SAMPLE_MS (30 s), the stop at 5 minutes after the last sign of life.
const RECOVER: Step = { skill: "recover_items" };
const DIG_START = { x: -1211.5, y: 49, z: -1336.6 };
const DIG_END = { x: -1207.5, y: 37, z: -1343.5 };

/** The point `fraction` of the way from DIG_START to DIG_END. */
const along = (fraction: number) => ({
  x: DIG_START.x + (DIG_END.x - DIG_START.x) * fraction,
  y: DIG_START.y + (DIG_END.y - DIG_START.y) * fraction,
  z: DIG_START.z + (DIG_END.z - DIG_START.z) * fraction,
});

// Half of the dig's track (7.2 blocks in 5 minutes, the pace of a deepslate dig): its horizontal part is 3.99 blocks, so a
// horizontal-only distance stops it too. The full track (14.4 blocks) needs no case of its own: it is longer than this one.
test("a dig 7.2 blocks in 5 minutes, half that pace, is alive", async () => {
  using walker = clockedWatch(RECOVER, { position: DIG_START });
  for (let step = 1; step <= 10; step += 1) {
    walker.show({ position: along(0.5 * step / 10) });
    await walker.sample();
  }
  assert.equal(walker.watch.stalled(), null, "7.2 blocks moved: 4 is the limit of movement, 8 would stop it");
});

test("a move of 3.9 blocks, then still, is no sign of life: stalled at 5 minutes", async () => {
  using walker = clockedWatch(RECOVER, { position: DIG_START });
  const { watch, show, sample } = walker;
  show({ position: { ...DIG_START, x: DIG_START.x + 3.9 } });
  for (let step = 1; step <= 9; step += 1) await sample();
  assert.equal(watch.stalled(), null, "4.5 minutes: under the limit");
  await sample();
  assert.match(watch.stalled() ?? "", /the action gave no sign of life for 5 minutes/u);
});

test("a move of 4 blocks at sample 5 restarts the 5 minutes: not stalled at sample 10, stalled 5 minutes after sample 5", async () => {
  using walker = clockedWatch(RECOVER, { position: DIG_START });
  const { watch, show, sample } = walker;
  for (let step = 1; step <= 4; step += 1) await sample();
  show({ position: { ...DIG_START, x: DIG_START.x + 4 } });
  await sample();
  for (let step = 6; step <= 10; step += 1) await sample();
  assert.equal(watch.stalled(), null, "sample 10: 2.5 minutes after the move");
  for (let step = 11; step <= 14; step += 1) await sample();
  assert.equal(watch.stalled(), null, "sample 14: 4.5 minutes after the move");
  await sample();
  assert.match(watch.stalled() ?? "", /the action gave no sign of life for 5 minutes/u);
});

test("a step with an item target that moves 30 blocks and gains nothing still stalls: movement is no sign of life for it", async () => {
  using walker = clockedWatch(HUNT, { position: DIG_START });
  const { watch, show, sample } = walker;
  for (let step = 1; step <= 10; step += 1) {
    show({ position: { ...DIG_START, x: DIG_START.x + 3 * step } });
    await sample();
  }
  assert.match(watch.stalled() ?? "", /nothing gained in 5 minutes/u);
});

// What counts as progress for a step with item targets: the targets and what the step's work declares (spec p5-orders D4,
// live cj7: a hunt for one carrot ran 19.5 minutes, each rotten flesh resetting the limit). Each step below runs through its
// own skill under the real watch: an action poll is one 30 s sample, and `onPoll` is what changes in the world at it.
/** Ten samples make the 5 minutes; a stall is seen at the sample after them, or one earlier by the order of that slice's timers. */
const STALL_POLLS = { min: 9, max: 11 };

/** Runs `step` through its skill under the watch on the fake clock. No timer is left when it ends (T6). */
async function watchedStep(step: Step, runtime: FakeRuntime, onPoll: (tool: string, poll: number) => void = () => {}) {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const controller = new AbortController();
  const watch = watchGain(step, runtime.snapshot, controller, { runtime, log: () => {}, minutes: 5, sampleMs: GAIN_SAMPLE_MS });
  const polls = new Map<string, number>();
  const headings: ({ readonly x: number; readonly z: number } | null)[] = [];
  const wait = runtime.wait.bind(runtime);
  runtime.wait = async (actionId) => {
    const tool = runtime.submitted.at(-1)!.tool;
    const poll = (polls.get(tool) ?? 0) + 1;
    polls.set(tool, poll);
    onPoll(tool, poll);
    return wait(actionId);
  };
  const context = contextFor(runtime, {
    signal: controller.signal,
    wants: watch.wants,
    heading: (target) => {
      headings.push(target);
      watch.heading(target);
    },
  });
  try {
    const result = await clock.settle(runStep(step, context), 60 * 60_000, GAIN_SAMPLE_MS);
    return { result, stalled: watch.stalled(), polls, headings };
  } finally {
    watch.stop();
    assert.equal(clock.pendingGlobalTimers(), 0, "no timer of the watch or of the step is left");
  }
}

const moveTo = (runtime: FakeRuntime, x: number) => { runtime.snapshot = { ...runtime.snapshot, position: { x, y: 64, z: 0 } }; };

/** A bot at the origin whose actions change its bag, carrying these. */
function gatherer(inventory: BotSnapshot["inventory"] = []): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, inventory };
  return runtime;
}

const CARROT: Step = { skill: "hunt", mob: "zombie", drop: "carrot", count: 1 };

/** A zombie hunt for a carrot (the mob drops rotten flesh and carrots); at poll `carrotAt` one carrot comes. */
function zombieHunt(carrotAt?: number) {
  const runtime = gatherer();
  runtime.whereabouts = { zombie: { mob: "zombie", hostile: true, loaded: 1, drops: [{ item: "rotten_flesh", chance: 1, food: 4 }, { item: "carrot", chance: 0.008333, food: 3 }] } };
  runtime.durations.collect_mob_drop = 100;
  return watchedStep(CARROT, runtime, (_tool, poll) => {
    if (poll % 2 === 0) runtime.addItem("rotten_flesh", 1);
    if (poll === carrotAt) runtime.addItem("carrot", 1);
  });
}

for (const [name, carrotAt, text] of [
  ["a hunt for a carrot that gains only rotten flesh stalls at 5 minutes", undefined, /nothing gained in 5 minutes: 0 of 1 carrot so far/u],
  ["the carrot rising at minute 4 stalls 5 minutes after it: the target resets the limit", 8, /nothing gained in 5 minutes/u],
] as const) test(name, async () => {
  const { result, stalled, polls } = await zombieHunt(carrotAt);
  assert.match(stalled ?? "", text);
  assert.equal(result.status, "stopped");
  const polled = polls.get("collect_mob_drop")!;
  const since = carrotAt ?? 0;
  assert.ok(polled >= since + STALL_POLLS.min && polled <= since + STALL_POLLS.max, `stopped after ${polled} samples`);
});

test("a hunt for a cooked porkchop with a raw porkchop every 2 minutes is not stopped: the raw drop is declared", async () => {
  const runtime = gatherer([stackOf("furnace", 1), stackOf("coal", 8)]);
  runtime.whereabouts = { pig: { mob: "pig", hostile: false, loaded: 3, drops: [{ item: "porkchop", chance: 1, food: 3 }] } };
  runtime.smelting = { cooked_porkchop: ["porkchop"] };
  runtime.notDropped = new Set(["cooked_porkchop"]);
  runtime.durations.collect_mob_drop = 24;
  const { result, stalled, polls } = await watchedStep({ skill: "hunt", mob: "pig", drop: "cooked_porkchop", count: 3 }, runtime, (tool, poll) => {
    if (tool === "collect_mob_drop" && poll % 4 === 0) runtime.addItem("porkchop", 1);
  });
  assert.equal(stalled, null);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(polls.get("collect_mob_drop")! > STALL_POLLS.max, "the hunt ran past the limit");
});

test("a declared input resets the limit, a later declaration keeps the earlier ones, an undeclared item does not", async () => {
  using hunter = clockedWatch({ skill: "get_items", items: [{ item: "cooked_porkchop", count: 5 }] }, {});
  const { watch, show, sample } = hunter;
  watch.wants(["porkchop"]);
  watch.wants(["oak_log"]);
  await sample(8);
  show({ inventory: [stackOf("porkchop", 1)] });
  await sample(8);
  assert.equal(watch.stalled(), null, "4 minutes after the porkchop");
  show({ inventory: [stackOf("porkchop", 1), stackOf("oak_log", 1)] });
  await sample(8);
  assert.equal(watch.stalled(), null, "4 minutes after the log");
  show({ inventory: [stackOf("porkchop", 1), stackOf("oak_log", 1), stackOf("dirt", 9)] });
  await sample(3);
  assert.match(watch.stalled() ?? "", /nothing gained in 5 minutes/u, "dirt is no declared input");
});

test("a get_items food counts a raw meat of the food family, not an avoided food", async () => {
  using eater = clockedWatch({ skill: "get_items", items: [{ item: "food", count: 5 }] }, {});
  const { watch, show, sample } = eater;
  await sample(8);
  show({ inventory: [stackOf("porkchop", 1)] });
  await sample(8);
  assert.equal(watch.stalled(), null, "4 minutes after the raw porkchop");
  show({ inventory: [stackOf("porkchop", 1), stackOf("rotten_flesh", 3)] });
  await sample(3);
  assert.match(watch.stalled() ?? "", /nothing gained in 5 minutes/u, "rotten flesh is no food the automatic eaters choose");
});

// The gather ends 300 blocks from the start; the walk back (to it, or home to craft) gains nothing for over 5 minutes.
for (const [name, inventory, item] of [
  ["a 6-minute walk back after a gather, 20 blocks nearer each sample, is not stopped", [], "oak_log"],
  ["a walk home to craft, 20 blocks nearer each sample, is not stopped", [stackOf("crafting_table", 1)], "oak_planks"],
] as const) test(name, async () => {
  const runtime = gatherer([...inventory]);
  runtime.recipes = { oak_planks: HOUSE_RECIPES.oak_planks };
  runtime.durations.collect_block = 1;
  runtime.durations.navigate = 13;
  const { result, stalled, polls, headings } = await watchedStep({ skill: "get_items", items: [{ item, count: 4 }] }, runtime, (tool) => {
    if (tool === "collect_block") moveTo(runtime, 300);
    if (tool === "navigate") moveTo(runtime, runtime.snapshot.position.x - 20);
  });
  assert.equal(stalled, null);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(polls.get("navigate")! > STALL_POLLS.max, "the walk ran past the limit");
  assert.deepEqual(headings, [{ x: 0, z: 0 }, null], "told the start, then cleared");
});

// One long action whose input or intermediate rises at samples 8 and 16, never the asked item.
const { oak_planks, stick, wooden_pickaxe, crafting_table } = HOUSE_RECIPES;
for (const [name, tool, { carries, recipes, smelting, items }, rising] of [
  ["a tool made first, its planks and sticks rising, is not stopped", "craft_item",
    { carries: [stackOf("crafting_table", 1), stackOf("oak_log", 3)], recipes: { oak_planks, stick, wooden_pickaxe, crafting_table }, smelting: {}, items: [{ item: "cobblestone", count: 1 }] }, ["oak_planks", "stick"]],
  ["a smelt whose output rises at each take is not stopped", "smelt_item",
    { carries: [stackOf("crafting_table", 1), stackOf("furnace", 1), stackOf("coal", 8), stackOf("sand", 8)], recipes: { glass_pane: GLASS_RECIPES.glass_pane }, smelting: { glass: ["sand"] }, items: [{ item: "glass_pane", count: 16 }] }, ["glass", "glass"]],
] as const) test(name, async () => {
  const runtime = gatherer([...carries]);
  runtime.recipes = recipes;
  runtime.smelting = smelting;
  runtime.durations[tool] = 20;
  const { result, stalled, polls } = await watchedStep({ skill: "get_items", items: [...items] }, runtime, (sent, poll) => {
    if (sent === tool && (poll === 8 || poll === 16)) runtime.addItem(rising[poll / 8 - 1]!, 1);
  });
  assert.equal(stalled, null);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(polls.get(tool)! > STALL_POLLS.max, "the action ran past the limit");
});
