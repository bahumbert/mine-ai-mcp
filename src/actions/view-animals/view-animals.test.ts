/** What `view_animals` counts in a box: animals only, by feet cell, grouped by name and age, and whether the box is loaded. */
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { parseViewAnimalsRequest, viewAnimals } from "./index.js";

const registry = minecraftData("1.21.4");

interface Spawn {
  readonly name: string;
  readonly at: Vec3;
  readonly baby?: boolean;
}

/** Entities keyed from id 2, as the fake bot takes them: the registry type and the baby metadata the game sends. */
function herd(spawns: readonly Spawn[]) {
  return Object.fromEntries(
    spawns.map((spawn, index) => [index + 2, {
      name: spawn.name,
      entityType: registry.entitiesByName[spawn.name]!.id,
      position: spawn.at,
      baby: spawn.baby === true,
    }]),
  );
}

async function view(bot: Parameters<typeof viewAnimals>[0], input: unknown) {
  return viewAnimals(bot, parseViewAnimalsRequest(input), {});
}

const BOX = { min: { x: 0, y: 64, z: 0 }, max: { x: 4, y: 66, z: 4 } };

test("two cows and a young inside are counted by age", async () => {
  const { bot } = createFakeBot({ entities: herd([
    { name: "cow", at: new Vec3(1.5, 64, 1.5) },
    { name: "cow", at: new Vec3(2.5, 64, 2.5) },
    { name: "cow", at: new Vec3(3.5, 64, 0.5), baby: true },
  ]) });
  assert.deepEqual(await view(bot, BOX), {
    status: "succeeded",
    loaded: true,
    groups: [
      { name: "cow", age: "adult", inside: 2, near: 0 },
      { name: "cow", age: "young", inside: 1, near: 0 },
    ],
  });
});

test("one outside within the margin is near, one beyond the margin is not listed", async () => {
  const { bot } = createFakeBot({ entities: herd([
    { name: "cow", at: new Vec3(5.5, 64, 1.5) },
    { name: "cow", at: new Vec3(7.5, 64, 1.5) },
  ]) });
  assert.deepEqual((await view(bot, { ...BOX, margin: 1 })).groups, [{ name: "cow", age: "adult", inside: 0, near: 1 }]);
});

test("a zombie is not listed", async () => {
  const { bot } = createFakeBot({ entities: herd([{ name: "zombie", at: new Vec3(2.5, 64, 2.5) }]) });
  assert.deepEqual((await view(bot, BOX)).groups, []);
});

test("an unloaded column makes the box not loaded, and the animals seen are still counted", async () => {
  const { bot } = createFakeBot({ loadedColumns: [[0, 0]], entities: herd([{ name: "cow", at: new Vec3(1.5, 64, 1.5) }]) });
  assert.deepEqual(await view(bot, { min: BOX.min, max: { x: 20, y: 66, z: 4 } }), {
    status: "succeeded",
    loaded: false,
    groups: [{ name: "cow", age: "adult", inside: 1, near: 0 }],
  });
});

test("margin 17 and -1 refused, margin 0 and 16 accepted", () => {
  assert.throws(() => parseViewAnimalsRequest({ ...BOX, margin: 17 }));
  assert.throws(() => parseViewAnimalsRequest({ ...BOX, margin: -1 }));
  assert.equal(parseViewAnimalsRequest({ ...BOX, margin: 0 }).margin, 0);
  assert.equal(parseViewAnimalsRequest({ ...BOX, margin: 16 }).margin, 16);
});

test("a margin must be loaded too: a box loaded alone is not loaded with its margin", async () => {
  const { bot } = createFakeBot({ loadedColumns: [[0, 0]], entities: herd([]) });
  const box = { min: { x: 0, y: 64, z: 0 }, max: { x: 4, y: 66, z: 4 } };
  assert.equal((await view(bot, box)).loaded, true);
  assert.equal((await view(bot, { ...box, margin: 1 })).loaded, false);
});

test("a farthest corner 31.5 blocks from the feet is within the reach, 32.5 is not", async () => {
  // The feet stand at x 0.5: the box -31..0 has its farthest corner 31.5 away, -32..-1 has it 32.5 away.
  const { bot } = createFakeBot({ loadedColumns: [[-2, 0], [-1, 0], [0, 0]], entities: herd([]) });
  const alongX = (minX: number, maxX: number) => ({ min: { x: minX, y: 64, z: 0 }, max: { x: maxX, y: 64, z: 0 } });
  assert.equal((await view(bot, alongX(-31, 0))).loaded, true);
  assert.equal((await view(bot, alongX(-32, -1))).loaded, false);
});

