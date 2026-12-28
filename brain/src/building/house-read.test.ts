// A house cell nobody can see counts as the planned block (village run J1: a foundation under the walls shows no face).
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "../testing.ts";
import { readHouse } from "./house-read.ts";

const CELL = { x: 3, y: 63, z: 0, block: "cobblestone" };
const AT = "3,63,0";

/** The fake's flat dirt ground (top at y 63) with a block over the cell: a full block on all its six sides. */
function buried(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.world.set("3,64,0", "oak_planks");
  return runtime;
}

test("a full block with full blocks on all six sides counts as the planned block, and is told as unseen", async () => {
  const read = await readHouse(buried(), [CELL]);
  assert.equal(read?.world.get(AT), "cobblestone");
  assert.deepEqual(read?.unseen, ["dirt"]);
});

for (const { title, key, block, holds } of [
  { title: "a hidden cell that holds air is wrong", key: AT, block: "air", holds: "air" },
  { title: "a hidden cell that holds a liquid is wrong", key: AT, block: "water", holds: "water" },
  { title: "a hidden cell that holds a block that is not full is wrong", key: AT, block: "oak_slab", holds: "oak_slab" },
  { title: "a cell with a side dug since (a window, the ground beside it) is wrong again", key: "4,63,0", block: "air", holds: "dirt" },
  { title: "a cell with a side that is not a full block is wrong", key: "3,64,0", block: "glass_pane", holds: "dirt" },
  { title: "a cell beside one that is not loaded is not known to be hidden", key: "4,63,0", block: "unloaded", holds: "dirt" },
]) {
  test(title, async () => {
    const runtime = buried();
    runtime.world.set(key, block);
    const read = await readHouse(runtime, [CELL]);
    assert.equal(read?.world.get(AT), holds);
    assert.deepEqual(read?.unseen, []);
  });
}

test("a hidden cell beside one that shows a face and is to be dug is wrong, the next one behind it is not", async () => {
  const runtime = buried();
  runtime.world.set("2,64,0", "oak_planks");
  const cells = [1, 2, 3].map((x) => ({ x, y: 63, z: 0, block: "cobblestone" }));
  const read = await readHouse(runtime, cells);
  assert.deepEqual(cells.map(({ x }) => read?.world.get(`${x},63,0`)), ["dirt", "dirt", "cobblestone"]);
  assert.deepEqual(read?.unseen, ["dirt"]);
});

test("a hidden cell planned empty is read as it is", async () => {
  const read = await readHouse(buried(), [{ ...CELL, block: "air" }]);
  assert.equal(read?.world.get(AT), "dirt");
  assert.deepEqual(read?.unseen, []);
});

test("a cell that is not loaded is left out, and a failed read gives null", async () => {
  const runtime = buried();
  runtime.world.set(AT, "unloaded");
  assert.equal((await readHouse(runtime, [CELL]))?.world.has(AT), false);
  runtime.blocksIn = async () => { throw new Error("view_blocks failed"); };
  assert.equal(await readHouse(runtime, [CELL]), null);
});
