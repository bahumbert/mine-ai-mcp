// Tests of the brain's read of its own protected rows past one store answer (100 rows at most): paged by region id, not
// complete when a page fails or brings no row. The pages are answered by the store's own query operation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { queryBotDataOp } from "../../src/bot-data/operations/queries.ts";
import { AreaRefresh } from "./agent/area-refresh.ts";
import { readProtectedRegions, readQueryBotData } from "./runtime-query.ts";
import type { ProtectedArea } from "./runtime-types.ts";
import { FakeRuntime } from "./testing.ts";

/** A store with `count` rows of Ayla's, a row of Tom's after each tenth: her ids have gaps, as in a file the bots share. */
function storeOf(count: number): { readonly database: DatabaseSync; readonly ids: number[] } {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../../src/bot-data/bot-data.sql", import.meta.url), "utf8"));
  const insert = database.prepare("INSERT INTO protected_regions (region_id, dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at) VALUES (?, 'overworld', 0, 64, 0, 4, 70, 4, ?, 'plot', 'test', ?, 'now')");
  const ids: number[] = [];
  let id = 0;
  for (let n = 1; n <= count; n += 1) {
    insert.run(++id, "Ayla", "Ayla");
    ids.push(id);
    if (n % 10 === 0) insert.run(++id, "Tom", "Tom");
  }
  return { database, ids };
}

/**
 * The bot's read over `database`: each query answered by the store's operation (its row and byte limits), then changed by
 * `answered`, which sees the query's number. `asked` holds the statements in order; past ten the store fails, so a read
 * that never ends is a failure here, not a hang.
 */
function readOver(database: DatabaseSync, answered: (result: unknown, query: number) => unknown = (result) => result) {
  const asked: string[] = [];
  const call = async (sql: string): Promise<unknown> => {
    asked.push(sql);
    if (asked.length > 10) return { result: { status: "failed", error: "asked more than ten times" } };
    const query = queryBotDataOp.body(database, { sql });
    return answered({ result: { status: "succeeded", query } }, asked.length);
  };
  return { asked, read: () => readProtectedRegions((sql) => readQueryBotData(call, sql), "Ayla") };
}

test("250 own rows over three pages: all of them, in id order, and the read is complete", async () => {
  const { database, ids } = storeOf(250);
  const store = readOver(database);
  const read = await store.read();
  assert.deepEqual(read.values.map((area) => area.regionId), ids, "every own row once, no other bot's");
  assert.equal(read.complete, true, "the last page was complete");
  assert.equal(store.asked.length, 3, "100, 100 and 50 rows");
});

test("a page that fails leaves the read not complete, and the bot keeps the list it knew", async () => {
  const { database } = storeOf(150);
  const store = readOver(database, (result, query) => (query === 2 ? { result: { status: "failed", error: "database is locked" } } : result));
  const read = await store.read();
  assert.equal(store.asked.length, 2, "the second page was asked for");
  assert.equal(read.complete, false, "a failed page is not a complete read");
  const runtime = new FakeRuntime();
  runtime.readProtectedRegions = () => readOver(database, (result, query) => (query === 2 ? { result: { status: "failed", error: "database is locked" } } : result)).read();
  const known: ProtectedArea[] = [{ regionId: 900, label: "plot", owner: "Ayla", min: { x: 0, y: 64, z: 0 }, max: { x: 4, y: 70, z: 4 } }];
  const logs: string[] = [];
  await new AreaRefresh((line) => logs.push(line), () => undefined).refresh(runtime, known);
  assert.deepEqual(known.map((area) => area.regionId), [900], "the old list stays");
  assert.equal(logs.length, 1, "and the failure is logged");
});

test("a page that brings no new row ends the read, not complete", async () => {
  // Row 111 (Ayla's 101st) is over the store's byte limit on its own, so the second page is cut short with no row.
  const { database, ids } = storeOf(150);
  database.prepare("UPDATE protected_regions SET label = ? WHERE region_id = ?").run("x".repeat(70_000), ids[100] ?? 0);
  const tooBig = readOver(database);
  const cut = await tooBig.read();
  assert.equal(tooBig.asked.length, 2, "no third page after a page with no row");
  assert.deepEqual(cut.values.map((area) => area.regionId), ids.slice(0, 100));
  assert.equal(cut.complete, false);
  // A store that answers the first page again (it did not keep to the id) brings no new row either.
  let first: unknown;
  const repeating = readOver(storeOf(150).database, (result) => (first ??= result));
  const repeated = await repeating.read();
  assert.equal(repeating.asked.length, 2, "the repeated page ends the read");
  assert.equal(repeated.values.length, 100, "its rows are not taken twice");
  assert.equal(repeated.complete, false);
});
