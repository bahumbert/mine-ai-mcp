// A step the model chooses ends a running `sleep` at its safe point; the sleep's own event never does (a7 Task 4, Design C).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { CARRY, ordinary, reaches, setup } from "./situation-fixtures.test.ts";

type Clock = ReturnType<typeof createFakeClock>;
type Harness = ReturnType<typeof setup>;

const EAT = { step: { skill: "eat" as const, food: "bread" } };
const nightClock = (sleeping: boolean): NonNullable<BotSnapshot["clock"]> => ({ timeOfDay: 13_000, phase: "night", minutesUntilChange: 10_459 / 1_200, sleeping });
/** Just before dusk, so the running agent raises no night event of its own and only the scripted low-health answer is asked (stops read `clock.sleeping` alone). */
const preDuskClock = (sleeping: boolean): NonNullable<BotSnapshot["clock"]> => ({ timeOfDay: 11_900, phase: "day", minutesUntilChange: 642 / 1_200, sleeping });
const DRY ={ onGround: true, inWater: false, inLava: false };
const WATER = { onGround: true, inWater: true, inLava: false };

/** The next observation: set the fake's reading, let the host's safe-point stops read it, and let their answers land. */
async function observeWith(h: Harness, change: Partial<BotSnapshot>): Promise<void> {
  h.runtime.snapshot = { ...h.runtime.snapshot, ...change };
  h.agent["situations"].observe(h.runtime.snapshot);
  await flush();
  await flush();
}

/** Whether the controller is aborted within the bounded clock wait: a plain assertion message instead of a bare timeout. */
async function abortsSoon(clock: Clock, controller: AbortController): Promise<boolean> {
  await reaches(clock, () => controller.signal.aborted).catch(() => undefined);
  return controller.signal.aborted;
}

/** Ordinary work running `sleep` under `reading`, and a low-health event raised over it and answered by `answers`. */
async function lowHealthOverSleep(h: Harness, clock: Clock, reading: Partial<BotSnapshot>, answers: Parameters<Harness["action"]["reply"]>) {
  const work = ordinary(h);
  const sleeping = new AbortController();
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: nightClock(false), footing: DRY, health: 4, ...reading };
  work.running = { step: { skill: "sleep" }, controller: sleeping };
  h.action.reply(...answers);
  h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
  await clock.settle(h.agent["situations"].settled(), 20_000);
  return sleeping;
}

// The server's reading of a sleeper's footing is unmeasured: in bed, onGround false must not defer the stop.
const SLEEP_READINGS = [
  ["while the bot walks to its bed", { clock: preDuskClock(false), footing: DRY }],
  ["in bed, footing off the ground", { clock: preDuskClock(true), footing: { onGround: false, inWater: false, inLava: false } }],
] as const;

for (const [where, reading] of SLEEP_READINGS) test(`a step chosen at low health ${where} cancels the running sleep and runs`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.runtime.durations.sleep = 100_000;
  // The snapshot keeps full health: the watch raises no low-health event of its own, only the one raised below.
  h.runtime.snapshot = { ...h.runtime.snapshot, ...reading };
  h.action.reply({ step: { skill: "sleep" as const } }, EAT);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "sleep"));
    // Health drops only now, so the watch has not raised the event itself and does not end it as recovered.
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 4 };
    h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "eat_food")).catch(() => undefined);
    assert.equal(h.runtime.submitted.some((call) => call.tool === "eat_food"), true, "the chosen eat runs after the sleep");
    assert.equal(h.runtime.cancelled.length, 1, "the sleep action was cancelled once");
  } finally { await h.stop(); }
});

test("a chosen step waits for dry land while the bot is awake in water, then ends the sleep", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  try {
    const sleeping = await lowHealthOverSleep(h, clock, { footing: WATER }, [EAT]);
    await observeWith(h, { footing: WATER });
    assert.equal(sleeping.signal.aborted, false, "water is no safe point for an awake bot");
    await observeWith(h, { footing: DRY });
    assert.equal(await abortsSoon(clock, sleeping), true, "the next dry sample ends it");
  } finally { await h.stop(); }
});

for (const inBed of [false, true]) test(`the sleep's own event ending (day came) does not abort it ${inBed ? "in bed" : "on the way to bed"}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.durations.sleep = 100_000;
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: nightClock(false), footing: DRY };
  h.action.reply({ step: { skill: "sleep" as const } });
  try {
    await h.start();
    h.agent["situations"].raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => h.stack.at(-1)?.situation != null && h.stack.at(-1)?.running?.step.skill === "sleep");
    const sleeping = h.stack.at(-1)!.running!.controller;
    await observeWith(h, { clock: { timeOfDay: 23_459, phase: "day", minutesUntilChange: 1, sleeping: inBed } });
    assert.equal(sleeping.signal.aborted, false, "dawn ends the event after its own sleep returns, never by cutting it");
    assert.ok(h.stack.includes(work), "the set-aside work is still waiting under it");
  } finally { await h.stop(); }
});

test("a low-health answer to carry on leaves the sleep running", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  try {
    const sleeping = await lowHealthOverSleep(h, clock, {}, [CARRY]);
    await observeWith(h, { clock: nightClock(true) });
    assert.equal(sleeping.signal.aborted, false);
  } finally { await h.stop(); }
});

test("a sleep step whose snapshot says takingBackBed is not aborted by another situation's chosen step; once false it is", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  try {
    const taking = { ...preDuskClock(false), takingBackBed: true };
    const sleeping = await lowHealthOverSleep(h, clock, { clock: taking, footing: DRY }, [EAT]);
    await observeWith(h, { clock: taking, footing: DRY });
    assert.equal(sleeping.signal.aborted, false, "the take-back runs to its answer; the chosen eat waits");
    await observeWith(h, { clock: preDuskClock(false), footing: DRY });
    assert.equal(await abortsSoon(clock, sleeping), true, "once the take-back settled the chosen step ends the sleep");
  } finally { await h.stop(); }
});

test("a chosen eat waits behind a take-back sleep that then ends on its own, and runs", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.runtime.durations.sleep = 5;
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { ...preDuskClock(false), takingBackBed: true }, footing: DRY };
  h.action.reply({ step: { skill: "sleep" as const } }, EAT);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "sleep"));
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 4 };
    h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "eat_food")).catch(() => undefined);
    assert.equal(h.runtime.submitted.some((call) => call.tool === "eat_food"), true, "the eat runs once the sleep ended by itself");
    assert.equal(h.runtime.cancelled.length, 0, "nothing cancelled the take-back sleep");
  } finally { await h.stop(); }
});

test("takingBackBed holds only a sleep: a chosen stop of another step still fires", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  const walking = new AbortController();
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { ...preDuskClock(false), takingBackBed: true }, footing: DRY, health: 4 };
  work.running = { step: { skill: "explore" as const, toward: "north" as const, chunks: 1 }, controller: walking };
  h.action.reply(EAT);
  try {
    h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    assert.equal(await abortsSoon(clock, walking), true, "the reflex-side stop of a non-sleep step is unchanged");
  } finally { await h.stop(); }
});

test("a chosen step does not end a running eat, even in bed", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  const eating = new AbortController();
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: nightClock(true), footing: DRY, health: 4 };
  work.running = { step: { skill: "eat", food: "bread" }, controller: eating };
  h.action.reply(EAT);
  try {
    h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await clock.settle(h.agent["situations"].settled(), 20_000);
    await observeWith(h, {});
    assert.equal(eating.signal.aborted, false, "eat finishes in place");
  } finally { await h.stop(); }
});
