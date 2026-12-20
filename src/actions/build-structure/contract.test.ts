import assert from "node:assert/strict";
import test from "node:test";
import { buildStructureResultSchema } from "./contract.js";

const structure = {
  dimension: "overworld",
  cells: 1,
  correct: 1,
  placed: 1,
  dug: 0,
  wrong: 0,
  left: [],
  missing: [],
  passes: 1,
  complete: true,
};

test("a succeeded build result may carry afterGoal; a failed one refuses it", () => {
  assert.equal(buildStructureResultSchema.safeParse({ status: "succeeded", structure, afterGoal: "x" }).success, true);
  assert.equal(buildStructureResultSchema.safeParse({ status: "succeeded", structure }).success, true);
  assert.equal(
    buildStructureResultSchema.safeParse({ status: "failed", error: "e", structure: null, afterGoal: "x" }).success,
    false,
  );
});
