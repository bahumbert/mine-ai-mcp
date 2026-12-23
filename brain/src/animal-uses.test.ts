// What a bot lacks (food, a bed's wool) and what an animal drops that fills it (plan 2026-12-16-l6-explore-enough Task 8).
import test from "node:test";
import assert from "node:assert/strict";
import { BREED_FOOD_MIN } from "#src/actions/breed-animals/contract.js";
import { breedChoice, openNeeds, penClause, usesOf, type OpenNeeds } from "./animal-uses.ts";
import type { BedSources } from "./caring-finders.ts";
import type { FoodWay } from "./gathering/how-to-get.ts";
import type { MobSource } from "./gathering/mob-source.ts";
import type { KnownPen } from "./memory.ts";
import { snapshotWith } from "./prompt-fixtures.ts";
import type { BotSnapshot } from "./runtime-client.ts";

const sheep: MobSource = { mob: "sheep", chance: 1, hostile: false, loaded: 3, sightings: [] };
const BED: BedSources = {
  item: "white_bed",
  ingredients: [{ item: "white_wool", count: 3 }, { item: "oak_planks", count: 3 }],
  mobs: [{ item: "white_wool", count: 3, from: sheep, hunt: sheep }],
};
const withFood = (snapshot: BotSnapshot, ...foods: { name: string; count: number; points: number }[]): BotSnapshot => ({ ...snapshot, foods: foods.map((food) => ({ ...food, saturation: 1 })) });
const SHEEP_DROPS = [{ item: "white_wool", chance: 1, food: null }, { item: "mutton", chance: 1, food: 2 }];

test("a bot with no food and no bed lacks both: the food words and the bed's wool", () => {
  const needs = openNeeds(snapshotWith([]), BED, 20);
  assert.deepEqual(needs, { food: "you carry no food", items: [{ item: "white_wool", missing: 3, forWhat: "a bed" }] });
});

test("food carried to the reserve is no need; the reserve is the persona's, and food under it says what is carried", () => {
  const eight = withFood(snapshotWith([]), { name: "bread", count: 2, points: 4 });
  assert.equal(openNeeds(eight, null, 8).food, null, "8 points of 8 kept: enough");
  assert.equal(openNeeds(eight, null, 9).food, "you carry little food (8 points)");
  assert.equal(openNeeds(eight, null, undefined).food, "you carry little food (8 points)", "the default reserve is the caring need's (20)");
  assert.equal(openNeeds(withFood(snapshotWith([]), { name: "bread", count: 5, points: 4 }), null, undefined).food, null, "20 points reach the default reserve");
  assert.equal(openNeeds(withFood(snapshotWith([]), { name: "bread", count: 19, points: 1 }), null, undefined).food, "you carry little food (19 points)", "19 points do not");
});

test("a hungry question's need is open whatever the reserve says, in the same words", () => {
  assert.equal(openNeeds(withFood(snapshotWith([]), { name: "bread", count: 2, points: 4 }), null, 0, true).food, "you carry little food (8 points)");
});

test("a bed carried or a respawn bed leaves no wool need; wool carried counts down", () => {
  const carried = snapshotWith([{ name: "white_bed", count: 1, families: ["bed"] }]);
  assert.deepEqual(openNeeds(carried, BED, 20).items, []);
  assert.deepEqual(openNeeds({ ...snapshotWith([]), respawn: { kind: "bed", position: { x: 0, y: 64, z: 0 }, distance: 10 } }, BED, 20).items, []);
  assert.deepEqual(openNeeds(snapshotWith([{ name: "white_wool", count: 2, families: [] }]), BED, 20).items, [{ item: "white_wool", missing: 1, forWhat: "a bed" }]);
  assert.deepEqual(openNeeds(snapshotWith([{ name: "white_wool", count: 3, families: [] }]), BED, 20).items, [], "all the wool carried: nothing is lacking");
  assert.deepEqual(openNeeds(snapshotWith([]), null, 20).items, [], "no bed recipe known: no item need");
});

test("a sheep gives mutton for the food need and wool for the bed, in the line's words", () => {
  const needs = openNeeds(snapshotWith([]), BED, 20);
  assert.equal(usesOf(SHEEP_DROPS, needs), "mutton: you carry no food; white_wool: 3 more for a bed");
});

test("with the bed carried only the food use is told; with food over the reserve only the wool", () => {
  const bedCarried = openNeeds(snapshotWith([{ name: "white_bed", count: 1, families: ["bed"] }]), BED, 20);
  assert.equal(usesOf(SHEEP_DROPS, bedCarried), "mutton: you carry no food");
  const fed = openNeeds(withFood(snapshotWith([]), { name: "bread", count: 5, points: 5 }), BED, 20);
  assert.equal(usesOf(SHEEP_DROPS, fed), "white_wool: 3 more for a bed");
});

