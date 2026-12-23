// The one inside rule of a pen's box: the box grown by half a block on x and z (a fence's centre line), y as the cells.
import assert from "node:assert/strict";
import test from "node:test";
import { insideFenceLine } from "./pen-inside.js";

const BOX = { min: { x: 0, y: 64, z: 0 }, max: { x: 2, y: 66, z: 2 } };

// Each side of each bound: on the fence line (inside) and half a block past it (outside); y on the cell edges.
const CASES: [string, { x: number; y: number; z: number }, boolean][] = [
  ["x at the min fence line", { x: -0.5, y: 64, z: 1 }, true],
  ["x half a block past the min fence line", { x: -0.51, y: 64, z: 1 }, false],
  ["x at the max fence line", { x: 3.5, y: 64, z: 1 }, true],
  ["x half a block past the max fence line", { x: 3.51, y: 64, z: 1 }, false],
  ["z at the min fence line", { x: 1, y: 64, z: -0.5 }, true],
  ["z half a block past the min fence line", { x: 1, y: 64, z: -0.51 }, false],
  ["z at the max fence line", { x: 1, y: 64, z: 3.5 }, true],
  ["z half a block past the max fence line", { x: 1, y: 64, z: 3.51 }, false],
  ["y just under the min cell", { x: 1, y: 63.99, z: 1 }, false],
  ["y at the min cell", { x: 1, y: 64, z: 1 }, true],
  ["y inside the max cell", { x: 1, y: 66.99, z: 1 }, true],
  ["y at the cell above the max cell", { x: 1, y: 67, z: 1 }, false],
];

test("the inside rule: the box grown by half a block on x and z, both ends inclusive; y is the cells", () => {
  for (const [name, position, expected] of CASES) {
    assert.equal(insideFenceLine(position, BOX), expected, name);
  }
});
