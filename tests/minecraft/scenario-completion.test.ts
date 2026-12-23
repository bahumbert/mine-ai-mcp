import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import type { ActionResult } from "@aibengineering/mine-ai-mcp";
import { run } from "./drivers/single-action.ts";
import { run as runSequence } from "./drivers/action-sequence.ts";
import { scenarioTestContext } from "./scenario-test-context.ts";

test("a sequence stops before later actions when a step does not succeed", async () => {
  for (const status of ["partial", "failed", "cancelled"] as const) {
    const called: string[] = [];
    const completion = await runSequence(scenarioTestContext({
      scenario: scenarioDefinitionSchema.parse({
        params: { actions: ["first", "stop", "never"].map((action) => ({ action, input: {} })) },
        goal: { kind: "completion" },
      }),
      call: async (action) => {
        called.push(action);
        const result: ActionResult = action === "first" ? { status: "succeeded" } : { status, error: "stopped" };
        return { action, durationMs: 1, result, summary: action };
      },
    }));
    assert.equal(completion.status, "failed");
    assert.deepEqual(called, ["first", "stop"]);
  }
});

test("an interruption expectation cannot pass on success alone or a different reflex", async () => {
  for (const interruptions of [undefined, ["Equip an available shield"], ["[HOSTILE_CONTACT] fight response"]]) {
    const completion = await run(scenarioTestContext({
      scenario: scenarioDefinitionSchema.parse({
        params: { action: "collect_block", input: {}, expect: { status: "succeeded", interruptionContains: "[HOSTILE_CONTACT]" } },
        goal: { kind: "completion" },
      }),
      call: async (action) => ({ action, durationMs: 1, result: { status: "succeeded" }, summary: "collected", interruptions }),
    }));
    assert.equal(completion.status, interruptions?.[0]?.includes("HOSTILE_CONTACT") ? "succeeded" : "failed");
  }
});

// Success is the default; expected refusals must be explicit in scenario params.
test("partial, failed and cancelled actions cannot satisfy successful completion", async () => {
  for (const status of ["partial", "failed", "cancelled"] as const) {
    const result: ActionResult = { status, error: "not completed" };
    const completion = await run(scenarioTestContext({
      scenario: scenarioDefinitionSchema.parse({
        params: { action: "collect_block", input: { block_name: "coal_ore", count: 5 } },
        goal: { kind: "completion" },
      }),
      call: async (action) => ({ action, durationMs: 1, result, summary: "not completed" }),
    }));
    assert.equal(completion.status, "failed");
    assert.match(completion.detail ?? "", /not completed/);
  }
});

test("explicit expectations require both the action status and literal error text", async () => {
  const cases = [
    { expected: "partial", status: "partial", error: "[INVENTORY_FULL] No space.", passes: true },
    { expected: "failed", status: "failed", error: "[INVENTORY_FULL] No space.", passes: true },
    { expected: "partial", status: "failed", error: "[INVENTORY_FULL] No space.", passes: false },
    { expected: "partial", status: "partial", error: "[NO_LOADED_MATCHING_TARGETS]", passes: false },
    { expected: "partial", status: "partial", error: "I", passes: false },
    { expected: "partial", status: "succeeded", error: "", passes: false },
  ] as const;
  for (const { expected, status, error, passes } of cases) {
    const result: ActionResult = status === "succeeded" ? { status } : { status, error };
    const completion = await run(scenarioTestContext({
      scenario: scenarioDefinitionSchema.parse({
        params: { action: "collect_block", input: {}, expect: { status: expected, errorContains: "[INVENTORY_FULL]" } },
        goal: { kind: "completion" },
      }),
      call: async (action) => ({ action, durationMs: 1, result, summary: "action evidence" }),
    }));
    assert.equal(completion.status, passes ? "succeeded" : "failed");
    if (!passes) assert.match(completion.detail ?? "", /Expected .*INVENTORY_FULL.*action evidence/);
  }
});