test("the best food drop is the one with the most food points, whatever its place in the list", () => {
  const needs: OpenNeeds = { food: "you carry no food", items: [] };
  assert.equal(usesOf([{ item: "bone", chance: 1, food: null }, { item: "porkchop", chance: 1, food: 3 }, { item: "cooked_porkchop", chance: 0.1, food: 8 }, { item: "rotten_flesh", chance: 1, food: 4 }], needs), "cooked_porkchop: you carry no food");
  assert.equal(usesOf([{ item: "a", chance: 0.5, food: 2 }, { item: "b", chance: 1, food: 2 }], needs), "b: you carry no food", "equal points: the likelier drop");
});

test("an animal that drops nothing the bot lacks has no use", () => {
  const cow = [{ item: "beef", chance: 1, food: 3 }, { item: "leather", chance: 1, food: null }];
  assert.equal(usesOf(cow, { food: null, items: [{ item: "white_wool", missing: 3, forWhat: "a bed" }] }), "", "a cow with a bed need only: nothing");
  assert.equal(usesOf(cow, { food: null, items: [] }), "", "no need: nothing");
  assert.equal(usesOf([{ item: "leather", chance: 1, food: null }], { food: "you carry no food", items: [] }), "", "food need and no food drop: nothing");
  assert.equal(usesOf([], { food: "you carry no food", items: [{ item: "white_wool", missing: 1, forWhat: "a bed" }] }), "");
});

// ---- the pen's clause of an animal in sight (plan 2026-12-20-ranching-sooner Task 3a) ----------------------------

