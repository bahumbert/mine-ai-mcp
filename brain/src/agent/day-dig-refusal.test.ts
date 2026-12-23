// A daytime dig_shelter without minutes is refused [SHELTER_NO_NIGHT]: its failures count, the work tier sees them, and a dusk dig still digs in.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { BrainEvent } from "../brain-log.ts";
import { setShelterTime, shelterRuntime } from "../skills/dig-shelter-fixture.test.ts";
import type { FakeRuntime } from "../testing.ts";
import { clockUntil, clockedJournaledAgent } from "./agent-fixtures.test.ts";

const DIG = { step: { skill: "dig_shelter" } } as const;
const HIDE = { step: { skill: "dig_shelter", minutes: 2 } } as const;
const GO = { step: { skill: "go_to", x: 2, y: 64, z: 0 } } as const;
type StepEvent = Extract<BrainEvent, { kind: "step" }>;

const digSteps = (events: readonly BrainEvent[]): StepEvent[] => events.filter((event): event is StepEvent => event.kind === "step" && event.step.startsWith("dig in"));
const digSubmits = (runtime: FakeRuntime): number => runtime.submitted.filter((call) => call.input.operation === "dig").length;

test("by day a no-minutes dig fails twice, is shown failed, then refused", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = shelterRuntime(6_000);
  const h = clockedJournaledAgent(clock, runtime, { goal: "live well" });
  try {
    h.planner.reply({ objective: "find a safe spot" });
    h.action.reply(DIG, DIG, DIG, GO);
    await clockUntil(clock, () => h.events.some((event) => event.kind === "step" && event.outcome === "done" && event.step.startsWith("go to")));
    const steps = digSteps(h.events);
    assert.equal(steps.length, 2, "the third dig is never run");
    for (const step of steps) {
      assert.equal(step.outcome, "failed");
      assert.match(step.detail, /^\[SHELTER_NO_NIGHT\]/u);
    }
    assert.equal(digSubmits(runtime), 0, "nothing is dug by day without minutes");
    assert.equal(h.action.requests.length, 4);
    assert.match(JSON.stringify(h.action.requests[1]), /SHELTER_NO_NIGHT/u, "the second request shows the failed dig");
    assert.match(JSON.stringify(h.action.requests[3]), /failed 2 times in the last 30 minutes/u, "the third dig is sent back once");
    assert.match(JSON.stringify(h.action.requests[3]), /Steps that failed lately/u, "the failed digs are listed as failed lately");
    assert.doesNotMatch(JSON.stringify(h.action.requests[3]), /succeeded: "dig in and wait for the day"/u, "a failed dig is never listed as succeeded");
  } finally {
    await h.stop();
    assert.equal(clock.pendingGlobalTimers(), 0, "no timer is left after the stop");
  }
});

test("a refused no-minutes dig does not refuse the hide with minutes", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = shelterRuntime(6_000);
  const h = clockedJournaledAgent(clock, runtime, { goal: "live well" });
  try {
    h.planner.reply({ objective: "find a safe spot" });
    h.action.reply(DIG, DIG, HIDE);
    // The hide waits its 2 minutes on the clock: a state awaited with a bound that covers them (T2), never a duration.
    await clockUntil(clock, () => digSteps(h.events).length >= 3, 180_000);
    assert.ok(digSubmits(runtime) >= 1, "the hide with minutes digs");
    const steps = digSteps(h.events);
    assert.equal(steps.filter((step) => step.outcome === "failed").length, 2, "the first two digs fail");
    assert.doesNotMatch(steps[2]?.detail ?? "", /SHELTER_NO_NIGHT/u, "the hide with minutes is not refused");
    assert.match(steps[2]?.step ?? "", /2 min if begun by day/u);
  } finally {
    await h.stop();
    assert.equal(clock.pendingGlobalTimers(), 0, "no timer is left after the stop");
  }
});

test("dusk: the day refusals do not stop a dig begun at night", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = shelterRuntime(11_500);
  const h = clockedJournaledAgent(clock, runtime, { goal: "live well" });
  try {
    h.planner.reply({ objective: "find a safe spot" });
    h.action.reply(DIG, DIG, DIG);
    await clockUntil(clock, () => digSteps(h.events).length === 2);
    assert.equal(digSteps(h.events).filter((step) => step.outcome === "failed").length, 2);
    setShelterTime(runtime, 12_100);
    await clockUntil(clock, () => digSubmits(runtime) >= 1);
    assert.equal(h.action.requests.length, 3, "the third dig is not sent back");
    assert.doesNotMatch(JSON.stringify(h.action.requests[2]), /failed 2 times/u);
  } finally {
    await h.stop();
    assert.equal(clock.pendingGlobalTimers(), 0, "no timer is left after the stop");
  }
});
