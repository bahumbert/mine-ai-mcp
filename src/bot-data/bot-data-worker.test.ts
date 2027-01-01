import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { createFakeClock } from "../test-support/fake-bot/fake-clock.js";
import { listenersAddedSince } from "../test-support/fake-bot/listener-counts.js";
import { storeState as stateOf } from "../test-support/bot-data.js";
import { captureStderr } from "../test-support/stderr.js";
import { monotonicNow } from "../utils/monotonic-clock.js";
import { defineBotDataOperation } from "./bot-data-operations.js";
import { globalBotDataTimers } from "./bot-data-timers.js";
import { BotDataWorkerLost } from "./bot-data-worker-lost.js";
import { BotDataWorkerClient } from "./bot-data-worker.js";
import { BotDataLockError } from "./storage-diagnostics.js";
import { BOT_DATA_CLOSE_WAIT_MS, nextQueueAlarm, SqlBotData, sqlWrite } from "./sql-bot-data.js";

const identity = { worldId: "worker-test", scope: { kind: "shared" as const } };

/** tmpfs root: the subject is the thread and the queue, not durability (test-writing T3). */
function tmpRoot(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(path.join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "bot-data-worker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** The store's checkpointers (bot file and world file) are not under test here: their stop wait (1 s) is cut through their seams (test-writing T7). */
const quiet = {
  startWalCheckpointer: () => ({ [Symbol.dispose]() {} }),
  startWorldWalCheckpointer: () => ({ [Symbol.dispose]() {} }),
};

/** The world file a worker opened directly (no façade) opens beside its bot file. */
const worldUnder = (root: string) => ({ storage: { kind: "persistent" as const, root }, worldId: identity.worldId });

function insert(note: string) {
  return {
    sql: "INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z) VALUES ('b', ?, '', '2026-12-21T00:00:00Z', 'overworld', 0, 0, 0)",
    parameters: [note],
  };
}

/**
 * A replay-flagged operation on this thread only: the worker thread does not know it, so a worker answers its call with
 * "unknown bot-data operation". The replay test checks the message the client sends, never the worker's answer.
 */
const replayMarker = defineBotDataOperation<void, void>("worker-test-replay-marker", () => undefined, {
  replayOnReopen: true,
});

/** A commit that waits until the test stores 0 in word 0 (the releaser) or the backstop passes. */
function heldFlag(): Int32Array {
  const flag = new Int32Array(new SharedArrayBuffer(8));
  flag[0] = 1;
  return flag;
}

function release(flag: Int32Array): void {
  Atomics.store(flag, 0, 0);
  Atomics.notify(flag, 0);
}

function fileOf(data: SqlBotData): string {
  if (data.location.kind !== "persistent") throw new Error("a worker store is persistent");
  return data.location.file;
}

/** Resolves at the next `restarted` or `stopped` event of the store. */
function nextEvent(data: SqlBotData, event: "restarted" | "stopped"): Promise<void> {
  return new Promise((resolve) => data.on(event, () => resolve()));
}

// check-reads: src/**/*.ts
test("the store worker's script takes in no package but zod and none of the action modules", async () => {
  // The worker loads what this bundle holds: the game's client or its data tables there would be loaded twice per bot.
  // The per-line gate rule (check 19) cannot see what an allowed import imports in turn.
  // The project compiles without Bun's types: the one call used here is declared as used.
  const { Bun } = globalThis as unknown as {
    Bun: { build(options: { entrypoints: string[]; target: "bun"; metafile: true }): Promise<{ metafile: { inputs: object } }> };
  };
  const entry = fileURLToPath(new URL("./bot-data-worker-thread.ts", import.meta.url));
  const inputs = Object.keys((await Bun.build({ entrypoints: [entry], target: "bun", metafile: true })).metafile.inputs);
  assert.ok(inputs.some((input) => input.endsWith("operations/setup.ts")), "the operations are in the bundle");
  const packages = new Set(inputs.flatMap((input) => /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(input)?.[1] ?? []));
  assert.deepEqual([...packages], ["zod"]);
  // Outside src/bot-data: the freeze-watch sections the connection marks, and the plot rule (a leaf: check 19's allow line).
  const outside = inputs.filter((input) => !/node_modules\/|src\/bot-data\//.test(input)).map((input) => input.slice(input.indexOf("src/")));
  assert.deepEqual(outside.sort(), ["src/diagnostics/freeze-watch.ts", "src/world/plots.ts"]);
});

test("a persistent store runs on a worker and reads what earlier posts wrote", async (t) => {
  const data = await SqlBotData.open({ storage: { kind: "persistent", root: tmpRoot(t) }, identity, ...quiet });
  t.after(() => data.close());
  assert.equal(data.diagnostics().executor, "worker");
  for (const note of ["a", "b", "c"]) data.post(sqlWrite, insert(note));
  assert.deepEqual(await data.query("SELECT COUNT(*) AS n FROM notes"), [{ n: 3 }]);
});

test("a worker store opens although an operation registered only on this thread is missing from the worker", async (t) => {
  // The registry is process-wide: another test or a domain module may register after the worker's module graph loaded.
  defineBotDataOperation("worker-late-registration-probe", () => undefined);
  const data = await SqlBotData.open({ storage: { kind: "persistent", root: tmpRoot(t) }, identity, ...quiet });
  t.after(() => data.close());
  assert.equal(data.diagnostics().executor, "worker");
  assert.deepEqual(await data.query("SELECT 1 AS n"), [{ n: 1 }]);
});

test("the sync methods of a worker store throw: sync access is inline-only", async (t) => {
  const data = await SqlBotData.open({ storage: { kind: "persistent", root: tmpRoot(t) }, identity, ...quiet });
  t.after(() => data.close());
  assert.throws(() => data.read("SELECT 1 AS n"), /SqlBotData sync access is inline-only/);
  assert.throws(() => data.transaction(() => 1), /SqlBotData sync access is inline-only/);
});

test("a lock failure keeps today's diagnostics", async (t) => {
  const data = await SqlBotData.open({ storage: { kind: "persistent", root: tmpRoot(t) }, identity, ...quiet });
  t.after(() => data.close());
  const holder = new DatabaseSync(fileOf(data));
  t.after(() => holder.close());
  holder.exec("BEGIN IMMEDIATE");
  await assert.rejects(data.run(sqlWrite, insert("blocked")), (error: unknown) => error instanceof BotDataLockError);
  holder.exec("ROLLBACK");
  const diagnostics = data.diagnostics();
  assert.equal(diagnostics.lockFailures, 1);
  assert.equal(diagnostics.lastLockFailure?.phase, "begin");
});

test("a worker that dies is replaced once: the lost call rejects, one line, restarted, then writes land", async (t) => {
  const workers: Worker[] = [];
  const flag = heldFlag();
  const err = captureStderr(t);
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    commitHold: { flag, maxMs: 10_000 },
    onWorker: (worker) => workers.push(worker),
  });
  t.after(() => data.close());

  const lost = data.run(sqlWrite, insert("lost"));
  const restarted = nextEvent(data, "restarted");
  workers[0].terminate();
  await assert.rejects(lost, (error: unknown) => error instanceof BotDataWorkerLost);
  await restarted;
  release(flag);

  assert.equal(workers.length, 2);
  assert.equal(stateOf(data), "running");
  assert.equal(err.filter((line) => line.includes("bot-data worker lost")).length, 1);
  const opened = err.filter((line) => line.includes('"event":"opened"'));
  assert.equal(opened.length, 2, "the replacement's connection has its own opened line");
  assert.ok(opened[1].includes(`"connectionId":"${data.diagnostics().connectionId}"`), "the line names the replacement's connection");
  const started = monotonicNow();
  await data.run(sqlWrite, insert("after restart"));
  assert.deepEqual(await data.query("SELECT COUNT(*) AS n FROM notes WHERE note = 'after restart'"), [{ n: 1 }]);
  assert.ok(monotonicNow() - started < 1000, "the replacement answers within 1 000 ms");
});

test("a second death stops the store: every later call rejects at once, one stderr line, and no listener stays on either worker", async (t) => {
  const workers: Worker[] = [];
  const err = captureStderr(t);
  const census: ((event: string) => number)[] = [];
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    onWorker: (worker) => {
      workers.push(worker);
      census.push(listenersAddedSince(worker));
    },
  });
  t.after(() => data.close());

  const restarted = nextEvent(data, "restarted");
  workers[0].terminate();
  await restarted;
  const stopped = nextEvent(data, "stopped");
  workers[1].terminate();
  await stopped;

  // Spec D1: the first death has its line, the second death is the one line of the stop (never both).
  assert.equal(err.filter((line) => line.includes("bot-data worker lost")).length, 1, "one line for the first death");
  assert.equal(err.filter((line) => line.includes("store stopped: second death")).length, 1, "one line for the second");
  const started = monotonicNow();
  await assert.rejects(data.query("SELECT 1 AS n"), (error: unknown) => error instanceof BotDataWorkerLost);
  assert.ok(monotonicNow() - started < 1000, "a stopped store rejects without waiting");
  assert.equal(stateOf(data), "stopped");
  for (const added of census) {
    for (const event of ["message", "error", "exit"]) assert.equal(added(event), 0, `listeners left for ${event}`);
  }
});

