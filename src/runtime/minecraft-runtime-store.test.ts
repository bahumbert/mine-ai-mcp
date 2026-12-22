// What a runtime does when its bot-data store stops for good: it tells its host, apart from a lost connection.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { SqlBotData, type SqlBotDataOpenOptions } from "../bot-data/sql-bot-data.js";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { persistentBotData, tmpfsDirectory } from "../test-support/bot-data.js";
import { captureStderr } from "../test-support/stderr.js";
import { createMinecraftRuntime, type MinecraftRuntime } from "./minecraft-runtime.js";

/** A runtime on a persistent (worker) store, with the store, its workers and what the runtime told its host. */
async function runtimeOnAWorker(t: TestContext, extra: Partial<SqlBotDataOpenOptions> = {}) {
  const workers: Worker[] = [];
  let store!: SqlBotData;
  const open = SqlBotData.open;
  t.mock.method(SqlBotData, "open", async (options: SqlBotDataOpenOptions) =>
    (store = await open.call(SqlBotData, { ...options, ...extra, onWorker: (worker: Worker) => workers.push(worker) })));
  // Registered before the temp root's own hook: the runtime has closed its store before the folder goes.
  let runtime: MinecraftRuntime | undefined;
  t.after(() => runtime?.close());
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
  const { bot } = createFakeBot({ groundY: 63 });
  bot.setMaxListeners(60);
  const stopped: string[] = [];
  const disconnects: string[] = [];
  runtime = await createMinecraftRuntime(bot, {
    botData: { storage: { kind: "persistent", root: storage.root }, identity: { worldId: "w", scope: { kind: "bot", botId: "b" } } },
    onDisconnect: (reason) => disconnects.push(reason),
    onStoreStopped: (cause) => stopped.push(cause),
  });
  return { runtime, store, workers, stopped, disconnects };
}

/** Resolves at the store's next `restarted` or `stopped`. */
function next(store: SqlBotData, event: "restarted" | "stopped"): Promise<void> {
  return new Promise((resolve) => store.on(event, () => resolve()));
}

test("a second store-thread death tells the host once, with its cause, and not as a lost connection", async (t) => {
  captureStderr(t);
  const { runtime, store, workers, stopped, disconnects } = await runtimeOnAWorker(t);
  for (const event of ["restarted", "stopped"] as const) {
    const seen = next(store, event);
    await workers.at(-1)!.terminate();
    await seen;
  }
  assert.deepEqual(stopped, ["second death: exit code 1"]);
  assert.deepEqual(disconnects, []);
  await assert.rejects(
    runtime.recordActionRequest({ actionName: "view_status", rationale: "r", requestedAt: new Date().toISOString(), request: {} }),
    /bot-data store stopped: second death/,
  );
});

test("a replacement store thread not ready in time tells the host once", async (t) => {
  captureStderr(t);
  const { store, workers, stopped } = await runtimeOnAWorker(t, { replacementWaitMs: 100 });
  if (store.location.kind !== "persistent") throw new Error("a worker store is persistent");
  const holder = new DatabaseSync(store.location.file);
  holder.exec("BEGIN IMMEDIATE"); // the replacement's open waits on this lock: it cannot be ready in 100 ms
  t.after(async () => {
    holder.exec("ROLLBACK");
    holder.close();
    await Worker.prototype.terminate.call(workers[1]!);
  });
  const seen = next(store, "stopped");
  await workers[0]!.terminate();
  await seen;
  assert.deepEqual(stopped, ["not ready in time"]);
});

test("a runtime closed with a healthy store tells its host nothing", async (t) => {
  const { runtime, stopped } = await runtimeOnAWorker(t);
  await runtime.close();
  assert.deepEqual(stopped, []);
});
