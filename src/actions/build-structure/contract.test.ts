import assert from "node:assert/strict";
import test from "node:test";
import { BUILD_STRUCTURE_DESCRIPTION, buildStructureResultSchema, parseBuildStructureRequest } from "./contract.js";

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

test("refill_route_digs parses to a flag, false when absent", () => {
  const block = { x: 1, y: 64, z: 1, block_name: "cobblestone" };
  assert.equal(parseBuildStructureRequest({ blocks: [block] }).refillRouteDigs, false);
  assert.equal(parseBuildStructureRequest({ blocks: [block], refill_route_digs: true }).refillRouteDigs, true);
});

test("village_wall parses to a flag, absent unless asked, and the description names it", () => {
  const block = { x: 1, y: 64, z: 1, block_name: "cobblestone" };
  assert.equal(parseBuildStructureRequest({ blocks: [block] }).villageWall, undefined);
  assert.equal(parseBuildStructureRequest({ blocks: [block], village_wall: false }).villageWall, undefined);
  assert.equal(parseBuildStructureRequest({ blocks: [block], village_wall: true }).villageWall, true);
  assert.match(BUILD_STRUCTURE_DESCRIPTION, /village_wall/u);
});

test("a holes audit reports at least one dug cell; zero dug is refused", () => {
  const holes = { dug: 1, filled: 0, left: [{ x: 9, y: 63, z: 2, reason: "not_filled" }], leftCount: 1 };
  assert.equal(buildStructureResultSchema.safeParse({ status: "succeeded", structure: { ...structure, holes } }).success, true);
  assert.equal(
    buildStructureResultSchema.safeParse({ status: "succeeded", structure: { ...structure, holes: { ...holes, dug: 0 } } }).success,
    false,
  );
});
