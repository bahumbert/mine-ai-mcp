// A store that no longer answers is stopped, and what a lost or stopped call says to the model.
import assert from "node:assert/strict";
import { once } from "node:events";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { commitGate, persistentBotData, storeState, tmpfsDirectory } from "../test-support/bot-data.js";
import { createFakeClock, type FakeClock } from "../test-support/fake-bot/fake-clock.js";
import { captureStderr } from "../test-support/stderr.js";
import { BOT_DATA_CLOSE_WAIT_MS, type BotDataTimers, defaultBotDataTimers, STORE_CALL_LIMIT_MS } from "./bot-data-timers.js";
import { BotDataWorkerClient, type BotDataWorkerOptions } from "./bot-data-worker.js";
import { BotDataWorkerLost, SqlBotData, sqlWrite, type SqlBotDataOpenOptions } from "./sql-bot-data.js";

const identity = { worldId: "lost-test", scope: { kind: "shared" as const } };

/** A commit gate already armed: each commit is held until it is let through or the gate is released. */
function armedGate() {
  const gate = commitGate();
  gate.arm();
  return gate;
}

/** Lets one held commit through: the next one holds again. */
async function releaseOneCommit({ commitHold }: ReturnType<typeof commitGate>): Promise<void> {
  while (Atomics.notify(commitHold.flag, 0, 1) === 0) await nextTurn();
}

function insert(note: string) {
  return {
    sql: "INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z) VALUES ('b', ?, '', '2026-12-22T00:00:00Z', 'overworld', 0, 0, 0)",
    parameters: [note],
  };
}

/** A store on a worker (tmpfs: test-writing T3) whose call limit runs on `limit`, with the `stopped` causes it emitted. */
async function openStore(t: TestContext, limit: FakeClock | undefined, options: Partial<SqlBotDataOpenOptions> = {}) {
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: storage.root },
    identity,
    startWalCheckpointer: () => ({ [Symbol.dispose]() {} }),
    ...(limit ? { callLimitClock: limit } : {}),
    ...options,
  });
  const stopped: string[] = [];
  data.on("stopped", (cause) => stopped.push(cause));
  storage.alsoClose(() => void data.close());
  return { data, stopped };
}

/** The message a rejected call carries, checked to be a lost call. */
function lostMessage(call: Promise<unknown>): Promise<string> {
  return call.then(
    () => assert.fail("the call answered"),
    (error: unknown) => {
      assert.ok(error instanceof BotDataWorkerLost, String(error));
      return error.message;
    },
  );
}

test("a store with calls in flight and no reply for 60 s stops once and rejects every waiting call; 59 s stops nothing", async (t) => {
  captureStderr(t);
  const clock = createFakeClock({ mode: "manual" });
  const gate = armedGate();
  const { data, stopped } = await openStore(t, clock, { commitHold: gate.commitHold });
  const write = lostMessage(data.run(sqlWrite, insert("held")));
  const read = lostMessage(data.query("SELECT 1 AS n"));
  await clock.advance(59_999, 1_000);
  assert.equal(storeState(data), "running");
  assert.deepEqual(stopped, []);
  await clock.advance(1);
  assert.deepEqual(stopped, ["no reply for 60 s"]);
  assert.match(await write, /store stopped: no reply for 60 s/);
  assert.match(await read, /store stopped: no reply for 60 s/);
  assert.equal(storeState(data), "stopped");
  assert.equal(clock.pendingTimers(), 0);
  gate.release();
});

test("a slow store that still answers is never stopped: 30 queued calls of 3 s each", async (t) => {
  const clock = createFakeClock({ mode: "manual" });
  const gate = armedGate();
  const { data, stopped } = await openStore(t, clock, { commitHold: gate.commitHold });
  const calls = Array.from({ length: 30 }, (_, i) => data.run(sqlWrite, insert(`n${i}`)));
  for (const call of calls) {
    await clock.advance(3_000, 1_000);
    await releaseOneCommit(gate);
    await call;
  }
  assert.equal(clock.now(), 90_000);
  assert.deepEqual(stopped, []);
  assert.equal(storeState(data), "running");
  assert.equal(clock.pendingTimers(), 0, "no call in flight leaves no timer");
  gate.release();
});

test("the count restarts at a replacement's ready, not at the call's post", async (t) => {
  captureStderr(t);
  const clock = createFakeClock({ mode: "manual" });
  const gate = commitGate();
  const workers: Worker[] = [];
  const { data, stopped } = await openStore(t, clock, {
    commitHold: gate.commitHold,
    replacementWaitMs: 20_000,
    onWorker: (worker) => workers.push(worker),
  });
  if (data.location.kind !== "persistent") throw new Error("a worker store is persistent");
  const holder = new DatabaseSync(data.location.file);
  holder.exec("BEGIN IMMEDIATE"); // the replacement's open waits on this lock
  const exited = new Promise((resolve) => workers[0]!.once("exit", resolve));
  const restarted = new Promise<void>((resolve) => data.on("restarted", resolve));
  void workers[0]!.terminate();
  await exited;
  gate.arm();
  const write = data.run(sqlWrite, insert("posted while opening")).catch((error: unknown) => error);
  await clock.advance(59_000, 1_000);
  holder.exec("ROLLBACK");
  holder.close();
  await restarted;
  await clock.advance(59_000, 1_000);
  assert.deepEqual(stopped, [], "118 s since the post, 59 s since ready");
  await clock.advance(1_000);
  assert.deepEqual(stopped, ["no reply for 60 s"]);
  await write;
  gate.release();
});

