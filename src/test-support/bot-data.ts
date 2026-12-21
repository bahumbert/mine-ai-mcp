/** Bot-data stores for tests: in memory by default, or persistent under a temp root that outlives a reopen. */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { Worker } from "node:worker_threads";
import type { BotDataScope } from "../bot-data/bot-data-identity.js";
import type { BotDataOperation } from "../bot-data/bot-data-operations.js";
import type { LastDeath } from "../bot-data/last-death.js";
import { SqlBotData } from "../bot-data/sql-bot-data.js";
import { captureStderr } from "./stderr.js";

export interface TemporaryBotDataOptions {
  readonly botId?: string;
  /** Close the store when this test finishes, for stores created inline in an expression. */
  readonly closeAfter?: { after(fn: () => void): void };
}

export function temporaryBotData({ botId, closeAfter }: TemporaryBotDataOptions = {}): SqlBotData {
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "test-world", scope: botId ? { kind: "bot", botId } : { kind: "shared" } },
  });
  closeAfter?.after(() => data.close());
  return data;
}

/**
 * Writes the legacy last-death row a test starts from (`bot_last_death`). Production never writes this row any more:
 * the death events are the record; only a test that needs the row seeds it.
 */
export function seedLastDeath(data: SqlBotData, death: LastDeath): void {
  data.transaction(
    (database) => database
      .prepare(`INSERT OR REPLACE INTO bot_last_death (bot_id, dimension, x, y, z, observed_at, cause)
     VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(death.botId, death.dimension, death.position.x, death.position.y, death.position.z, death.observedAt, death.cause),
    { name: "seed-last-death" },
  );
}

/**
 * A temp root for persistent stores, removed when the test ends. Every store
 * opened here, and anything registered with `alsoClose`, is closed first:
 * Windows refuses to remove a directory while a database still holds a file.
 * `directory` picks the parent folder (a test whose subject is not durability passes tmpfs: test-writing T3).
 */
export function persistentBotData(t: { after(fn: () => void): void }, { directory = tmpdir() }: { directory?: string } = {}) {
  const root = mkdtempSync(path.join(directory, "mine-ai-bot-data-"));
  const closers: (() => void)[] = [];
  t.after(() => {
    for (const close of closers) close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    alsoClose(close: () => void) {
      closers.push(close);
    },
    open(worldId: string, scope: BotDataScope = { kind: "shared" }): SqlBotData {
      const data = SqlBotData.create({ storage: { kind: "persistent", root }, identity: { worldId, scope } });
      closers.push(() => data.close());
      return data;
    },
  };
}

/**
 * A store on its own worker thread, for a test of what a replacement worker runs again. `replaceWorker` kills the
 * running worker and settles once the store has started its replacement. The files are on tmpfs when there is one
 * (test-writing T3): the subject is the replay, not durability. Stderr is captured: the store writes the worker's loss.
 */
export async function openReplayableBotData(t: TestContext, worldId: string) {
  captureStderr(t);
  let opened: SqlBotData | undefined;
  // Registered before the temp root's own hook: the store has closed, and written its lifecycle line, before the folder goes.
  t.after(() => opened?.close());
  const storage = persistentBotData(t, { directory: existsSync("/dev/shm") ? "/dev/shm" : tmpdir() });
  const workers: Worker[] = [];
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: storage.root },
    identity: { worldId, scope: { kind: "shared" } },
    onWorker: (worker) => workers.push(worker),
  });
  opened = data;
  return {
    data,
    async replaceWorker(): Promise<void> {
      const restarted = new Promise<void>((resolve) => data.on("restarted", resolve));
      await workers[workers.length - 1].terminate();
      await restarted;
    },
  };
}

/**
 * Holds the store's runs of one operation until `release`, so a test can see what waits on its commit. `committed`
 * settles after a held run has committed (or failed). `options.fail` makes the held run throw instead of writing.
 * It replaces the instance's `run`, which `post` calls too, so a posted write is held as an awaited one is. It sees
 * only the runs of this instance: another store opened on the same file is not held.
 */
export function holdBotDataRuns<A, R>(
  data: SqlBotData,
  operation: BotDataOperation<A, R>,
  options: { readonly fail?: Error } = {},
) {
  const run = data.run.bind(data);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let committedNow!: () => void;
  const committed = new Promise<void>((resolve) => (committedNow = resolve));
  const hold = { calls: 0, release, committed };
  data.run = (async (held: BotDataOperation<unknown, unknown>, args: unknown) => {
    if (held.name !== operation.name) return run(held, args);
    hold.calls += 1;
    await gate;
    try {
      if (options.fail) throw options.fail;
      return await run(held, args);
    } finally {
      committedNow();
    }
  }) as SqlBotData["run"];
  return hold;
}
