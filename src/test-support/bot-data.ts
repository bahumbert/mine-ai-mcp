/** Bot-data stores for tests: in memory by default, or persistent under a temp root that outlives a reopen. */
import assert from "node:assert/strict";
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
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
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

/** `Atomics.waitAsync` (ES2024) is not in the project's lib; this is its standard signature, used as is. */
const waitAsyncOf = (Atomics as unknown as {
  waitAsync(array: Int32Array, index: number, value: number, timeout: number): { value: Promise<string> | string };
}).waitAsync;

/**
 * A hold on a store worker's commits, for a test of a thread that a commit holds, or that dies with a call in flight.
 * Pass `commitHold` to the store's options. `arm` makes the next commit wait, `held` settles once the store's thread
 * waits, `release` lets commits run, and `killHeld` ends the worker that holds one and lets its replacement commit.
 */
export function commitGate() {
  // Word 0: a commit waits while it is 1; word 1: the store's thread sets it as it starts to wait.
  const flag = new Int32Array(new SharedArrayBuffer(8));
  const held = async (): Promise<void> => {
    // "not-equal": the thread set word 1 before this asked; `arm` cleared it, so the mark is the held commit's.
    assert.notEqual(await waitAsyncOf(flag, 1, 0, 10_000).value, "timed-out", "a commit is held");
  };
  const release = (): void => {
    Atomics.store(flag, 0, 0);
    Atomics.notify(flag, 0);
  };
  return {
    commitHold: { flag, maxMs: 10_000 },
    arm(): void {
      // Earlier commits set word 1 too: cleared before the hold, so `held` sees the held commit's mark.
      Atomics.store(flag, 1, 0);
      Atomics.store(flag, 0, 1);
    },
    held,
    release,
    holding: (): boolean => Atomics.load(flag, 0) === 1,
    async killHeld(worker: Worker): Promise<void> {
      await held();
      await worker.terminate();
      release();
    },
  };
}

/** A worker store's state (`running`, `stopped`...); the inline executor has none. */
export function storeState(data: SqlBotData): string | undefined {
  const diagnostics = data.diagnostics();
  return diagnostics.executor === "worker" ? diagnostics.state : undefined;
}

/** The parent folder for a persistent store whose subject is not durability (test-writing T3). */
export const tmpfsDirectory = (): string => (existsSync("/dev/shm") ? "/dev/shm" : tmpdir());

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
