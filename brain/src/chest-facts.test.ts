// Tests of the other owners' chests the brain leaves alone (spec 2026-12-23-collab-s2a-chests D1, D6): the facts read of a
// dimension's claims and this bot's placed containers, the rows those facts keep, and the runtime's knownContainers using them.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { QUERY_BOT_DATA_MAX_ROWS } from "#src/bot-data/query-result.js";
import type { SqlBotData } from "../../src/bot-data/sql-bot-data.js";
import { temporaryBotData } from "../../src/test-support/bot-data.js";
import { type Box, claimOn, runtimeOver } from "./chest-claims-testing.ts";
import { chestsHolding } from "./gathering/chest-stock.ts";
import { ownChests, readChestFacts } from "./chest-facts.ts";

type Row = readonly (string | number | null)[];

const DOOR = { x: 0, y: 64, z: 0 };
/** Theo's room behind the door: the structure claim. */
const ROOM: Box = { min: { x: -1, y: 63, z: -1 }, max: { x: 1, y: 66, z: 1 } };
/** The bot's own structure, far from Theo's house. */
const OWN_ROOM: Box = { min: { x: 19, y: 63, z: -1 }, max: { x: 21, y: 66, z: 1 } };
/** Theo's warehouse plot (collaboration S3), 13 blocks wide, round the room. */
const WAREHOUSE: Box = { min: { x: -6, y: 60, z: -6 }, max: { x: 6, y: 74, z: 6 } };
const CLAIMED = "2026-12-23T10:00:00.000Z";

/** A claim row in the column order `readChestFacts` reads: owner, kind, min x y z, max x y z, door x y z (null for none), claimed at. */
function claimRow(owner: string, kind: "structure" | "area", box: Box, door: { x: number; y: number; z: number } | null): Row {
  return [owner, kind, box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z, door?.x ?? null, door?.y ?? null, door?.z ?? null, CLAIMED];
}

/** The facts of `claims` and this bot's `placed` cells, read through `readChestFacts` as the runtime reads them. */
async function factsOf(claims: readonly Row[], placed: readonly (readonly [number, number, number])[] = []) {
  const facts = await readChestFacts(async (sql) => (sql.includes("observed_claims") ? claims : placed), "Bot", "overworld");
  assert.notEqual(facts, null);
  return facts!;
}

const chest = (x: number, y: number, z: number) => ({ x, y, z, blockName: "chest" });

test("readChestFacts: the claims of the dimension, own marked by the owner line in any case, and this bot's placed containers", async () => {
  const asked: string[] = [];
  const facts = await readChestFacts(async (sql) => {
    asked.push(sql);
    if (sql.includes("observed_claims")) return [claimRow("Theo", "structure", ROOM, DOOR), claimRow("BOT", "area", OWN_ROOM, null)];
    return [[10, 64, 0]];
  }, "Bot", "minecraft:overworld");
  assert.deepEqual(facts?.boxes.map(({ owner, own, kind, door }) => [owner, own, kind, door]), [
    ["Theo", false, "structure", DOOR],
    ["BOT", true, "area", null],
  ]);
  assert.deepEqual([...(facts?.placed ?? [])], ["10,64,0"]);
  assert.equal(asked.length, 2, "one claims read, one placed read");
  assert.match(asked[0] ?? "", /replace\(c\.dimension, 'minecraft:', ''\) = 'overworld'/u, "either spelling of the dimension");
  assert.match(asked[1] ?? "", /placed_by_bot_id = 'Bot'/u);
});

test("readChestFacts: a row that is no claim of this shape is skipped; a failed read gives no facts", async () => {
  const facts = await readChestFacts(async (sql) => (sql.includes("observed_claims") ? [[100, 64, 0, "chest", "oak_log", 74], claimRow("Theo", "structure", ROOM, DOOR)] : []), "Bot", "overworld");
  assert.deepEqual(facts?.boxes.map(({ owner }) => owner), ["Theo"]);
  assert.equal(await readChestFacts(async () => { throw new Error("the bot database is locked"); }, "Bot", "overworld"), null);
});

test("readChestFacts: a name or a dimension that could break the SQL literal gives no facts, without asking", async () => {
  const asked: string[] = [];
  const query = async (sql: string) => { asked.push(sql); return []; };
  assert.equal(await readChestFacts(query, "O'Neil", "overworld"), null);
  assert.equal(await readChestFacts(query, "Bot", "over'world"), null);
  assert.deepEqual(asked, []);
});

test("readChestFacts: no claim means no placed read", async () => {
  const asked: string[] = [];
  const facts = await readChestFacts(async (sql) => { asked.push(sql); return []; }, "Bot", "overworld");
  assert.deepEqual(facts, { boxes: [], placed: new Set() });
  assert.equal(asked.length, 1);
});

test("ownChests: another's chest is no row; this bot's own and a chest it placed on a neighbour's plot stay; no facts or no claim keeps every row", async () => {
  const theo = claimRow("Theo", "structure", ROOM, DOOR);
  const every = [chest(0, 64, 1), chest(20, 64, 0)];
  const cases = [
    { what: "a nearer chest of Theo's is out, the farther own one kept", facts: await factsOf([theo, claimRow("Bot", "structure", OWN_ROOM, null)]), rows: every, kept: [chest(20, 64, 0)] },
    { what: "a chest on Theo's home plot is his; one this bot placed there stays", facts: await factsOf([theo], [[8, 64, 8]]), rows: [chest(8, 64, 8), chest(9, 64, 9)], kept: [chest(8, 64, 8)] },
    { what: "a chest inside Theo's structure is his even when this bot placed it", facts: await factsOf([theo], [[0, 64, 1]]), rows: [chest(0, 64, 1)], kept: [] },
    { what: "no facts keeps every row", facts: null, rows: every, kept: every },
    { what: "no claim keeps every row", facts: await factsOf([]), rows: every, kept: every },
  ];
  for (const { what, facts, rows, kept } of cases) assert.deepEqual(ownChests(rows, facts), kept, what);
});

