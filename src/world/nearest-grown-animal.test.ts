/** `nearestGrownAnimal` and its clause on the shared fake bot: the nearest grown animal of a kind that the caller may use. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { nearestGrownAnimal, nearestGrownClause } from "./nearest-grown-animal.js";

const FROM = new Vec3(0.5, 64, 0.5);
const anyEntity = () => true;

test("the nearest grown sheep is named with its distance and its cell; a lamb and a cow never count", () => {
  const { bot } = createFakeBot({
    position: FROM,
    entities: {
      10: { name: "sheep", position: new Vec3(38.5, 64, 0.5) },
      11: { name: "sheep", position: new Vec3(60.5, 64, 0.5) },
      12: { name: "sheep", position: new Vec3(20.5, 64, 0.5), baby: true },
      13: { name: "cow", position: new Vec3(10.5, 64, 0.5) },
    },
  });
  assert.deepEqual(nearestGrownAnimal(bot, "sheep", FROM, anyEntity), {
    nearest: { distance: 38, at: { x: 38, y: 64, z: 0 } },
    skipped: 0,
  });
});

test("a filter that refuses the nearest gives the next one and counts the refusal", () => {
  const { bot } = createFakeBot({
    position: FROM,
    entities: {
      10: { name: "sheep", position: new Vec3(38.5, 64, 0.5) },
      11: { name: "sheep", position: new Vec3(60.5, 64, 0.5) },
    },
  });
  const beyondX50 = (entity: { position: Vec3 }) => entity.position.x > 50;
  assert.deepEqual(nearestGrownAnimal(bot, "sheep", FROM, beyondX50), {
    nearest: { distance: 60, at: { x: 60, y: 64, z: 0 } },
    skipped: 1,
  });
});

test("no grown sheep at all: no nearest, nothing skipped", () => {
  const { bot } = createFakeBot({
    position: FROM,
    entities: { 12: { name: "sheep", position: new Vec3(20.5, 64, 0.5), baby: true } },
  });
  assert.deepEqual(nearestGrownAnimal(bot, "sheep", FROM, anyEntity), { nearest: null, skipped: 0 });
});

test("a sheep that is no longer valid is never named", () => {
  const { bot } = createFakeBot({
    position: FROM,
    entities: { 10: { name: "sheep", position: new Vec3(5.5, 64, 0.5) } },
  });
  bot.entities[10]!.isValid = false;
  assert.deepEqual(nearestGrownAnimal(bot, "sheep", FROM, anyEntity), { nearest: null, skipped: 0 });
});

test("the spot is the cell of the animal: a sheep floating at y 62.6, x -3.5 is at -4 62 0", () => {
  const { bot } = createFakeBot({
    position: FROM,
    entities: { 10: { name: "sheep", position: new Vec3(-3.5, 62.6, 0.5) } },
  });
  const { nearest } = nearestGrownAnimal(bot, "sheep", FROM, anyEntity);
  assert.deepEqual(nearest?.at, { x: -4, y: 62, z: 0 });
});

test("the clause names the nearest with its distance and cell; the box word when boxed", () => {
  const spot = { distance: 38, at: { x: 38, y: 64, z: 0 } };
  assert.equal(nearestGrownClause("sheep", { nearest: spot, skipped: 0 }, false), "; the nearest grown sheep loaded is 38 blocks away at x=38 y=64 z=0");
  assert.equal(
    nearestGrownClause("sheep", { nearest: spot, skipped: 2 }, true),
    "; the nearest grown sheep loaded inside the box is 38 blocks away at x=38 y=64 z=0",
  );
});

test("every refused grown sheep is counted, at any distance: the one 3 blocks off and the one 80 blocks off", () => {
  const { bot } = createFakeBot({
    position: FROM,
    entities: {
      10: { name: "sheep", position: new Vec3(3.5, 64, 0.5) },
      11: { name: "sheep", position: new Vec3(80.5, 64, 0.5) },
    },
  });
  assert.deepEqual(nearestGrownAnimal(bot, "sheep", FROM, () => false), { nearest: null, skipped: 2 });
});

test("a refused grown sheep 50 blocks off is counted skipped", () => {
  const { bot } = createFakeBot({
    position: FROM,
    entities: { 10: { name: "sheep", position: new Vec3(50.5, 64, 0.5) } },
  });
  assert.deepEqual(nearestGrownAnimal(bot, "sheep", FROM, () => false), { nearest: null, skipped: 1 });
});

test("the clause says how many grown ones were refused, else that none is loaded", () => {
  assert.equal(nearestGrownClause("cow", { nearest: null, skipped: 2 }, true), "; 2 grown cow loaded, none that this call may use");
  assert.equal(nearestGrownClause("cow", { nearest: null, skipped: 0 }, false), "; none loaded");
});
