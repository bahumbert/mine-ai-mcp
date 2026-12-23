import assert from "node:assert/strict";
import test from "node:test";
import { fastestPace, firstRipeIn, isWatered } from "./growth-rule.ts";

test("the fastest cell's pace of each plot size", () => {
  for (const [size, watered, want] of [
    [3, true, 0.10986],
    [5, true, 0.14648],
    [7, true, 0.14648],
    [9, true, 0.14648],
    [3, false, 0.05170],
    [5, false, 0.06278],
    [7, false, 0.06761],
    [9, false, 0.06761],
  ] as const) assert.ok(Math.abs(fastestPace(size, watered) - want) < 0.0001, `${size} ${watered}`);
});

test("a tend is dry only when the water is gone and farmland is dry", () => {
  assert.equal(isWatered({ water: 1, dryFarmland: 8 }), true);
  assert.equal(isWatered({ water: 0, dryFarmland: 3 }), false);
  assert.equal(isWatered({ water: 0, dryFarmland: 0 }), true);
  assert.equal(isWatered({ dryFarmland: 8 }), true);
  assert.equal(isWatered({}), true);
});

test("the first-ripe estimate follows the fastest cell", () => {
  for (const [size, watered, want] of [
    [3, true, 39.63],
    [5, true, 29.73],
    [3, false, 84.22],
  ] as const) assert.ok(Math.abs(firstRipeIn(size, watered, 0, 7) - want) < 0.01, `${size} ${watered}`);
  assert.equal(firstRipeIn(3, true, 6.5, 7), 0);
  assert.equal(firstRipeIn(3, true, 7, 7), 0);
  assert.equal(firstRipeIn(3, true, 8, 7), 0);
});
