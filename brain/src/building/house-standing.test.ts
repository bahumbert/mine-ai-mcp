// Tests whether a spot still holds a house: the walls and the room of the plans a house may have, read from the world.
import test from "node:test";
import assert from "node:assert/strict";
import { BodyDown } from "../body-down.ts";
import { FakeRuntime } from "../testing.ts";
import { DOORS_TAG } from "../skills/house-parts.ts";
import type { Position } from "../runtime-client.ts";
import { DIG_ROLE, FACINGS } from "./blueprint.ts";
import { planTemplate, siteAt, type HousePlan, type Site } from "./plan.ts";
import { TEMPLATES, templateFor, type Template } from "./templates.ts";
import { houseStands, takenMarks } from "./house-standing.ts";

const DOOR: Position = { x: 8, y: 64, z: 8 };
const DIMENSION = "overworld";
const STARTER = [...TEMPLATES.values()].find((template) => template.starter === true)!;
const starters = [...TEMPLATES.values()].filter((template) => template.starter === true);
const KEY = (cell: Position) => `${cell.x},${cell.y},${cell.z}`;

/** The plan of `template` at `door` facing `facing`, with the door and the sign left out, as the standing check judges it. */
function planAt(template: Template, facing: Site["facing"] | undefined, door: Position = DOOR): HousePlan {
  return planTemplate(template, siteAt(door, null, facing), {}, {}, [], { door: false, sign: false });
}
/** The plan's cells at the door's two heights. */
const atHeights = (plan: HousePlan, door: Position = DOOR) => plan.cells.filter((cell) => cell.y === door.y || cell.y === door.y + 1);
const wallsOf = (plan: HousePlan, door: Position = DOOR) => atHeights(plan, door).filter((cell) => cell.role !== DIG_ROLE);
const roomOf = (plan: HousePlan, door: Position = DOOR) => atHeights(plan, door).filter((cell) => cell.role === DIG_ROLE && !(cell.x === door.x && cell.z === door.z));

/** Fills the given cells of the world with cobblestone (a full block). */
function fill(runtime: FakeRuntime, cells: readonly Position[], block = "cobblestone"): void {
  for (const cell of cells) runtime.world.set(KEY(cell), block);
}
/** A house's walls filled from the plan `template` at `DOOR` facing `facing`. */
function buildWalls(runtime: FakeRuntime, template: Template, facing: Site["facing"], door: Position = DOOR): void {
  fill(runtime, wallsOf(planAt(template, facing, door), door));
}

test("flat ground with nothing built is not a house", async () => {
  const runtime = new FakeRuntime();
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), false);
});

test("5 of the 9 wall cells at each height is a house; 9 and 4 at the two heights is not", async () => {
  const plan = planAt(STARTER, "north");
  const low = wallsOf(plan).filter((cell) => cell.y === DOOR.y);
  const high = wallsOf(plan).filter((cell) => cell.y === DOOR.y + 1);
  assert.equal(low.length, 9);
  assert.equal(high.length, 9);

  const even = new FakeRuntime();
  fill(even, [...low.slice(0, 5), ...high.slice(0, 5)]);
  assert.equal(await houseStands(even, DIMENSION, DOOR), true);

  // Walls counted together (13 of 18) would pass; each height must pass on its own.
  const uneven = new FakeRuntime();
  fill(uneven, [...low, ...high.slice(0, 4)]);
  assert.equal(await houseStands(uneven, DIMENSION, DOOR), false);
});

test("all walls filled with 6 of the 12 room cells filled is not a house; 5 filled is", async () => {
  const plan = planAt(STARTER, "north");
  const room = roomOf(plan);
  assert.equal(room.length, 12);

  const six = new FakeRuntime();
  buildWalls(six, STARTER, "north");
  fill(six, room.slice(0, 6));
  assert.equal(await houseStands(six, DIMENSION, DOOR), false);

  const five = new FakeRuntime();
  buildWalls(five, STARTER, "north");
  fill(five, room.slice(0, 5));
  assert.equal(await houseStands(five, DIMENSION, DOOR), true);
});

test("a chest and a bed in 6 room cells count as open cells, not full ones", async () => {
  const runtime = new FakeRuntime();
  runtime.blockKindOverrides = { chest: { fullCube: false }, bed: { fullCube: false } };
  buildWalls(runtime, STARTER, "north");
  const room = roomOf(planAt(STARTER, "north"));
  fill(runtime, room.slice(0, 3), "chest");
  fill(runtime, room.slice(3, 6), "bed");
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), true);
});