test("close during a replacement still opening resolves at its wait, and the replacement's bound is cleared", async (t) => {
  const workers: Worker[] = [];
  // Real timers, recorded: a timer left armed would keep the process alive and stop a closed store when it fires.
  const armed = new Set<unknown>();
  const replacementTimers = {
    setTimeout: (callback: () => void, ms: number) => {
      const handle = setTimeout(callback, ms);
      armed.add(handle);
      return handle;
    },
    clearTimeout: (handle: unknown) => {
      armed.delete(handle);
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    closeWaitMs: 50,
    replacementWaitMs: 200,
    replacementTimers,
    onWorker: (worker) => workers.push(worker),
  });
  // The replacement's open waits on this lock: it is still opening when close runs.
  const holder = new DatabaseSync(fileOf(data));
  holder.exec("BEGIN IMMEDIATE");
  let stopped = false;
  data.on("stopped", () => {
    stopped = true;
  });
  try {
    const exited = once(workers[0], "exit");
    workers[0].terminate();
    await exited;
    assert.equal(workers.length, 2, "the replacement is starting");
    assert.equal(armed.size, 1, "the replacement's bound is armed while it opens");

    const started = monotonicNow();
    await data.close();
    assert.ok(monotonicNow() - started < 1000, "close returns at its wait");
    assert.equal(armed.size, 0, "close clears the replacement's bound");
    assert.equal(stopped, false);
    assert.equal(stateOf(data), "closed");
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
});

test("the queue line: none for 1 000 pending, one for 1 001, re-armed once pending drains below 100 and written again past 1 000", async (t) => {
  const err = captureStderr(t);
  const flag = heldFlag();
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    commitHold: { flag, maxMs: 10_000 },
  });
  try {
    for (let i = 0; i < 1000; i++) data.post(sqlWrite, insert(`r${i}`));
    assert.equal(data.diagnostics().queue.pending, 1000);
    assert.equal(err.filter((line) => line.includes("queue pending")).length, 0, "no line for 1 000 itself");
    data.post(sqlWrite, insert("r1000"));
    assert.equal(data.diagnostics().queue.pending, 1001);
    assert.equal(err.filter((line) => line.includes("queue pending")).length, 1);
    release(flag);
    await data.query("SELECT 1 AS n"); // every earlier post has answered: pending drained through 100
    assert.equal(data.diagnostics().queue.pending, 0);
    flag[0] = 1;
    for (let i = 0; i < 1001; i++) data.post(sqlWrite, insert(`s${i}`));
    assert.equal(err.filter((line) => line.includes("queue pending")).length, 2);
  } finally {
    release(flag);
    await data.close();
  }
});

