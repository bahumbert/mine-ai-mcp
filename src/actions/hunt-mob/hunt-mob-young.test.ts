// Plan 2026-12-14-animal-breeding Task 7 (D4): a young farm animal drops nothing (contract check `animal-young-loot`), so a
// hunt never takes it; a young hostile mob (a baby zombie drops loot) and an animal of unknown age still are quarry.
// The observation-window cases are in hunt-mob.test.ts beside the protected-animal window case they share a rig with.
import minecraftData from "minecraft-data";
import assert from "node:assert/strict";
import test from "node:test";
import { observeMobAge } from "../../world/mob-age.js";
import { huntMob } from "./hunt-mob.js";
import { died, dependencies, huntBot, huntOf, protectedStore, mob, young } from "./hunt-mob-fixtures.test.js";

const registry = minecraftData("1.21.4");
const COW_TYPE = registry.entitiesByName.cow!.id;

test("a young is never the target: the grown cow farther away is engaged", async () => {
  const inventory = { count: 0 };
  const bot = huntBot([young(mob(7, COW_TYPE, "cow", 2)), mob(8, COW_TYPE, "cow", 6)], inventory, 20, { dropName: "beef" });
  const engaged: number[] = [];
  const result = await huntMob(bot, huntOf("cow", "beef"), {},
    { ...dependencies(bot, inventory, []), engageTarget: async (target) => { engaged.push(target.id); return died(1, target.position.x); } });

  assert.deepEqual(engaged, [8]);
  assert.equal(result.termination, "quantity_collected");
  assert.deepEqual(result.hunt.targets.map(({ id }) => id), [8], "the census lists the grown cow only");
});

// The code and the start `No loaded` of the plain answer stay (`l6fix-counts.py`, the recorded benches); only young loaded is the new variant.
for (const row of [
  { name: "no cow loaded says none in sight", youngCows: 0, error: "[HUNT_TARGET_NOT_LOADED] No loaded cow to hunt in sight after observing beef 0/1." },
  { name: "only young loaded says so, and engages none", youngCows: 2, error: "[HUNT_TARGET_NOT_LOADED] Only young cow loaded (they drop nothing) after observing beef 0/1." },
]) test(`the not-loaded answer: ${row.name}`, async () => {
  const inventory = { count: 0 };
  const bot = huntBot(Array.from({ length: row.youngCows }, (_, index) => young(mob(7 + index, COW_TYPE, "cow", 2 + 3 * index))), inventory, 20, { dropName: "beef" });
  const engaged: number[] = [];
  const result = await huntMob(bot, huntOf("cow", "beef"), {},
    { ...dependencies(bot, inventory, []), engageTarget: async (target) => { engaged.push(target.id); return died(1, 2); } });

  assert.deepEqual(engaged, []);
  assert.equal(result.status, "failed");
  assert.equal(result.termination, "no_loaded_targets");
  assert.equal(result.error, row.error);
  assert.deepEqual(result.hunt.targets, []);
});

test("only young loaded, one grown cow inside a protected region: both facts are said", async (t) => {
  const inventory = { count: 0 };
  const penned = mob(7, COW_TYPE, "cow", 2);
  const bot = huntBot([penned, young(mob(8, COW_TYPE, "cow", 6))], inventory, 20, { dropName: "beef" });
  await (await protectedStore(bot, t)).around(penned);
  const result = await huntMob(bot, huntOf("cow", "beef"), {}, dependencies(bot, inventory, []));
  assert.equal(result.status, "failed");
  assert.match(result.error, /^\[HUNT_TARGET_NOT_LOADED\] Only young cow loaded \(they drop nothing\) after observing beef 0\/1 \(1 more inside protected areas\)\. They are never hunted/u);
});

// A baby slot holding neither true nor false reads as `unknown` (`observeMobAge`): the hunt keeps its old target rule for it.
for (const row of [
  { name: "a young zombie (a hostile baby drops its loot)", mobName: "zombie", dropName: "rotten_flesh", kind: "Hostile mobs", unarmed: true, ageSlot: true },
  { name: "a cow of unknown age", mobName: "cow", dropName: "beef", kind: "Passive mobs", unarmed: false, ageSlot: 1 },
] as const) test(`${row.name} is still a target`, async () => {
  const inventory = { count: 0 };
  const entity = mob(7, registry.entitiesByName[row.mobName]!.id, row.mobName, 3, row.kind);
  const bot = huntBot([row.ageSlot === true ? young(entity) : entity], inventory, 20, { dropName: row.dropName });
  if (row.ageSlot !== true) {
    assert.ok(Reflect.set(bot.entities[7]!.metadata, bot.registry.entitiesByName[row.mobName]!.metadataKeys!.indexOf("baby"), row.ageSlot));
    assert.equal(observeMobAge(bot, bot.entities[7]!), "unknown");
  }
  const engaged: number[] = [];
  const result = await huntMob(bot, huntOf(row.mobName, row.dropName, { unarmed: row.unarmed }), {},
    { ...dependencies(bot, inventory, []), engageTarget: async (target) => { engaged.push(target.id); return died(1, 3); } });
  assert.deepEqual(engaged, [7]);
  assert.equal(result.termination, "quantity_collected");
});

test("the pursuit's choice reads the age at each look, and a young chosen as grown is not engaged", async () => {
  const inventory = { count: 0 };
  const bot = huntBot([mob(7, COW_TYPE, "cow", 3), young(mob(8, COW_TYPE, "cow", 5))], inventory, 20, { dropName: "beef" });
  const babyIndex = bot.registry.entitiesByName.cow!.metadataKeys!.indexOf("baby");
  /** The server's metadata packet for the baby flag: the client's entity takes the new value in place (mineflayer `entities.js:470-474`). */
  const setBaby = (id: number, flag: boolean) => assert.ok(Reflect.set(bot.entities[id]!.metadata, babyIndex, flag));
  const engaged: number[] = [];
  const outcomes: string[] = [];
  const result = await huntMob(bot, huntOf("cow", "beef"), {}, {
    ...dependencies(bot, inventory, []),
    pursue: async (request) => {
      assert.equal(request.matches(bot.entities[8]!), false, "the young is no match");
      assert.equal(request.matches(bot.entities[7]!), true, "the grown cow is");
      setBaby(7, true);
      assert.equal(request.matches(bot.entities[7]!), false, "a cow whose baby flag arrives late is no match");
      setBaby(7, false);
      setBaby(8, false);
      assert.equal(request.matches(bot.entities[8]!), true, "an age read again as grown is a match");
      setBaby(8, true);
      setBaby(7, true);
      outcomes.push((await request.engage(7)).kind);
      return { status: "no_targets", reason: null };
    },
    engageTarget: async (target) => { engaged.push(target.id); return died(1, 3); },
  });
  assert.deepEqual(outcomes, ["target_lost"], "the recheck before the engagement refuses the young");
  assert.deepEqual(engaged, []);
  assert.equal(result.termination, "no_loaded_targets");
});
