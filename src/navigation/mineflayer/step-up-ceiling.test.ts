/** Ceiling classification around a step-up's takeoff: in-line ceilings, lateral ones, diagonal steps and unloaded cells. */
import assert from "node:assert/strict";
import test from "node:test";
import { stepUpCeilings, type CeilingBlock } from "./step-up-ceiling.js";
import { movementStep } from "../../test-support/navigation.js";

const AIR: CeilingBlock = { boundingBox: "empty", name: "air" };
const STONE: CeilingBlock = { boundingBox: "block", name: "stone" };
type Cell = readonly [number, number];

/** Stone and unloaded cells at the row two above the feet of a step-up from y 62; air elsewhere. */
function world(stone: readonly Cell[], unloaded: readonly Cell[] = []) {
  const at = (cells: readonly Cell[], x: number, z: number) => cells.some(([cx, cz]) => cx === x && cz === z);
  return (cell: { x: number; y: number; z: number }): CeilingBlock =>
    cell.y !== 64 ? AIR : at(unloaded, cell.x, cell.z) ? null : at(stone, cell.x, cell.z) ? STONE : AIR;
}

const east = movementStep("step_up", { x: 5, y: 62, z: 5 }, { x: 6, y: 63, z: 5 });
const south = movementStep("step_up", { x: 5, y: 62, z: 5 }, { x: 5, y: 63, z: 6 });
const diagonal = movementStep("step_up", { x: 5, y: 62, z: 5 }, { x: 6, y: 63, z: 6 });

// Offsets from the takeoff cell: `line` along the run (rear, takeoff, tread), `side` beside it.
const CASES = [
  { name: "east, wall beside the lane", step: east, stone: [[5, 4], [6, 4], [4, 6]], flags: [true, true] },
  { name: "south, wall beside the lane", step: south, stone: [[4, 5], [4, 6], [6, 4]], flags: [true, true] },
  { name: "east, open", step: east, stone: [], flags: [true, false] },
  { name: "south, open", step: south, stone: [], flags: [true, false] },
  { name: "east, ceiling over the rear run-up", step: east, stone: [[4, 5]], flags: [false, false] },
  { name: "east, ceiling over the takeoff", step: east, stone: [[5, 5]], flags: [false, false] },
  { name: "east, ceiling over the tread", step: east, stone: [[6, 5]], flags: [false, false] },
  { name: "south, ceiling over the tread", step: south, stone: [[5, 6]], flags: [false, false] },
  { name: "east, wall beside and ceiling over the run-up", step: east, stone: [[5, 4], [5, 5]], flags: [false, true] },
  { name: "diagonal, a corner ceiling", step: diagonal, stone: [[5, 4]], flags: [false, false] },
] as const;

for (const { name, step, stone, flags } of CASES) {
  test(`step-up ceilings: ${name}`, () => {
    assert.deepEqual(stepUpCeilings(step, world(stone)), { headBonkClear: flags[0], sideCeiling: flags[1] });
  });
}

test("step-up ceilings: an unloaded cell beside the lane is not a clear head", () => {
  assert.equal(stepUpCeilings(east, world([], [[5, 4]])).headBonkClear, false);
  assert.deepEqual(stepUpCeilings(east, world([[6, 4]], [[5, 4]])), { headBonkClear: false, sideCeiling: true });
});
