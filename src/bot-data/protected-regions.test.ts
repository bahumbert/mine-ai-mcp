import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { persistentBotData, temporaryBotData } from "../test-support/bot-data.js";
import { MAX_PROTECTED_REGIONS, ProtectedRegionStore, type RegionRequest } from "./protected-regions.js";
import type { SqlBotData } from "./sql-bot-data.js";

const house: RegionRequest = {
  dimension: "overworld", min: { x: -6, y: 63, z: -3 }, max: { x: 0, y: 70, z: 3 },
  owner: "Ayla", label: "small medieval house", reason: "My own house.", createdBy: "Ayla",
};

test("protecting stores a region once; the same box for the same owner returns it", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  const first = await store.protect(house);
  assert.equal(first.kind, "created");
  assert.deepEqual(first.kind === "created" && first.region, {
    regionId: 1, dimension: "overworld", min: house.min, max: house.max, owner: "Ayla", label: "small medieval house",
  });
  const again = await store.protect({ ...house, owner: "ayla", label: "renamed" });
  assert.equal(again.kind, "existing");
  assert.equal(store.list().length, 1);
  assert.equal((await store.protect({ ...house, owner: "Tom" })).kind, "created", "another owner is another region");
});

test("a region over the side limit or past the count limit is refused", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  assert.deepEqual(await store.protect({ ...house, max: { x: 64, y: 70, z: 3 } }), { kind: "too_large", side: 71 });
  for (let index = 0; index < MAX_PROTECTED_REGIONS; index += 1) {
    const x = index * 100;
    assert.equal((await store.protect({ ...house, min: { ...house.min, x }, max: { ...house.max, x } })).kind, "created");
  }
  assert.deepEqual(await store.protect(house), { kind: "limit_reached" });
});

test("protect answers with the region read in the same operation", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data);
  const calls: string[] = [];
  const run = data.run.bind(data);
  const query = data.query.bind(data);
  const read = data.read.bind(data);
  const transaction = data.transaction.bind(data);
  data.run = ((operation, args) => { calls.push(operation.name); return run(operation, args); }) as SqlBotData["run"];
  data.query = (sql, ...parameters) => { calls.push("query"); return query(sql, ...parameters); };
  data.read = (sql, ...parameters) => { calls.push("read"); return read(sql, ...parameters); };
  data.transaction = (operation, context) => { calls.push("transaction"); return transaction(operation, context); };
  const outcome = await store.protect(house);
  assert.equal(outcome.kind, "created");
  assert.deepEqual(calls, ["protect-region"]);
  calls.length = 0;
  const removed = await store.unprotect(outcome.region.regionId);
  assert.equal(removed?.regionId, outcome.region.regionId);
  assert.deepEqual(calls, ["unprotect-region"]);
});

test("regions persist with bot data and are removed by id", async (t) => {
  // real persistence (test-writing T3): the subject is a reopen from disk, so the root is the default temp folder
  const storage = persistentBotData(t);
  {
    using data = storage.open("regions-test");
    const store = await ProtectedRegionStore.open(data);
    await store.protect(house);
    await store.protect({ ...house, owner: "Tom", label: "Tom's place" });
  }
  using reopened = storage.open("regions-test");
  const store = await ProtectedRegionStore.open(reopened);
  assert.deepEqual(store.list().map((region) => region.label), ["small medieval house", "Tom's place"]);
  assert.equal((await store.unprotect(1))?.label, "small medieval house");
  assert.equal(await store.unprotect(1), null);
  assert.deepEqual(store.list().map((region) => region.regionId), [2]);
  assert.equal(reopened.read("SELECT created_by_bot_id FROM protected_regions")[0]?.created_by_bot_id, "Ayla");
});

test("reload reads the regions another store on the same file wrote", async (t) => {
  // tmpfs (test-writing T3): the subject is what a second connection sees, not durability
  const storage = persistentBotData(t, { directory: existsSync("/dev/shm") ? "/dev/shm" : tmpdir() });
  using writer = storage.open("regions-reload");
  using reader = storage.open("regions-reload");
  const written = await ProtectedRegionStore.open(writer);
  const read = await ProtectedRegionStore.open(reader);
  await written.protect(house);
  assert.deepEqual(read.list(), []);
  await read.reload();
  assert.deepEqual(read.list().map((region) => region.label), ["small medieval house"]);
});
