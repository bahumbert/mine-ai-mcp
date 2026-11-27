// Tests raw caring needs before persona weighting.
import test from "node:test";
import assert from "node:assert/strict";
import { findCaringNeeds, type CaringFacts } from "./caring-finders.ts";
import { snapshotWith } from "./prompt-fixtures.ts";

const facts = (snapshot = snapshotWith([])): CaringFacts => ({ snapshot, ownHome: false, unfinished: false, smallHouse: [], carriedBlocks: [], ranged: null });
const need = (f: CaringFacts, kind: string) => findCaringNeeds(f).filter((entry) => entry.kind === kind);

test("bare hands produce ordered basics and delayed home needs", () => {
  assert.deepEqual(findCaringNeeds(facts()).map(({ kind, urgency }) => [kind, urgency]), [["weapon", 0.7], ["tools", 0.5], ["food", 0.35], ["home", 0.3], ["bed", 0.3]]);
});

test("weapon follows combat, danger and old family data", () => {
  const base = facts();
  assert.equal(need({ ...base, prefersRanged: true }, "weapon").length, 1);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, clock: { phase: "day", minutesUntilChange: 3 } } }, "weapon")[0]?.urgency, 0.9);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, clock: { phase: "day", minutesUntilChange: 3.1 } } }, "weapon")[0]?.urgency, 0.7);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, inventory: [{ name: "tool", count: 1, families: ["axe"] }] } }, "weapon").length, 0);
  assert.match(need({ ...base, snapshot: { ...base.snapshot, combat: { melee: null, bow: "bow", arrows: 0, shield: null } } }, "weapon")[0]?.text ?? "", /your bow has no arrows/);
  const armed = { melee: "weapon", bow: null, arrows: 0, shield: null };
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, combat: armed } }, "weapon").length, 0);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, clock: { phase: "night", minutesUntilChange: 8 } } }, "weapon")[0]?.urgency, 0.9);
  const mobs = [{ name: "mob", count: 1, distance: 4, hostile: true }];
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, mobs } }, "weapon")[0]?.urgency, 0.9);
  const partial = { ...base.snapshot, combat: armed, inventory: [{ name: "tool", count: 1, families: ["pickaxe"] }] };
  assert.equal(need({ ...base, snapshot: partial }, "tools")[0]?.text, "no axe: stone and logs break slowly by hand; get_items makes them");
  assert.equal(need(facts(snapshotWith([{ name: "old", count: 1 }])), "weapon").length, 1);
});

test("food urgency respects hunger and carried points boundaries", () => {
  const base = facts();
  for (const [food, urgency] of [[6, 1], [7, 0.7], [14, 0.7], [15, 0.35]] as const) {
    assert.equal(need({ ...base, snapshot: { ...base.snapshot, food } }, "food")[0]?.urgency, urgency);
  }
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, foods: [{ name: "meal", count: 4, points: 5, saturation: 1 }] } }, "food").length, 0);
  const hungry = { ...base.snapshot, food: 5, foods: [{ name: "meal", count: 1, points: 19, saturation: 1 }], mobs: [{ name: "animal", count: 2, distance: 4, hostile: false }] };
  assert.equal(need({ ...base, snapshot: hungry }, "food")[0]?.text, "you carry food for 19 hunger points (1 meal); your hunger is 5/20: you are starving, food comes before anything else; a new crop takes many minutes to grow, an animal near is quicker; animals in sight: 2 animal 4 blocks away");
  assert.equal(need({ ...base, snapshot: { ...hungry, foods: [{ name: "meal", count: 4, points: 5, saturation: 1 }] } }, "food").length, 0);
});

test("armour only counts carried pieces for empty known slots", () => {
  const base = facts();
  const armour = { worn: [{ slot: "head", item: null }, { slot: "feet", item: "boots" }], carried: [{ item: "hat", count: 1, slot: "head" }, { item: "shoes", count: 1, slot: "feet" }, { item: "unknown", count: 1 }] };
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, armour } }, "armour_unworn")[0]?.text, "you carry hat and wear nothing on head: equip wears them");
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, armour: { ...armour, carried: armour.carried.slice(1) } } }, "armour_unworn").length, 0);
  const slots = ["head", "torso", "legs", "feet"];
  const full = { worn: slots.map((slot) => ({ slot, item: null })), carried: slots.map((slot) => ({ item: slot, count: 1, slot })) };
  assert.deepEqual(need({ ...base, snapshot: { ...base.snapshot, armour: full } }, "armour_unworn")[0], { kind: "armour_unworn", urgency: 0.8, basic: false, text: "you carry head, torso, legs, feet and wear nothing on head, torso, legs, feet: equip wears them" });
  const extra = { ...full, carried: [...full.carried, { item: "extra", count: 1, slot: "head" }] };
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, armour: extra } }, "armour_unworn")[0]?.text.includes("extra"), false);
});

test("bed reports actual respawn and omits unknown distance", () => {
  const base = facts();
  const position = { x: 0, y: 64, z: 0 };
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, respawn: { kind: "world_spawn", position, distance: 912 } } }, "bed")[0]?.text, "you carry no bed; your respawn point is world spawn 912 blocks away");
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, respawn: { kind: "last_wake", position, distance: null } } }, "bed")[0]?.text, "you carry no bed; your respawn point is last wake");
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, respawn: { kind: "world_spawn", position, distance: null } } }, "bed")[0]?.text, "you carry no bed; your respawn point is world spawn");
  assert.equal(need(base, "bed")[0]?.text, "you carry no bed");
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, respawn: { kind: "bed", position, distance: 5 } } }, "bed").length, 0);
});

test("worn tools include the boundary and exclude healthier tools", () => {
  const base = facts(snapshotWith([
    { name: "one", count: 1, durability: { remaining: 16, maximum: 100 } },
    { name: "seventeen", count: 1, durability: { remaining: 17, maximum: 100 } },
    { name: "two", count: 1, durability: { remaining: 20, maximum: 200 } },
    { name: "healthy", count: 1, durability: { remaining: 21, maximum: 200 } },
  ]));
  assert.deepEqual(need(base, "tool_wear").map((entry) => entry.text), ["your one has 16 uses left", "your two has 20 uses left"]);
});

test("met basics raise home urgency and carried bed suppresses bed", () => {
  const snapshot = { ...snapshotWith([{ name: "kit", count: 1, families: ["sword", "pickaxe", "axe", "bed"] }]), foods: [{ name: "meal", count: 4, points: 5, saturation: 1 }] };
  const base = facts(snapshot);
  assert.equal(need(base, "home")[0]?.urgency, 0.45);
  assert.equal(need(base, "bed").length, 0);
  assert.equal(need({ ...base, unfinished: true }, "home").length, 0);
  assert.equal(need({ ...base, ownHome: true }, "home").length, 0);
  const noBed = { ...snapshot, inventory: snapshot.inventory.map((stack) => ({ ...stack, families: ["sword", "pickaxe", "axe"] })) };
  assert.equal(need(facts(noBed), "bed")[0]?.urgency, 0.45);
  assert.equal(need({ ...base, smallHouse: [{ role: "wall", count: 2 }], carriedBlocks: [{ name: "block", count: 3 }] }, "home")[0]?.text, "you have no house of your own yet; a small house takes 2 wall blocks; build can use other blocks per role: you carry 3 block");
});
