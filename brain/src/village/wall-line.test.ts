import assert from "node:assert/strict";
import test from "node:test";
import { innerRuns, plotEdges, stretches, wallLine } from "./wall-line.ts";
import { box, home, HOST, keys } from "./wall-fixtures.test.ts";

test("wallLine: one 21 x 21 plot has 80 line columns, all on its edge", () => {
  const line = wallLine([home(HOST)]);
  assert.equal(line.length, 80);
  for (const column of line) assert.ok(column.x === -10 || column.x === 10 || column.z === -10 || column.z === 10, `${column.x},${column.z} is inside`);
});

test("wallLine: two 21 x 21 plots side by side have 122 line columns, the shared side's inner columns off it", () => {
  const boxes = [home(HOST), home({ x: 21, y: 64, z: 0 })];
  const line = keys(wallLine(boxes));
  assert.equal(line.length, 122);
  for (let z = -9; z <= 9; z++) {
    assert.ok(!line.includes(`10,${z}`), `10,${z} is on the line`);
    assert.ok(!line.includes(`11,${z}`), `11,${z} is on the line`);
  }
  assert.ok(line.includes("10,-10"), "the shared side's end column is on the line");
});

test("wallLine: land columns around an enclosed hole are not on the line", () => {
  // A ring of four bars around a hole at x 3..7, z 3..7: the hole is closed, so its land neighbours stay off the line.
  const ring = [box(0, 0, 10, 2), box(0, 8, 10, 10), box(0, 3, 2, 7), box(8, 3, 10, 7)];
  const line = wallLine(ring);
  for (const column of line) {
    assert.ok(column.x === 0 || column.x === 10 || column.z === 0 || column.z === 10, `${column.x},${column.z} is only next to the hole`);
  }
  assert.ok(!keys(line).includes("3,2"), "the land cell beside the hole is on the line");
});

test("wallLine: an L shape has its concave corner on the line, with no diagonal slit", () => {
  const shape = [box(0, 0, 10, 4), box(0, 5, 4, 10)];
  const line = keys(wallLine(shape));
  assert.ok(line.includes("4,4"), "the concave corner column is not on the line");
  assert.ok(line.includes("5,4"), "the column beside the notch is not on the line");
  assert.ok(line.includes("4,5"), "the column above the notch is not on the line");
  assert.ok(!line.includes("2,2"), "an inner land column is on the line");
});

test("plotEdges and innerRuns: two plots side by side give 38 inner columns, in runs of at most 7, none on the line", () => {
  const boxes = [home(HOST), home({ x: 21, y: 64, z: 0 })];
  const line = new Set(keys(wallLine(boxes)));
  assert.equal(plotEdges(boxes).length, 160);
  const runs = innerRuns(boxes, wallLine(boxes));
  const inner = runs.flat();
  assert.equal(inner.length, 38);
  for (const run of runs) assert.ok(run.length <= 7, `a run of ${run.length} columns`);
  for (const column of inner) assert.ok(!line.has(`${column.x},${column.z}`), `${column.x},${column.z} is on the line`);
});

test("innerRuns: two plots stacked give runs along x, lengths 7,7,5 for each of the two inner rows", () => {
  const boxes = [home(HOST), home({ x: 0, y: 64, z: 21 })];
  const runs = innerRuns(boxes, wallLine(boxes));
  assert.deepEqual(runs.map((run) => run.length).sort((a, b) => a - b), [5, 5, 7, 7, 7, 7]);
});

test("stretches: gate columns are in no stretch, and a gate splits its run in two", () => {
  const boxes = [home(HOST)];
  const line = wallLine(boxes);
  const stretchList = stretches(boxes, line, [{ x: -7, z: -10 }]);
  const all = stretchList.flatMap((stretch) => stretch.columns.map((column) => `${column.x},${column.z}`));
  assert.ok(!all.includes("-7,-10"), "the gate is in a stretch");
  const before = stretchList.find((stretch) => stretch.columns.some((column) => column.x === -8 && column.z === -10));
  const after = stretchList.find((stretch) => stretch.columns.some((column) => column.x === -6 && column.z === -10));
  assert.ok(before !== undefined && after !== undefined && before !== after, "the gate did not split the run");
  for (const stretch of stretchList) assert.ok(stretch.columns.length <= 7, `${stretch.id} has ${stretch.columns.length} columns`);
});

test("stretches: cut at corners and at 7, the corner in the east-west run", () => {
  const boxes = [home(HOST)];
  const stretchList = stretches(boxes, wallLine(boxes), []);
  assert.equal(stretchList.length, 12);
  const corner = stretchList.find((stretch) => stretch.columns.some((column) => column.x === 10 && column.z === -10));
  assert.equal(corner?.side, "north");
  assert.ok(!corner?.columns.some((column) => column.x === 10 && column.z === -9), "the corner's run turns into the east run");
});

test("stretches: a farm beside a home gives 17 stretches, each on one side, of 3 or more columns", () => {
  const boxes = [home(HOST), box(11, -6, 23, 6)];
  const stretchList = stretches(boxes, wallLine(boxes), []);
  assert.deepEqual(stretchList.map((stretch) => stretch.id), [
    "east 10,-9", "east 10,7", "east 23,-5", "east 23,2",
    "north -10,-10", "north -3,-10", "north 10,-6", "north 17,-6", "north 4,-10",
    "south -10,10", "south -3,10", "south 10,6", "south 17,6", "south 4,10",
    "west -10,-2", "west -10,-9", "west -10,5",
  ]);
  assert.ok(stretchList.every((stretch) => stretch.columns.length >= 3), "a stretch is shorter than 3 columns");
});

test("stretches: a concave corner whose only outside neighbour is diagonal and north faces north", () => {
  // The notch x 5..10, z 0..3 is outside, so the corner 4,4 has only its diagonal 5,3 outside, to the north: its stretch
  // is the north run at z 4, not a south one.
  const boxes = [box(0, 0, 4, 10), box(5, 4, 10, 10)];
  const corner = stretches(boxes, wallLine(boxes), []).find((stretch) => stretch.columns.some((column) => column.x === 4 && column.z === 4));
  assert.equal(corner?.side, "north");
  assert.equal(corner?.id, "north 4,4");
});

test("stretches: an L shape gives 8 stretches, each on its outer side", () => {
  const boxes = [box(0, 0, 10, 4), box(0, 5, 4, 10)];
  const stretchList = stretches(boxes, wallLine(boxes), []);
  assert.deepEqual(stretchList.map((stretch) => stretch.id), [
    "east 10,1", "east 4,5", "north 0,0", "north 7,0", "south 0,10", "south 4,4", "west 0,1", "west 0,8",
  ]);
});

test("stretches: ids are stable under reordered input and equal for the same columns", () => {
  const boxes = [home(HOST)];
  const line = wallLine(boxes);
  const gates = [{ x: -7, z: -10 }, { x: 10, z: 0 }];
  const first = stretches(boxes, line, gates).map((stretch) => stretch.id);
  const reordered = stretches(boxes, [...line].reverse(), [...gates].reverse()).map((stretch) => stretch.id);
  assert.deepEqual(reordered, first);
  assert.ok(first.includes("north -10,-10"), `ids: ${first.join(" | ")}`);
});
