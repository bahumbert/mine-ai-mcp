// Tests of the chest stock read: which known chests hold what a fetch asks for, the stops it plans and the note for a farther one.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { recordContainerObservation } from "../../../src/bot-data/container-observations.js";
import type { SqlBotData } from "../../../src/bot-data/sql-bot-data.js";
import { temporaryBotData } from "../../../src/test-support/bot-data.js";
import { claimOn, runtimeOver } from "../chest-claims-testing.ts";
import { chestStockSql } from "../bot-data-sql.ts";
import { FakeRuntime } from "../testing.ts";
import { chestsHolding, planChestStops, type HeldStock } from "./chest-stock.ts";
import { CHEST_FETCH_RANGE, MAX_CHEST_STOPS } from "./limits.ts";

const NEAR = { x: 0, y: 64, z: 0 };

/** One chest of `blockName` at `x` 64 0 holding `count` of `item`, `distance` blocks from the start. */
function held(x: number, item: string, count: number, distance: number, blockName = "chest"): HeldStock {
  return { x, y: 64, z: 0, blockName, item, count, distance };
}

test("the chest range is the owner's 1024 blocks", () => {
  assert.equal(CHEST_FETCH_RANGE, 1024);
});

test("planChestStops: a chest exactly 1024 blocks away is a stop, one at 1025 is only noted", () => {
  const needs = [{ item: "cobblestone", count: 20 }];
  const at = planChestStops(needs, [held(1024, "cobblestone", 74, 1024)], CHEST_FETCH_RANGE, MAX_CHEST_STOPS);
  assert.deepEqual(at.stops, [{ x: 1024, y: 64, z: 0, blockName: "chest", takes: [{ item: "cobblestone", count: 20 }] }]);
  assert.deepEqual(at.farther, []);
  const beyond = planChestStops(needs, [held(1025, "cobblestone", 74, 1025)], CHEST_FETCH_RANGE, MAX_CHEST_STOPS);
  assert.deepEqual(beyond.stops, []);
  assert.deepEqual(beyond.farther, [held(1025, "cobblestone", 74, 1025)]);
});

test("planChestStops: nearest first, each takes only what is still needed, the nearest chest beyond the range is the note", () => {
  const stock = [held(30, "cobblestone", 60, 30), held(500, "cobblestone", 50, 500), held(1500, "cobblestone", 40, 1500)];
  const short = planChestStops([{ item: "cobblestone", count: 150 }], stock, CHEST_FETCH_RANGE, MAX_CHEST_STOPS);
  assert.deepEqual(short.stops.map((stop) => [stop.x, stop.takes]), [[30, [{ item: "cobblestone", count: 60 }]], [500, [{ item: "cobblestone", count: 50 }]]]);
  assert.deepEqual(short.farther, [held(1500, "cobblestone", 40, 1500)]);
  const enough = planChestStops([{ item: "cobblestone", count: 100 }], stock, CHEST_FETCH_RANGE, MAX_CHEST_STOPS);
  assert.deepEqual(enough.stops.map((stop) => [stop.x, stop.takes]), [[30, [{ item: "cobblestone", count: 60 }]], [500, [{ item: "cobblestone", count: 40 }]]]);
  assert.deepEqual(enough.farther, [], "every need met by the chests in range: no note");
});

test("planChestStops: a chest that holds two needed items is one stop taking both; an item nobody holds is no stop", () => {
  const stock = [held(10, "cobblestone", 8, 10), held(10, "oak_log", 3, 10), held(20, "oak_log", 9, 20)];
  const plan = planChestStops([{ item: "cobblestone", count: 5 }, { item: "oak_log", count: 10 }, { item: "sand", count: 4 }], stock, CHEST_FETCH_RANGE, MAX_CHEST_STOPS);
  assert.deepEqual(plan.stops.map((stop) => [stop.x, stop.takes]), [
    [10, [{ item: "cobblestone", count: 5 }, { item: "oak_log", count: 3 }]],
    [20, [{ item: "oak_log", count: 7 }]],
  ]);
  assert.deepEqual(plan.farther, []);
});

