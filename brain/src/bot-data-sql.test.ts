import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { biomesSeenSql, chestStockSql, containerRow, contentsTotals, homeHereSql, homeSitesSql, seenContentsSql, seenMaterialsSql } from "./bot-data-sql.ts";

const NEAR = { x: 0, y: 64, z: 0 };

test("seenMaterialsSql: the distinct names of the blocks seen within the range in this dimension, either spelling, by name; a bad id, no block or a bad dimension gives no statement", (t) => {
  // The real schema, the same three files the runtime installs: the chunks are the world's, the sightings the bot's.
  const schema = (name: string) => readFileSync(new URL(`../../src/bot-data/${name}`, import.meta.url), "utf8");
  const worldDirectory = mkdtempSync(path.join(tmpdir(), "brain-seen-materials-"));
  const worldFile = path.join(worldDirectory, "world-data.sqlite");
  const world = new DatabaseSync(worldFile);
  const database = new DatabaseSync(":memory:");
  t.after(() => { database.close(); world.close(); rmSync(worldDirectory, { recursive: true, force: true }); });
  world.exec(schema("world-data.sql"));
  database.exec(schema("bot-data.sql"));
  // Chunk X, middles at 16 x + 8 (chunk Z 0, middle 8). From x 264 the middle of chunk 0 is 256 away (in), of chunk -1 272 (out).
  const chunks: readonly [dimension: string, x: number, materials: readonly string[]][] = [
    ["overworld", -1, ["clay"]],
    ["overworld", 0, ["sand"]],
    ["overworld", 1, ["oak_log", "melon"]],
    ["overworld", 2, ["oak_log"]],
    ["the_nether", 1, ["glowstone"]],
  ];
  for (const [dimension, x, materials] of chunks) {
    const key = `${dimension}|${x}|0`;
    world.prepare("INSERT INTO frontier_chunks (chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction) VALUES (?, ?, ?, 0, '2026-08-20T00:00:00.000Z', '2026-08-20T00:00:01.000Z', 0)").run(key, dimension, x);
    for (const material of materials) world.prepare("INSERT INTO frontier_chunk_materials (chunk_key, material, sky) VALUES (?, ?, 'roofed')").run(key, material);
    database.prepare("INSERT INTO frontier_seen VALUES ('Ayla', ?, ?, ?, 0, 'now')").run(key, dimension, x);
  }
  database.prepare("ATTACH DATABASE ? AS world").run(worldFile);
  database.exec(schema("frontier-views.sql"));
  const blocks = ["sand", "oak_log", "clay", "glowstone"];
  for (const dimension of ["overworld", "minecraft:overworld"]) {
    const sql = seenMaterialsSql(blocks, { x: 264, y: 64, z: 8 }, 256, dimension);
    assert.ok(sql !== null);
    assert.deepEqual(database.prepare(sql).all().map((row) => row.material), ["oak_log", "sand"]);
  }
  assert.equal(seenMaterialsSql(["oak'log"], NEAR, 256, "overworld"), null);
  assert.equal(seenMaterialsSql([], NEAR, 256, "overworld"), null);
  assert.equal(seenMaterialsSql(["sand"], NEAR, 256, "over'world"), null);
});

test("containerRow sums a container's contents per item, in first-seen order", () => {
  const contents = JSON.stringify([
    { slot: 0, item: "cobblestone", count: 64 },
    { slot: 1, item: "cobblestone", count: 10 },
    { slot: 2, item: "dirt", count: 5 },
  ]);
  assert.deepEqual(containerRow([10, 64, -3, "chest", 27, 3, contents]), {
    x: 10,
    y: 64,
    z: -3,
    blockName: "chest",
    slotCount: 27,
    usedSlots: 3,
    items: [
      { item: "cobblestone", count: 74 },
      { item: "dirt", count: 5 },
    ],
  });
});

test("containerRow of a container opened empty has items [] (read, nothing in it)", () => {
  assert.deepEqual(containerRow([12, 64, 0, "chest", 27, 0, "[]"]), { x: 12, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 0, items: [] });
});

test("containerRow of a container never opened has null slots and no items field (not read)", () => {
  const row = containerRow([12, 64, 0, "barrel", null, null, null]);
  assert.deepEqual(row, { x: 12, y: 64, z: 0, blockName: "barrel", slotCount: null, usedSlots: 0 });
  assert.equal("items" in row, false);
});

test("seenContentsSql reads the contents this bot last saw in the chest at a position, whoever owns it; contentsTotals sums them per item; a bad dimension or a bad JSON gives no read", (t) => {
  // The real table (bot-data.sql, CHECK on contents_json): one chest at (60, 64, 0) seen by this bot, another one away.
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  database.exec(readFileSync(new URL("../../src/bot-data/bot-data.sql", import.meta.url), "utf8"));
  const seen = JSON.stringify([
    { slot: 0, item: "bread", count: 3 },
    { slot: 4, item: "dirt", count: 1 },
    { slot: 9, item: "bread", count: 2 },
  ]);
  database.prepare("INSERT INTO observed_containers VALUES (?, 'overworld', 60, 64, 0, 'chest', 27, ?, 'Tester', 'now')").run("overworld|60|64|0", seen);
  database.prepare("INSERT INTO observed_containers VALUES (?, 'overworld', 61, 64, 0, 'chest', 27, '[]', 'Tester', 'now')").run("overworld|61|64|0");
  const at = { x: 60, y: 64, z: 0 };
  for (const dimension of ["overworld", "minecraft:overworld"]) {
    const sql = seenContentsSql(at, dimension);
    assert.ok(sql !== null);
    const rows = database.prepare(sql).all();
    assert.equal(rows.length, 1);
    assert.deepEqual(contentsTotals(String(rows[0]?.contents_json)), [
      { item: "bread", count: 5 },
      { item: "dirt", count: 1 },
    ]);
  }
  const elsewhere = seenContentsSql({ x: 62, y: 64, z: 0 }, "overworld");
  assert.ok(elsewhere !== null);
  assert.deepEqual(database.prepare(elsewhere).all(), []);
  assert.equal(seenContentsSql(at, "over'world"), null);
  assert.equal(contentsTotals("not json"), null);
});

