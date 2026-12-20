import assert from "node:assert/strict";
import test from "node:test";
import { nearestBiomeSql } from "./bot-data-sql.ts";
import { createFoodsReader, parseMobWhereabouts, parseNameFacts, readBiomesSeen, readNearestBiome, type ToolCall } from "./world-reads.ts";
import { McpBotRuntime, type ToolClient } from "./runtime-client.ts";
import { createFakeBot } from "../../src/test-support/fake-bot/index.js";
import { temporaryBotData } from "../../src/test-support/bot-data.js";
import { parseViewBlockDropsRequest, viewBlockDrops } from "../../src/actions/view-block-drops/index.js";

const sheep = { mob: "sheep", hostile: false, spawnsInDimension: true, loaded: 0, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, sightings: [] };
const plains = { name: "plains", block: false, item: false, mob: false, creature: false, biome: true, biomeDimension: "overworld", biomeCategory: "plains", closest: [] };
const here = { x: 15, y: 64, z: 8 };

test("parseMobWhereabouts keys a recorded view_block_drops result by mob and rejects a malformed one", () => {
  assert.deepEqual(parseMobWhereabouts({ drops: { items: [], blocks: [], mobs: [sheep], names: [] } }), { sheep });
  assert.throws(() => parseMobWhereabouts({ drops: { mobs: [{ ...sheep, chance: 1 }] } }), "a chance is not a whereabouts field");
  assert.throws(() => parseMobWhereabouts({ drops: { mobs: [{ mob: "sheep" }] } }));
});

test("parseMobWhereabouts takes a mobs entry with or without drops (an older runtime has none)", () => {
  const drops = [{ item: "mutton", chance: 1, food: 2 }, { item: "white_wool", chance: 1, food: null }];
  assert.deepEqual(parseMobWhereabouts({ drops: { items: [], blocks: [], mobs: [{ ...sheep, drops }], names: [] } }), { sheep: { ...sheep, drops } });
  assert.deepEqual(parseMobWhereabouts({ drops: { items: [], blocks: [], mobs: [sheep], names: [] } }), { sheep });
  assert.throws(() => parseMobWhereabouts({ drops: { mobs: [{ ...sheep, drops: [{ item: "mutton", chance: 1 }] }] } }), "a drop needs its food field");
});

test("parseMobWhereabouts takes a mobs entry's eats as a food list or null", () => {
  const eats = ["wheat"];
  assert.deepEqual(parseMobWhereabouts({ drops: { items: [], blocks: [], mobs: [{ ...sheep, eats }], names: [] } }), { sheep: { ...sheep, eats } });
  assert.deepEqual(parseMobWhereabouts({ drops: { items: [], blocks: [], mobs: [{ ...sheep, eats: null }], names: [] } }), { sheep: { ...sheep, eats: null } });
});

test("parseMobWhereabouts reads the runtime's own view_block_drops mobs output: eats a food list, or null", async () => {
  const { bot } = createFakeBot({ version: "1.21.4" });
  const data = temporaryBotData();
  try {
    const result = await viewBlockDrops(bot, parseViewBlockDropsRequest({ mobs: ["sheep", "zombie"] }), {}, data, 1.5);
    const parsed = parseMobWhereabouts(JSON.parse(JSON.stringify({ drops: result.drops })));
    assert.deepEqual(parsed.sheep!.eats, ["wheat"]);
    assert.equal(parsed.zombie!.eats, null);
  } finally {
    data.close();
  }
});

test("parseNameFacts keys a recorded view_block_drops result by name and rejects a malformed one", () => {
  assert.deepEqual(parseNameFacts({ drops: { items: [], blocks: [], mobs: [], names: [plains] } }), { plains });
  assert.throws(() => parseNameFacts({ drops: { names: [{ ...plains, closest: "none" }] } }));
  assert.throws(() => parseNameFacts({ drops: { names: [{ name: "plains" }] } }));
});