test("the queue alarm steps: it writes once on passing 1 000 and re-arms below 100", () => {
  // Each side of each bound (test-writing T10): 1 000 and 1 001, 100 and 99.
  assert.deepEqual(nextQueueAlarm(true, 1000), { armed: true, write: false });
  assert.deepEqual(nextQueueAlarm(true, 1001), { armed: false, write: true });
  assert.deepEqual(nextQueueAlarm(false, 1001), { armed: false, write: false });
  assert.deepEqual(nextQueueAlarm(false, 100), { armed: false, write: false });
  assert.deepEqual(nextQueueAlarm(false, 99), { armed: true, write: false });
});

test("oldestAgeMs is the age of the oldest pending post on the fake clock, 0 when drained", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const flag = heldFlag();
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    commitHold: { flag, maxMs: 10_000 },
  });
  try {
    data.post(sqlWrite, insert("aged"));
    await clock.advance(2500);
    assert.equal(data.diagnostics().queue.oldestAgeMs, 2500);
    release(flag);
    await data.query("SELECT 1 AS n");
    assert.equal(data.diagnostics().queue.oldestAgeMs, 0);
  } finally {
    release(flag);
    await data.close();
  }
});

test("close resolves after closeWaitMs though the held commit never lets the worker finish and terminate never returns, and the thread is gone", async (t) => {
  const flag = heldFlag();
  const workers: Worker[] = [];
  let terminateCalls = 0;
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    closeWaitMs: 50,
    commitHold: { flag, maxMs: 10_000 },
    onWorker: (worker) => {
      workers.push(worker);
      const realTerminate = worker.terminate.bind(worker);
      worker.terminate = () => {
        terminateCalls++;
        void realTerminate(); // the thread ends, but the promise close would await never settles (a native call stuck)
        return new Promise<number>(() => undefined);
      };
    },
  });
  data.post(sqlWrite, insert("held"));
  const exited = once(workers[0], "exit");
  const started = monotonicNow();
  await data.close();
  const elapsed = monotonicNow() - started;
  assert.ok(elapsed >= 40, "close waited its bound (timer granularity allows 40 of the 50 ms)");
  assert.ok(elapsed < 1000, "close returns at its wait, not at the hold's 10 s backstop and not at the terminate");
  assert.equal(terminateCalls, 1, "the timed-out close ended the thread");
  release(flag);
  await exited; // the exit is the proof the thread is gone
});

