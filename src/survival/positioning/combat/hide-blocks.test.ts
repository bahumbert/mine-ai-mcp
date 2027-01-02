// What the emergency hide counts as a wall block: every carried full cube that does not fall, read from game data (O2).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../../../test-support/fake-bot/index.js";
import { capBlock, capBlockNames, countCapBlocks, HIDE_CAP_BLOCKS } from "./hide-blocks.js";

function botCarrying(carried: Record<string, number>) {
  return createFakeBot({ carried }).bot;
}

test("41 andesite carried: the hide counts all 41", () => {
  assert.equal(countCapBlocks(botCarrying({ andesite: 41 })), 41);
});

test("sand and gravel fall, so they count for nothing", () => {
  assert.equal(countCapBlocks(botCarrying({ sand: 20, gravel: 9 })), 0);
});

test("stairs, a slab, a chest and a torch are not full cubes: they count for nothing", () => {
  assert.equal(countCapBlocks(botCarrying({ oak_stairs: 8, stone_slab: 8, chest: 4, torch: 16 })), 0);
});

test("logs, planks and wool are full cubes that count", () => {
  const bot = botCarrying({ oak_log: 3, spruce_planks: 4, white_wool: 5 });
  assert.ok(capBlockNames(bot).includes("oak_log"));
  assert.ok(capBlockNames(bot).includes("white_wool"));
  assert.equal(countCapBlocks(bot), 12);
});

test("dirt and andesite carried: dirt is spent first, and both count", () => {
  const bot = botCarrying({ andesite: 41, dirt: 1 });
  assert.equal(capBlock(bot)?.name, "dirt");
  assert.equal(countCapBlocks(bot), 42);
});

test("a lone furnace is a full cube and counts", () => {
  assert.equal(countCapBlocks(botCarrying({ furnace: 1 })), 1);
});

test("a shulker box is a full cube that holds items, so it is no wall: one shulker box and nine cobblestone count 9", () => {
  const bot = botCarrying({ shulker_box: 1, cobblestone: 9 });
  assert.ok(!capBlockNames(bot).includes("shulker_box"));
  assert.equal(countCapBlocks(bot), 9);
});

test("a passed list counts only its own names, not the other cubes carried", () => {
  const bot = botCarrying({ andesite: 41 });
  assert.equal(countCapBlocks(bot, ["cobblestone"]), 0);
  assert.equal(capBlock(bot, ["cobblestone"]), null);
});

test("the nine names come first, then the other full blocks by carried count, a lone furnace last", () => {
  const bot = botCarrying({ furnace: 1, white_wool: 10, andesite: 70 });
  assert.deepEqual(capBlockNames(bot), [...HIDE_CAP_BLOCKS, "andesite", "white_wool", "furnace"]);
  assert.equal(capBlock(bot)?.name, "andesite");
});
