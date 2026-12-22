// The one text of a cell for a walk's answer: each number named by its axis (plan 2026-12-20-ranching-r1-fixes-a3 task a3-1).
import assert from "node:assert/strict";
import test from "node:test";
import { placeText } from "./place-text.js";

test("a cell is named by its axes, a negative y keeping its sign: x=-476 y=82 z=174 and x=3 y=-12 z=0", () => {
  assert.equal(placeText({ x: -476, y: 82, z: 174 }), "x=-476 y=82 z=174");
  assert.equal(placeText({ x: 3, y: -12, z: 0 }), "x=3 y=-12 z=0");
});
