// Which rows are the old land of a moved bot (collaboration S2b, spec D8): the own plots joined to the replaced home's door,
// outside the land it works, and the boxes it built on them.
import assert from "node:assert/strict";
import test from "node:test";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import type { UnfinishedHouse } from "../skills.ts";
import { plotBox, type PlotKind } from "../../../src/world/plots.ts";
import { chest, known } from "../skills/chest-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { forgetReleased, forgetReleasedAt, oldLand, readOldChests, releaseOrder } from "./old-land.ts";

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

/** A margin a killed leveling left: from the old farm (x 11..23) east, over ground the bot never built on. */
const margin: ProtectedArea = { regionId: 8, label: "leveling 9x9", owner: "Dirk", min: { x: 20, y: 56, z: -8 }, max: { x: 40, y: 72, z: 8 }, dimension: "overworld" };

test("a leveling margin left on the old land is given back with it, and no chest only it holds is read", async () => {
  const runtime = new FakeRuntime();
  // One chest on the old farm, one that only the margin holds: a neighbour's, for all the bot knows.
  runtime.containers = [known(chest({ x: 17, y: 64, z: 0 })), known(chest({ x: 30, y: 64, z: 0 }))];
  const rows = [...ROWS, margin];
  const old = oldLand(rows, "Dirk", DIM, moved, OLD);
  assert.deepEqual(ids(old), [1, 2, 3, 8]);
  assert.deepEqual((await readOldChests(runtime, old, rows, "Dirk", DIM)).map((found) => found.x), [17]);
});

test("a margin is no land of the bot's own standing on a released spot: the home note there is dropped", async () => {
  const over: ProtectedArea = { ...margin, min: { x: -8, y: 56, z: -8 } };
  const recalled = recalledWith({ released: { doors: [OLD], centres: [] }, home: { door: OLD } });
  const kept = await forgetReleasedAt(recalled, { readProtectedRegions: async () => ({ values: [over], complete: true }) }, "Dirk");
  assert.equal(kept.home, null);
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

/** A warehouse of its own beside the old home, on its west side (its box from the rule). */
const oldWarehouse = plot(4, "warehouse", { x: -17, y: 64, z: 0 }, "Dirk");

test("a warehouse of your own beside the old home is not old land: it stays protected", () => {
  assert.deepEqual(ids(oldLand([...ROWS, oldWarehouse], "dirk", DIM, moved, OLD)), [1, 2, 3]);
});

// Recall after a release (spec D8 step 4): the notes that name released land are dropped, by the plot kind each sits on.
const RELEASED = { doors: [OLD], centres: [OLD, { x: 17, y: 64, z: 0 }, { x: -30, y: 64, z: 0 }] };
const pen = (x: number, z: number) => ({ box: { min: { x: x - 3, y: 64, z: z - 3 }, max: { x: x + 3, y: 68, z: z + 3 } } });
function recalledWith(overrides: { home?: { door: Position } | null; places?: { house?: { door: Position } }[]; farms?: { centre: Position }[]; pens?: { box: { min: Position; max: Position } }[]; released?: typeof RELEASED | null; unfinished?: UnfinishedHouse | null }) {
  return {
    haul: overrides.released === null ? null : { released: overrides.released ?? RELEASED },
    home: overrides.home === undefined ? { door: NEW } : overrides.home,
    places: overrides.places ?? [],
    farms: overrides.farms ?? [],
    pens: overrides.pens ?? [],
    unfinished: overrides.unfinished ?? null,
  };
}

test("recall drops the farm, pen and home notes that stand on released plots and keeps the others", () => {
  const kept = forgetReleased(recalledWith({
    home: { door: OLD },
    farms: [{ centre: { x: 17, y: 64, z: 0 } }, { centre: { x: 30, y: 64, z: 0 } }],
    pens: [pen(-30, 0), pen(-100, 0)],
  }));
  assert.equal(kept.home, null);
  assert.deepEqual(kept.farms.map((farm) => farm.centre.x), [30]);
  assert.deepEqual(kept.pens.map((item) => item.box.min.x), [-103]);
});

test("a farm at the edge of a released farm plot is dropped and one a block past it is kept", () => {
  const kept = forgetReleased(recalledWith({ farms: [{ centre: { x: 23, y: 64, z: 0 } }, { centre: { x: 24, y: 64, z: 0 } }] }));
  assert.deepEqual(kept.farms.map((farm) => farm.centre.x), [24]);
});

test("with no haul note, or none released, recall keeps every farm", () => {
  const farms = [{ centre: { x: 17, y: 64, z: 0 } }];
  assert.deepEqual(forgetReleased(recalledWith({ farms, released: null })).farms, farms);
  assert.deepEqual(forgetReleased(recalledWith({ farms, released: { doors: [], centres: [] } })).farms, farms);
});

test("recall drops the own house named at a released door, and keeps the one at a door not released", () => {
  const kept = forgetReleased(recalledWith({ places: [{ house: { door: OLD } }, { house: { door: NEW } }, {}] }));
  assert.deepEqual(kept.places.map((place) => place.house?.door ?? null), [NEW, null]);
});

test("recall drops an unfinished home of the bot's own on a released door, and keeps one for another or on standing land", () => {
  const note = { kind: "small medieval house", site: { door: OLD, facing: "north" as const }, part: 1, owner: "Dirk" };
  assert.equal(forgetReleased(recalledWith({ unfinished: note }), [], "dirk").unfinished, null);
  for (const [unfinished, standing] of [[{ ...note, owner: "Ayla" }, []], [{ ...note, as: "warehouse" as const }, []], [{ ...note, structure: "wall" as const }, []], [note, [plot(40, "home", OLD, "Dirk")]]] as const) {
    assert.equal(forgetReleased(recalledWith({ unfinished }), standing, "dirk").unfinished, unfinished);
  }
});

test("a farm note on a released spot that the bot's own standing land covers is kept", () => {
  const farms = [{ centre: { x: 17, y: 64, z: 0 } }];
  assert.deepEqual(forgetReleased(recalledWith({ farms }), [plot(40, "farm", { x: 17, y: 64, z: 0 }, "Dirk")]).farms, farms);
});

test("restart reads the own land the world holds: a farm rebuilt on a released spot is kept", async () => {
  const farms = [{ centre: { x: 17, y: 64, z: 0 } }];
  const standing = [plot(40, "farm", { x: 17, y: 64, z: 0 }, "Dirk")];
  const kept = await forgetReleasedAt(recalledWith({ farms }), { readProtectedRegions: async () => ({ values: standing, complete: true }) }, "dirk");
  assert.deepEqual(kept.farms, farms);
});

test("restart with the land unreadable drops the released notes as if nothing stood", async () => {
  const kept = await forgetReleasedAt(recalledWith({ farms: [{ centre: { x: 17, y: 64, z: 0 } }] }), { readProtectedRegions: async () => { throw new Error("down"); } }, "Dirk");
  assert.deepEqual(kept.farms, []);
});

// Give-back order (spec D8 step 4): a chain of farms joined to the home, given in store order shuffled.
test("the old land is given back box first, then farthest plot from the door, the door's plot last", () => {
  const far = plot(5, "farm", { x: 43, y: 64, z: 0 }, "Dirk");
  const mid = plot(4, "farm", { x: 30, y: 64, z: 0 }, "Dirk");
  const near = plot(2, "farm", { x: 17, y: 64, z: 0 }, "Dirk");
  assert.deepEqual(releaseOrder([far, oldHome, mid, near, oldHouse], OLD).map((area) => area.regionId), [3, 5, 4, 2, 1]);
});