test("planChestStops: no more than MAX_CHEST_STOPS stops; chests in range left unvisited are no note", () => {
  const stock = Array.from({ length: 7 }, (_, index) => held(10 * (index + 1), "cobblestone", 1, 10 * (index + 1)));
  const plan = planChestStops([{ item: "cobblestone", count: 7 }], stock, CHEST_FETCH_RANGE, MAX_CHEST_STOPS);
  assert.equal(plan.stops.length, MAX_CHEST_STOPS);
  assert.deepEqual(plan.farther, [], "the seventh chest is within the range: not a farther one");
  const one = planChestStops([{ item: "cobblestone", count: 7 }], stock, CHEST_FETCH_RANGE, MAX_CHEST_STOPS - 1);
  assert.equal(one.stops.length, MAX_CHEST_STOPS - 1, "one below the limit: one stop fewer");
});

test("planChestStops: the same item asked twice is needed as the sum", () => {
  const plan = planChestStops([{ item: "cobblestone", count: 5 }, { item: "cobblestone", count: 7 }], [held(10, "cobblestone", 30, 10)], CHEST_FETCH_RANGE, MAX_CHEST_STOPS);
  assert.deepEqual(plan.stops.map((stop) => stop.takes), [[{ item: "cobblestone", count: 12 }]]);
});

test("planChestStops: a farther chest is named per item, the nearest beyond the range", () => {
  const stock = [held(2000, "cobblestone", 9, 2000), held(1500, "cobblestone", 200, 1500), held(3000, "oak_log", 5, 3000)];
  const plan = planChestStops([{ item: "cobblestone", count: 20 }, { item: "oak_log", count: 2 }], stock, CHEST_FETCH_RANGE, MAX_CHEST_STOPS);
  assert.deepEqual(plan.stops, []);
  assert.deepEqual(plan.farther.map((entry) => [entry.item, entry.x, entry.count]), [["cobblestone", 1500, 200], ["oak_log", 3000, 5]]);
});

/** The bot's last look inside the chest at `x` of `dimension`, by `by`. */
function openChest(data: SqlBotData, x: number, contents: readonly { item: string; count: number }[], by = "Tester", dimension = "overworld", blockName = "chest"): void {
  recordContainerObservation(data, {
    dimension,
    x,
    y: 64,
    z: 0,
    blockName,
    slotCount: 27,
    contents: contents.map((entry, slot) => ({ slot, ...entry })),
    observedByBotId: by,
    observedAt: "2026-12-12T00:00:00.000Z",
  });
}

test("chestStockSql on the real store: any chest in the dimension holding the item, nearest first, another bot's too, the limit respected", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  openChest(data, 40, [{ item: "cobblestone", count: 30 }, { item: "cobblestone", count: 44 }]);
  openChest(data, 10, [{ item: "cobblestone", count: 5 }], "Other");
  openChest(data, 20, [{ item: "cobblestone", count: 5 }], "Tester", "the_nether");
  openChest(data, 15, [{ item: "dirt", count: 5 }]);
  openChest(data, 90, [{ item: "cobblestone", count: 1 }], "Tester", "minecraft:overworld", "barrel");
  const sql = chestStockSql(["cobblestone"], NEAR, "overworld", 64, 0);
  assert.ok(sql !== null);
  const rows = data.read(sql).map((row) => Object.values(row));
  assert.deepEqual(rows, [
    [10, 64, 0, "chest", "cobblestone", 5],
    [40, 64, 0, "chest", "cobblestone", 74],
    [90, 64, 0, "barrel", "cobblestone", 1],
  ], "the Nether chest and the dirt chest are absent; the two rows of one chest are one sum");
  const limited = chestStockSql(["cobblestone"], NEAR, "overworld", 2, 0);
  assert.ok(limited !== null);
  assert.equal(data.read(limited).length, 2);
});