test("knownContainers keeps Theo's chest in his village warehouse row for a member, and takes it out with no such row", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  claimOn(data, "Theo", ROOM, DOOR);
  placeChest(data, 0, 1);
  const runtime = runtimeOver(data);
  assert.deepEqual((await runtime.knownContainers("Tester", { x: 0, y: 64, z: 0 }, 32, "overworld")).map(({ x, z }) => [x, z]), []);
  villageWarehouseOn(data, "Theo", WAREHOUSE);
  assert.deepEqual((await runtime.knownContainers("Tester", { x: 0, y: 64, z: 0 }, 32, "overworld")).map(({ x, z }) => [x, z]), [[0, 1]]);
});

test("knownContainers with a failed read of the protected areas still answers, as with no village plot: Theo's warehouse chest is left out", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  claimOn(data, "Theo", ROOM, DOOR);
  villageWarehouseOn(data, "Theo", WAREHOUSE);
  placeChest(data, 0, 1);
  placeChest(data, 8, 8);
  const runtime = runtimeOver(data);
  runtime.readProtectedRegions = () => Promise.reject(new Error("the bot database is locked"));
  assert.deepEqual((await runtime.knownContainers("Tester", { x: 0, y: 64, z: 0 }, 32, "overworld")).map(({ x, z }) => [x, z]), [[8, 8]]);
});

test("chestsHolding: a member's stock read keeps another's chest in the village warehouse (finding 1, collaboration S3 D3)", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  claimOn(data, "Theo", ROOM, DOOR);
  villageWarehouseOn(data, "Theo", WAREHOUSE);
  data.transaction((database) =>
    database
      .prepare("INSERT INTO observed_containers (container_key, dimension, block_x, block_y, block_z, block_name, slot_count, contents_json, observed_by_bot_id, observed_at) VALUES ('overworld|0|64|1', 'overworld', 0, 64, 1, 'chest', 27, ?, 'Tester', '2026-12-23T10:00:00.000Z')")
      .run(JSON.stringify([{ slot: 0, item: "bread", count: 8 }])),
  );
  const rows = await chestsHolding(runtimeOver(data), "Tester", ["bread"], { x: 0, y: 64, z: 0 }, "overworld");
  assert.deepEqual(rows.map(({ x, z, count }) => [x, z, count]), [[0, 1, 8]]);
});

test("knownContainers on the real store leaves out a chest of another's structure, keeps this bot's chest on a neighbour's plot", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  claimOn(data, "Theo", ROOM, DOOR);
  placeChest(data, 0, 1);
  placeChest(data, 8, 8);
  const runtime = runtimeOver(data);
  assert.deepEqual((await runtime.knownContainers("Tester", { x: 0, y: 64, z: 0 }, 32, "overworld")).map(({ x, z }) => [x, z]), [[8, 8]]);
});

test("knownContainers reads the claims past the first 100 rows: Theo's claim, the 101st, still leaves his chest out", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  const far: Box = { min: { x: 500, y: 63, z: 500 }, max: { x: 501, y: 66, z: 501 } };
  for (let i = 0; i < QUERY_BOT_DATA_MAX_ROWS; i++) claimOn(data, "Ayla", far, { x: 500, y: 64, z: 500 }, `own-${String(i).padStart(3, "0")}`);
  claimOn(data, "Theo", ROOM, DOOR, "zz-theo");
  placeChest(data, 0, 1);
  placeChest(data, 8, 8);
  const runtime = runtimeOver(data);
  assert.deepEqual((await runtime.knownContainers("Tester", { x: 0, y: 64, z: 0 }, 32, "overworld")).map(({ x, z }) => [x, z]), [[8, 8]]);
});

test("knownContainers reads the placed containers past the first 100 rows: this bot's chest, the 101st, stays usable on a neighbour's plot", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  claimOn(data, "Theo", ROOM, DOOR);
  for (let i = 0; i < QUERY_BOT_DATA_MAX_ROWS; i++) placeChest(data, -200 + i, 500);
  placeChest(data, 8, 8);
  const runtime = runtimeOver(data);
  assert.deepEqual((await runtime.knownContainers("Tester", { x: 0, y: 64, z: 0 }, 32, "overworld")).map(({ x, z }) => [x, z]), [[8, 8]]);
});

/** A village warehouse plot of `owner` on the real store (`protected_regions`, plot kind warehouse, centre at the box's middle). */
function villageWarehouseOn(data: SqlBotData, owner: string, box: Box): void {
  data.transaction((database) =>
    database
      .prepare("INSERT INTO protected_regions (region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at, village, plot_kind, centre_x, centre_y, centre_z) VALUES (7, 'overworld', ?, ?, ?, ?, ?, ?, ?, 'warehouse', 'plot', 'Tester', 'now', 1, 'warehouse', 0, 64, 0)")
      .run(box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z, owner),
  );
}

/** A chest this bot placed at (`x`, 64, `z`) (`placed_containers`). */
function placeChest(data: SqlBotData, x: number, z: number): void {
  data.transaction((database) =>
    database
      .prepare("INSERT INTO placed_containers (container_key, dimension, block_x, block_y, block_z, block_name, placed_by_bot_id, placed_at) VALUES (?, 'overworld', ?, 64, ?, 'chest', 'Tester', 'now')")
      .run(`overworld|${x}|64|${z}`, x, z),
  );
}