test("chestStockSql: a quote in an item name, no items or a bad dimension give no statement", () => {
  assert.equal(chestStockSql(["cobble'stone"], NEAR, "overworld", 64, 0), null);
  assert.equal(chestStockSql([], NEAR, "overworld", 64, 0), null);
  assert.equal(chestStockSql(["cobblestone"], NEAR, "over'world", 64, 0), null);
});

test("chestStockSql: both dimension spellings, one page of the limit from the offset, the order ends on the item so paging is stable", () => {
  for (const dimension of ["overworld", "minecraft:overworld"]) {
    const sql = chestStockSql(["cobblestone", "dirt"], NEAR, dimension, 64, 128);
    assert.ok(sql !== null);
    assert.match(sql, /replace\(dimension, 'minecraft:', ''\) = 'overworld'/u);
    assert.match(sql, /item_name IN \('cobblestone', 'dirt'\)/u);
    assert.doesNotMatch(sql, /placed_by_bot_id|observed_by_bot_id/u, "no owner condition: the brain judges ownership (chest-facts.ts)");
    assert.match(sql, /ORDER BY \(\(block_x - \(0\)\) \* \(block_x - \(0\)\) \+ \(block_z - \(0\)\) \* \(block_z - \(0\)\)\), block_x, block_y, block_z, item_name LIMIT 64 OFFSET 128$/u);
  }
});

test("biomesSeenSql: the biomes sampled in the explored chunks of a dimension, by name, either spelling; a bad dimension gives no statement", () => {
  for (const dimension of ["overworld", "minecraft:overworld"]) {
    const sql = biomesSeenSql(dimension);
    assert.ok(sql !== null);
    assert.match(sql, /SELECT DISTINCT b\.biome FROM frontier_chunks c JOIN frontier_chunk_biomes b ON b\.chunk_key = c\.chunk_key/u);
    assert.match(sql, /replace\(c\.dimension, 'minecraft:', ''\) = 'overworld'/u);
    assert.match(sql, /ORDER BY b\.biome$/u);
  }
  assert.equal(biomesSeenSql("over'world"), null);
});

test("homeSitesSql: room and known per site, dry before room before flatness; the neighbours are an IN on chunk_x and a range on chunk_z the unique index serves, the chunks read first (12-17 ms per read on 10 000 chunks, not 142); a bad dimension gives no statement", () => {
  const sql = homeSitesSql({ x: 0, y: 64, z: 0 }, 256, "overworld", 64);
  assert.ok(sql !== null);
  assert.match(sql, /\) AS room, \(SELECT COUNT\(\*\) FROM frontier_chunks n .* AS known, /u);
  assert.match(sql, /n\.chunk_x IN \(c\.chunk_x - 1, c\.chunk_x, c\.chunk_x \+ 1\) AND n\.chunk_z BETWEEN c\.chunk_z - 1 AND c\.chunk_z \+ 1/u);
  assert.doesNotMatch(sql, /ABS\(n\./u);
  assert.match(sql, /FROM frontier_chunks c CROSS JOIN frontier_chunk_ground g/u);
  assert.match(sql, /ORDER BY \(wet_columns > 0\), \(known - room\), ground_spread, tree_columns, dist LIMIT 64$/u);
  assert.equal(homeSitesSql({ x: 0, y: 64, z: 0 }, 256, "over'world", 64), null);
});

test("homeSitesSql takes at most the 100 boxes nearest the bot among those that reach the survey, within the query's bound", () => {
  const from = { x: -29_000_000, y: 64, z: -29_000_000 };
  const boxAt = (dx: number, dz: number) => ({ min: { x: from.x + dx, y: 60, z: from.z + dz }, max: { x: from.x + dx + 1, y: 70, z: from.z + dz + 1 } });
  const near = Array.from({ length: 100 }, (_, index) => boxAt(index % 10, Math.floor(index / 10)));
  const farther = Array.from({ length: 50 }, (_, index) => boxAt(index, 200));
  const sql = homeSitesSql(from, 256, "overworld", 64, [...farther, ...near])!;
  assert.equal(sql.match(/NOT \(c\.chunk_x BETWEEN/gu)?.length, 100);
  assert.equal(sql, homeSitesSql(from, 256, "overworld", 64, near), "the 100 nearest are the ones taken");
  assert.ok(Buffer.byteLength(sql) < 16_384, `${Buffer.byteLength(sql)} bytes`);
  assert.equal(homeSitesSql(from, 256, "overworld", 64, [boxAt(1000, 0)]), homeSitesSql(from, 256, "overworld", 64), "a box that does not reach the survey is no condition");
});

test("homeHereSql: the room of the chunk holding the position, no statement for a bad dimension", () => {
  const sql = homeHereSql({ x: -1, y: 64, z: 17 }, "overworld");
  assert.ok(sql !== null);
  assert.match(sql, /c\.chunk_x = -1 AND c\.chunk_z = 1 LIMIT 1$/u);
  assert.equal(homeHereSql({ x: 0, y: 64, z: 0 }, "over'world"), null);
});
