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
  assert.match(first.status === "failed" ? first.error : "", /1 have a full block on all six sides, [^(]*until a block beside one is dug out \(dirt at 3,63,0\)/u);

  world.put(BURIED.offset(0, 1, 0), "air");
  const second = await buildStructure(world.bot, SWAP, {}, world.physics);
  assert.equal(second.status, "succeeded");
  assert.equal(world.bot.blockAt(BURIED)?.name, "cobblestone");
});

// Only the classification is judged here: what a partial side lets the eye see is the dig's own sight test.
for (const { title, above, asked } of [
  { title: "a cell with one side that is not a full block is not called covered", above: "oak_slab", asked: "cobblestone" },
  { title: "a covered cell asked to be air is not called covered: it is a cell to dig", above: "stone", asked: "air" },
]) {
  test(title, async () => {
    const world = buriedScene();
    world.put(BURIED.offset(0, 1, 0), above);
    const result = await buildStructure(world.bot, { cells: [{ x: 3, y: 63, z: 0, blockName: asked }], removeWrongBlocks: true }, {}, world.physics);
    assert.equal(result.status, "succeeded");
    assert.equal(world.bot.blockAt(BURIED)?.name, asked);
  });
}

/**
 * The cell under a door (village run J1): one cell open from above, a cell on each side that shows a face only through it,
 * the two under stone.
 */
function underDoorScene() {
  const world = structureWorld();
  const sides = [BURIED.offset(-1, 0, 0), BURIED.offset(1, 0, 0)];
  for (const cell of [BURIED, ...sides]) {
    world.put(cell, "dirt");
    world.put(cell.offset(0, -1, 0), "stone");
  }
  for (const cell of sides) world.put(cell.offset(0, 1, 0), "stone");
  const cells = [BURIED, ...sides];
  const request: BuildStructureRequest = { cells: cells.map(({ x, y, z }) => ({ x, y, z, blockName: "cobblestone" })), removeWrongBlocks: true };
  const standing = () => cells.map((cell) => world.bot.blockAt(cell)!.name);
  return { ...world, request, standing };
}

/** `physics` with `after` run once each dig has answered, told how many of the scene's cells are open. */
function watchingDigs(scene: ReturnType<typeof underDoorScene>, after: (open: number) => void) {
  return {
    ...scene.physics,
    breakInPlace: async (options: Parameters<typeof scene.physics.breakInPlace>[0]) => {
      const dug = await scene.physics.breakInPlace(options);
      after(scene.standing().filter((name) => name === "air").length);
      return dug;
    },
  };
}

test("the cells only a dug cell shows are dug before it is filled again, one at a time beside it: all are swapped", async () => {
  const scene = underDoorScene();
  const open: number[] = [];
  const result = await buildStructure(scene.bot, scene.request, {}, watchingDigs(scene, (count) => open.push(count)));
  assert.equal(result.status, "succeeded", JSON.stringify(result.structure?.left));
  assert.deepEqual(scene.standing(), ["cobblestone", "cobblestone", "cobblestone"]);
  assert.equal(Math.max(...open), 2);
});

// A cancel or a death mid-swap leaves what is dug open; the same call must still reach every cell.
test("a call cancelled with two cells open leaves the third as it was, and the next call swaps all three", async () => {
  const scene = underDoorScene();
  const cancel = new AbortController();
  const stopping = watchingDigs(scene, (open) => { if (open === 2) cancel.abort(new Error("cancelled")); });
  await assert.rejects(buildStructure(scene.bot, scene.request, { signal: cancel.signal }, stopping), /cancelled/u);
  assert.deepEqual(scene.standing().toSorted(), ["air", "air", "dirt"]);
  const next = await buildStructure(scene.bot, scene.request, {}, scene.physics);
  assert.equal(next.status, "succeeded", JSON.stringify(next.structure?.left));
  assert.deepEqual(scene.standing(), ["cobblestone", "cobblestone", "cobblestone"]);
});
