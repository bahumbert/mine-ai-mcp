import assert from "node:assert/strict";
import test from "node:test";
import { LavaPriceWaiver } from "./search-policy.js";

const A = { x: 0, y: 63, z: 0 };
const B = { x: 1, y: 63, z: 0 };

test("the unpriced search is owed once a feet cell, and is the next search alone", () => {
  const waiver = new LavaPriceWaiver();
  assert.equal(waiver.openFor(false, A), false, "a search that paid nothing is owed none");
  assert.equal(waiver.openFor(true, A), true);
  assert.deepEqual([waiver.owed, waiver.waived], [true, false], "owed until a search starts");
  waiver.searchStarts();
  assert.deepEqual([waiver.owed, waiver.waived], [true, true]);
  waiver.searchStarts();
  assert.equal(waiver.waived, true, "its answer was thrown away: the search that redoes it is unpriced too");
  waiver.answered();
  assert.deepEqual([waiver.owed, waiver.waived], [false, false]);
  waiver.searchStarts();
  assert.equal(waiver.waived, false, "the search after it, a plan-ahead included, pays again");
  assert.equal(waiver.openFor(true, A), false, "once a cell");
  assert.equal(waiver.openFor(true, B), true, "another cell is owed its own");
});
