// Tests of what an explore tells of a kept place: the surface place first, a place under a cave roof only when no surface place is kept (plan 2026-12-28-fix-repeated-holds Task 4, spec D2).
import assert from "node:assert/strict";
import test from "node:test";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import type { Position } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { toldPlaceAnswer } from "./explore-known.ts";

const whereaboutsOf = (mob: string, sightings: NonNullable<MobWhereabouts["sightings"]>): MobWhereabouts =>
  ({ mob, hostile: false, loaded: 0, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, drops: [], sightings });

const FROM: Position = { x: 0, y: 64, z: 0 };

test("an explore names the surface cow place 90 away first, then the cave cow place 40 away", async () => {
  const read = { cow: whereaboutsOf("cow", [
    { x: 40, y: 44, z: 0, distance: 40, minutesAgo: 3, count: 1, caveDepth: 20 },
    { x: 90, y: 64, z: 0, distance: 90, minutesAgo: 5, count: 2 },
  ]) };
  const result = await toldPlaceAnswer(new FakeRuntime(), FROM, read, new Set(), new Set(["cow"]));
  assert.ok(result !== null && result.status === "done" && "detail" in result);
  assert.equal(result.detail, "not walked: go_to 90 0 first, or this explore sent again walks its own way; known places: 2 cow went out of sight 5 minutes ago at 90 0, 90 blocks from you; a cow went out of sight 3 minutes ago at 40 0, 40 blocks from you");
});

test("an explore with only a cave cow place tells that place, as before", async () => {
  const read = { cow: whereaboutsOf("cow", [{ x: 40, y: 44, z: 0, distance: 40, minutesAgo: 3, count: 1, caveDepth: 20 }]) };
  const result = await toldPlaceAnswer(new FakeRuntime(), FROM, read, new Set(), new Set(["cow"]));
  assert.ok(result !== null && result.status === "done" && "detail" in result);
  assert.match(result.detail, /go_to 40 0/u);
});
