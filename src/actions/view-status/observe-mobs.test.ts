// view_status `observe-mobs` tests: protected and free counts of a mob group, read through a pen region (plan 2026-12-20-ranching-r1-fixes-a3 Task a3-3).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { observeMobs } from "./observe-mobs.js";

const ORIGIN = new Vec3(0, 64, 0);

/** A pen over x 4 to 6 and z -2 to 2: a sheep at x 5.5 stands inside it, a sheep at x 8.5 outside. */
function penAround(h: ReturnType<typeof createFakeBot>) {
  setProtectedRegionsProvider(h.bot, () => [{
    regionId: 1,
    dimension: h.bot.game.dimension,
    owner: h.bot.username,
    label: "pen",
    min: { x: 4, y: 60, z: -2 },
    max: { x: 6, y: 70, z: 2 },
  }]);
}

function sheepAt(h: ReturnType<typeof createFakeBot>, x: number) {
  return h.entities.spawn({ name: "sheep", entityType: h.bot.registry.entitiesByName.sheep!.id, position: new Vec3(x, 64, 0) });
}

function sheepGroup(h: ReturnType<typeof createFakeBot>) {
  const group = observeMobs(h.bot, ORIGIN).find((mob) => mob.name === "sheep");
  assert.ok(group, "the sheep group is listed");
  return group;
}

test("a penned sheep is counted as protected, and free is the nearest sheep outside every protected area", () => {
  const h = createFakeBot();
  penAround(h);
  sheepAt(h, 5.5);
  const free = sheepAt(h, 8.5);
  const group = sheepGroup(h);
  assert.equal(group.count, 2);
  assert.equal(group.protected, 1);
  assert.deepEqual(group.free, { entityId: free.id, distance: 8.5, position: { x: 8.5, y: 64, z: 0 } });
});

test("free is the nearest unpenned sheep, not the first one loaded", () => {
  const h = createFakeBot();
  penAround(h);
  sheepAt(h, 5.5);
  sheepAt(h, 10.5);
  const free = sheepAt(h, 8.5);
  sheepAt(h, 9.5);
  const group = sheepGroup(h);
  assert.equal(group.count, 4);
  assert.equal(group.protected, 1);
  assert.equal(group.free?.entityId, free.id);
  assert.equal(group.nearest.distance, 5.5);
});

test("a group with no protected sheep carries neither protected nor free", () => {
  const h = createFakeBot();
  penAround(h);
  sheepAt(h, 8.5);
  sheepAt(h, 9.5);
  const group = sheepGroup(h);
  assert.equal(group.count, 2);
  assert.equal("protected" in group, false);
  assert.equal("free" in group, false);
});

test("a group whose sheep are all penned carries protected but no free", () => {
  const h = createFakeBot();
  penAround(h);
  sheepAt(h, 5.5);
  sheepAt(h, 4.5);
  const group = sheepGroup(h);
  assert.equal(group.count, 2);
  assert.equal(group.protected, 2);
  assert.equal("free" in group, false);
});
