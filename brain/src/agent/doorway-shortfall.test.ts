// The night menu's shut-in count (spec 2026-12-24-small-homes D2a): the carried blocks that shut the doorway are the build's own, so a
// station or storage item is no block for it. The step (`doorwayNeeds`) and the offer (`shutRefusal`) count the same blocks.
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "../testing.ts";
import type { Position } from "../runtime-client.ts";
import { shutRefusal } from "../shelter/home-shut.ts";

/** A home of two open doorway cells, the lower first; no room, walls or other people. */
const LAYOUT = { room: [] as Position[], doorway: [{ x: 0, y: 64, z: 0 }, { x: 0, y: 65, z: 0 }] as [Position, Position], walls: [] as Position[] };

const refusalWith = (runtime: FakeRuntime) =>
  shutRefusal(runtime, LAYOUT, { players: [], mobs: [] }, runtime.snapshot.inventory, new Set());

test("a crafting table carried is no doorway block: with one dirt carried, one block is still short of the two cells", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 3 }, { name: "dirt", count: 1 }] };
  runtime.itemFamilies = { station: ["crafting_table"] };
  assert.deepEqual(await refusalWith(runtime), { why: "blocks", short: 1 }, "the three tables do not count: the dirt is one block of the two");
});

test("a crafting table with two cobblestone carried: the doorway can be shut, nothing is short", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 3 }, { name: "cobblestone", count: 2 }] };
  runtime.itemFamilies = { station: ["crafting_table"], storage: ["chest"] };
  assert.equal(await refusalWith(runtime), null);
});