test("chestsHolding reads the claims, then the stock, into stock rows with the horizontal distance from the start", async () => {
  const runtime = new FakeRuntime();
  runtime.queryBotData = async (sql) => {
    runtime.queries.push(sql);
    if (sql.includes("observed_claims")) return [];
    return [[30, 64, 40, "chest", "cobblestone", 74], [3, 70, 4, "barrel", "dirt", "6"]];
  };
  const stock = await chestsHolding(runtime, "Tester", ["cobblestone", "dirt"], NEAR, "minecraft:overworld");
  assert.deepEqual(stock, [
    { x: 30, y: 64, z: 40, blockName: "chest", item: "cobblestone", count: 74, distance: 50 },
    { x: 3, y: 70, z: 4, blockName: "barrel", item: "dirt", count: 6, distance: 5 },
  ]);
});

test("chestsHolding: a failed query or an unsafe name gives no stock, without asking", async () => {
  const runtime = new FakeRuntime();
  runtime.queryBotData = async () => { throw new Error("no bot data"); };
  assert.deepEqual(await chestsHolding(runtime, "Tester", ["cobblestone"], NEAR, "overworld"), []);
  const quiet = new FakeRuntime();
  assert.deepEqual(await chestsHolding(quiet, "Tester", ["cobble'stone"], NEAR, "overworld"), []);
  assert.deepEqual(quiet.queries, []);
});

test("chestsHolding leaves out another's chests and reads on past a page of them to this bot's chest (real store)", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  claimOn(data, "Theo", { min: { x: -1, y: 60, z: -1 }, max: { x: 70, y: 66, z: 1 } }, { x: 0, y: 64, z: 0 });
  for (let x = 0; x < 70; x += 1) openChest(data, x, [{ item: "cobblestone", count: 5 }]);
  openChest(data, 100, [{ item: "cobblestone", count: 9 }]);
  const stock = await chestsHolding(runtimeOver(data), "Tester", ["cobblestone"], NEAR, "overworld");
  assert.deepEqual(stock.map(({ x, count }) => [x, count]), [[100, 9]], "70 of Theo's nearer chests are no row; this bot's far one is");
});

test("chestsHolding gives 64 rows at most: Theo's chest nearest is no row, the 64 nearest of this bot's chests are (real store)", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  claimOn(data, "Theo", { min: { x: -1, y: 60, z: -1 }, max: { x: 0, y: 66, z: 1 } }, { x: 0, y: 64, z: 0 });
  openChest(data, 0, [{ item: "cobblestone", count: 5 }]);
  for (let x = 100; x < 170; x += 1) openChest(data, x, [{ item: "cobblestone", count: 5 }]);
  const stock = await chestsHolding(runtimeOver(data), "Tester", ["cobblestone"], NEAR, "overworld");
  assert.deepEqual(stock.map(({ x }) => x), Array.from({ length: 64 }, (_, index) => 100 + index), "70 usable chests read (beyond Theo's plot); 64 given, the nearest first");
});

test("chestsHolding ends after one full page of usable rows: 70 of this bot's chests and no claim is one stock statement (real store)", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  for (let x = 0; x < 70; x += 1) openChest(data, x, [{ item: "cobblestone", count: 5 }]);
  const runtime = runtimeOver(data);
  const asked: string[] = [];
  const read = runtime.queryBotData.bind(runtime);
  runtime.queryBotData = async (sql) => {
    asked.push(sql);
    return read(sql);
  };
  const stock = await chestsHolding(runtime, "Tester", ["cobblestone"], NEAR, "overworld");
  assert.deepEqual(stock.map(({ x }) => x), Array.from({ length: 64 }, (_, index) => index));
  assert.equal(asked.filter((sql) => sql.includes("observed_container_items")).length, 1, "a page of 64 usable rows ends the read");
});

test("chestsHolding: a failed claims read leaves today's stock rows", async () => {
  const runtime = new FakeRuntime();
  runtime.queryBotData = async (sql) => {
    if (sql.includes("observed_claims")) throw new Error("claims unreadable");
    return [[30, 64, 40, "chest", "cobblestone", 74]];
  };
  const stock = await chestsHolding(runtime, "Tester", ["cobblestone"], NEAR, "overworld");
  assert.deepEqual(stock.map(({ x, count }) => [x, count]), [[30, 74]]);
});

