import assert from "node:assert/strict";
import { chmodSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { persistentBotData, tmpfsDirectory } from "../test-support/bot-data.js";
import { PeerRegionReader, readPeerRegionFile, StorePeerRegions } from "./peer-regions.js";
import { ProtectedRegionStore, type RegionRequest } from "./protected-regions.js";
import { regionProviderFor } from "./shared-regions.js";
import { SqlBotData } from "./sql-bot-data.js";

const WORLD = "peer-world";

function request(owner: string, createdBy: string, x: number, label = `${createdBy}'s ${x}`): RegionRequest {
  return {
    dimension: "overworld", min: { x, y: 63, z: 0 }, max: { x: x + 5, y: 70, z: 5 },
    owner, label, reason: "test", createdBy,
  };
}

/** One bot's real bot-data file in the shared temp root, with its store. */
async function botOf(storage: ReturnType<typeof persistentBotData>, name: string) {
  const data: SqlBotData = storage.open(WORLD, { kind: "bot", botId: name });
  const store = await ProtectedRegionStore.open(data, name);
  const file = data.location.kind === "persistent" ? data.location.file : "";
  return { name, data, store, file };
}

function readerFor(file: string, extra: Partial<{ open: typeof readPeerRegionFile }> = {}) {
  const lines: string[] = [];
  return { reader: new PeerRegionReader(file, (line) => lines.push(line), extra.open), lines };
}

test("reads the regions of the other bots of the world, not its own, and keeps two peers' equal ids apart", async (t) => {
  const storage = persistentBotData(t);
  const a = await botOf(storage, "Ayla");
  const b = await botOf(storage, "Tom");
  const c = await botOf(storage, "Vex");
  await a.store.protect(request("Ayla", "Ayla", 0));
  await a.store.protect(request("Ayla", "Ayla", 100));
  await b.store.protect(request("Tom", "Tom", 200));
  await c.store.protect(request("Vex", "Vex", 300));
  const { reader } = readerFor(a.file);
  const regions = reader.read();
  assert.deepEqual(regions.map((region) => [region.heldBy, region.peer, region.owner, region.min.x, region.regionId]), [
    ["Tom", true, "Tom", 200, 1],
    ["Vex", true, "Vex", 300, 1],
  ]);
});

test("a bot that appears after start is read at the next read", async (t) => {
  const storage = persistentBotData(t);
  const a = await botOf(storage, "Ayla");
  const { reader } = readerFor(a.file);
  assert.deepEqual(reader.read(), []);
  const late = await botOf(storage, "Vex");
  await late.store.protect(request("Vex", "Vex", 50));
  assert.deepEqual(reader.read().map((region) => region.heldBy), ["Vex"]);
});

test("a peer without the protected_regions table reads as none and logs once", async (t) => {
  const storage = persistentBotData(t);
  const a = await botOf(storage, "Ayla");
  const b = await botOf(storage, "Tom");
  b.data.withWritableDatabase((database) => database.exec("DROP TABLE protected_regions"));
  const { reader, lines } = readerFor(a.file);
  assert.deepEqual(reader.read(), []);
  assert.deepEqual(reader.read(), []);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0]!, /Tom/);
});

test("a busy peer keeps its last list", async (t) => {
  const storage = persistentBotData(t);
  const a = await botOf(storage, "Ayla");
  const b = await botOf(storage, "Tom");
  await b.store.protect(request("Tom", "Tom", 200));
  let opens = 0;
  const { reader, lines } = readerFor(a.file, {
    open: (file) => {
      opens += 1;
      // node:sqlite reports a locked database with errcode 5 (SQLITE_BUSY); a WAL writer's BEGIN EXCLUSIVE does not block readers, so a real lock cannot be made this way.
      if (opens === 2) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
      return readPeerRegionFile(file);
    },
  });
  assert.equal(reader.read().length, 1);
  await b.store.protect(request("Tom", "Tom", 300));
  assert.equal(reader.read().length, 1, "the busy read keeps the earlier list");
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /busy|locked/i);
  assert.equal(reader.read().length, 2, "a busy file is read again at the next read, not forgotten");
  assert.equal(lines.length, 1);
});