test("an installed fake clock does not cut the close wait short: close waits for the thread's answer", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const flag = heldFlag();
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    // Longer than the hold (10 s real, the bound the advance must stay under): only an answer or the fake clock can end close.
    closeWaitMs: 20_000,
    commitHold: { flag, maxMs: 10_000 },
  });
  const write = data.run(sqlWrite, insert("held")).then(() => "committed", (error: Error) => error.message);
  let closed = false;
  const closing = data.close().then(() => void (closed = true));
  try {
    await clock.advance(20_001, 1_000);
    assert.equal(closed, false, "close still waits: the thread is inside its commit");
  } finally {
    release(flag);
  }
  await closing;
  assert.equal(await write, "committed");
});

test("close commits every post still queued before it", async (t) => {
  const root = tmpRoot(t);
  const data = await SqlBotData.open({ storage: { kind: "persistent", root }, identity, ...quiet });
  for (let i = 0; i < 10; i++) data.post(sqlWrite, insert(`d${i}`));
  await data.close();
  const reopened = SqlBotData.create({ storage: { kind: "persistent", root }, identity, ...quiet });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.read("SELECT COUNT(*) AS n FROM notes"), [{ n: 10 }]);
});

test("nothing is left after close: the close wait is armed only while it waits, and no listener stays on the worker", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const census: ((event: string) => number)[] = [];
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    timers: globalBotDataTimers,
    onWorker: (worker) => census.push(listenersAddedSince(worker)),
  });
  assert.equal(BOT_DATA_CLOSE_WAIT_MS, 2_000);
  assert.equal(clock.pendingGlobalTimers(), 0);
  const closing = data.close();
  assert.equal(clock.pendingGlobalTimers(), 1, "the close wait is armed while close waits");
  await closing;
  assert.equal(clock.pendingGlobalTimers(), 0);
  await clock.advance(BOT_DATA_CLOSE_WAIT_MS + 1);
  assert.equal(stateOf(data), "closed");
  assert.equal(census.length, 1, "the worker was seen");
  for (const event of ["message", "error", "exit"]) assert.equal(census[0](event), 0, `listeners left for ${event}`);
});

test("a worker that lacks a named operation refuses the open, and its thread is stopped", async (t) => {
  let exited: Promise<unknown> | undefined;
  const root = tmpRoot(t);
  await assert.rejects(
    BotDataWorkerClient.open({
      file: path.join(root, "bot-data.sqlite"),
      world: worldUnder(root),
      metadata: new Map(),
      closeWaitMs: BOT_DATA_CLOSE_WAIT_MS,
      replacementWaitMs: 6_000,
      timers: globalBotDataTimers,
      operationNames: ["no-such-op"],
      onWorker: (worker: Worker) => {
        exited = once(worker, "exit");
      },
    }),
    /lacks operation no-such-op/,
  );
  await exited;
});

test("a worker whose connection cannot open refuses the open with its message", async (t) => {
  const root = tmpRoot(t);
  await assert.rejects(
    BotDataWorkerClient.open({
      file: root, // a directory is not a database file
      world: worldUnder(root),
      metadata: new Map(),
      closeWaitMs: BOT_DATA_CLOSE_WAIT_MS,
      replacementWaitMs: 6_000,
      timers: globalBotDataTimers,
      operationNames: [],
    }),
    /bot-data worker did not open/,
  );
});

