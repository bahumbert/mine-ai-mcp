// The animals line's facts: a young count and the food a breedable kind eats, from a serialized view_status (plan 2026-12-14-animal-breeding Task 9).
import assert from "node:assert/strict";
import test from "node:test";
import { animalsNearby, animalsWithFacts } from "./animals-nearby.ts";
import { parseStatus } from "./runtime-status.ts";
import type { NearbyMob } from "./status-snapshot.ts";

/** A `view_status` reply whose only situation field that matters here is the nearby mob groups. */
function statusWithMobs(mobs: readonly unknown[]) {
  return {
    result: {
      situation: {
        position: { x: 0, y: 64, z: 0 },
        vitals: { health: 20, food: 4 },
        inventory: { stacks: [], foods: [] },
        nearby: { players: [], mobs },
      },
    },
  };
}

const grownChickens = {
  name: "chicken", kind: "animal", hostile: false, age: "adult", count: 2, nearest: { distance: 14.2 },
  breedable: { food: "wheat_seeds", carried: 2, adults: 2 },
};
const youngChicken = { name: "chicken", kind: "animal", hostile: false, age: "baby", count: 1, nearest: { distance: 15 } };

test("a serialized view_status reaches the line: the young count and the food, one species entry", () => {
  const snapshot = parseStatus(statusWithMobs([grownChickens, youngChicken]));
  assert.deepEqual(snapshot.mobs, [
    { name: "chicken", kind: "animal", hostile: false, count: 3, distance: 14.2, young: 1, breedable: { food: "wheat_seeds", carried: 2, adults: 2 } },
  ]);
  assert.deepEqual(animalsWithFacts(snapshot.mobs), ["3 chicken 14 blocks away (1 young; eats your wheat_seeds)"]);
});

test("an older reply with neither field gives today's line", () => {
  const snapshot = parseStatus(statusWithMobs([{ name: "chicken", kind: "animal", hostile: false, count: 3, nearest: { distance: 14.2 } }]));
  assert.equal(Object.hasOwn(snapshot.mobs[0] ?? {}, "young"), false);
  assert.equal(Object.hasOwn(snapshot.mobs[0] ?? {}, "breedable"), false);
  assert.deepEqual(animalsWithFacts(snapshot.mobs), ["3 chicken 14 blocks away"]);
});

test("unknown age is not young: its count is in the total, no young clause", () => {
  const snapshot = parseStatus(statusWithMobs([{ name: "chicken", kind: "animal", hostile: false, age: "unknown", count: 2, nearest: { distance: 14.2 } }]));
  assert.equal(Object.hasOwn(snapshot.mobs[0] ?? {}, "young"), false);
  assert.deepEqual(animalsWithFacts(snapshot.mobs), ["2 chicken 14 blocks away"]);
});

test("the young count alone and the food alone each get their own parenthesis", () => {
  const cow: NearbyMob = { name: "cow", kind: "animal", hostile: false, count: 1, distance: 3, young: 1 };
  const sheep: NearbyMob = { name: "sheep", kind: "animal", hostile: false, count: 1, distance: 4, breedable: { food: "wheat", carried: 3, adults: 2 } };
  assert.deepEqual(animalsWithFacts([cow, sheep]), ["1 cow 3 blocks away (1 young)", "1 sheep 4 blocks away (eats your wheat)"]);
});

test("the parenthesis reads uses, then young and food, then what shears gave", () => {
  const chicken: NearbyMob = { name: "chicken", kind: "animal", hostile: false, count: 3, distance: 14, young: 1, breedable: { food: "wheat_seeds", carried: 2, adults: 2 } };
  assert.deepEqual(
    animalsWithFacts([chicken], { chicken: "feather: you carry no food" }, { chicken: "shears gave white_wool" }),
    ["3 chicken 14 blocks away (feather: you carry no food; 1 young; eats your wheat_seeds; shears gave white_wool)"],
  );
});

test("the goal and chat hint keeps its words for a group out of water: animalsNearby names no young and no food", () => {
  const snapshot = parseStatus(statusWithMobs([grownChickens, youngChicken]));
  assert.deepEqual(animalsNearby(snapshot.mobs), ["3 chicken 14 blocks away"]);
  assert.equal(Object.hasOwn(snapshot.mobs[0] ?? {}, "inWater"), false, "a reply with no water count gives no inWater key");
});

test("a group's water count reaches the species entry: the groups' counts add, a zero adds nothing (pf1)", () => {
  const adults = { name: "sheep", kind: "animal", hostile: false, age: "adult", count: 2, nearest: { distance: 3 }, inWater: 2 };
  const babies = { name: "sheep", kind: "animal", hostile: false, age: "baby", count: 1, nearest: { distance: 4 }, inWater: 1 };
  const snapshot = parseStatus(statusWithMobs([adults, babies]));
  assert.equal(snapshot.mobs[0]?.inWater, 3);
  assert.deepEqual(animalsWithFacts(snapshot.mobs), ["3 sheep 3 blocks away (3 in water; 1 young)"]);
  for (const other of [0, -1]) {
    const mixed = parseStatus(statusWithMobs([adults, { ...babies, inWater: other }]));
    assert.equal(mixed.mobs[0]?.inWater, 2, `a group with ${other} adds nothing`);
    const none = parseStatus(statusWithMobs([{ ...adults, inWater: other }]));
    assert.equal(Object.hasOwn(none.mobs[0] ?? {}, "inWater"), false, `${other} alone sets no key`);
  }
});
