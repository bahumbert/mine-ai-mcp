import assert from "node:assert/strict";
import test from "node:test";
import { containerRow } from "./bot-data-sql.ts";

test("containerRow sums a container's contents per item, in first-seen order", () => {
  const contents = JSON.stringify([
    { slot: 0, item: "cobblestone", count: 64 },
    { slot: 1, item: "cobblestone", count: 10 },
    { slot: 2, item: "dirt", count: 5 },
  ]);
  assert.deepEqual(containerRow([10, 64, -3, "chest", 27, 3, contents]), {
    x: 10,
    y: 64,
    z: -3,
    blockName: "chest",
    slotCount: 27,
    usedSlots: 3,
    items: [
      { item: "cobblestone", count: 74 },
      { item: "dirt", count: 5 },
    ],
  });
});

test("containerRow of a container opened empty has items [] (read, nothing in it)", () => {
  assert.deepEqual(containerRow([12, 64, 0, "chest", 27, 0, "[]"]), { x: 12, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] });
});

test("containerRow of a container never opened has null slots and no items field (not read)", () => {
  const row = containerRow([12, 64, 0, "barrel", null, null, null]);
  assert.deepEqual(row, { x: 12, y: 64, z: 0, blockName: "barrel", slotCount: null, usedSlots: 0 });
  assert.equal("items" in row, false);
});
