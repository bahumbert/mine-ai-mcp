import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { columnGround } from "./chunk-sky.js";

test("a dry column's ground is the feet level above the stone, its top of liquid is the ground itself, and its top is the cell below the first air", () => {
  const bot = createFakeBot({ position: new Vec3(0.5, 64, 0.5), groundY: 60, loadedColumns: [[0, 0]] }).bot;
  assert.deepEqual(columnGround(bot, 0, 0, () => 61), { groundY: 61, surfaceY: 61, topY: 60, wet: false, lava: false, tree: false });
});

test("a pond column's ground is 61, the top of its water 63 and its top 62, and it is wet; an unloaded column is null", () => {
  const cells = {
    "1,61,0": { name: "water", properties: { level: "0" } },
    "1,62,0": { name: "water", properties: { level: "0" } },
  };
  const bot = createFakeBot({ position: new Vec3(0.5, 64, 0.5), groundY: 60, loadedColumns: [[0, 0]], cells }).bot;
  const hint = (x: number) => (x === 1 ? 63 : 61);
  assert.deepEqual(columnGround(bot, 1, 0, hint), { groundY: 61, surfaceY: 63, topY: 62, wet: true, lava: false, tree: false });
  assert.equal(columnGround(bot, 16, 0, () => 63), null);
});

test("a column with no height hint is null, from the default hint and from a hint that answers null", () => {
  const bot = createFakeBot({ position: new Vec3(0.5, 64, 0.5), groundY: 60, loadedColumns: [[0, 0]] }).bot;
  assert.equal(columnGround(bot, 0, 0), null);
  assert.equal(columnGround(bot, 0, 0, () => null), null);
});

test("a column at negative x and z reads the cells of its own chunk: the water at (-3, -2) is wet, the dry column at (-1, -1) is not", () => {
  const cells = {
    "-3,61,-2": { name: "water", properties: { level: "0" } },
    "-3,62,-2": { name: "water", properties: { level: "0" } },
  };
  const bot = createFakeBot({ position: new Vec3(-0.5, 64, -0.5), groundY: 60, loadedColumns: [[-1, -1]], cells }).bot;
  assert.deepEqual(columnGround(bot, -3, -2, () => 63), { groundY: 61, surfaceY: 63, topY: 62, wet: true, lava: false, tree: false });
  assert.deepEqual(columnGround(bot, -1, -1, () => 61), { groundY: 61, surfaceY: 61, topY: 60, wet: false, lava: false, tree: false });
});

test("a top below the world floor walks nothing and answers the floor; an unloaded column is null even then", () => {
  const bot = createFakeBot({ position: new Vec3(0.5, 64, 0.5), groundY: 60, loadedColumns: [[0, 0]] }).bot;
  const floor = (bot.game as typeof bot.game & { minY: number }).minY;
  assert.deepEqual(columnGround(bot, 0, 0, () => floor - 6), { groundY: floor, surfaceY: floor, topY: floor - 7, wet: false, lava: false, tree: false });
  assert.equal(columnGround(bot, 16, 0, () => floor - 6), null);
});

test("a hint above the world's top reads the cells there as air, as the column holds them (unverified: the fake's blockAt answers null there)", () => {
  const bot = createFakeBot({ position: new Vec3(0.5, 64, 0.5), groundY: 60, loadedColumns: [[0, 0]] }).bot;
  assert.deepEqual(columnGround(bot, 0, 0, () => 400), { groundY: 61, surfaceY: 61, topY: 399, wet: false, lava: false, tree: false });
});

test("a void cell inside a loaded column reads as the air it holds (fake-only: the server sends a column whole)", () => {
  const bot = createFakeBot({ position: new Vec3(0.5, 64, 0.5), groundY: 60, loadedColumns: [[0, 0]], cells: { "0,61,0": "void" } }).bot;
  assert.deepEqual(columnGround(bot, 0, 0, () => 63), { groundY: 61, surfaceY: 61, topY: 62, wet: false, lava: false, tree: false });
});
