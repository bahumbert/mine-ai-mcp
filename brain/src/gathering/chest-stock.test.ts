// Tests of the chest stock read: which known chests hold what a fetch asks for, the stops it plans and the note for a farther one.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { recordContainerObservation } from "../../../src/bot-data/container-observations.js";
import type { SqlBotData } from "../../../src/bot-data/sql-bot-data.js";
import { temporaryBotData } from "../../../src/test-support/bot-data.js";
import { claimOn, runtimeOver } from "../chest-claims-testing.ts";
import { chestStockSql, seenChest, seenChestSql } from "../bot-data-sql.ts";
import { FakeRuntime } from "../testing.ts";
import { chestNote, chestsHolding, fartherChests, grantKey, grantsLeft, nextChestStop, type HeldStock } from "./chest-stock.ts";
import { CHEST_FETCH_RANGE } from "./limits.ts";

const NEAR = { x: 0, y: 64, z: 0 };

/** One chest of `blockName` at `x` 64 0 holding `count` of `item`, `distance` blocks from the start. */
function held(x: number, item: string, count: number, distance: number, blockName = "chest"): HeldStock {
  return { x, y: 64, z: 0, blockName, item, count, distance };
}

test("the chest range is the owner's 1024 blocks", () => {
  assert.equal(CHEST_FETCH_RANGE, 1024);
});

test("nextChestStop: a chest exactly 1024 blocks away is a stop, one at 1025 is only noted", () => {
  const needs = [{ item: "cobblestone", count: 20 }];
  const at = [held(1024, "cobblestone", 74, 1024)];
  assert.deepEqual(nextChestStop(needs, at, CHEST_FETCH_RANGE), { x: 1024, y: 64, z: 0, blockName: "chest", takes: [{ item: "cobblestone", count: 20 }] });
  assert.deepEqual(fartherChests(needs, at, CHEST_FETCH_RANGE), []);
  const beyond = [held(1025, "cobblestone", 74, 1025)];
  assert.equal(nextChestStop(needs, beyond, CHEST_FETCH_RANGE), undefined);
  assert.deepEqual(fartherChests(needs, beyond, CHEST_FETCH_RANGE), [held(1025, "cobblestone", 74, 1025)]);
});

test("nextChestStop: nearest first, taking only what is still needed; the nearest chest beyond the range is the note", () => {
  const near = held(30, "cobblestone", 60, 30);
  const middle = held(500, "cobblestone", 50, 500);
  const stock = [held(1500, "cobblestone", 40, 1500), middle, near];
  const stopFor = (count: number, rows: readonly HeldStock[]) => {
    const stop = nextChestStop([{ item: "cobblestone", count }], rows, CHEST_FETCH_RANGE);
    return stop === undefined ? undefined : [stop.x, stop.takes];
  };
  assert.deepEqual(stopFor(150, stock), [30, [{ item: "cobblestone", count: 60 }]]);
  assert.deepEqual(stopFor(90, stock.filter((row) => row !== near)), [500, [{ item: "cobblestone", count: 50 }]]);
  assert.deepEqual(fartherChests([{ item: "cobblestone", count: 40 }], stock, CHEST_FETCH_RANGE), [held(1500, "cobblestone", 40, 1500)]);
  assert.deepEqual(stopFor(40, stock.filter((row) => row !== near)), [500, [{ item: "cobblestone", count: 40 }]]);
  assert.equal(stopFor(0, stock), undefined);
  assert.deepEqual(fartherChests([{ item: "cobblestone", count: 0 }], stock, CHEST_FETCH_RANGE), [], "every need met by the chests in range: no note");
});