test("a door block at the door cell is a house with no walls", async () => {
  const runtime = new FakeRuntime();
  fill(runtime, [DOOR], "oak_door");
  assert.ok(runtime.blockTags.oak_door?.includes(DOORS_TAG));
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), true);
});

test("walls of leaves are not a house", async () => {
  const runtime = new FakeRuntime();
  buildWalls(runtime, STARTER, "north");
  fill(runtime, wallsOf(planAt(STARTER, "north")), "oak_leaves");
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), false);
});

test("every starter, from its own plan, in each facing is seen without being asked", async () => {
  for (const template of starters) {
    for (const facing of FACINGS) {
      const runtime = new FakeRuntime();
      buildWalls(runtime, template, facing);
      assert.equal(await houseStands(runtime, DIMENSION, DOOR), true, `${template.id} facing ${facing}`);
    }
  }
});

test("a doorless starter is seen when the asked template is rustic-small, rustic-medium or hanok", async () => {
  for (const id of ["rustic-small", "rustic-medium", "hanok"]) {
    const runtime = new FakeRuntime();
    buildWalls(runtime, STARTER, "north");
    assert.equal(await houseStands(runtime, DIMENSION, DOOR, { template: templateFor(id)!, site: siteAt(DOOR, null, "south") }), true, id);
  }
});

test("a rustic-medium shell filled from its own plan is seen when asked", async () => {
  const template = templateFor("rustic-medium")!;
  const runtime = new FakeRuntime();
  buildWalls(runtime, template, "east");
  assert.equal(await houseStands(runtime, DIMENSION, DOOR, { template, site: siteAt(DOOR, null, "east") }), true);
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), false, "not judged without being asked: rustic-medium is no starter");
});

test("a house seen once stays a house while its cells are unloaded", async () => {
  const runtime = new FakeRuntime();
  buildWalls(runtime, STARTER, "north");
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), true);
  for (const cell of wallsOf(planAt(STARTER, "north"))) runtime.world.set(KEY(cell), "unloaded");
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), true);
});

test("a house seen in one dimension is not a house in another", async () => {
  const runtime = new FakeRuntime();
  buildWalls(runtime, STARTER, "north");
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), true);
  // The same cells, unloaded in the other dimension: nothing was seen there.
  for (const cell of wallsOf(planAt(STARTER, "north"))) runtime.world.set(KEY(cell), "unloaded");
  assert.equal(await houseStands(runtime, "the_nether", DOOR), false);
});

test("a house gone from loaded cells is no house, and stays none once its cells unload", async () => {
  const runtime = new FakeRuntime();
  buildWalls(runtime, STARTER, "north");
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), true);
  runtime.world.clear();
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), false);
  for (const cell of wallsOf(planAt(STARTER, "north"))) runtime.world.set(KEY(cell), "unloaded");
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), false);
});

test("a spot never seen with a house, unloaded, is not a house", async () => {
  const runtime = new FakeRuntime();
  for (const cell of wallsOf(planAt(STARTER, "north"))) runtime.world.set(KEY(cell), "unloaded");
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), false);
});

test("an empty area answered after a true read is still a house", async () => {
  const runtime = new FakeRuntime();
  buildWalls(runtime, STARTER, "north");
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), true);
  runtime.blocksIn = async () => ({ blocks: new Map(), kinds: {} });
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), true);
});

test("a read that throws an Error is not a house, unless the spot was seen with one", async () => {
  const runtime = new FakeRuntime();
  runtime.blocksIn = async () => { throw new Error("view failed"); };
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), false);

  const seen = new FakeRuntime();
  buildWalls(seen, STARTER, "north");
  assert.equal(await houseStands(seen, DIMENSION, DOOR), true);
  seen.blocksIn = async () => { throw new Error("view failed"); };
  assert.equal(await houseStands(seen, DIMENSION, DOOR), true);
});

test("a read that throws BodyDown is rethrown", async () => {
  const runtime = new FakeRuntime();
  runtime.blocksIn = async () => { throw new BodyDown(null, new Error("body gone")); };
  await assert.rejects(houseStands(runtime, DIMENSION, DOOR), BodyDown);
});

test("takenMarks counts each spot seen with a house once, and only grows", async () => {
  const runtime = new FakeRuntime();
  const before = takenMarks(runtime);
  buildWalls(runtime, STARTER, "north");
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), true);
  assert.equal(takenMarks(runtime), before + 1);
  assert.equal(await houseStands(runtime, DIMENSION, DOOR), true);
  assert.equal(takenMarks(runtime), before + 1);
});
