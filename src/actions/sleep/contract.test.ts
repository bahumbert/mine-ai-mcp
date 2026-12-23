import assert from "node:assert/strict";
import test from "node:test";
import { sleepResultSchema } from "./contract.js";

const sleep = { asleep: true, morning: true, respawnSet: true, timeOfDay: 0, placedBed: false, observation: "Woke up." };

test("a succeeded sleep result may carry afterGoal; a failed one refuses it", () => {
  assert.equal(sleepResultSchema.safeParse({ status: "succeeded", sleep, afterGoal: "x" }).success, true);
  assert.equal(sleepResultSchema.safeParse({ status: "succeeded", sleep }).success, true);
  assert.equal(sleepResultSchema.safeParse({ status: "failed", error: "e", sleep, afterGoal: "x" }).success, false);
});
