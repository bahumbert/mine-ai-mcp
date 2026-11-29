// Static entrance admission and the original column ordering, using real block states.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime, liveBlockReader } from "../../../navigation/index.js";
import { createFakeBot, createFakeClock, type FakeCell } from "../../../test-support/fake-bot/index.js";
import { dragonExposure, readDragonBreathHazards } from "../../../world/dragon-hazards.js";
import { perchEntranceIsClear, selectPerchEntrance } from "./perch-entrance.js";

const columns: readonly { name: string; cells: Record<string, FakeCell>; clouds?: { id: number; x: number; y: number; z: number; radius: number }[]; want: Vec3 | null }[] = [
  { name: "nearest safe column", cells: { "1,63,0": "end_stone", "2,63,0": "end_stone" }, want: new Vec3(1,64,0) },
  { name: "unloaded support", cells: { "1,63,0": "void" }, want: null },
  { name: "unloaded body", cells: { "1,63,0": "end_stone", "1,64,0": "void" }, want: null },
  { name: "unloaded head", cells: { "1,63,0": "end_stone", "1,65,0": "void" }, want: null },
  { name: "unsafe highest floor above a clear lower floor", cells: { "1,61,0": "end_stone", "1,64,0": "magma_block" }, want: null },
  { name: "obstructed highest floor above a clear lower floor", cells: { "1,61,0": "end_stone", "1,75,0": "end_stone", "1,77,0": "end_stone" }, want: null },
  { name: "clouded highest floor above a clear lower floor", cells: { "1,61,0": "end_stone", "1,64,0": "end_stone" },
    clouds: [{ id: 1, x: 1.5, y: 65, z: 0.5, radius: 7 }], want: null },
  { name: "bottom slab above a clear lower floor", cells: { "1,61,0": "end_stone", "1,64,0": { name: "stone_slab", properties: { type: "bottom" } } }, want: null },
  { name: "stable equal-distance x order", cells: { "-1,63,0": "end_stone", "1,63,0": "end_stone" }, want: new Vec3(-1,64,0) },
  { name: "stable equal-distance z order", cells: { "0,63,-1": "end_stone", "0,63,1": "end_stone" }, want: new Vec3(0,64,-1) },
];
for (const row of columns) test(`entrance column preserves ${row.name}`, async () => {
  const { bot, clock } = createFakeBot({ groundY: null, cells: row.cells, position: new Vec3(0.5,64,0.5),
    clock: createFakeClock({ mode: "mocked" }) });
  using _timers = clock.install();
  await using navigation = createNavigationRuntime(bot);
  // The direct producer preserves per-cell unknowns; the chunk palette represents the fake's "void" as air.
  const world = { blockAt: liveBlockReader(bot), subscribe: navigation.world.subscribe.bind(navigation.world), revision: 0 };
  assert.deepEqual(selectPerchEntrance(bot, world, new Vec3(0,60,0), row.clouds ?? []), row.want);
});

for (const [name, x, y, want] of [
  ["horizontal zero overlap", 8.8, 64, true], ["horizontal positive overlap", 8.799, 64, false],
  ["feet above cloud top", 1.5, 63.5, true], ["feet just below cloud top", 1.5, 63.501, false],
  ["head below cloud", 1.5, 65.8, true], ["head intersects cloud", 1.5, 65.799, false],
] as const) test(`entrance standing predicate checks ${name}`, async () => {
  const { bot, clock } = createFakeBot({ groundY: 63, clock: createFakeClock({ mode: "mocked" }) });
  using _timers = clock.install();
  await using navigation = createNavigationRuntime(bot);
  assert.equal(perchEntranceIsClear(navigation.world, new Vec3(1,64,0), [{ id: 1, x, y, z: 0.5, radius: 7 }]), want);
});

for (const rate of [20, 10]) {
  test(`strafe entrance excludes the observed t00032 cloud in favour of the farther clear floor at ${rate} tps`, async () => {
    // Native feet/cloud/destination: dragon-full-failure-analysis, t00032. The two floors are static software geometry.
    const { bot, clock } = createFakeBot({ dimension: "the_end", groundY: null,
      clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
      position: new Vec3(0.5067873928091149, 60, 6.352455373667999),
      cells: { "1,61,6": "end_stone", "2,63,6": "end_stone" },
      entities: { 123: { name: "area_effect_cloud", position: new Vec3(2, 62.693065170322505, 6.442109866461404),
        metadata: { 8: 7, 10: { type: "dragon_breath" } } } },
    });
    using _timers = clock.install();
    await using navigation = createNavigationRuntime(bot);
    assert.equal(dragonExposure(bot, bot.entity.position), 0, "current feet are safe while the nearer goal is clouded");
    const selected = selectPerchEntrance(bot, navigation.world, new Vec3(0, 60, 6), readDragonBreathHazards(bot));
    assert.deepEqual(selected, new Vec3(2, 64, 6));
  });
}