test("an unchanged peer file is not opened again", async (t) => {
  const storage = persistentBotData(t);
  const a = await botOf(storage, "Ayla");
  const b = await botOf(storage, "Tom");
  await b.store.protect(request("Tom", "Tom", 200));
  let opens = 0;
  const { reader } = readerFor(a.file, { open: (file) => { opens += 1; return readPeerRegionFile(file); } });
  const first = reader.read();
  reader.read();
  assert.equal(opens, 1);
  assert.equal(reader.read(), first, "the same array while nothing changed");
  await b.store.protect(request("Tom", "Tom", 300));
  assert.equal(reader.read().length, 2);
  assert.equal(opens, 2);
});

/** Takes every permission off a path for the body, so a stat or a listing of it fails; not meaningful for root. */
async function withoutAccess(target: string, body: () => void | Promise<void>): Promise<void> {
  chmodSync(target, 0o000);
  try {
    await body();
  } finally {
    chmodSync(target, 0o755);
  }
}
const canLoseAccess = process.getuid?.() !== 0 && process.platform !== "win32";

test("an unreadable sibling folder keeps its list, never throws, and does not hide the other peers", { skip: !canLoseAccess }, async (t) => {
  const storage = persistentBotData(t);
  const a = await botOf(storage, "Ayla");
  const b = await botOf(storage, "Tom");
  await b.store.protect(request("Tom", "Tom", 200));
  const { reader, lines } = readerFor(a.file);
  assert.equal(reader.read().length, 1);
  await withoutAccess(path.dirname(b.file), async () => {
    assert.equal(reader.read().length, 1, "the unreadable folder keeps its last list");
    const late = await botOf(storage, "Vex");
    await late.store.protect(request("Vex", "Vex", 300));
    assert.deepEqual(reader.read().map((region) => region.heldBy).sort(), ["Tom", "Vex"], "a new peer is still seen");
    assert.equal(readerFor(a.file).reader.read().length, 1, "a reader starting now does not throw either (only Vex is readable)");
  });
  assert.equal(lines.length, 1, "said once");
  assert.equal(reader.read().length, 2);
});

test("a bots folder that cannot be listed keeps every peer's list", { skip: !canLoseAccess }, async (t) => {
  const storage = persistentBotData(t);
  const a = await botOf(storage, "Ayla");
  await (await botOf(storage, "Tom")).store.protect(request("Tom", "Tom", 200));
  const { reader } = readerFor(a.file);
  assert.equal(reader.read().length, 1);
  await withoutAccess(path.dirname(path.dirname(a.file)), () => {
    assert.equal(reader.read().length, 1, "a listing error is not a deleted peer");
  });
});

test("a deleted peer file drops its regions", async (t) => {
  const storage = persistentBotData(t);
  const a = await botOf(storage, "Ayla");
  const b = await botOf(storage, "Tom");
  await b.store.protect(request("Tom", "Tom", 200));
  const { reader } = readerFor(a.file);
  assert.equal(reader.read().length, 1);
  b.data.close();
  rmSync(path.dirname(b.file), { recursive: true, force: true });
  assert.deepEqual(reader.read(), []);
});

test("a peer file written before lands (no plot columns) is read as plain boxes", async (t) => {
  const storage = persistentBotData(t);
  const a = await botOf(storage, "Ayla");
  const b = await botOf(storage, "Tom");
  b.data.withWritableDatabase((database) => database.exec(`DROP TABLE protected_regions;
    CREATE TABLE protected_regions (
      region_id INTEGER PRIMARY KEY, dimension TEXT NOT NULL, min_x INTEGER NOT NULL, min_y INTEGER NOT NULL, min_z INTEGER NOT NULL,
      max_x INTEGER NOT NULL, max_y INTEGER NOT NULL, max_z INTEGER NOT NULL, owner TEXT NOT NULL, label TEXT NOT NULL,
      reason TEXT NOT NULL, created_by_bot_id TEXT NOT NULL, created_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO protected_regions VALUES (1, 'overworld', 200, 63, 0, 205, 70, 5, 'Tom', 'old house', 'r', 'Tom', 't');`));
  const { reader, lines } = readerFor(a.file);
  assert.deepEqual(reader.read().map((region) => [region.label, region.peer, "plot" in region]), [["old house", true, false]]);
  assert.deepEqual(lines, []);
});

