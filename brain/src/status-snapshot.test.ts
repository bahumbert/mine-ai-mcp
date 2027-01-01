import assert from "node:assert/strict";
import test from "node:test";
import { parseStatus } from "./runtime-status.ts";

/** A `view_status` reply with the given situation fields on top of a minimal one (an older runtime sends none of them). */
function statusReply(extra: Record<string, unknown> = {}) {
  return {
    result: {
      situation: {
        position: { x: 0, y: 64, z: 0 },
        vitals: { health: 20, food: 4 },
        inventory: { stacks: [], foods: [] },
        nearby: { players: [], mobs: [] },
        ...extra,
      },
    },
  };
}

test("parseStatus keeps the kept sighting places of the situation", () => {
  const sightings = [{ species: "pig", places: [{ x: 10, y: 64, z: 4, distance: 19, minutesAgo: 2, count: 3 }] }];
  assert.deepEqual(parseStatus(statusReply({ sightings })).sightings, sightings);
});

test("parseStatus keeps a kept place's caveDepth, and a place without one stays valid", () => {
  const sightings = [{ species: "pig", places: [
    { x: 10, y: 44, z: 4, distance: 19, minutesAgo: 2, count: 3, caveDepth: 20 },
    { x: 30, y: 64, z: 4, distance: 39, minutesAgo: 5, count: 1 },
  ] }];
  assert.deepEqual(parseStatus(statusReply({ sightings })).sightings, sightings);
});

test("parseStatus keeps the sleepers needed and the last nights of the clock; an older runtime sends neither", () => {
  const clock = { phase: "night", minutesUntilChange: 9.1, timeOfDay: 12_542, sleeping: false, raining: false, sleepersNeeded: 2, lastNightsMinutes: [9.1, 1.4] };
  assert.deepEqual(parseStatus(statusReply({ clock })).clock, { phase: "night", minutesUntilChange: 9.1, timeOfDay: 12_542, sleeping: false, sleepersNeeded: 2, lastNightsMinutes: [9.1, 1.4] });
  assert.equal(parseStatus(statusReply({ clock: { phase: "night", minutesUntilChange: 9.1 } })).clock?.sleepersNeeded, undefined);
});

test("parseStatus leaves sightings unset when the runtime sends none", () => {
  assert.equal(parseStatus(statusReply()).sightings, undefined);
});

test("parseStatus keeps every hostile the runtime lists with its place: the mob groups keep one per species", () => {
  const hostile = (x: number) => ({ name: "zombie", distance: x, position: { x, y: 64, z: 0 }, threat: { damagePerHit: 3, hitsToKillYou: 7, yourHitsToKill: 4, explodes: false, unknownMelee: false } });
  const nearby = { players: [], mobs: [], hostiles: [hostile(2), hostile(3)] };
  assert.deepEqual(parseStatus(statusReply({ nearby })).hostiles, [{ name: "zombie", position: { x: 2, y: 64, z: 0 } }, { name: "zombie", position: { x: 3, y: 64, z: 0 } }]);
  assert.equal(parseStatus(statusReply()).hostiles, undefined, "an older runtime sends none");
});

test("parseStatus keeps the dropped items lying around, and leaves them unset when the runtime lists none", () => {
  const droppedItems = [{ name: "cobblestone", count: 64, distance: 1.5, position: { x: 1, y: 64, z: 1 } }];
  assert.deepEqual(parseStatus(statusReply({ nearby: { players: [], mobs: [], droppedItems } })).droppedItems, [{ name: "cobblestone", count: 64, distance: 1.5 }]);
  assert.equal(parseStatus(statusReply()).droppedItems, undefined);
});

test("parseStatus names what is in the bot's hands: the held stack and the off-hand one, nothing else", () => {
  const stack = (name: string, location: string, held: boolean) => ({ slot: 0, location, name, count: 1, held, durability: null, families: [] });
  const stacks = [stack("stone", "main", false), stack("wheat", "hotbar", true), stack("carrot", "off-hand", false)];
  assert.deepEqual(parseStatus(statusReply({ inventory: { stacks, foods: [] } })).held, ["wheat", "carrot"]);
  assert.deepEqual(parseStatus(statusReply({ inventory: { stacks: [stack("stone", "main", false)], foods: [] } })).held, []);
});

test("a species with a protected adult and a baby outside: protected is the adults, free is the baby's nearest", () => {
  const baby = { name: "sheep", kind: "animal", hostile: false, count: 1, age: "baby", nearest: { distance: 5, position: { x: 5, y: 64, z: 0 } } };
  const adults = { name: "sheep", kind: "animal", hostile: false, count: 2, age: "adult", protected: 2, nearest: { distance: 3, position: { x: 3, y: 64, z: 0 } } };
  const [sheep] = parseStatus(statusReply({ nearby: { players: [], mobs: [baby, adults] } })).mobs;
  assert.deepEqual(sheep, {
    name: "sheep", kind: "animal", hostile: false, count: 3, distance: 3, position: { x: 3, y: 64, z: 0 }, young: 1,
    protected: 2, free: { distance: 5, position: { x: 5, y: 64, z: 0 } },
  });
  // A species with no protected animal has neither fact.
  const plain = { name: "sheep", kind: "animal", hostile: false, count: 2, age: "adult", nearest: { distance: 4 } };
  const [unprotected] = parseStatus(statusReply({ nearby: { players: [], mobs: [plain] } })).mobs;
  assert.equal("protected" in unprotected!, false);
  assert.equal("free" in unprotected!, false);
});

test("free is the nearest free animal of all age groups, whichever group is listed first; protected sums the groups", () => {
  const group = (age: string, free: number) => ({
    name: "sheep", kind: "animal", hostile: false, count: 2, age, protected: 1,
    nearest: { distance: 3, position: { x: 3, y: 64, z: 0 } }, free: { distance: free, position: { x: free, y: 64, z: 0 } },
  });
  for (const mobs of [[group("adult", 30), group("baby", 10)], [group("baby", 10), group("adult", 30)]]) {
    const [sheep] = parseStatus(statusReply({ nearby: { players: [], mobs } })).mobs;
    assert.equal(sheep?.protected, 2);
    assert.deepEqual(sheep?.free, { distance: 10, position: { x: 10, y: 64, z: 0 } });
  }
});

test("T1 parseStatus keeps where each carried stack is, so worn armour is told from a bag slot; an older runtime sends no location", () => {
  const stack = (name: string, location: string | undefined, count: number) => ({ slot: 0, ...(location === undefined ? {} : { location }), name, count, held: false, durability: null, families: [] });
  const stacks = [stack("iron_helmet", "head", 1), stack("cobblestone", "main", 3), stack("stone", undefined, 2)];
  assert.deepEqual(parseStatus(statusReply({ inventory: { stacks, foods: [] } })).inventory, [
    { name: "iron_helmet", count: 1, durability: null, families: [], location: "head" },
    { name: "cobblestone", count: 3, durability: null, families: [], location: "main" },
    { name: "stone", count: 2, durability: null, families: [] },
  ]);
});
