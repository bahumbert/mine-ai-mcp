import assert from "node:assert/strict";
import test from "node:test";
import { actionOutputSchema, actionResultSchema } from "./action.js";

const outputSchema = actionOutputSchema("x", actionResultSchema({}));
const resultSchema = actionResultSchema({});

test("an action output refuses a negative duration", () => {
  const output = { action: "x", durationMs: -1, result: { status: "succeeded" } };
  assert.equal(outputSchema.safeParse(output).success, false);
  assert.equal(outputSchema.safeParse({ ...output, durationMs: 0 }).success, true);
});

test("a succeeded result may carry afterGoal; the other statuses refuse it", () => {
  assert.equal(resultSchema.safeParse({ status: "succeeded", afterGoal: "x" }).success, true);
  assert.equal(resultSchema.safeParse({ status: "failed", error: "e", afterGoal: "x" }).success, false);
});