test("two replies back to back: the first call's continuations run before the second call settles", async (t) => {
  const flag = heldFlag();
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    commitHold: { flag, maxMs: 10_000 },
  });
  t.after(() => data.close());
  const order: string[] = [];
  const first = data.query("SELECT 1 AS n").then(async (rows) => {
    order.push("first");
    await null;
    await null;
    order.push("first continued");
    return rows;
  });
  const second = data.query("SELECT 2 AS n").then((rows) => {
    order.push("second");
    return rows;
  });
  assert.equal(Atomics.load(flag, 1), 0, "no earlier commit reached the hold");
  // The worker answers both reads, then reaches this call's commit and sets word 1 of the flag: this thread, blocked
  // until then, finds both replies queued together (a state, not a delay). The commit waits for the release below.
  // "not-equal": the worker set the word before this thread asked, both replies already queued (2026-12-24).
  const third = data.run(sqlWrite, insert("after both replies"));
  assert.notEqual(Atomics.wait(flag, 1, 0, 10_000), "timed-out", "the worker reached the third call's commit");
  release(flag);
  await Promise.all([first, second, third]);
  assert.deepEqual(order, ["first", "first continued", "second"]);
});

test("a replacement that is ready clears its bound: the store still answers after the bound has passed", async (t) => {
  const workers: Worker[] = [];
  // Real timers, recorded: a bound left armed after `ready` would stop a healthy store when it fires.
  const armed = new Set<unknown>();
  const replacementTimers = {
    setTimeout: (callback: () => void, ms: number) => {
      const handle = setTimeout(callback, ms);
      armed.add(handle);
      return handle;
    },
    clearTimeout: (handle: unknown) => {
      armed.delete(handle);
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    replacementWaitMs: 200,
    replacementTimers,
    onWorker: (worker) => workers.push(worker),
  });
  t.after(() => data.close());
  const restarted = nextEvent(data, "restarted");
  workers[0].terminate();
  await restarted;
  assert.equal(armed.size, 0, "ready clears the replacement's bound");
  assert.deepEqual(await data.query("SELECT 1 AS n"), [{ n: 1 }]);
  assert.equal(stateOf(data), "running");
});

test("a second close waits for the first: it resolves only once the worker store is closed", async (t) => {
  const flag = heldFlag();
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    closeWaitMs: 50,
    commitHold: { flag, maxMs: 10_000 },
  });
  data.post(sqlWrite, insert("held"));
  const first = data.close();
  await data.close();
  assert.equal(stateOf(data), "closed", "the second close did not return while the worker was still closing");
  await first;
  release(flag);
});

test("a call whose message cannot be posted rejects, leaves nothing pending, and is not replayed on a replacement", async (t) => {
  const workers: Worker[] = [];
  const err = captureStderr(t);
  const root = tmpRoot(t);
  const client = await BotDataWorkerClient.open({
    file: path.join(root, "bot-data.sqlite"),
    world: worldUnder(root),
    metadata: new Map(),
    closeWaitMs: BOT_DATA_CLOSE_WAIT_MS,
    replacementWaitMs: 6_000,
    timers: globalBotDataTimers,
    operationNames: [],
    onWorker: (worker: Worker) => workers.push(worker),
  });
  t.after(() => client.close());
  // A function is not structured-clone data: the post throws on this thread, before the worker sees anything.
  await assert.rejects(client.call(replayMarker.name, () => 1), /clone/i);
  assert.equal(client.diagnostics().queue.pending, 0, "the failed call is not left pending");

  const restarted = once(client, "restarted");
  workers[0].terminate();
  await restarted;
  assert.equal(workers.length, 2);
  assert.equal(client.diagnostics().state, "running", "the replay did not carry the unclonable args");
  assert.equal(err.filter((line) => line.includes("store stopped")).length, 0);
});

test("a worker that dies while close waits for it settles close at once: the close wait never runs", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install(); // the close wait is on this clock and never advances: only the exit can settle close
  const flag = heldFlag();
  const workers: Worker[] = [];
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    commitHold: { flag, maxMs: 10_000 },
    timers: globalBotDataTimers,
    onWorker: (worker) => workers.push(worker),
  });
  const held = data.run(sqlWrite, insert("held")).catch((error: unknown) => error);
  const closing = data.close();
  assert.equal(clock.pendingGlobalTimers(), 1, "the close wait is armed");
  workers[0].terminate();
  await closing;
  assert.equal(clock.pendingGlobalTimers(), 0, "the close wait is cleared when the exit settles close");
  assert.ok((await held) instanceof BotDataWorkerLost, "the call in flight is rejected");
  assert.equal(stateOf(data), "closed");
  release(flag);
});

