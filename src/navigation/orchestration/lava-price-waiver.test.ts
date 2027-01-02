import assert from "node:assert/strict";
import test from "node:test";
import { LavaPriceWaiver } from "./search-policy.js";

const A = { x: 0, y: 63, z: 0 };
const B = { x: 1, y: 63, z: 0 };

/** The mark's three parts: the feet cell, the goal revision and the world revision. */
const open = (waiver: LavaPriceWaiver, paid: boolean, feet = A, goal = "g1", world = 1) => waiver.openFor(paid, feet, goal, world);

test("the unpriced search is owed once a question (cell, goal, world), and is the next search alone", () => {
  const waiver = new LavaPriceWaiver();
  assert.equal(open(waiver, false), false, "a search that paid nothing is owed none");
  assert.equal(open(waiver, true), true);
  assert.deepEqual([waiver.owed, waiver.waived], [true, false], "owed until a search starts");
  waiver.searchStarts();
  assert.deepEqual([waiver.owed, waiver.waived], [true, true]);
  waiver.searchStarts();
  assert.equal(waiver.waived, true, "its answer was thrown away: the search that redoes it is unpriced too");
  waiver.answered();
  assert.deepEqual([waiver.owed, waiver.waived], [false, false]);
  waiver.searchStarts();
  assert.equal(waiver.waived, false, "the search after it, a plan-ahead included, pays again");
  assert.equal(open(waiver, true), false, "once a question");
  for (const [name, feet, goal, world] of [
    ["another cell", B, "g1", 1],
    ["another goal revision", A, "g2", 1],
    ["another world revision", A, "g1", 2],
  ] as const) {
    assert.equal(open(waiver, true, feet, goal, world), true, `${name} is owed its own`);
    waiver.searchStarts();
    waiver.answered();
  }
});