/** The store operations a body ran, by name. */
function operationsRun(t: test.TestContext, data: SqlBotData): string[] {
  const names: string[] = [];
  const run = data.run.bind(data);
  t.mock.method(data, "run", ((operation, args) => {
    names.push(operation.name);
    return run(operation, args);
  }) as SqlBotData["run"]);
  return names;
}

test("through the store: the peers are read by an awaited operation, the same array until a region changed", async (t) => {
  const storage = persistentBotData(t);
  const a = await botOf(storage, "Ayla");
  const b = await botOf(storage, "Tom");
  await b.store.protect(request("Tom", "Tom", 200));
  const lines: string[] = [];
  const peers = new StorePeerRegions(a.data, a.file, (line) => lines.push(line));
  const names = operationsRun(t, a.data);
  const first = await peers.read();
  assert.deepEqual(first.map((region) => [region.heldBy, region.peer, region.min.x]), [["Tom", true, 200]]);
  assert.equal(Object.isFrozen(first) && Object.isFrozen(first[0]), true);
  assert.equal(await peers.read(), first, "nothing changed: the same array");
  await b.store.protect(request("Tom", "Tom", 300));
  assert.equal((await peers.read()).length, 2);
  assert.deepEqual(names, ["peer-regions-read", "peer-regions-read", "peer-regions-read"]);
  b.data.withWritableDatabase((database) => database.exec("DROP TABLE protected_regions"));
  assert.equal((await peers.read()).length, 2, "a broken peer keeps its last list");
  assert.equal(lines.length, 1, "what the reader logged on the store reaches the caller's log");
  assert.match(lines[0]!, /^\[minecraft-peer-regions\] .*Tom/);
});

test("through a store worker: the sibling files are read on the store's thread", async (t) => {
  // tmpfs (test-writing T3): the subject is which thread reads, not durability
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
  const b = await botOf(storage, "Tom");
  await b.store.protect(request("Tom", "Tom", 200));
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: storage.root },
    identity: { worldId: WORLD, scope: { kind: "bot", botId: "Ayla" } },
  });
  t.after(() => data.close());
  assert.equal(data.diagnostics().executor, "worker");
  const file = data.location.kind === "persistent" ? data.location.file : "";
  const peers = new StorePeerRegions(data, file, () => {});
  const first = await peers.read();
  assert.deepEqual(first.map((region) => [region.heldBy, region.peer]), [["Tom", true]]);
  assert.equal(await peers.read(), first);
});

test("the provider with region sharing on holds the other bots' regions; off, no sibling file is read", async (t) => {
  const storage = persistentBotData(t);
  const a = await botOf(storage, "Ayla");
  const b = await botOf(storage, "Tom");
  await a.store.protect(request("Ayla", "Ayla", 0));
  await b.store.protect(request("Tom", "Tom", 200));
  const scope = { kind: "bot", botId: "Ayla" } as const;
  const names = operationsRun(t, a.data);
  {
    await using resources = new AsyncDisposableStack();
    const provider = await regionProviderFor(a.store, a.data, scope, resources, false);
    assert.deepEqual(provider().map((region) => [region.heldBy, region.peer]), [["Ayla", false]]);
    assert.equal(names.includes("peer-regions-read"), false, "off: the peer read never runs, so no sibling file is listed or opened");
  }
  {
    await using resources = new AsyncDisposableStack();
    const provider = await regionProviderFor(a.store, a.data, scope, resources, true);
    assert.deepEqual(provider().map((region) => [region.heldBy, region.peer]), [["Ayla", false], ["Tom", true]]);
    assert.equal(provider(), provider(), "the same array until a change");
  }
});