test("close during a held call stops nothing and leaves no call timer", async (t) => {
  const clock = createFakeClock({ mode: "manual" });
  const gate = armedGate();
  const { data, stopped } = await openStore(t, clock, { commitHold: gate.commitHold, closeWaitMs: 50 });
  const write = lostMessage(data.run(sqlWrite, insert("held")));
  assert.equal(clock.pendingTimers(), 1, "armed while the call is in flight");
  const closing = data.close();
  assert.equal(clock.pendingTimers(), 0, "close clears it");
  await closing;
  await write;
  await clock.advance(120_000, 10_000);
  assert.deepEqual(stopped, []);
  gate.release();
});

test("an in-memory store arms no call timer", async (t) => {
  const clock = createFakeClock({ mode: "manual" });
  const data = await SqlBotData.open({ storage: { kind: "temporary" }, identity, callLimitClock: clock });
  t.after(() => data.close());
  const read = data.query("SELECT 1 AS n");
  assert.equal(clock.pendingTimers(), 0);
  assert.deepEqual(await read, [{ n: 1 }]);
});

test("a test's fake clock moved 10 min with a call in flight stops nothing: the limit is real time", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const gate = armedGate();
  const { data, stopped } = await openStore(t, undefined, { commitHold: gate.commitHold });
  const write = data.run(sqlWrite, insert("held"));
  assert.equal(clock.pendingGlobalTimers(), 0, "the limit's timer is not a global one");
  await clock.advance(600_000, 10_000);
  assert.deepEqual(stopped, []);
  assert.equal(storeState(data), "running");
  gate.release();
  await write;
});

test("a lost read says it read nothing; only a lost write says it may have been saved", async (t) => {
  captureStderr(t);
  const gate = armedGate();
  const workers: Worker[] = [];
  const { data } = await openStore(t, undefined, {
    commitHold: gate.commitHold,
    onWorker: (worker) => workers.push(worker),
  });
  const write = lostMessage(data.run(sqlWrite, insert("held")));
  const read = lostMessage(data.query("SELECT 1 AS n"));
  void workers[0]!.terminate();
  assert.match(await write, /what this call wrote may or may not have been saved; check what is already done before you call it again/);
  assert.equal(await read, "bot-data worker lost: exit code 1. The store is restarting: this call read nothing; call it again.");
  gate.release();
});

/** Recording timers for the replacement's pair: each armed bound is kept until cleared; `armedEver` lists every bound's ms. */
function recordingTimers() {
  const armed = new Map<object, { callback: () => void; ms: number }>();
  const armedEver: number[] = [];
  const timers: BotDataTimers = {
    setTimeout: (callback, ms) => {
      const handle = {};
      armed.set(handle, { callback, ms });
      armedEver.push(ms);
      return handle;
    },
    clearTimeout: (handle) => {
      armed.delete(handle as object);
    },
  };
  return { armed, armedEver, timers };
}

/**
 * Open options for a worker thread on `file`, with no operations and no metadata: it opens an empty store, and its
 * world file under `root`.
 */
function firstOpenOptions(root: string, file: string, replacementTimers: BotDataTimers, onWorker: (worker: Worker) => void): BotDataWorkerOptions {
  return {
    file,
    world: { storage: { kind: "persistent", root }, worldId: "first-open-world" },
    metadata: new Map(),
    closeWaitMs: BOT_DATA_CLOSE_WAIT_MS,
    replacementWaitMs: 6_000,
    timers: defaultBotDataTimers,
    replacementTimers,
    operationNames: [],
    onWorker,
  };
}

test("a first open not ready within 60 s rejects with that text, and its thread is stopped", async (t) => {
  const { armed, armedEver, timers } = recordingTimers();
  const workers: Worker[] = [];
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
  const opening = BotDataWorkerClient.open(
    firstOpenOptions(storage.root, path.join(storage.root, "bot-data.sqlite"), timers, (worker) => workers.push(worker)),
  );
  const exited = once(workers[0]!, "exit");
  assert.deepEqual(armedEver, [STORE_CALL_LIMIT_MS], "the open arms one bound of 60 s while the worker starts");
  const [bound] = armed.values();
  bound!.callback(); // 60 s pass before any worker message can be delivered
  await assert.rejects(opening, { message: "bot-data worker did not open within 60 s" });
  await exited;
});

/** How the first open ends, each exit clearing the open's bound: the store's file, or a directory no store can open. */
const firstOpenExits: readonly [string, (root: string) => string, (opening: Promise<BotDataWorkerClient>, worker: Worker) => Promise<BotDataWorkerClient | void>][] = [
  ["ready", (root) => path.join(root, "bot-data.sqlite"), (opening) => opening],
  [
    "a death",
    (root) => path.join(root, "bot-data.sqlite"),
    async (opening, worker) => {
      const exited = once(worker, "exit");
      void worker.terminate();
      await assert.rejects(opening, /lost before it opened/);
      await exited;
    },
  ],
  ["a failed open", (root) => root, (opening) => assert.rejects(opening, /did not open:/)],
];

for (const [name, target, exit] of firstOpenExits) {
  test(`a first open ending by ${name} clears its bound: armed once, cleared`, async (t) => {
    const { armed, armedEver, timers } = recordingTimers();
    const workers: Worker[] = [];
    const storage = persistentBotData(t, { directory: tmpfsDirectory() });
    const opening = BotDataWorkerClient.open(firstOpenOptions(storage.root, target(storage.root), timers, (worker) => workers.push(worker)));
    const client = await exit(opening, workers[0]!);
    try {
      // Asserted before close(): close() clears the bound itself and would hide a missing clear.
      assert.deepEqual(armedEver, [STORE_CALL_LIMIT_MS], "the open armed one bound");
      assert.equal(armed.size, 0, `${name} clears the open's bound`);
    } finally {
      await client?.close();
    }
  });
}
