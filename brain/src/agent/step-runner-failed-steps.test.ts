// A step that failed and then succeeded is no longer in the failure list; a part-done or told answer keeps the failure (plan 2026-12-20-ranching-r1-fixes-a3 Task a3-5).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { stepKey, type Step } from "../actions.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { stepRunnerFor } from "./agent-fixtures.test.ts";
import type { StepDecision, StepRun } from "./work.ts";
import { newWork } from "./work.ts";

const EXPLORE: Step = { skill: "explore", toward: "north", chunks: 4, for: "sheep" };
const chosen: StepDecision = { kind: "step", thought: "", step: EXPLORE };

/** Records one run of the explore step with `result` (its state before and after both at the start). */
async function recordExplore(runner: ReturnType<typeof stepRunnerFor>["runner"], runtime: FakeRuntime, result: SkillResult) {
  const work = newWork({ text: "find sheep", requester: null, purpose: null });
  const before = await runtime.status();
  const run: StepRun = { label: "explore north for sheep", result, started: monotonicNow() - 1_000, after: before, actions: [], phases: [], stalled: null, died: null };
  await runner.recordStep(work, chosen, run, before);
  return before;
}

test("a full success takes a step's failure back; an interrupted, part-done or told run keeps it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { runner } = stepRunnerFor(runtime);
  const before = await recordExplore(runner, runtime, { status: "failed", detail: "no sheep in reach" });
  const held = () => runner["host"].failedSteps.earlier(before).map((entry) => entry.key);
  assert.deepEqual(held(), [stepKey(EXPLORE)]);
  const keptRuns: SkillResult[] = [
    { status: "stopped" },
    { status: "done", partly: true, detail: "part done: x" },
    { status: "done", detail: "a pen is north", told: true },
  ];
  for (const kept of keptRuns) {
    await recordExplore(runner, runtime, kept);
    assert.deepEqual(held(), [stepKey(EXPLORE)]);
  }
  await recordExplore(runner, runtime, { status: "done", detail: "walked north, found sheep" });
  assert.deepEqual(held(), []);
});
