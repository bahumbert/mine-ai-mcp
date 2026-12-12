/**
 * The shore search of a ground target on water (`shoreNear`): pinned as it behaved before `landNear` was shared with
 * `open_floor` (plan 2026-12-11-l5-death-trips-a2 Task 1). Run against the old file these cases pass too.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, type FakeCell } from "../../test-support/fake-bot/index.js";
import { shoreNear } from "./target-ground.js";

/** Solid ground up to y 119, with a lake of water (y 115 to 120) over the box. */
function lake(from: readonly [number, number], to: readonly [number, number]) {
  const cells: Record<string, FakeCell> = {};
  for (let x = from[0]; x <= to[0]; x++) for (let y = 115; y <= 120; y++) for (let z = from[1]; z <= to[1]; z++) cells[`${x},${y},${z}`] = "water";
  return createFakeBot({ groundY: 119, cells }).bot;
}

test("a solid column is its own shore", () => {
  assert.deepEqual(shoreNear(createFakeBot({ groundY: 119 }).bot, { x: 3, z: 0 }), { x: 3, z: 0 });
});

test("a column with several floors (ambiguous) is its own shore", () => {
  const { bot } = createFakeBot({ groundY: 119, cells: { "3,66,0": "air", "3,67,0": "air" } });
  assert.deepEqual(shoreNear(bot, { x: 3, z: 0 }), { x: 3, z: 0 });
});

test("a lake column goes to the nearest dry column by distance, not by ring order", () => {
  // Land 6 blocks east along z 0; the lake ends at z -8 and 8, so no land is nearer on any other side.
  assert.deepEqual(shoreNear(lake([-17, -8], [8, 8]), { x: 3, z: 0 }), { x: 9, z: 0 });
});

test("two shores at the same distance: the first one the ring search meets, the west one", () => {
  assert.deepEqual(shoreNear(lake([-2, -8], [8, 8]), { x: 3, z: 0 }), { x: -3, z: 0 });
});

test("no dry column within the reach: null, and the reach is a parameter", () => {
  const bot = lake([-12, -12], [18, 12]);
  assert.equal(shoreNear(bot, { x: 3, z: 0 }), null);
  assert.deepEqual(shoreNear(lake([-17, -8], [8, 8]), { x: 3, z: 0 }, 5), null);
});
