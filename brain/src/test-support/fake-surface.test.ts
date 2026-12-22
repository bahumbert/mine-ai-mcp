import assert from "node:assert/strict";
import test from "node:test";
import { columnKey } from "../runtime-types.ts";
import { FakeRuntime } from "../testing.ts";

// As the runtime's column walk (`walkSkyCell` and `columnGroundReader`, src/world/chunk-sky.ts): tree parts and liquids are
// passed on the way down to the ground, `surfaceY` is above the highest liquid, `topY` the column's highest block.
test("the fake's surface passes a tree and lava on the way to the ground", async () => {
  const runtime = new FakeRuntime();
  for (let y = 64; y <= 67; y += 1) runtime.world.set(`0,${y},0`, "oak_log");
  runtime.world.set("0,68,0", "oak_leaves");
  runtime.world.set("1,64,0", "lava");
  const columns = await runtime.surfaceIn({ x: 0, z: 0 }, { x: 1, z: 0 });
  assert.deepEqual(columns.get(columnKey(0, 0)), { groundY: 64, surfaceY: 64, topY: 68, wet: false, lava: false, tree: true });
  assert.deepEqual(columns.get(columnKey(1, 0)), { groundY: 64, surfaceY: 65, topY: 64, wet: false, lava: true, tree: false });
});
