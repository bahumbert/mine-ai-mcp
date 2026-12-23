// One mapping of an action's answer to a step (plan 2026-12-20-goal-met-reads-done Task 5): succeeded is done, partial is part done, the rest failed.
import assert from "node:assert/strict";
import test from "node:test";
import type { ActOutcome } from "../body.ts";
import { afterGoalOf, answered, stepOf } from "./step-outcome.ts";

const outcome = (status: ActOutcome["status"], error: string | null = null, result?: Record<string, unknown>): ActOutcome =>
  ({ status, error, code: null, preempted: false, ...(result !== undefined && { result }) });

test("a succeeded answer is done: its afterGoal ends the detail, and without one only the done words and the extra parts stay", () => {
  const answer = outcome("succeeded", null, { afterGoal: "[HUNT_UNSAFE_HANDOFF] x" });
  assert.deepEqual(stepOf("collect_mob_drop", answer, "got 3 white_wool from sheep"), { status: "done", detail: "got 3 white_wool from sheep; after it: [HUNT_UNSAFE_HANDOFF] x" });
  assert.deepEqual(stepOf("eat_food", outcome("succeeded", null, { nothing: 1 }), (result) => `ate ${Object.keys(result as object).length}`, () => ["a part"]), { status: "done", detail: "ate 1; a part" });
  assert.deepEqual(stepOf("eat_food", outcome("succeeded"), "ate bread"), { status: "done", detail: "ate bread" });
});

test("a partial answer is part done: done, partly, and the error leads the detail", () => {
  const answer = outcome("partial", "[PICKUP_INCOMPLETE] Some items were left.");
  assert.deepEqual(stepOf("pick_up_items", answer, "picked up"), { status: "done", partly: true, detail: "part done: [PICKUP_INCOMPLETE] Some items were left." });
  assert.deepEqual(stepOf("pick_up_items", answer, "picked up", () => ["gained 1 dirt"]), { status: "done", partly: true, detail: "part done: [PICKUP_INCOMPLETE] Some items were left.; gained 1 dirt" });
  assert.deepEqual(stepOf("pick_up_items", outcome("partial"), "picked up"), { status: "done", partly: true, detail: "part done: pick_up_items partial" });
});

test("a failed, cancelled or refused answer is failed with the error, as before", () => {
  assert.deepEqual(stepOf("navigate", outcome("failed", "[NAVIGATION_NO_PATH] blocked"), "reached", () => ["a loss"]), { status: "failed", detail: "[NAVIGATION_NO_PATH] blocked; a loss" });
  assert.deepEqual(stepOf("navigate", outcome("cancelled"), "reached"), { status: "failed", detail: "navigate cancelled" });
  assert.deepEqual(stepOf("navigate", outcome("refused"), "reached"), { status: "failed", detail: "navigate refused" });
});

test("answered is true for succeeded and partial only", () => {
  assert.deepEqual((["succeeded", "partial", "failed", "cancelled", "refused"] as const).map((status) => answered(outcome(status))), [true, true, false, false, false]);
});

test("afterGoalOf reads a string afterGoal and nothing else", () => {
  assert.equal(afterGoalOf({ afterGoal: "x" }), "x");
  assert.equal(afterGoalOf({ afterGoal: 3 }), null);
  assert.equal(afterGoalOf({}), null);
  assert.equal(afterGoalOf(undefined), null);
});
