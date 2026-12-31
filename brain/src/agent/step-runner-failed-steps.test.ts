// A step that failed and then succeeded is no longer in the failure list; a part-done or told answer keeps the failure (plan 2026-12-20-ranching-r1-fixes-a3 Task a3-5).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { describeStep, stepKey, type Step } from "../actions.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { stepRunnerFor } from "./agent-fixtures.test.ts";
import type { StepDecision, StepRun, Work } from "./work.ts";
import { newWork } from "./work.ts";

const EXPLORE: Step = { skill: "explore", toward: "north", chunks: 4, for: "sheep" };
const FARM: Step = { skill: "farm", crop: "wheat" };
const GET_DIRT: Step = { skill: "get_items", items: [{ item: "dirt", count: 2 }] };

/** Records one run of `step` with `result` in `work` (its state before and after both at the start); the record's outcome. */
async function recordIn(runner: ReturnType<typeof stepRunnerFor>["runner"], runtime: FakeRuntime, work: Work, step: Step, result: SkillResult) {
  const before = await runtime.status();
  const run: StepRun = { label: describeStep(step), result, started: monotonicNow() - 1_000, after: before, actions: [], phases: [], stalled: null, died: null };
  const decision: StepDecision = { kind: "step", thought: "", step };
  return (await runner.recordStep(work, decision, run, before))?.outcome;
}

test("a full success takes a step's failure back; an interrupted, part-done or told run keeps it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { runner } = stepRunnerFor(runtime);
  const sheep = () => newWork({ text: "find sheep", requester: null, purpose: null });
  const before = await runtime.status();
  await recordIn(runner, runtime, sheep(), EXPLORE, { status: "failed", detail: "no sheep in reach" });
  const held = () => runner["host"].failedSteps.earlier(before).map((entry) => entry.key);
  assert.deepEqual(held(), [stepKey(EXPLORE)]);
  const keptRuns: SkillResult[] = [
    { status: "stopped" },
    { status: "done", partly: true, detail: "part done: x" },
    { status: "done", detail: "a pen is north", told: true },
  ];
  for (const kept of keptRuns) {
    await recordIn(runner, runtime, sheep(), EXPLORE, kept);
    assert.deepEqual(held(), [stepKey(EXPLORE)]);
  }
  await recordIn(runner, runtime, sheep(), EXPLORE, { status: "done", detail: "walked north, found sheep" });
  assert.deepEqual(held(), []);
});

test("a farm step not done forgets the new-farm notice; no other step forgets a notice", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { runner } = stepRunnerFor(runtime);
  const work = newWork({ text: "make a wheat farm", requester: null, purpose: null });
  const sent = () => [...work.sentBackSteps].sort();
  work.sentBackSteps.add("farm-new a");
  work.sentBackSteps.add("beside-unknown b");
  assert.equal(await recordIn(runner, runtime, work, FARM, { status: "failed", detail: "no ground" }), "failed");
  assert.deepEqual(sent(), ["beside-unknown b"]);
  work.sentBackSteps.add("farm-new a");
  assert.equal(await recordIn(runner, runtime, work, FARM, { status: "stopped" }), "interrupted");
  assert.deepEqual(sent(), ["beside-unknown b"]);
  // Control: a farm step done keeps both notices, and a failed step of another skill keeps both too.
  work.sentBackSteps.add("farm-new a");
  assert.equal(await recordIn(runner, runtime, work, FARM, { status: "done", detail: "farm made" }), "done");
  assert.deepEqual(sent(), ["beside-unknown b", "farm-new a"]);
  assert.equal(await recordIn(runner, runtime, work, GET_DIRT, { status: "failed", detail: "no dirt in reach" }), "failed");
  assert.deepEqual(sent(), ["beside-unknown b", "farm-new a"]);
});
