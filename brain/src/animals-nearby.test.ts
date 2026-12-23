import test from "node:test";
import assert from "node:assert/strict";
import { animalsNearby, animalsWithFacts, learnedClauses, waterClause } from "./animals-nearby.ts";
import type { NearbyMob } from "./status-snapshot.ts";

const loaded: NearbyMob[] = [
  { name: "cow", kind: "animal", hostile: false, count: 3, distance: 14.4 },
  { name: "villager", kind: "passive", hostile: false, count: 1, distance: 5 },
  { name: "iron_golem", kind: "mob", hostile: false, count: 1, distance: 7 },
  { name: "bat", kind: "ambient", hostile: false, count: 1, distance: 9 },
  { name: "cod", kind: "water_creature", hostile: false, count: 1, distance: 11 },
  { name: "zombie", kind: "hostile", hostile: true, count: 1, distance: 3 },
  { name: "pig", kind: "animal", hostile: false, count: 1, distance: 21.6 },
  { name: "sheep", kind: "animal", hostile: false, count: 2, distance: 0 },
];

test("only the animal category, in snapshot order; no loaded mobs give no animals", () => {
  assert.deepEqual(animalsNearby(loaded), ["3 cow 14 blocks away", "1 pig 22 blocks away", "2 sheep 0 blocks away"]);
  assert.deepEqual(animalsNearby([]), []);
});

test("a hostile mob of the animal type (hoglin, zombie horse) is not an animal", () => {
  const hostileAnimals: NearbyMob[] = [
    { name: "hoglin", kind: "animal", hostile: true, count: 1, distance: 4 },
    { name: "zombie_horse", kind: "animal", hostile: true, count: 1, distance: 4 },
  ];
  assert.deepEqual(animalsNearby(hostileAnimals), []);
});

test("without a kind (an older runtime), every entry not hostile is an animal", () => {
  const withoutKind = loaded.map(({ kind: _kind, ...mob }) => mob);
  assert.deepEqual(animalsNearby(withoutKind), [
    "3 cow 14 blocks away",
    "1 villager 5 blocks away",
    "1 iron_golem 7 blocks away",
    "1 bat 9 blocks away",
    "1 cod 11 blocks away",
    "1 pig 22 blocks away",
    "2 sheep 0 blocks away",
  ]);
});

test("an animal's use follows its words in parentheses, and animals with a use come first, each group in snapshot order", () => {
  assert.deepEqual(animalsNearby(loaded, { sheep: "mutton: you carry no food", pig: "porkchop: you carry no food" }), [
    "1 pig 22 blocks away (porkchop: you carry no food)",
    "2 sheep 0 blocks away (mutton: you carry no food)",
    "3 cow 14 blocks away",
  ]);
});

test("with no uses, or an empty use, the line is today's", () => {
  assert.deepEqual(animalsNearby(loaded, {}), animalsNearby(loaded));
  assert.deepEqual(animalsNearby(loaded, { cow: "" }), ["3 cow 14 blocks away", "1 pig 22 blocks away", "2 sheep 0 blocks away"]);
});

test("a use of a mob that is no animal here (hostile, other category) is never shown", () => {
  const mixed: NearbyMob[] = [...loaded, { name: "hoglin", kind: "animal", hostile: true, count: 1, distance: 4 }];
  const shown = animalsNearby(mixed, { zombie: "rotten_flesh: you carry no food", hoglin: "porkchop: you carry no food", villager: "x: y" });
  assert.deepEqual(shown, ["3 cow 14 blocks away", "1 pig 22 blocks away", "2 sheep 0 blocks away"]);
});

test("the animals line shows the learned clause of a kind, after its uses inside the same parentheses (plan 2026-12-14-animal-farm-shearing f4)", () => {
  const learned = { sheep: "shears gave white_wool" };
  assert.deepEqual(animalsNearby(loaded, {}, learned), ["3 cow 14 blocks away", "1 pig 22 blocks away", "2 sheep 0 blocks away (shears gave white_wool)"]);
  assert.deepEqual(animalsNearby(loaded, { sheep: "mutton: you carry no food" }, learned), [
    "2 sheep 0 blocks away (mutton: you carry no food; shears gave white_wool)",
    "3 cow 14 blocks away",
    "1 pig 22 blocks away",
  ]);
});

test("no clause for another kind, an empty one, or a mob that is no animal here", () => {
  const mixed: NearbyMob[] = [...loaded, { name: "hoglin", kind: "animal", hostile: true, count: 1, distance: 4 }];
  const shown = animalsNearby(mixed, {}, { sheep: "shears gave white_wool", cow: "", hoglin: "x gave y", villager: "x gave y" });
  assert.deepEqual(shown, ["3 cow 14 blocks away", "1 pig 22 blocks away", "2 sheep 0 blocks away (shears gave white_wool)"]);
});

test("a learned clause alone does not move its animal first: only a use does", () => {
  assert.deepEqual(animalsNearby(loaded, { pig: "porkchop: you carry no food" }, { sheep: "shears gave white_wool" }).map((line) => line.slice(0, 5)), ["1 pig", "3 cow", "2 she"]);
});

test("the learned clause is the newest use of the kind that gave something, its first gained item; one per kind", () => {
  const uses = [
    { animal: "sheep", item: "shears", gained: [{ item: "white_wool", count: 3 }] },
    { animal: "cow", item: "bucket", gained: [{ item: "milk_bucket", count: 1 }] },
    { animal: "sheep", item: "iron_axe", gained: [{ item: "mutton", count: 1 }, { item: "white_wool", count: 1 }] },
    { animal: "pig", item: "stick", gained: [] },
  ];
  assert.deepEqual(learnedClauses(uses), { sheep: "iron_axe gave mutton", cow: "bucket gave milk_bucket" });
  assert.deepEqual(learnedClauses([]), {});
});

test("a group with animals in water says how many, in its parentheses: after its use, before its young count (pf1)", () => {
  const sheep: NearbyMob = { name: "sheep", kind: "animal", hostile: false, count: 12, distance: 2, inWater: 12 };
  assert.deepEqual(animalsNearby([sheep]), ["12 sheep 2 blocks away (12 in water)"]);
  assert.deepEqual(animalsNearby([sheep], { sheep: "mutton: you carry no food" }), ["12 sheep 2 blocks away (mutton: you carry no food; 12 in water)"]);
  assert.deepEqual(animalsWithFacts([{ ...sheep, young: 1 }], { sheep: "mutton: you carry no food" }), ["12 sheep 2 blocks away (mutton: you carry no food; 12 in water; 1 young)"]);
  assert.deepEqual(animalsWithFacts([{ ...sheep, young: 1 }], {}, { sheep: "shears gave white_wool" }), ["12 sheep 2 blocks away (12 in water; 1 young; shears gave white_wool)"]);
});

test("no water count, a zero, or a negative one reads as today's text", () => {
  const sheep: NearbyMob = { name: "sheep", kind: "animal", hostile: false, count: 12, distance: 2 };
  assert.deepEqual(animalsNearby([{ ...sheep, inWater: 0 }]), animalsNearby([sheep]));
  assert.deepEqual(animalsNearby([{ ...sheep, inWater: -1 }]), ["12 sheep 2 blocks away"]);
  assert.equal(waterClause(sheep), "");
  assert.equal(waterClause({ ...sheep, inWater: 1 }), "1 in water");
});