const PEN_AT_HOME: KnownPen = { state: "ready", box: { min: { x: 0, y: 64, z: 0 }, max: { x: 4, y: 64, z: 4 } }, gate: { x: 2, y: 64, z: -1 }, facing: "north", size: 5, dimension: "overworld", madeAt: "2026-12-20T10:00:00Z", homeDoor: { x: 0, y: 64, z: 0 } };
const penWithAdults = (name: string, adults: number): KnownPen => ({ ...PEN_AT_HOME, census: { seenAt: "2026-12-20T10:00:00Z", changedAt: "2026-12-20T10:00:00Z", animals: [{ name, adults, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 } });
const NOTHING_CARRIED = snapshotWith([]).inventory;

test("penClause: with no pen, the kind could be penned and follows its food", () => {
  assert.equal(penClause("sheep", ["wheat"], NOTHING_CARRIED, null, false), "could be penned: they follow wheat");
});

test("penClause: the food named is the first carried, else the first listed; the other foods are counted", () => {
  const foods = ["wheat", "carrot", "beetroot"];
  const carrot = [{ name: "carrot", count: 1, families: [] }];
  assert.equal(penClause("cow", foods, carrot, null, false), "could be penned: they follow carrot or 2 other foods");
  assert.equal(penClause("cow", foods, NOTHING_CARRIED, null, false), "could be penned: they follow wheat or 2 other foods");
  assert.equal(penClause("cow", ["wheat"], NOTHING_CARRIED, null, false), "could be penned: they follow wheat", "one food: no count");
});

test("penClause: a bringable pen says how many grown of the kind it holds (0 with no census), and nothing once it holds 2", () => {
  assert.equal(penClause("sheep", ["wheat"], NOTHING_CARRIED, PEN_AT_HOME, true), "your pen holds 0: pen bring leads them in, wheat held");
  assert.equal(penClause("sheep", ["wheat"], NOTHING_CARRIED, penWithAdults("sheep", 1), true), "your pen holds 1: pen bring leads them in, wheat held");
  assert.equal(penClause("sheep", ["wheat"], NOTHING_CARRIED, penWithAdults("sheep", 2), true), "", "2 grown: nothing to add");
  assert.equal(penClause("cow", ["wheat"], NOTHING_CARRIED, penWithAdults("sheep", 1), true), "your pen holds 0: pen bring leads them in, wheat held", "a kind not in the census counts 0");
});

test("penClause: a pen that a bring cannot use says nothing", () => {
  assert.equal(penClause("sheep", ["wheat"], NOTHING_CARRIED, PEN_AT_HOME, false), "");
});

// ---- the food a breed line names (plan 2026-12-21-ranching-food-and-gates Task 3, spec D2) ----------------------------

const FETCH: FoodWay = { way: "fetch" };
const RARE: FoodWay = { way: "rare" };
const WHEAT_FARM: FoodWay = { way: "farm", crop: "wheat", seed: "wheat_seeds", seedFetch: true };
const HAY_VIA_WHEAT: FoodWay = { way: "farm", crop: "wheat", seed: "wheat_seeds", seedFetch: true, via: "hay_block" };
const OWN_SEED_CARROT: FoodWay = { way: "farm", crop: "carrot", seed: "carrot", seedFetch: false };
const OWN_SEED_POTATO: FoodWay = { way: "farm", crop: "potato", seed: "potato", seedFetch: false };
const carriedOf = (...names: string[]) => snapshotWith(names.map((name) => ({ name, count: 1, families: [] }))).inventory;

test("breedChoice: a carried food first, then the first fetched one: the crafted food and its crop wait", () => {
  const ways = new Map<string, FoodWay>([["hay_block", HAY_VIA_WHEAT], ["wheat", WHEAT_FARM], ["sugar", FETCH]]);
  assert.deepEqual(breedChoice(["hay_block", "wheat", "sugar"], NOTHING_CARRIED, ways), { food: "sugar", others: 2, carried: 0 }, "a fetched food, no grows");
  assert.deepEqual(breedChoice(["wheat"], carriedOf("wheat"), new Map<string, FoodWay>([["wheat", WHEAT_FARM]])), { food: "wheat", others: 0, carried: 1, grows: { crop: "wheat", seed: "wheat_seeds" } }, "only wheat eaten and 1 carried: named with its farm way kept");
});

test("breedChoice: with no fetched food, the crop itself is farmed before a crafted food of its crop", () => {
  const ways = new Map<string, FoodWay>([["hay_block", HAY_VIA_WHEAT], ["wheat", WHEAT_FARM], ["sugar", { way: "none" }]]);
  assert.deepEqual(breedChoice(["hay_block", "wheat", "sugar"], NOTHING_CARRIED, ways), { food: "wheat", others: 2, carried: 0, grows: { crop: "wheat", seed: "wheat_seeds" } });
});

test("breedChoice: a farm food whose seed is not fetched and not carried is no choice; the crafted food with a usable seed is", () => {
  const wheatNoSeed: FoodWay = { way: "farm", crop: "wheat", seed: "wheat_seeds", seedFetch: false };
  const ways = new Map<string, FoodWay>([["hay_block", HAY_VIA_WHEAT], ["wheat", wheatNoSeed]]);
  assert.deepEqual(breedChoice(["wheat", "hay_block"], NOTHING_CARRIED, ways), { food: "hay_block", others: 1, carried: 0, grows: { crop: "wheat", seed: "wheat_seeds" } });
  assert.deepEqual(breedChoice(["wheat", "hay_block"], carriedOf("wheat_seeds"), ways), { food: "wheat", others: 1, carried: 0, grows: { crop: "wheat", seed: "wheat_seeds" } }, "its seed carried: usable, the crop itself first");
});

test("breedChoice: a pig whose foods are all own-seed farms with none carried is no line; a carrot carried is the choice", () => {
  const ways = new Map<string, FoodWay>([["carrot", OWN_SEED_CARROT], ["potato", OWN_SEED_POTATO]]);
  assert.equal(breedChoice(["carrot", "potato"], NOTHING_CARRIED, ways), null);
  assert.deepEqual(breedChoice(["carrot", "potato"], carriedOf("carrot"), ways), { food: "carrot", others: 1, carried: 1, grows: { crop: "carrot", seed: "carrot" } });
});

test("breedChoice: a food carried at BREED_FOOD_MIN or more is named whatever its way; one carried below it keeps the way filter (s5 S2)", () => {
  const ways = new Map<string, FoodWay>([["golden_apple", { way: "none" }], ["apple", RARE], ["wheat", WHEAT_FARM]]);
  const holding = (name: string, count: number) => snapshotWith([{ name, count, families: [] }]).inventory;
  assert.equal(breedChoice(["golden_apple", "wheat"], holding("golden_apple", BREED_FOOD_MIN - 1), ways)?.food, "wheat", "below the minimum: the filter applies");
  assert.deepEqual(breedChoice(["golden_apple", "wheat"], holding("golden_apple", BREED_FOOD_MIN), ways), { food: "golden_apple", others: 1, carried: BREED_FOOD_MIN });
  assert.deepEqual(breedChoice(["apple", "wheat"], holding("apple", BREED_FOOD_MIN), ways), { food: "apple", others: 1, carried: BREED_FOOD_MIN });
  assert.equal(breedChoice(["apple", "wheat"], holding("apple", BREED_FOOD_MIN - 1), ways)?.food, "wheat", "a rare food below the minimum is never named");
  const mixed = snapshotWith([{ name: "wheat", count: 1, families: [] }, { name: "golden_apple", count: BREED_FOOD_MIN, families: [] }]).inventory;
  assert.equal(breedChoice(["wheat", "golden_apple"], mixed, ways)?.food, "golden_apple", "a food at the minimum wins over an earlier food held below it");
});

test("breedChoice: rare or none foods give no line, and a food missing from the ways (its read failed) is read as fetched", () => {
  const rows: readonly { readonly eats: string[]; readonly ways: [string, FoodWay][]; readonly want: unknown }[] = [
    { eats: ["apple"], ways: [["apple", RARE]], want: null },
    { eats: ["apple", "rotten_flesh"], ways: [["apple", RARE], ["rotten_flesh", { way: "none" }]], want: null },
    { eats: ["apple", "sugar"], ways: [["apple", RARE]], want: { food: "sugar", others: 1, carried: 0 } },
  ];
  for (const row of rows) assert.deepEqual(breedChoice(row.eats, NOTHING_CARRIED, new Map<string, FoodWay>(row.ways)), row.want, `eats ${row.eats.join(", ")}`);
});

