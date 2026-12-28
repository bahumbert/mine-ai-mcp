import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { structureWorld } from "../../test-support/structure-world.js";
import { buildStructure } from "./build-structure.js";
import type { BuildStructureRequest } from "./contract.js";

/** A dirt cell in the stone floor's layer: the floor's stone beside it; the test puts a block under and over it. */
const BURIED = new Vec3(3, 63, 0);
const SWAP: BuildStructureRequest = { cells: [{ x: 3, y: 63, z: 0, blockName: "cobblestone" }], removeWrongBlocks: true };

function buriedScene() {
  const world = structureWorld();
  world.put(BURIED, "dirt");
  world.put(BURIED.offset(0, -1, 0), "stone");
  world.put(BURIED.offset(0, 1, 0), "stone");
  return world;
}

test("a cell with a full block on all six sides is named without a walk or a dig; with a block beside it gone, the same call swaps it", async () => {
  const world = buriedScene();
  const first = await buildStructure(world.bot, SWAP, {}, world.physics);
  assert.equal(first.status, "failed");
  assert.equal(world.routes.length, 0);
  assert.equal(world.bot.blockAt(BURIED)?.name, "dirt");
  assert.deepEqual(first.structure?.left, [{ reason: "covered_on_every_side", count: 1, named: [{ x: 3, y: 63, z: 0, holds: "dirt" }] }]);
  assert.match(first.status === "failed" ? first.error : "", /1 have a full block on all six sides, [^(]*until a block beside one is taken out \(dirt at 3,63,0\)/u);

  world.put(BURIED.offset(0, 1, 0), "air");
  const second = await buildStructure(world.bot, SWAP, {}, world.physics);
  assert.equal(second.status, "succeeded");
  assert.equal(world.bot.blockAt(BURIED)?.name, "cobblestone");
});

test("the build's own dig beside a covered cell opens it: both are swapped in one call", async () => {
  const world = buriedScene();
  const above = BURIED.offset(0, 1, 0);
  const result = await buildStructure(world.bot, { cells: [...SWAP.cells, { x: above.x, y: above.y, z: above.z, blockName: "air" }], removeWrongBlocks: true }, {}, world.physics);
  assert.equal(result.status, "succeeded");
  assert.equal(world.bot.blockAt(BURIED)?.name, "cobblestone");
});

// The cell under a door (village run J1): its two neighbours show a face only while it is dug out.
test("the cells only a dug cell shows are dug before that cell is filled again: all are swapped", async () => {
  const world = buriedScene();
  const open = BURIED.offset(-1, 0, 0);
  const far = BURIED.offset(1, 0, 0);
  for (const cell of [open, far]) world.put(cell, "dirt");
  world.put(far.offset(0, -1, 0), "stone");
  world.put(far.offset(0, 1, 0), "stone");
  const cells = [open, BURIED, far].map(({ x, y, z }) => ({ x, y, z, blockName: "cobblestone" }));
  const result = await buildStructure(world.bot, { cells, removeWrongBlocks: true }, {}, world.physics);
  assert.equal(result.status, "succeeded", JSON.stringify(result.structure?.left));
  assert.deepEqual([open, BURIED, far].map((cell) => world.bot.blockAt(cell)?.name), ["cobblestone", "cobblestone", "cobblestone"]);
});

// A slab, a door or a pane leaves a gap the eye may see through: only full cubes all round cover a cell.
test("a cell with one side that is not a full block is still worked", async () => {
  const world = buriedScene();
  world.put(BURIED.offset(0, 1, 0), "oak_slab");
  const result = await buildStructure(world.bot, SWAP, {}, world.physics);
  assert.equal(result.status, "succeeded");
  assert.equal(world.bot.blockAt(BURIED)?.name, "cobblestone");
});

test("a covered cell asked to be air is still walked to: a route may dig its way in", async () => {
  const world = buriedScene();
  const result = await buildStructure(world.bot, { cells: [{ x: 3, y: 63, z: 0, blockName: "air" }], removeWrongBlocks: true }, {}, world.physics);
  assert.equal(result.status, "succeeded");
  assert.equal(world.bot.blockAt(BURIED)?.name, "air");
});
