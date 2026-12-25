import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "../testing.ts";
import { houseDoor, houseSign } from "./temporary-door.ts";

const at = { x: 0, y: 64, z: 0 };

const RECIPES = {
  oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] },
  spruce_planks: { makes: 4, needs: [{ item: "spruce_log", count: 1 }] },
  birch_planks: { makes: 4, needs: [{ item: "birch_log", count: 1 }] },
  crafting_table: { makes: 1, needs: [{ item: "oak_planks", count: 4 }] },
  oak_door: { makes: 3, needs: [{ item: "oak_planks", count: 6 }] },
  spruce_door: { makes: 3, needs: [{ item: "spruce_planks", count: 6 }] },
  birch_door: { makes: 3, needs: [{ item: "birch_planks", count: 6 }] },
};

function fakeRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.recipes = RECIPES;
  runtime.itemFamilies = { wooden_door: ["oak_door", "spruce_door", "birch_door"] };
  return runtime;
}

/** The house's answer for `inventory`: the fake planner reads the bot's own inventory, so both get the same one. */
function ask(runtime: FakeRuntime, own: string | undefined, inventory: readonly { readonly name: string; readonly count: number }[]): Promise<string | undefined> {
  runtime.snapshot = { ...runtime.snapshot, inventory };
  return houseDoor(runtime, own, { inventory, position: at });
}

const TABLE = { name: "crafting_table", count: 1 };

test("a carried own door is the answer, before another carried door", async () => {
  const runtime = fakeRuntime();
  assert.equal(await ask(runtime, "oak_door", [{ name: "spruce_door", count: 1 }, { name: "oak_door", count: 1 }]), "oak_door");
});

test("with no own door, the first carried door the hand opens is the answer", async () => {
  const runtime = fakeRuntime();
  assert.equal(await ask(runtime, undefined, [{ name: "spruce_door", count: 1 }]), "spruce_door");
});

test("with no own door and no door carried or wood near, the answer is undefined", async () => {
  const runtime = fakeRuntime();
  assert.equal(await ask(runtime, undefined, []), undefined);
});

test("planks of another wood carried give that wood's door", async () => {
  const runtime = fakeRuntime();
  assert.equal(await ask(runtime, "oak_door", [{ name: "spruce_planks", count: 6 }, TABLE]), "spruce_door");
});

test("own and another door both ready give own", async () => {
  const runtime = fakeRuntime();
  assert.equal(await ask(runtime, "oak_door", [{ name: "oak_planks", count: 6 }, { name: "spruce_planks", count: 6 }, TABLE]), "oak_door");
});

test("nothing carried, one wood's logs near give that wood's door", async () => {
  const runtime = fakeRuntime();
  runtime.world.set("2,64,0", "spruce_log");
  assert.equal(await ask(runtime, "oak_door", [TABLE]), "spruce_door");
});

test("two woods near with equal units give the nearer, when it comes later in the tag", async () => {
  const runtime = fakeRuntime();
  runtime.world.set("5,64,0", "oak_log");
  runtime.world.set("2,64,0", "spruce_log");
  assert.equal(await ask(runtime, "birch_door", [TABLE]), "spruce_door");
});

test("own among equal candidates near gives own, even when another wood is nearer", async () => {
  const runtime = fakeRuntime();
  runtime.world.set("5,64,0", "oak_log");
  runtime.world.set("2,64,0", "spruce_log");
  assert.equal(await ask(runtime, "oak_door", [TABLE]), "oak_door");
});

test("fewer missing units win over a nearer wood", async () => {
  const runtime = fakeRuntime();
  runtime.world.set("2,64,0", "spruce_log");
  runtime.world.set("9,64,0", "oak_log");
  assert.equal(await ask(runtime, "oak_door", [{ name: "oak_planks", count: 2 }, TABLE]), "oak_door");
  assert.deepEqual(runtime.preferences.at(-1), ["spruce_log", "oak_log"], "the planner gets the near woods, nearest first");
});

test("fewer missing units win over a nearer wood when another door is own", async () => {
  const runtime = fakeRuntime();
  runtime.world.set("2,64,0", "spruce_log");
  runtime.world.set("9,64,0", "oak_log");
  assert.equal(await ask(runtime, "birch_door", [{ name: "oak_planks", count: 2 }, TABLE]), "oak_door");
});

test("a door that needs one wood and a table whose planks come from the nearest wood gives the nearer wood's door", async () => {
  const runtime = fakeRuntime();
  // The planner takes the table's planks from the nearest wood, whatever the door (src/utils/craft-plan.ts).
  runtime.recipes = { ...RECIPES, crafting_table: { makes: 1, needs: [{ item: "birch_planks", count: 4 }] } };
  runtime.world.set("2,64,0", "birch_log");
  runtime.world.set("5,64,0", "spruce_log");
  assert.equal(await ask(runtime, "oak_door", []), "birch_door");
});

test("a door with one missing log that is not near is passed over", async () => {
  const runtime = fakeRuntime();
  runtime.recipes = { ...RECIPES, crafting_table: { makes: 1, needs: [{ item: "birch_planks", count: 4 }] } };
  runtime.world.set("2,64,0", "birch_log");
  assert.equal(await ask(runtime, "oak_door", []), "birch_door");
});

