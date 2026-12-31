// Tests the wait before each try to join again after a lost connection: 5 s doubling to 5 min, plus a random 0 to 5 s.
import assert from "node:assert/strict";
import { test } from "node:test";
import { reconnectDelayMs } from "./reconnect-policy.js";

test("with a random draw of 0 the wait doubles from 5 s and stops at 5 min", () => {
  const waits = [1, 2, 3, 4, 5, 6, 7, 8].map((attempt) => reconnectDelayMs(attempt, () => 0));
  assert.deepEqual(waits, [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
});

test("a random draw of 1 adds the full 5 s to the wait", () => {
  assert.equal(reconnectDelayMs(1, () => 1), 10_000);
  assert.equal(reconnectDelayMs(8, () => 1), 305_000);
});

test("the wait is rounded to a whole millisecond", () => {
  assert.equal(reconnectDelayMs(1, () => 0.00001), 5_000);
  assert.equal(reconnectDelayMs(1, () => 0.00013), 5_001);
});