test("nextChestStop: a chest that holds two needed items is one stop taking both; an item nobody holds is no stop", () => {
  const stock = [held(10, "cobblestone", 8, 10), held(10, "oak_log", 3, 10), held(20, "oak_log", 9, 20)];
  const needs = [{ item: "cobblestone", count: 5 }, { item: "oak_log", count: 10 }, { item: "sand", count: 4 }];
  assert.deepEqual(nextChestStop(needs, stock, CHEST_FETCH_RANGE)?.takes, [{ item: "cobblestone", count: 5 }, { item: "oak_log", count: 3 }]);
  const rest = nextChestStop([{ item: "oak_log", count: 7 }, { item: "sand", count: 4 }], stock.filter((row) => row.x !== 10), CHEST_FETCH_RANGE);
  assert.deepEqual([rest?.x, rest?.takes], [20, [{ item: "oak_log", count: 7 }]]);
  assert.equal(nextChestStop([{ item: "sand", count: 4 }], stock, CHEST_FETCH_RANGE), undefined);
  assert.deepEqual(fartherChests(needs, stock, CHEST_FETCH_RANGE), []);
});

test("nextChestStop: the same item asked twice is needed as the sum", () => {
  const needs = [{ item: "cobblestone", count: 5 }, { item: "cobblestone", count: 7 }];
  assert.deepEqual(nextChestStop(needs, [held(10, "cobblestone", 30, 10)], CHEST_FETCH_RANGE)?.takes, [{ item: "cobblestone", count: 12 }]);
});

test("nextChestStop: a granted row gives at most the grant's remaining; a row of an owner with no grant is no stop", () => {
  const stock = [
    { ...held(10, "bread", 5, 10), owner: "Ayla" },
    { ...held(20, "bread", 5, 20), owner: "Ayla" },
    { ...held(30, "bread", 9, 30), owner: "Ben" },
  ];
  const first = nextChestStop([{ item: "bread", count: 8 }], stock, CHEST_FETCH_RANGE, new Map([[grantKey("Ayla", "bread"), 3]]));
  assert.deepEqual([first?.x, first?.takes, first?.owner], [10, [{ item: "bread", count: 3 }], "Ayla"]);
  // The grant is used up: neither Ayla's second chest nor Ben's, who granted nothing, is a stop.
  assert.equal(nextChestStop([{ item: "bread", count: 5 }], stock.slice(1), CHEST_FETCH_RANGE), undefined);
  assert.equal(nextChestStop([{ item: "bread", count: 5 }], stock.slice(2), CHEST_FETCH_RANGE, new Map([[grantKey("Ayla", "bread"), 3]])), undefined, "Ayla's grant lends nothing of Ben's");
  assert.deepEqual(fartherChests([{ item: "bread", count: 5 }], stock, CHEST_FETCH_RANGE), []);
});

test("fartherChests: a lent chest beyond the range is noted only for what its grant still allows", () => {
  const far = [{ ...held(1500, "bread", 9, 1500), owner: "Ayla" }];
  assert.deepEqual(fartherChests([{ item: "bread", count: 5 }], far, CHEST_FETCH_RANGE), [], "a grant used up near: nothing is left to note");
  const left = fartherChests([{ item: "bread", count: 5 }], far, CHEST_FETCH_RANGE, new Map([[grantKey("Ayla", "bread"), 2]]));
  assert.deepEqual(left.map((entry) => [entry.x, entry.count]), [[1500, 2]], "2 left of the grant");
});

test("grantsLeft: a grant counts while it has items left and has not ended; a read that fails has no key", async () => {
  const now = Date.parse("2026-12-24T10:00:00.000Z");
  const read = async (rows: readonly (readonly (string | number | null)[])[]) => {
    const runtime = new FakeRuntime();
    runtime.queryBotData = async () => rows;
    return grantsLeft(runtime, "Tester", ["Ayla"], () => now);
  };
  const ended = await read([["bread", 3, new Date(now).toISOString()]]);
  assert.equal(ended.get(grantKey("Ayla", "bread")), undefined, "a grant that ends this very millisecond allows nothing");
  const open = await read([["bread", 3, new Date(now + 1).toISOString()]]);
  assert.equal(open.get(grantKey("Ayla", "bread")), 3, "a grant ending one millisecond later still counts");
  const used = await read([["bread", 0, new Date(now + 60_000).toISOString()]]);
  assert.equal(used.get(grantKey("Ayla", "bread")), undefined, "a used-up grant allows nothing");
  const failing = new FakeRuntime();
  failing.queryBotData = async () => { throw new Error("grants unreadable"); };
  assert.equal((await grantsLeft(failing, "Tester", ["Ayla"], () => now)).get(grantKey("Ayla", "bread")), undefined, "a failed read leaves no key");
});