test("nearestBiomeSql reads the explored chunks holding the biome in the dimension, nearest first", () => {
  const sql = nearestBiomeSql("mushroom_fields", here, "overworld");
  assert.ok(sql !== null);
  assert.match(sql, /frontier_chunk_biomes/u);
  assert.match(sql, /b\.biome = 'mushroom_fields'/u);
  assert.match(sql, /ORDER BY .*LIMIT 1$/u);
  assert.notEqual(nearestBiomeSql("mushroom_fields", here, "minecraft:overworld"), null, "either spelling of the dimension");
  assert.equal(nearestBiomeSql("mushroom'fields", here, "overworld"), null, "a biome that could break the literal");
  assert.equal(nearestBiomeSql("mushroom_fields", here, "over'world"), null, "a dimension that could break the literal");
});

test("readNearestBiome maps the nearest row to its middle and distance, and sends no query for a biome SQL cannot hold", async () => {
  const sent: string[] = [];
  const query = async (sql: string) => { sent.push(sql); return [[24, 8]]; };
  assert.deepEqual(await readNearestBiome(query, "mushroom_fields", here, "overworld"), { x: 24, z: 8, distance: 9 });
  assert.equal(sent.length, 1);
  assert.equal(await readNearestBiome(query, "mushroom'fields", here, "overworld"), null);
  assert.equal(sent.length, 1, "no query for the bad biome");
  assert.equal(await readNearestBiome(async () => [], "mushroom_fields", here, "overworld"), null, "no explored chunk holds it");
});

test("readBiomesSeen maps the rows to biome names, and rejects an incomplete page or a dimension SQL cannot hold", async () => {
  const sent: string[] = [];
  const complete = async (sql: string) => { sent.push(sql); return { values: [["desert"], ["plains"]], complete: true }; };
  assert.deepEqual(await readBiomesSeen(complete, "overworld"), ["desert", "plains"]);
  const truncated = async () => ({ values: [["desert"]], complete: false });
  await assert.rejects(readBiomesSeen(truncated, "overworld"), /incomplete/u, "a truncated page names no biome as new");
  await assert.rejects(readBiomesSeen(complete, "over'world"), /cannot go in the SQL/u);
  assert.equal(sent.length, 1, "no query for the bad dimension");
});

const beefFood = { name: "beef", points: 3, cooksInto: { name: "cooked_beef", points: 8 } };
const breadFood = { name: "bread", points: 5, cooksInto: null };
const foodsReply = { result: { drops: { items: [], blocks: [], mobs: [], names: [], foods: [beefFood, breadFood] } } };

test("createFoodsReader reads once and keeps a good answer; a failed or malformed read is not kept, and the next ask reads again", async () => {
  const asked: { name: string; args: unknown }[] = [];
  let failing = true;
  const call: ToolCall = async (name, args) => {
    asked.push({ name, args });
    if (failing) throw new Error("the runtime is busy");
    return foodsReply;
  };
  const foods = createFoodsReader(call);
  await assert.rejects(foods(), /busy/u, "a failed read rejects");
  failing = false;
  assert.deepEqual(await foods(), [beefFood, breadFood]);
  assert.deepEqual(await foods(), [beefFood, breadFood]);
  assert.deepEqual(asked, [1, 2].map(() => ({ name: "view_block_drops", args: { foods: true } })), "the failed read is not kept; the good one is read once");
  await assert.rejects(createFoodsReader(async () => ({ result: { drops: { items: [] } } }))(), "a reply without foods is a failed read");
});

test("McpBotRuntime.foods sends one view_block_drops call with foods: true", async () => {
  const sent: Record<string, unknown>[] = [];
  const client: ToolClient = {
    callTool: async (call) => {
      sent.push(call.arguments as Record<string, unknown>);
      return { structuredContent: { response: { format: "json", data: foodsReply } } };
    },
    close: async () => {},
  };
  assert.deepEqual(await McpBotRuntime.over(client).foods(), [beefFood, breadFood]);
  assert.deepEqual(sent.map((args) => args.foods), [true], "one call, with foods: true");
});
