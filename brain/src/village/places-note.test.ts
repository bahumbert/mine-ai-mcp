import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { memoryNote, recall } from "../memory.ts";
import type { Position } from "../runtime-client.ts";
import type { HouseTold } from "./card.ts";
import { endWarehouse, freeTold, mergeFree, mergeWarehouse, takesPlaceOf,warehouseNoteOf,warehouseNoteOfRow, warehouseTold, type FreeHouses, type WarehouseNote } from "./places-note.ts";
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

test("village_places: a warehouse keeps when its plot was first reserved through the note's recall and a later word with none", () => {
  const built: WarehouseNote = { ...noteOf("Dirk", "built"), ready: false, begun: 1_000 };
  const recalled = recall([memoryNote({ kind: "village_places", warehouse: built }).context], { places: 1, lately: 1, farms: 1, times: 1 }).villagePlaces!;
  assert.equal(recalled.begun, 1_000);
  assert.equal(mergeWarehouse(recalled, noteOf("Dirk", "relayed")).begun, 1_000);
});

// The bounds of the one rule that two builders' words read in either order (rows.test.ts) do not reach.
for (const { when, incoming, current, taken } of [
  { when: "a builder's other door, relayed over relayed, reserved later", incoming: { ...noteOf("Dirk", "relayed", OTHER_DOOR), begun: 2 }, current: { ...noteOf("Dirk", "relayed"), begun: 1 }, taken: true },
  { when: "a builder's other door, relayed over relayed, reserved at the same time", incoming: { ...noteOf("Dirk", "relayed", OTHER_DOOR), begun: 1 }, current: { ...noteOf("Dirk", "relayed"), begun: 1 }, taken: false },
  { when: "a builder's other door, relayed over its own word, reserved later", incoming: { ...noteOf("Dirk", "relayed", OTHER_DOOR), begun: 2 }, current: { ...noteOf("Dirk", "told"), begun: 1 }, taken: false },
  { when: "a builder's other door, its own word, reserved earlier", incoming: { ...noteOf("Dirk", "told", OTHER_DOOR), begun: 1 }, current: { ...noteOf("Dirk", "told"), begun: 2 }, taken: true },
  { when: "another dimension, relayed over told", incoming: { ...noteOf("Ayla", "relayed", OTHER_DOOR), dimension: "overworld" }, current: { ...noteOf("Dirk", "told"), dimension: "the_nether" }, taken: false },
  { when: "another dimension, told over told", incoming: { ...noteOf("Ayla", "told", OTHER_DOOR), dimension: "overworld" }, current: { ...noteOf("Dirk", "told"), dimension: "the_nether" }, taken: true },
  { when: "two ready ones with no time to tell them apart", incoming: noteOf("Ayla", "told", OTHER_DOOR), current: noteOf("Dirk", "told"), taken: false },
]) {
  test(`village_places: ${when}: ${taken ? "taken over the one noted" : "the one noted stays"}`, () => {
    assert.equal(takesPlaceOf(incoming, current), taken);
  });
}

test("village_places: one warehouse told again keeps when it was reserved, whichever of the two words has it", () => {
  const timed = (source: WarehouseNote["source"]): WarehouseNote => ({ ...noteOf("Dirk", source), begun: 1_000 });
  assert.equal(mergeWarehouse(timed("relayed"), noteOf("Dirk", "told")).begun, 1_000, "the builder's word has none");
  assert.equal(mergeWarehouse(noteOf("Dirk", "built"), timed("relayed")).begun, 1_000, "the builder's word noted has none");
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

/** A free house of `builder` at `door`, as a card tells it; `template` tells two words apart. */
function freeOf(builder: string, door: Position = DOOR, template = "medieval-small"): HouseTold {
  return { builder, door, facing: "south", ...plotBox("home", door), template, materials: {} };
}
const NONE: FreeHouses = { houses: [], ended: [] };
const told = (teller: string, houses: readonly HouseTold[] = [], ended: FreeHouses["ended"] = []) => ({ teller, self: "Ayla", dimension: "minecraft:overworld", houses, ended });

test("free houses: a told one is kept with its dimension, the builder's word wins over a relayed one, the bot's own is never taken from another", () => {
  const relayed = mergeFree(NONE, told("Bo", [freeOf("Dirk", DOOR, "relayed"), freeOf("Ayla", OTHER_DOOR)]));
  assert.deepEqual(relayed.houses, [{ ...freeOf("Dirk", DOOR, "relayed"), dimension: "minecraft:overworld" }]);
  const builders = mergeFree(relayed, told("Dirk", [freeOf("Dirk", DOOR, "built")]));
  assert.deepEqual(builders.houses.map((house) => house.template), ["built"]);
  assert.deepEqual(mergeFree(builders, told("Bo", [freeOf("Dirk", DOOR, "relayed")])), builders);
  assert.equal(mergeFree(builders, told("Dirk", [freeOf("Dirk", DOOR, "built")])), builders, "nothing new: the same object");
});

test("free houses: an end drops that builder's house at that door only, is kept to be passed on, and a relay of it is not taken again", () => {
  const kept = mergeFree(NONE, told("Dirk", [freeOf("Dirk"), freeOf("Dirk", OTHER_DOOR)]));
  const other = mergeFree(kept, told("Theo", [], [{ ended: DOOR, builder: "Theo" }]));
  assert.equal(other.houses.length, 2, "another builder's end");
  const ended = mergeFree(kept, told("Dirk", [], [{ ended: DOOR, builder: "Dirk" }]));
  assert.deepEqual(ended.houses.map((house) => house.door), [OTHER_DOOR]);
  assert.deepEqual(ended.ended, [{ ended: DOOR, builder: "Dirk" }]);
  assert.deepEqual(mergeFree(ended, told("Bo", [freeOf("Dirk")])).houses.map((house) => house.door), [OTHER_DOOR], "a stale relay");
  const again = mergeFree(ended, told("Dirk", [freeOf("Dirk")]));
  assert.equal(again.houses.length, 2, "the builder built at that door again");
  assert.deepEqual(again.ended, []);
  const own: FreeHouses = { houses: [freeOf("Ayla")], ended: [] };
  assert.deepEqual(mergeFree(own, told("Bo", [], [{ ended: DOOR, builder: "Ayla" }])).houses, own.houses, "its own never ends on another's word");
});

test("free houses: a builder's word is passed on without the mark that the builder told it", () => {
  const heard = mergeFree(NONE, told("Dirk", [freeOf("Dirk")]));
  assert.deepEqual(freeTold(heard, "minecraft:overworld"), [freeOf("Dirk")]);
});