test("the reach is the distance in space: 22 blocks along x and z is within it, 23 is beyond", async () => {
  const { bot } = createFakeBot({ loadedColumns: [[0, 0], [1, 0], [0, 1], [1, 1]], entities: herd([]) });
  const diagonal = (maxXZ: number) => ({ min: { x: 0, y: 64, z: 0 }, max: { x: maxXZ, y: 64, z: maxXZ } });
  assert.equal((await view(bot, diagonal(22))).loaded, true);
  assert.equal((await view(bot, diagonal(23))).loaded, false);
});

test("reversed bounds refused, not swapped", () => {
  assert.throws(() => parseViewAnimalsRequest({ min: { x: 5, y: 64, z: 0 }, max: { x: 0, y: 66, z: 4 } }));
  assert.throws(() => parseViewAnimalsRequest({ min: { x: 0, y: 67, z: 0 }, max: { x: 4, y: 66, z: 4 } }));
});

test("a side of 32 cells is accepted and 33 refused; a volume of 32 x 16 x 32 is accepted and 32 x 17 x 32 refused", () => {
  assert.doesNotThrow(() => parseViewAnimalsRequest({ min: { x: 0, y: 0, z: 0 }, max: { x: 31, y: 0, z: 0 } }));
  assert.throws(() => parseViewAnimalsRequest({ min: { x: 0, y: 0, z: 0 }, max: { x: 32, y: 0, z: 0 } }), /VIEW_ANIMALS_TOO_LARGE/u);
  assert.doesNotThrow(() => parseViewAnimalsRequest({ min: { x: 0, y: 0, z: 0 }, max: { x: 31, y: 15, z: 31 } }));
  assert.throws(() => parseViewAnimalsRequest({ min: { x: 0, y: 0, z: 0 }, max: { x: 31, y: 16, z: 31 } }), /VIEW_ANIMALS_TOO_LARGE/u);
});

test("an animal on the max cell is inside, one at max+1 is near with margin 1 and not listed with margin 0", async () => {
  const { bot } = createFakeBot({ entities: herd([
    { name: "cow", at: new Vec3(4.5, 64, 4.5) },
    { name: "cow", at: new Vec3(5.5, 64, 4.5) },
  ]) });
  assert.deepEqual((await view(bot, BOX)).groups, [{ name: "cow", age: "adult", inside: 1, near: 0 }]);
  assert.deepEqual((await view(bot, { ...BOX, margin: 1 })).groups, [{ name: "cow", age: "adult", inside: 1, near: 1 }]);
});

test("an animal whose age flag holds no boolean has unknown age", async () => {
  const babyIndex = registry.entitiesByName.cow!.metadataKeys!.indexOf("baby");
  const { bot } = createFakeBot({ entities: herd([{ name: "cow", at: new Vec3(1.5, 64, 1.5) }]) });
  const metadata: unknown[] = [];
  metadata[babyIndex] = "unread";
  Reflect.set(bot.entities[2]!, "metadata", metadata);
  assert.deepEqual((await view(bot, BOX)).groups, [{ name: "cow", age: "unknown", inside: 1, near: 0 }]);
});

test("an animal whose age flag has not arrived yet reads as adult (the known limit)", async () => {
  const { bot } = createFakeBot({ entities: herd([{ name: "cow", at: new Vec3(1.5, 64, 1.5) }]) });
  Reflect.set(bot.entities[2]!, "metadata", []);
  assert.deepEqual((await view(bot, BOX)).groups, [{ name: "cow", age: "adult", inside: 1, near: 0 }]);
});

test("a box whose far corner is beyond 32 blocks is not loaded even when its columns are", async () => {
  const { bot } = createFakeBot({ loadedColumns: [[6, 6]], entities: herd([{ name: "cow", at: new Vec3(101.5, 64, 101.5) }]) });
  const result = await view(bot, { min: { x: 100, y: 64, z: 100 }, max: { x: 104, y: 66, z: 104 } });
  assert.equal(result.loaded, false);
  assert.deepEqual(result.groups, [{ name: "cow", age: "adult", inside: 1, near: 0 }]);
});

test("groups sort by name, then adult before young", async () => {
  const { bot } = createFakeBot({ entities: herd([
    { name: "sheep", at: new Vec3(1.5, 64, 1.5) },
    { name: "cow", at: new Vec3(2.5, 64, 1.5), baby: true },
    { name: "cow", at: new Vec3(3.5, 64, 1.5) },
  ]) });
  assert.deepEqual((await view(bot, BOX)).groups, [
    { name: "cow", age: "adult", inside: 1, near: 0 },
    { name: "cow", age: "young", inside: 1, near: 0 },
    { name: "sheep", age: "adult", inside: 1, near: 0 },
  ]);
});
