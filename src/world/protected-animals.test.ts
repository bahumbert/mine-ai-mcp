// The living ways of a mob name, for this bot's registry: a farm animal is alive by use, one with a food tag also by food.
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { isHuntQuarry, isProtectedAnimal, livingWaysOf } from "./protected-animals.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "./protected-regions.js";

const COW = 10;
/** The bot's name in these tests: every row below is its own. */
const OWNER = "Actor";
/** The bot's own plots and boxes, of the store's shape: a plot carries its kind and centre; a built box has no plot. */
const homeOf = (dimension: string): ProtectedRegion => ({
  regionId: 2, dimension, min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 74, z: 10 }, owner: OWNER, label: "home",
  plot: { kind: "home", centre: { x: 0, y: 64, z: 0 } }, landId: null,
});
const penPlot = (dimension: string): ProtectedRegion => ({
  regionId: 6, dimension, min: { x: 12, y: 60, z: -7 }, max: { x: 26, y: 74, z: 7 }, owner: OWNER, label: "pen",
  plot: { kind: "pen", centre: { x: 19, y: 64, z: 0 } }, landId: 2,
});
const penFence = (dimension: string): ProtectedRegion => ({
  regionId: 7, dimension, min: { x: 18, y: 64, z: -2 }, max: { x: 22, y: 66, z: 2 }, owner: OWNER, label: "pen fence", landId: 2,
});
const COW_TYPE = minecraftData("1.21.4").entitiesByName.cow!.id;
/** A fake bot named OWNER on 1.21.4 with one grown cow at (x, 64, z). */
const cowAt = (x: number, z: number) => createFakeBot({
  version: "1.21.4", username: OWNER, entities: { [COW]: { name: "cow", entityType: COW_TYPE, position: new Vec3(x, 64, z) } },
});

test("livingWaysOf: a farm animal with a food tag is alive by food and by use; a donkey (no food tag) by use alone; a hostile hoglin, a zombie, an allay and an unknown name neither", () => {
  const { bot } = createFakeBot({ version: "1.21.4" });
  const living = livingWaysOf(bot);
  assert.deepEqual(living("cow"), { use: true, food: true });
  assert.deepEqual(living("donkey"), { use: true, food: false });
  assert.deepEqual(living("hoglin"), { use: false, food: false });
  assert.deepEqual(living("zombie"), { use: false, food: false });
  assert.deepEqual(living("allay"), { use: false, food: false });
  assert.deepEqual(living("no_such_mob"), { use: false, food: false });
});

test("a cow on the bot's own home plot is no protected animal, so a hunt may take it", () => {
  const { bot } = cowAt(2.5, 0.5);
  setProtectedRegionsProvider(bot, () => [homeOf(bot.game.dimension)]);
  assert.equal(isProtectedAnimal(bot, bot.entities[COW]!), false);
  assert.equal(isHuntQuarry(bot, bot.entities[COW]!), true);
});

test("a cow on the bot's own pen plot outside the fence box is free; inside the fence box it is protected from a hunt", () => {
  const outside = cowAt(14.5, 5.5);
  setProtectedRegionsProvider(outside.bot, () => [penPlot(outside.bot.game.dimension), penFence(outside.bot.game.dimension)]);
  assert.equal(isHuntQuarry(outside.bot, outside.bot.entities[COW]!), true);
  const inside = cowAt(20.5, 0.5);
  setProtectedRegionsProvider(inside.bot, () => [penPlot(inside.bot.game.dimension), penFence(inside.bot.game.dimension)]);
  assert.equal(isProtectedAnimal(inside.bot, inside.bot.entities[COW]!), true);
  assert.equal(isHuntQuarry(inside.bot, inside.bot.entities[COW]!), false);
});

test("a cow on another owner's box or plot stays protected, even standing on the bot's own home plot", () => {
  const { bot } = cowAt(2.5, 0.5);
  const dimension = bot.game.dimension;
  const tomsBox: ProtectedRegion = {
    regionId: 9, dimension, min: { x: 0, y: 60, z: 0 }, max: { x: 4, y: 70, z: 4 }, owner: "Tom", label: "Tom's box", landId: null,
  };
  setProtectedRegionsProvider(bot, () => [homeOf(dimension), tomsBox]);
  assert.equal(isProtectedAnimal(bot, bot.entities[COW]!), true);
  assert.equal(isHuntQuarry(bot, bot.entities[COW]!), false);
  const tomsHome: ProtectedRegion = {
    regionId: 11, dimension, min: { x: -4, y: 60, z: -4 }, max: { x: 6, y: 74, z: 6 }, owner: "Tom", label: "Tom's home",
    plot: { kind: "home", centre: { x: 1, y: 64, z: 1 } }, landId: null,
  };
  setProtectedRegionsProvider(bot, () => [tomsHome]);
  assert.equal(isProtectedAnimal(bot, bot.entities[COW]!), true);
});
