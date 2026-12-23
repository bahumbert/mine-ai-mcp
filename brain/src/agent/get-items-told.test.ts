// A get_items of items already carried is told, not walked (plan 2026-12-22-get-what-is-missing Task 1): through the step runner
// and the journaled agent, the answer ends no step, the same step sent again fetches, and a refused build's rest is fetched.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Step } from "../actions.ts";
import { carried } from "../gathering/stacks.ts";
import { loopVerdict } from "../step-loop-rules.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, until } from "../testing.ts";
import { journaledAgent, say, stepRunnerFor } from "./agent-fixtures.test.ts";
import { newWork, type SituationState, type StepDecision } from "./work.ts";

const DIRT: Step = { skill: "get_items", items: [{ item: "dirt", count: 2 }] };
const LIMITS = { maxSameStepInARow: 3, maxSkillFailuresInARow: 6, maxFruitlessExplores: 4 };
const DAY = { phase: "day" as const, minutesUntilChange: null, timeOfDay: 6_000, sleeping: false };
const NIGHT = { phase: "night" as const, minutesUntilChange: null, timeOfDay: 12_542, sleeping: false };
const NIGHT_SITUATION = { info: { kind: "night", cause: "dusk", raisedAt: 0 }, order: null, told: false } satisfies SituationState;

for (const [label, requester, clock, situation] of [["its own objective", null, DAY, null], ["an order", "Steve", DAY, null], ["the night", null, NIGHT, NIGHT_SITUATION]] as const) {
  test(`2 dirt carried, get 2 dirt for ${label}: told, nothing done, the loop verdict is null; the same step again fetches`, async () => {
    const fake = createFakeClock({ mode: "mocked" });
    using _timers = fake.install();
    const runtime = new FakeRuntime();
    runtime.simulateInventory = true;
    runtime.addItem("dirt", 2);
    runtime.snapshot = { ...runtime.snapshot, clock };
    const { runner, events } = stepRunnerFor(runtime);
    const work = newWork({ text: "gather dirt", requester, purpose: null }, null, situation);
    const decision: StepDecision = { kind: "step", thought: "", step: DIRT };
    const before = await runtime.status();
    const run = await fake.settle(runner.runChosenStep(work, decision, before), 1_000);
    await fake.settle(runner.recordStep(work, decision, run, before), 1_000);
    const record = work.steps.at(-1);
    assert.equal(record?.told, true);
    assert.equal(work.doneSteps, 0);
    assert.deepEqual(work.doneLabels, []);
    const state = { steps: work.steps, carried: work.carried, failing: { skill: "get_items", count: 2 } };
    assert.equal(loopVerdict(state, record!, "get_items", LIMITS), null);
    assert.deepEqual(state.failing, { skill: "get_items", count: 2 });
    assert.equal(events.filter((event) => event.kind === "step").at(-1)?.told, true);
    assert.equal(runtime.submitted.some(({ tool }) => tool === "collect_block"), false);

    const again = await fake.settle(runner.runChosenStep(work, decision, await runtime.status()), 1_000);
    await fake.settle(runner.recordStep(work, decision, again, before), 1_000);
    assert.equal(work.steps.at(-1)?.told, undefined);
    assert.equal(events.filter((event) => event.kind === "step").at(-1)?.told, undefined);
    assert.equal(carried(runtime.snapshot.inventory, "dirt"), 4);
    assert.equal(runtime.submitted.filter(({ tool }) => tool === "collect_block").length, 1);
    assert.equal(fake.pendingGlobalTimers(), 0);
  });
}

test("an order for 2 more dirt with 2 carried: the step is told, the same step fetches, the objective is done", async (t) => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.addItem("dirt", 2);
  const { agent, chat, action, events } = journaledAgent(t, runtime);
  chat.reply({ say: "Sure.", route: "act", request: "get 2 more dirt" }, { say: "Got it!" });
  action.reply({ step: DIRT }, { step: DIRT }, { done: "carrying 4 dirt" });
  await agent.handle(say("Steve", "get me 2 more dirt"));
  await until(() => events.some((event) => event.kind === "objective" && event.event === "finished"));
  assert.equal(action.requests.length, 3);
  assert.ok(events.some((event) => event.kind === "objective" && event.event === "finished" && event.outcome === "done"));
  assert.equal(carried(runtime.snapshot.inventory, "dirt"), 4);
  assert.match(action.requests[1]?.[1]?.content ?? "", /1\. get 2 dirt -> done: not fetched, you already carry 2 dirt, which is all this step asked for: go on with your next step\. Only if you need more than that, this get_items sent again brings you to 4 dirt/u);
});