test("six planks and no table are not a ready door: the answer is the wood that is near", async () => {
  const runtime = fakeRuntime();
  runtime.world.set("2,64,0", "spruce_log");
  assert.equal(await ask(runtime, "oak_door", [{ name: "oak_planks", count: 6 }]), "spruce_door");
});

test("six planks and a table carried give a ready door: own", async () => {
  const runtime = fakeRuntime();
  runtime.world.set("2,64,0", "spruce_log");
  assert.equal(await ask(runtime, "oak_door", [{ name: "oak_planks", count: 6 }, TABLE]), "oak_door");
});

test("a crafting planner that throws gives own, and the next call asks it again", async () => {
  const runtime = fakeRuntime();
  const inventory = [{ name: "spruce_planks", count: 6 }, TABLE];
  const answer = runtime.craftingNeeds.bind(runtime);
  let failing = true;
  runtime.craftingNeeds = async (items, prefer) => {
    if (failing) {
      failing = false;
      throw new Error("planner down");
    }
    return answer(items, prefer);
  };
  assert.equal(await ask(runtime, "oak_door", inventory), "oak_door");
  assert.equal(await ask(runtime, "oak_door", inventory), "spruce_door");
});

test("the same inventory, chunk and own give the cached answer without asking the planner or reading blocks again", async () => {
  const runtime = fakeRuntime();
  let blockReads = 0;
  const readBlocks = runtime.blockKinds.bind(runtime);
  runtime.blockKinds = (...args) => {
    blockReads++;
    return readBlocks(...args);
  };
  const inventory = [{ name: "spruce_planks", count: 6 }, TABLE];
  const first = await ask(runtime, "oak_door", inventory);
  const asked = runtime.preferences.length;
  const read = blockReads;
  assert.equal(await ask(runtime, "oak_door", inventory), first);
  assert.equal(runtime.preferences.length, asked, "no planner call on the second answer");
  assert.equal(blockReads, read, "no block read on the second answer");
});

test("a cached wood answer is kept: the second ask adds no planner call", async () => {
  const runtime = fakeRuntime();
  runtime.world.set("2,64,0", "spruce_log");
  assert.equal(await ask(runtime, "oak_door", [TABLE]), "spruce_door");
  const asked = runtime.preferences.length;
  assert.equal(await ask(runtime, "oak_door", [TABLE]), "spruce_door");
  assert.equal(runtime.preferences.length, asked, "no planner call on the second answer");
});

test("after a no-wood answer, logs appearing give the new door", async () => {
  const runtime = fakeRuntime();
  assert.equal(await ask(runtime, "oak_door", [TABLE]), "oak_door");
  runtime.world.set("2,64,0", "spruce_log");
  assert.equal(await ask(runtime, "oak_door", [TABLE]), "spruce_door");
});

test("a changed plank count, chunk or own door asks the planner again, and an unchanged chunk does not", async () => {
  const runtime = fakeRuntime();
  const askedAt = async (own: string, count: number, x: number): Promise<boolean> => {
    const inventory = [{ name: "spruce_planks", count }, TABLE];
    runtime.snapshot = { ...runtime.snapshot, inventory };
    const asked = runtime.preferences.length;
    await houseDoor(runtime, own, { inventory, position: { x, y: 64, z: 0 } });
    return runtime.preferences.length > asked;
  };
  assert.equal(await askedAt("oak_door", 12, 0), true, "first ask");
  assert.equal(await askedAt("oak_door", 12, 15), false, "same chunk, same count and own: cached");
  assert.equal(await askedAt("oak_door", 11, 15), true, "a changed count");
  assert.equal(await askedAt("oak_door", 11, 16), true, "a changed chunk");
  assert.equal(await askedAt("birch_door", 11, 16), true, "a changed own door");
});

// Spec 2026-12-24-small-homes D2: the sign is chosen as the door is; the hints ask for both at every goal call.
test("a sign's answer is remembered apart from the door's: asked once, and never given for a door with no own", async () => {
  const runtime = fakeRuntime();
  runtime.recipes = { ...RECIPES, oak_sign: { makes: 3, needs: [{ item: "oak_planks", count: 6 }, { item: "stick", count: 1 }] } };
  runtime.itemFamilies = { ...runtime.itemFamilies, sign: ["oak_sign"] };
  runtime.world.set("2,64,0", "oak_log");
  const snapshot = { inventory: [TABLE, { name: "stick", count: 1 }], position: at };
  runtime.snapshot = { ...runtime.snapshot, inventory: snapshot.inventory };
  assert.equal(await houseSign(runtime, snapshot), "oak_sign");
  const asked = runtime.preferences.length;
  assert.equal(await houseSign(runtime, snapshot), "oak_sign");
  assert.equal(runtime.preferences.length, asked, "no planner call on the second answer");
  assert.equal(await houseDoor(runtime, undefined, snapshot), undefined, "no door is carried: the remembered sign is no door");
});