test("automatic checkpoints restored after the checkpoint worker fell back are restored again on the replacement", async (t) => {
  const workers: Worker[] = [];
  let fellBack: (cause: string) => void = () => undefined;
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    startWalCheckpointer: (_file, hooks) => {
      fellBack = hooks.fellBack;
      return { [Symbol.dispose]() {} };
    },
    onWorker: (worker) => workers.push(worker),
  });
  t.after(() => data.close());
  const autocheckpoint = async () => (await data.query("PRAGMA wal_autocheckpoint"))[0]?.wal_autocheckpoint;
  assert.equal(await autocheckpoint(), 0, "a store with a checkpointer worker leaves checkpoints to it");
  fellBack("test");
  assert.equal(await autocheckpoint(), 1000, "the first worker restored its checkpoints");

  const restarted = nextEvent(data, "restarted");
  workers[0].terminate();
  await restarted;
  assert.equal(await autocheckpoint(), 1000, "the replacement restored them too: no checkpointer is left to run them");
});

test("calls made while the replacement opens reach it in call order after the replayed calls, and a replay it refuses is one stderr line", async (t) => {
  const workers: Worker[] = [];
  const err = captureStderr(t);
  const sent: string[] = [];
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    onWorker: (worker) => {
      const index = workers.push(worker) - 1;
      const post = worker.postMessage.bind(worker) as (message: unknown) => void;
      (worker as unknown as { postMessage: (message: unknown) => void }).postMessage = (message: unknown) => {
        const op = (message as { op?: string }).op;
        if (index === 1 && op !== undefined) sent.push(op);
        post(message);
      };
    },
  });
  t.after(() => data.close());
  await data.run(replayMarker, undefined).catch(() => undefined);
  const holder = new DatabaseSync(fileOf(data));
  holder.exec("BEGIN IMMEDIATE"); // the replacement's open waits on this lock, so the calls below are made while it opens
  const restarted = nextEvent(data, "restarted");
  const exited = once(workers[0], "exit");
  workers[0].terminate();
  await exited;
  assert.equal(stateOf(data), "restarting");
  data.post(sqlWrite, insert("first"));
  const second = data.run(sqlWrite, insert("second"));
  const read = data.query("SELECT note FROM notes ORDER BY rowid");
  holder.exec("ROLLBACK");
  holder.close();
  await restarted;
  await second;
  assert.deepEqual((await read).map((row) => row.note), ["first", "second"]);
  assert.deepEqual(sent, [replayMarker.name, sqlWrite.name, sqlWrite.name, "sql-read"]);
  // The worker thread lacks the marker (see replayMarker): its replay is answered with an error, and the store goes on.
  assert.equal(stateOf(data), "running");
  assert.equal(err.filter((line) => line.includes("replay of worker-test-replay-marker failed")).length, 1);
  assert.equal(err.filter((line) => line.includes("store stopped")).length, 0);
});

test("a replacement that is not ready in time stops the store at once, even if terminating it never returns", async (t) => {
  const workers: Worker[] = [];
  const err = captureStderr(t);
  let terminateCalls = 0;
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: tmpRoot(t) },
    identity,
    ...quiet,
    replacementWaitMs: 200,
    onWorker: (worker) => {
      workers.push(worker);
      if (workers.length === 2) {
        worker.terminate = () => {
          terminateCalls++;
          return new Promise<number>(() => undefined); // a terminate that never returns
        };
      }
    },
  });
  t.after(() => data.close());
  // The replacement's open waits on this lock (busy_timeout 5000): it cannot be ready within 200 ms.
  const holder = new DatabaseSync(fileOf(data));
  holder.exec("BEGIN IMMEDIATE");
  try {
    const stopped = nextEvent(data, "stopped");
    const started = monotonicNow();
    workers[0].terminate();
    await stopped;
    assert.ok(monotonicNow() - started < 1000, "stopped without waiting out the busy timeout or the terminate");
    assert.equal(terminateCalls, 1, "the stop ended the replacement");
    assert.ok(err.some((line) => line.includes("bot-data store stopped: not ready in time")), "the stop says why");
    assert.equal(stateOf(data), "stopped");
    await assert.rejects(data.query("SELECT 1 AS n"), (error: unknown) => error instanceof BotDataWorkerLost);
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
    await Worker.prototype.terminate.call(workers[1]); // the real terminate, so no thread outlives the test
  }
});