test("expected failure cannot accept runtime failures or cancellations", async () => {
  for (const result of [
    { kind: "runtime_failure", status: "failed", error: "[INVENTORY_FULL]" },
    { kind: "runtime_failure", status: "cancelled", error: "[INVENTORY_FULL]" },
    { status: "cancelled", error: "[INVENTORY_FULL]" },
  ] as const) {
    const completion = await run(scenarioTestContext({
      scenario: scenarioDefinitionSchema.parse({
        params: { action: "collect_block", input: {}, expect: { status: "failed", errorContains: "[INVENTORY_FULL]" } },
        goal: { kind: "completion" },
      }),
      call: async (action) => ({ action, durationMs: 1, result, summary: "runtime stopped" }),
    }));
    assert.equal(completion.status, "failed");
  }
});

// A met goal whose handoff was unsafe is succeeded with afterGoal; the scene asserts that text, and only that text.
test("an afterGoal expectation needs a succeeded result whose afterGoal holds the text", async () => {
  const cases: { result: ActionResult; passes: boolean }[] = [
    { result: { status: "succeeded", afterGoal: "[HUNT_UNSAFE_HANDOFF] Withdrawal: separated." }, passes: true },
    { result: { status: "succeeded" }, passes: false },
    { result: { status: "succeeded", afterGoal: "[HUNT_HANDOFF_INTERRUPTED] stopped" }, passes: false },
    { result: { status: "partial", error: "[HUNT_UNSAFE_HANDOFF] Withdrawal: separated." }, passes: false },
  ];
  for (const { result, passes } of cases) {
    const completion = await run(scenarioTestContext({
      scenario: scenarioDefinitionSchema.parse({
        params: { action: "collect_mob_drop", input: {}, expect: { status: "succeeded", afterGoalContains: "[HUNT_UNSAFE_HANDOFF]" } },
        goal: { kind: "completion" },
      }),
      call: async (action) => ({ action, durationMs: 1, result, summary: "hunt evidence" }),
    }));
    assert.equal(completion.status, passes ? "succeeded" : "failed", JSON.stringify(result));
    if (!passes) assert.match(completion.detail ?? "", /Expected succeeded with afterGoal containing "\[HUNT_UNSAFE_HANDOFF\]"/u);
  }
});

test("ordinary single-action scenarios still pass without an expectation", async () => {
  const completion = await run(scenarioTestContext({
    scenario: scenarioDefinitionSchema.parse({
      params: { action: "view_status", input: {} }, goal: { kind: "completion" },
    }),
    call: async (action) => ({ action, durationMs: 1, result: { status: "succeeded" }, summary: "observed" }),
  }));
  assert.deepEqual(completion, { status: "succeeded", detail: "observed" });
});

// A ride that can end in several honest ways (reached, or "the water ahead is not loaded" and back) is judged by the world goals.
test("a settled expectation takes a succeeded or failed result, but not a runtime failure or a cancel", async () => {
  const cases = [
    { result: { status: "succeeded" }, passes: true },
    { result: { status: "failed", error: "[NO_ROUTE] rode back" }, passes: true },
    { result: { status: "partial", error: "went part way" }, passes: true },
    { result: { kind: "runtime_failure", status: "failed", error: "[RUNTIME_PHYSICS_STALLED]" }, passes: false },
    { result: { status: "cancelled", error: "stopped" }, passes: false },
  ] as const;
  for (const { result, passes } of cases) {
    const completion = await run(scenarioTestContext({
      scenario: scenarioDefinitionSchema.parse({
        params: { action: "navigate", input: {}, expect: { status: "settled" } },
        goal: { kind: "completion" },
      }),
      call: async (action) => ({ action, durationMs: 1, result, summary: "navigate ended" }),
    }));
    assert.equal(completion.status, passes ? "succeeded" : "failed", JSON.stringify(result));
  }
});
