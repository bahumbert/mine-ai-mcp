import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ownRegionsSql, protectedAreaOfRow, regionOutcome } from "./runtime-regions.ts";

test("ownRegionsSql throws on a name that is not a Minecraft username: a quote, empty, a hyphen, 17 characters", () => {
  for (const name of ["a'b", "", "Ayla-Bot", "A".repeat(17)]) assert.throws(() => ownRegionsSql(name), TypeError, `"${name}"`);
});

test("ownRegionsSql takes a 1-character and a 16-character username, and the underscore", () => {
  assert.doesNotThrow(() => ownRegionsSql("A"));
  assert.doesNotThrow(() => ownRegionsSql("A".repeat(16)));
  assert.match(ownRegionsSql("A".repeat(15) + "_"), /created_by_bot_id = 'A{15}_'/u);
});

test("ownRegionsSql reads only the rows one bot created, from a file the other bots share", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../../src/bot-data/bot-data.sql", import.meta.url), "utf8"));
  const insert = database.prepare("INSERT INTO protected_regions (region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at) VALUES (?, 'overworld', 0, 64, 0, 4, 70, 4, ?, ?, 'test', ?, 'now')");
  insert.run(1, "Kev", "Ayla's patch", "Ayla");
  insert.run(2, "Kev", "Tom's patch", "Tom");
  insert.run(3, "Ayla", "Ayla's house", "Ayla");
  const rows = database.prepare(ownRegionsSql("Ayla")).all().map((row) => Object.values(row) as (string | number | null)[]);
  assert.deepEqual(rows.map(protectedAreaOfRow).map(({ regionId, label, owner }) => ({ regionId, label, owner })), [
    { regionId: 1, label: "Ayla's patch", owner: "Kev" },
    { regionId: 3, label: "Ayla's house", owner: "Ayla" },
  ]);
  const later = database.prepare(ownRegionsSql("Ayla", 1)).all().map((row) => Object.values(row)[0]);
  assert.deepEqual(later, [3], "a later page takes the own rows after an id, that id left out");
});

test("ownRegionsSql reads the village and seen flags: a flagged row carries its flag, an ordinary row has no flag key (plan 2026-12-23-collab-s1c-zone-known T4a)", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../../src/bot-data/bot-data.sql", import.meta.url), "utf8"));
  database.prepare("INSERT INTO protected_regions (region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at, village) VALUES (1, 'overworld', 17, 60, -6, 29, 74, 6, 'Dirk', 'Dirk farm', 'food', 'Ayla', 'now', 1)").run();
  database.prepare("INSERT INTO protected_regions (region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at, seen) VALUES (2, 'overworld', 0, 64, 0, 20, 70, 20, 'Kev', 'Kev farm', 'food', 'Ayla', 'now', 1)").run();
  database.prepare("INSERT INTO protected_regions (region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at) VALUES (3, 'overworld', 0, 64, 0, 4, 70, 4, 'Ayla', 'Ayla house', 'test', 'Ayla', 'now')").run();
  const rows = database.prepare(ownRegionsSql("Ayla")).all().map((row) => Object.values(row) as (string | number | null)[]);
  const areas = rows.map(protectedAreaOfRow);
  assert.deepEqual(areas.map(({ regionId, village, seen }) => ({ regionId, village, seen })), [
    { regionId: 1, village: true, seen: undefined },
    { regionId: 2, village: undefined, seen: true },
    { regionId: 3, village: undefined, seen: undefined },
  ]);
  assert.equal("village" in (areas[1] ?? {}), false, "a seen row has no village key");
  assert.equal("seen" in (areas[2] ?? {}), false, "no seen key for an ordinary row, as before the flag");
  assert.equal("village" in (areas[2] ?? {}), false, "no village key for an ordinary row, as before the flag");
});

test("an older row without the seen column reads as an ordinary row: 15 columns, or 16 with the village flag (T4a)", () => {
  const fifteen = [1, "Kev farm", "Kev", 17, 60, -6, 29, 74, 6, "overworld", "farm", 23, 64, 0, null];
  const sixteen = [...fifteen, 1];
  assert.equal("seen" in protectedAreaOfRow(fifteen), false, "15 columns");
  assert.equal("seen" in protectedAreaOfRow(sixteen), false, "16 columns");
  assert.equal(protectedAreaOfRow(sixteen).village, true, "the village flag still reads from the 16th column");
});

test("a protect_region answer carries the seen flag of its row; an ordinary answer has no flag key (T4a)", async () => {
  const region = { regionId: 4, label: "Kev farm", owner: "Kev", min: { x: 17, y: 60, z: -6 }, max: { x: 29, y: 74, z: 6 }, dimension: "overworld", plot: { kind: "farm", centre: { x: 23, y: 64, z: 0 } }, landId: 1 };
  const seen = await regionOutcome(Promise.resolve({ result: { status: "succeeded", region: { ...region, seen: true } } }));
  assert.equal(seen.status === "succeeded" && seen.area.seen, true);
  const ordinary = await regionOutcome(Promise.resolve({ result: { status: "succeeded", region } }));
  assert.equal(ordinary.status === "succeeded" && "seen" in ordinary.area, false);
});

test("a protect_region answer of a warehouse plot parses through the answer schema (S3 Task 1)", async () => {
  const warehouse = {
    regionId: 6,
    dimension: "overworld",
    owner: "Ayla",
    label: "Ayla's warehouse",
    min: { x: 11, y: 60, z: -6 },
    max: { x: 23, y: 74, z: 6 },
    plot: { kind: "warehouse", centre: { x: 17, y: 64, z: 0 } },
    landId: 1,
  };
  const outcome = await regionOutcome(Promise.resolve({ result: { status: "succeeded", region: warehouse } }));
  assert.equal(outcome.status, "succeeded");
  assert.equal(outcome.status === "succeeded" && outcome.area.plot?.kind, "warehouse");
});