test("no dirt carried, the same step sent four times, then done: fetched, sent back, told, fetched; five model calls, 4 dirt, done", async (t) => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  const { agent, chat, action, events } = journaledAgent(t, runtime);
  chat.reply({ say: "Sure.", route: "act", request: "get 4 dirt" }, { say: "Got it!" });
  action.reply({ step: DIRT }, { step: DIRT }, { step: DIRT }, { step: DIRT }, { done: "carrying 4 dirt" });
  await agent.handle(say("Steve", "get me 4 dirt"));
  await until(() => events.some((event) => event.kind === "objective" && event.event === "finished"));
  assert.equal(action.requests.length, 5);
  assert.ok(events.some((event) => event.kind === "objective" && event.event === "finished" && event.outcome === "done"));
  assert.equal(carried(runtime.snapshot.inventory, "dirt"), 4);
  assert.equal(events.filter((event) => event.kind === "step" && event.told === true).length, 1);
});

const HOUSE_BILL = SMALL_MEDIEVAL_HOUSE.map(({ name, count }) => ({ item: name, count }));
const BUILD_OWN: Step = { skill: "build", structure: "house", size: "small", own: true };
const BUILD: Step = { skill: "build", structure: "house", size: "small" };

/** Each step through the step runner and the journal, in order, as the agent runs a work's steps; the work's records back. */
async function runStepsOf(runner: ReturnType<typeof stepRunnerFor>["runner"], clock: ReturnType<typeof createFakeClock>, runtime: FakeRuntime, work: ReturnType<typeof newWork>, steps: Step[]) {
  for (const step of steps) {
    const decision: StepDecision = { kind: "step", thought: "", step };
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, decision, before), 1_000);
    await clock.settle(runner.recordStep(work, decision, run, before), 1_000);
  }
  return work.steps;
}

test("the rest of a refused build is fetched, never told, even after a step between: missing 12 oak_log, get_items 12 walks to 24, the build is done", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL_HOUSE.map((stack) => stack.name === "oak_log" ? { ...stack, count: 12 } : stack), { name: "oak_sign", count: 1 }] };
  const { runner } = stepRunnerFor(runtime);
  const work = newWork({ text: "build a house", requester: null, purpose: "building" });
  const steps = await runStepsOf(runner, fake, runtime, work, [BUILD_OWN, { skill: "go_to", x: 0, y: 64, z: 2 }, { skill: "get_items", items: [{ item: "oak_log", count: 12 }] }]);
  // With main's stages the floor is built first (its blocks are carried) and the answer, done, names what the walls
  // lack; level 6 alone refused the whole house ("failed", "missing 12 oak_log").
  assert.equal(steps[0]?.outcome, "done");
  assert.match(steps[0]?.detail ?? "", /the walls \(stage 2\) needs? 12 oak_log/u);
  assert.equal(steps[1]?.outcome, "done");
  assert.equal(steps[2]?.told, undefined, "a failed step earlier in the objective: the rest is fetched");
  assert.equal(carried(runtime.snapshot.inventory, "oak_log"), 24, "the ask ends with 24 carried, before any build");
  const built = await runStepsOf(runner, fake, runtime, work, [BUILD_OWN]);
  assert.equal(built.at(-1)?.outcome, "done");
  assert.equal(fake.pendingGlobalTimers(), 0);
});

test("Sana's order with a sign carried: go_to done, the carried bill told, then build done; nothing collected, crafted or hunted, two steps done", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_sign", count: 1 }] };
  const { runner } = stepRunnerFor(runtime);
  const work = newWork({ text: "build Sana a house", requester: "Sana", purpose: "building" });
  const steps = await runStepsOf(runner, fake, runtime, work, [{ skill: "go_to", x: 0, y: 64, z: 2 }, { skill: "get_items", items: HOUSE_BILL }, BUILD]);
  assert.equal(steps[0]?.outcome, "done");
  assert.equal(steps[1]?.told, true);
  assert.equal(steps[2]?.outcome, "done");
  assert.equal(work.doneSteps, 2, "the told step adds none");
  assert.equal(runtime.submitted.some(({ tool }) => tool === "collect_block" || tool === "collect_mob_drop" || tool === "craft_item"), false);
});

test("Sana's order with no sign: the bill is told, build fails missing 1 oak_sign, and get_items 1 oak_sign is not told", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL_HOUSE] };
  runtime.itemFamilies = { sign: ["oak_sign"] };
  runtime.recipes = { oak_sign: { makes: 3, needs: [{ item: "oak_planks", count: 6 }] } };
  const { runner } = stepRunnerFor(runtime);
  const work = newWork({ text: "build Sana a house", requester: "Sana", purpose: "building" });
  const steps = await runStepsOf(runner, fake, runtime, work, [{ skill: "get_items", items: HOUSE_BILL }, BUILD, { skill: "get_items", items: [{ item: "oak_sign", count: 1 }] }]);
  assert.equal(steps[0]?.told, true);
  assert.equal(steps[1]?.outcome, "failed");
  assert.match(steps[1]?.detail ?? "", /missing 1 oak_sign/u);
  assert.equal(steps[2]?.told, undefined);
});