test("chestNote names the bot's own chests and a lent one apart: you have ..., then \"Ayla\" lends you ...", () => {
  assert.equal(
    chestNote([held(1500, "cobblestone", 200, 1500), { ...held(1500, "bread", 3, 1500), owner: "Ayla" }]),
    `; note: you have 200 cobblestone in a chest 1500 blocks away at x=1500 y=64 z=0, "Ayla" lends you 3 bread in a chest 1500 blocks away at x=1500 y=64 z=0`,
  );
});

test("fartherChests: a farther chest is named per item, the nearest beyond the range", () => {
  const stock = [held(2000, "cobblestone", 9, 2000), held(1500, "cobblestone", 200, 1500), held(3000, "oak_log", 5, 3000)];
  const needs = [{ item: "cobblestone", count: 20 }, { item: "oak_log", count: 2 }];
  assert.equal(nextChestStop(needs, stock, CHEST_FETCH_RANGE), undefined);
  assert.deepEqual(fartherChests(needs, stock, CHEST_FETCH_RANGE).map((entry) => [entry.item, entry.x, entry.count]), [["cobblestone", 1500, 200], ["oak_log", 3000, 5]]);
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

test("seenChestSql on the real store: what this bot last saw in the chest at that cell of that dimension, nothing of another bot's view or an unsafe name", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  openChest(data, 10, [{ item: "bread", count: 71 }], "Tester", "minecraft:overworld");
  openChest(data, 20, [{ item: "bread", count: 5 }], "Other");
  const read = (x: number, bot = "Tester", dimension = "overworld") => {
    const sql = seenChestSql(bot, { x, y: 64, z: 0 }, dimension);
    assert.ok(sql !== null);
    return data.read(sql).map((row) => seenChest(Object.values(row) as (string | number | null)[]));
  };
  assert.deepEqual(read(10), [{ dimension: "minecraft:overworld", blockName: "chest", slotCount: 27, contents: [{ slot: 0, item: "bread", count: 71 }], observedAt: "2026-12-12T00:00:00.000Z" }]);
  assert.deepEqual(read(10, "Tester", "the_nether"), []);
  assert.deepEqual(read(20), [], "Other saw that one, not Tester");
  assert.deepEqual(read(30), []);
  assert.equal(seenChestSql("Te'ster", NEAR, "overworld"), null);
  assert.equal(seenChestSql("Tester", NEAR, "over'world"), null);
  assert.equal(seenChest(["overworld", "chest", null, "[]", "2026-12-12T00:00:00.000Z"]), null, "a row that is no sighting");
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

test("nextChestStop: goods asked back come first, then own chests, then lent ones, also when a lent one is nearer", () => {
  const lent = { ...held(5, "bread", 3, 5), owner: "Ayla" };
  const own = held(30, "bread", 3, 30);
  const back = { ...held(500, "bread", 3, 500), owner: "Bo", back: true as const };
  const first = (stock: readonly HeldStock[]) => nextChestStop([{ item: "bread", count: 3 }], stock, CHEST_FETCH_RANGE, new Map([[grantKey("Ayla", "bread"), 3], [grantKey("Bo", "bread"), 3]]))?.x;
  assert.deepEqual([first([lent, own]), first([lent, own, back]), first([lent])], [30, 500, 5]);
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

