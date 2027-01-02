import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, itemOf } from "../../test-support/fake-bot/index.js";
import { NO_FOES } from "../../survival/state/foe-marks.js";
import { nearbySleepHostiles } from "../sleep/sleep.js";
import { exitThreats } from "./exit-threats.js";

/** The exit is a cell; a standing bot in it is at the cell's middle, (0.5, 64, 0.5). */
const EXIT = new Vec3(0, 64, 0);
/** The bed is a whole cell, as the refusal passes it. */
const BED = new Vec3(0, 64, 0);
const NONE = { resolvedIds: new Set<number>(), attackerIds: new Set<number>(), foes: NO_FOES };

/** The threats a standing bot at the exit would have, for one mob placed at `position`. */
function threatsFor(name: string, position: Vec3, options: { bow?: boolean; wall?: boolean; crouched?: boolean } = {}) {
  const { bot, world } = createFakeBot({ entities: { 2: { name, position } } });
  if (options.wall) for (const y of [64, 65, 66]) for (const z of [-1, 0, 1]) world.setCell(new Vec3(4, y, z), "stone");
  if (options.bow) bot.entities[2]!.setEquipment(0, itemOf(bot.registry, "bow"));
  if (options.crouched) Reflect.set(bot.entity, "eyeHeight", 1.27);
  return exitThreats(bot, EXIT, NONE).map((threat) => ({ name: threat.name, distance: threat.distance }));
}

/** The mobs that block sleeping in the bed, for one mob placed at `position`. */
function blockersFor(name: string, position: Vec3): string[] {
  const { bot } = createFakeBot({ entities: { 2: { name, position } } });
  return nearbySleepHostiles(bot, BED).map((hostile) => hostile.name);
}

/** One row per exit case: the mob, where it stands, the options, and the threats the exit must list. */
const EXIT_CASES: Array<{
  title: string;
  name: string;
  at: Vec3;
  options?: { bow?: boolean; wall?: boolean; crouched?: boolean };
  expected: Array<{ name: string; distance: number }>;
}> = [
  { title: "a zombie 8 blocks from the exit with a clear line is listed", name: "zombie", at: new Vec3(8.5, 64, 0.5), expected: [{ name: "zombie", distance: 8 }] },
  { title: "a zombie 8.5 blocks from the exit is not listed", name: "zombie", at: new Vec3(9, 64, 0.5), expected: [] },
  { title: "a zombie 8.4 blocks from the exit on its west side is not listed", name: "zombie", at: new Vec3(-7.9, 64, 0.5), expected: [] },
  { title: "a zombie behind a wall is not listed", name: "zombie", at: new Vec3(8.5, 64, 0.5), options: { wall: true }, expected: [] },
  { title: "a skeleton with a bow 16 blocks from the exit is listed", name: "skeleton", at: new Vec3(16.5, 64, 0.5), options: { bow: true }, expected: [{ name: "skeleton", distance: 16 }] },
  { title: "a skeleton with a bow 16.5 blocks from the exit is not listed", name: "skeleton", at: new Vec3(17, 64, 0.5), options: { bow: true }, expected: [] },
  { title: "a witch 12 blocks from the exit is not listed: it holds no ranged weapon", name: "witch", at: new Vec3(12.5, 64, 0.5), expected: [] },
  { title: "a cow beside the exit is not listed", name: "cow", at: new Vec3(2.5, 64, 0.5), expected: [] },
];

for (const row of EXIT_CASES) {
  test(row.title, () => {
    assert.deepEqual(threatsFor(row.name, row.at, row.options), row.expected);
  });
}

test("a crouched bot at the exit still lists a zombie 8 blocks away (the sight line is not the crouch's)", () => {
  assert.deepEqual(threatsFor("zombie", new Vec3(8.5, 64, 0.5), { crouched: true }), [{ name: "zombie", distance: 8 }]);
});

/** One row per bed case: a mob at an offset from the bed cell, and whether it blocks the sleep. */
const BED_CASES: Array<{ title: string; name: string; offset: Vec3; blocks: boolean }> = [
  { title: "a zombie 8 across the bed blocks it", name: "zombie", offset: new Vec3(8, 0, 0), blocks: true },
  { title: "a zombie 8 west of the bed blocks it", name: "zombie", offset: new Vec3(-8, 0, 0), blocks: true },
  { title: "a zombie 8 north of the bed blocks it", name: "zombie", offset: new Vec3(0, 0, -8), blocks: true },
  { title: "a zombie 8 south of the bed blocks it", name: "zombie", offset: new Vec3(0, 0, 8), blocks: true },
  { title: "a zombie 5 up from the bed blocks it", name: "zombie", offset: new Vec3(0, 5, 0), blocks: true },
  { title: "a zombie 5 down from the bed blocks it", name: "zombie", offset: new Vec3(0, -5, 0), blocks: true },
  { title: "a zombie 9 across the bed does not block it", name: "zombie", offset: new Vec3(9, 0, 0), blocks: false },
  { title: "a zombie 9 west of the bed does not block it", name: "zombie", offset: new Vec3(-9, 0, 0), blocks: false },
  { title: "a zombie 9 south of the bed does not block it", name: "zombie", offset: new Vec3(0, 0, 9), blocks: false },
  { title: "a zombie 9 north of the bed does not block it", name: "zombie", offset: new Vec3(0, 0, -9), blocks: false },
  { title: "a zombie 6 up from the bed does not block it", name: "zombie", offset: new Vec3(0, 6, 0), blocks: false },
  { title: "a zombie 6 down from the bed does not block it", name: "zombie", offset: new Vec3(0, -6, 0), blocks: false },
];

for (const row of BED_CASES) {
  test(row.title, () => {
    assert.deepEqual(blockersFor(row.name, BED.plus(row.offset)), row.blocks ? [row.name] : []);
  });
}

test("an enderman inside the bed's box blocks the bed", () => {
  assert.deepEqual(blockersFor("enderman", new Vec3(4.5, 66, -3.5)), ["enderman"]);
});

test("a slime does not block the bed", () => {
  assert.deepEqual(blockersFor("slime", new Vec3(2.5, 64, 0.5)), []);
});
