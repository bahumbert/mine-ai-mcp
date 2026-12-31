// Tests of the no-gain watch's sampling hooks (plan 2026-11-07-p4-02c T2; the stop itself is held by agent/work-loop.test.ts).
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "./actions.ts";
import { createFakeClock } from "../../src/test-support/fake-bot/fake-clock.js";
import { GAIN_SAMPLE_MS, watchGain } from "./gain-watch.ts";
import type { BotSnapshot } from "./runtime-client.ts";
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
