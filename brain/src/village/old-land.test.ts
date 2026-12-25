// Which rows are the old land of a moved bot (collaboration S2b, spec D8): the own plots joined to the replaced home's door,
// outside the land it works, and the boxes it built on them.
import assert from "node:assert/strict";
import test from "node:test";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { plotBox, type PlotKind } from "../../../src/world/plots.ts";
import { oldLand } from "./old-land.ts";

const OLD: Position = { x: 0, y: 64, z: 0 };
const NEW: Position = { x: 200, y: 64, z: 0 };
const DIM = "minecraft:overworld";

/** A stored plot row of `kind` at `centre`, its box from the rule, in the overworld. */
function plot(regionId: number, kind: PlotKind, centre: Position, owner: string, extra: { readonly landId?: number; readonly village?: true } = {}): ProtectedArea {
  const box = plotBox(kind, centre);
  return { regionId, label: kind, owner, min: box.min, max: box.max, plot: { kind, centre }, landId: extra.landId ?? regionId, dimension: "overworld", ...(extra.village && { village: true }) };
}

/** A built box (no plot) around `centre`. */
function box(regionId: number, centre: Position, owner: string): ProtectedArea {
  return { regionId, label: "house", owner, min: { x: centre.x - 3, y: centre.y - 1, z: centre.z - 3 }, max: { x: centre.x + 3, y: centre.y + 6, z: centre.z + 3 }, dimension: "overworld" };
}

const oldHome = plot(1, "home", OLD, "Dirk");
/** 17 east of the old home: its side touches it (home 21 wide, farm 13). */
const oldFarm = plot(2, "farm", { x: 17, y: 64, z: 0 }, "Dirk");
const oldHouse = box(3, OLD, "Dirk");
const newHome = plot(9, "home", NEW, "Dirk");
/** A base of its own far from both. */
const secondBase = plot(20, "home", { x: -200, y: 64, z: 0 }, "Dirk");
/** A member's village farm touching the old farm. */
const theirFarm = plot(30, "farm", { x: 30, y: 64, z: 0 }, "Theo", { village: true });
const ROWS = [oldHome, oldFarm, oldHouse, newHome, secondBase, theirFarm];

const moved = { door: NEW, dimension: DIM, moved: true as const };
const ids = (rows: readonly ProtectedArea[]) => rows.map((row) => row.regionId).sort((a, b) => a - b);

test("the old land is the own plots joined to the replaced door with the boxes built on them: no other base, no member's plot, no new land", () => {
  assert.deepEqual(ids(oldLand(ROWS, "dirk", DIM, moved, OLD)), [1, 2, 3]);
});

test("a village row of the bot's own, and a built box over the new land, are never old", () => {
  const rows = [...ROWS, plot(4, "farm", { x: -17, y: 64, z: 0 }, "Dirk", { village: true }), box(5, NEW, "Dirk"), box(6, OLD, "Theo")];
  assert.deepEqual(ids(oldLand(rows, "Dirk", DIM, moved, OLD)), [1, 2, 3]);
});

test("there is no old land for a home that did not move, with no noted door, or with the door back under the home (set_home)", () => {
  assert.deepEqual(oldLand(ROWS, "Dirk", DIM, { door: NEW, dimension: DIM }, OLD), []);
  assert.deepEqual(oldLand(ROWS, "Dirk", DIM, moved, null), []);
  assert.deepEqual(oldLand(ROWS, "Dirk", DIM, null, OLD), []);
  assert.deepEqual(oldLand(ROWS, "Dirk", DIM, { ...moved, door: OLD }, OLD), []);
});

test("there is no old land while the home stands on no plot (an empty worked land)", () => {
  assert.deepEqual(oldLand(ROWS, "Dirk", DIM, { ...moved, door: { x: 500, y: 64, z: 500 } }, OLD), []);
});

test("there is no old land in another dimension than the home's, or with no own home plot on the old door", () => {
  assert.deepEqual(oldLand(ROWS, "Dirk", "minecraft:the_nether", moved, OLD), []);
  assert.deepEqual(oldLand([oldFarm, oldHouse, newHome], "Dirk", DIM, moved, OLD), []);
});

test("a plot of the old base that touches the new land is worked, not old", () => {
  const beside = plot(7, "farm", { x: 183, y: 64, z: 0 }, "Dirk");
  assert.deepEqual(ids(oldLand([...ROWS, beside], "Dirk", DIM, moved, OLD)), [1, 2, 3]);
});
