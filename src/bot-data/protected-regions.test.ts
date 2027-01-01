// The protected-region store: what a protect and an unprotect answer, and what another store on the same file reads.
// Plots are in protected-region-plots.test.ts, seen rows in protected-region-seen.test.ts, the village flag in
// protected-region-village.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import type { Worker } from "node:worker_threads";
import { MAX_LANDS } from "../world/plots.js";
import { commitGate, persistentBotData, temporaryBotData, tmpfsDirectory } from "../test-support/bot-data.js";
import { farBox, house } from "../test-support/region-requests.js";
import { captureStderr } from "../test-support/stderr.js";
import { ProtectedRegionStore } from "./protected-regions.js";
import { BotDataWorkerLost, SqlBotData } from "./sql-bot-data.js";

test("protecting stores a region once; the same box for the same owner returns it", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }), "Ayla");
  const first = await store.protect(house);
  assert.equal(first.kind, "created");
  assert.deepEqual(first.kind === "created" && first.region, {
    regionId: 1, dimension: "overworld", min: house.min, max: house.max, owner: "Ayla", label: "small medieval house",
    landId: null,
    heldBy: "Ayla", peer: false,
  });
  const again = await store.protect({ ...house, owner: "ayla", label: "renamed" });
  assert.equal(again.kind, "existing");
  assert.equal(store.list().length, 1);
  assert.equal((await store.protect({ ...house, owner: "Tom" })).kind, "created", "another owner is another region");
});

test("a region over the side limit or past the land limit is refused", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }), "Ayla");
  assert.deepEqual(await store.protect({ ...house, max: { x: 64, y: 70, z: 3 } }), { kind: "too_large", side: 71 });
  for (let index = 0; index < MAX_LANDS; index += 1) {
    assert.equal((await store.protect(farBox(index))).kind, "created");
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
  assert.equal(removed.kind === "removed" && removed.region.regionId, outcome.region.regionId);
  assert.deepEqual(calls, ["unprotect-region"]);
});

test("reload reads the regions another store on the same file wrote", async (t) => {
  // tmpfs (test-writing T3): the subject is what a second connection sees, not durability
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
  using writer = storage.open("regions-reload");
  using reader = storage.open("regions-reload");
  const written = await ProtectedRegionStore.open(writer);
  const read = await ProtectedRegionStore.open(reader);
  await written.protect(house);
  assert.deepEqual(read.list(), []);
  await read.reload();
  assert.deepEqual(read.list().map((region) => region.label), ["small medieval house"]);
});

test("regions persist with bot data and are removed by id", async (t) => {
  // real persistence (test-writing T3): the subject is a reopen from disk, so the root is the default temp folder
  const storage = persistentBotData(t);
  {
    using data = storage.open("regions-test");
    const store = await ProtectedRegionStore.open(data, "Ayla");
    await store.protect(house);
    await store.protect({ ...house, owner: "Tom", label: "Tom's place" });
  }
  using reopened = storage.open("regions-test");
  const store = await ProtectedRegionStore.open(reopened, "Ayla");
  assert.deepEqual(store.list().map((region) => region.label), ["small medieval house", "Tom's place"]);
  const removed = await store.unprotect(1);
  assert.equal(removed.kind === "removed" && removed.region.label, "small medieval house");
  assert.deepEqual(await store.unprotect(1), { kind: "not_found" });
  assert.deepEqual(store.list().map((region) => region.regionId), [2]);
  assert.equal(reopened.read("SELECT created_by_bot_id FROM protected_regions")[0]?.created_by_bot_id, "Ayla");
});

test("a region write lost with its store worker reads the list again before it fails: it may have committed", async (t) => {
  captureStderr(t);
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
  const gate = commitGate();
  const workers: Worker[] = [];
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: storage.root },
    identity: { worldId: "regions-lost", scope: { kind: "shared" } },
    commitHold: gate.commitHold,
    onWorker: (worker) => workers.push(worker),
  });
  t.after(() => data.close());
  const store = await ProtectedRegionStore.open(data);
  // A row another connection wrote stands for one this store committed whose answer died with the worker.
  using other = storage.open("regions-lost");
  await (await ProtectedRegionStore.open(other)).protect(house);
  const loseWrite = async (write: () => Promise<unknown>) => {
    gate.arm();
    const lost = assert.rejects(write(), BotDataWorkerLost);
    await gate.killHeld(workers.at(-1)!);
    await lost;
  };

  assert.deepEqual(store.list(), []);
  await loseWrite(() => store.protect(farBox(2)));
  assert.deepEqual(store.list().map((region) => region.label), [house.label]);
  // The second death stops the store: the write still fails as lost, and the list stays as it was.
  await loseWrite(() => store.protect(farBox(3)));
  assert.deepEqual(store.list().map((region) => region.label), [house.label]);
});

test("shared scope: a region another host wrote is a peer's after refresh(), and refresh() otherwise does not reload", async (t) => {
  const storage = persistentBotData(t);
  const ayla = await ProtectedRegionStore.open(storage.open("shared-world"), "Ayla");
  const tom = await ProtectedRegionStore.open(storage.open("shared-world"), "Tom");
  await ayla.refresh(); // opening Tom's connection wrote the file's metadata: start from a settled version
  await ayla.protect(house);
  const before = ayla.list();
  assert.equal(await ayla.refresh(), false, "its own write does not count as a change from elsewhere");
  assert.equal(ayla.list(), before);

  await tom.protect({ ...house, owner: "Tom", label: "Tom's place", createdBy: "Tom" });
  assert.equal(ayla.list(), before, "nothing is seen before the refresh");
  assert.equal(await ayla.refresh(), true);
  const after = ayla.list();
  assert.deepEqual(after.map((region) => [region.label, region.heldBy, region.peer]), [
    ["small medieval house", "Ayla", false],
    ["Tom's place", "Tom", true],
  ]);
  assert.equal(await ayla.refresh(), false);
  assert.equal(ayla.list(), after);
});

test("unprotect of a region held by another bot returns not_held and keeps it", async (t) => {
  const storage = persistentBotData(t);
  const ayla = await ProtectedRegionStore.open(storage.open("shared-world"), "Ayla");
  const tom = await ProtectedRegionStore.open(storage.open("shared-world"), "Tom");
  await tom.protect({ ...house, owner: "Tom", createdBy: "Tom" });
  await ayla.refresh();
  const outcome = await ayla.unprotect(1);
  assert.equal(outcome.kind, "not_held");
  assert.equal(outcome.kind === "not_held" && outcome.region.heldBy, "Tom");
  assert.equal(ayla.list().length, 1);
  await tom.refresh();
  assert.equal(tom.list().length, 1, "the region is still stored");
  assert.equal((await tom.unprotect(1)).kind, "removed");
});
