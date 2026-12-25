import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import type { Position } from "../runtime-client.ts";
import { endWarehouse, mergeWarehouse, warehouseNoteOf, warehouseNoteOfRow, warehouseTold, type WarehouseNote } from "./places-note.ts";
import { plotRow } from "./village-fixtures.test.ts";

const DOOR: Position = { x: 21, y: 64, z: 0 };
const OTHER_DOOR: Position = { x: 60, y: 64, z: 0 };

/** The warehouse of `builder` at `door`, as the builder's own word (`built`) or a relayed one (`relayed`). */
function noteOf(builder: string, source: WarehouseNote["source"], door: Position = DOOR): WarehouseNote {
  const box = plotBox("warehouse", door);
  return { builder, door, min: box.min, max: box.max, facing: "south", ready: true, source };
}

// Three bots: Dirk builds the warehouse, Ayla hosts the village (the host is not the builder), Bo is a member.
test("village_places: the builder's word wins over a relayed one, whichever comes first and at whichever door (Dirk built, Ayla and Bo relay)", () => {
  const built = noteOf("Dirk", "built");
  const relayedByAyla = noteOf("Dirk", "relayed");
  const relayedByBo = noteOf("Dirk", "relayed");
  assert.equal(mergeWarehouse(mergeWarehouse(built, relayedByAyla), relayedByBo), built, "builder first: the relays never replace it");
  assert.equal(mergeWarehouse(mergeWarehouse(relayedByAyla, built), relayedByBo), built, "relay first: the builder's word replaces it and the later relay keeps it");
  assert.equal(mergeWarehouse(built, noteOf("Ayla", "relayed", OTHER_DOOR)), built, "a relay at another door does not replace the builder's");
});

test("village_places: a row with no card gives the warehouse's door from its centre", () => {
  const row = plotRow(7, "warehouse", DOOR, "Dirk", { village: true });
  const note = warehouseNoteOfRow(row);
  assert.ok(note !== null);
  assert.deepEqual(note.door, DOOR, "the door is the row's centre");
  assert.equal(note.builder, "Dirk", "the row's owner is the builder");
  assert.equal(warehouseNoteOfRow(plotRow(8, "home", DOOR, "Dirk", { village: true })), null, "a home row is no warehouse");
});

test("village_places: a told warehouse keeps its builder, door, box, facing, template and stock, and tells them back", () => {
  const box = plotBox("warehouse", DOOR);
  const told = { builder: "Dirk", door: DOOR, facing: "east" as const, min: box.min, max: box.max, ready: false, template: "store", stock: [{ item: "oak_planks", count: 3 }] };
  const note = warehouseNoteOf(told, "told");
  assert.deepEqual(note, { builder: "Dirk", door: DOOR, facing: "east", min: box.min, max: box.max, ready: false, template: "store", stock: [{ item: "oak_planks", count: 3 }], source: "told" });
  assert.deepEqual(warehouseTold(note), { ...told, ready: false }, "the card tells the same warehouse back");
});

test("village_places: {ended} at the warehouse's door clears the note; another door's or another builder's does not", () => {
  const built = noteOf("Dirk", "built");
  assert.equal(endWarehouse(built, { ended: DOOR, builder: "Dirk" }), null, "the warehouse at the door is gone");
  assert.equal(endWarehouse(built, { ended: OTHER_DOOR, builder: "Dirk" }), built, "a warehouse at another door is kept");
  assert.equal(endWarehouse(built, { ended: DOOR, builder: "Ayla" }), built, "another builder's warehouse at that door has ended, not this one");
});

