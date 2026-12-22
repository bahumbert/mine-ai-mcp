// Progress lines of a farm say "my" (the bot's own farm): a tend, a new ring and its fetch (plan 2026-12-22-level6-leftovers-brain, task 12).
import assert from "node:assert/strict";
import test from "node:test";
import { farmScene, farmStep, STONE_HOE } from "./farm-growth-scene.test.ts";

test("every progress line of a tend and a new ring, the fetch of its fill included, says my farm", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }], [["2,63,2", "air"]]);
  const facts: string[] = [];
  await farmStep(runtime, { progress: (fact) => facts.push(fact) });
  assert.deepEqual(facts, [
    "tending my wheat_seeds farm: harvesting what is ripe and replanting",
    "leveling the new ring of my farm: digging what stands above it",
    "gathering 1 dirt for filling the holes of the new ring of my farm",
    "filling the 1 holes of the new ring of my farm with dirt",
  ]);
});
