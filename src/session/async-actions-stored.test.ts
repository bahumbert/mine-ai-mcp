// AsyncActions over a real store: an open row read back is interrupted, a stop keeps a finished action's terminal, and a failed terminal write still answers.
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { defineAction, actionResultSchema, type Action } from "../actions/action.js";
import { SqlBotData } from "../bot-data/sql-bot-data.js";
import { realBotDataTimers } from "../bot-data/bot-data-timers.js";
import { commitGate, persistentBotData, temporaryBotData, tmpfsDirectory } from "../test-support/bot-data.js";
import { captureStderr } from "../test-support/stderr.js";
import { createFakeClock } from "../test-support/fake-bot/index.js";
import { ActionRunner } from "./action-runner.js";
import { AsyncActions, ExecutionStore, openExecutionRecords, type ExecutionRecord } from "./async-actions.js";

/** A one-count action; `wait` holds its body until it settles, so a test can end it at a chosen point. */
function countingAction(wait?: Promise<void>): { action: Action; runs: () => number } {
  let runs = 0;
  const action = defineAction({
    name: "work", description: "Count the runs", inputSchema: z.object({ count: z.number().default(1) }),
    resultSchema: actionResultSchema({ count: z.number() }), formatResult: (result) => `Count: ${result.count}`,
    execution: { kind: "task" }, parse: (input) => z.object({ count: z.number().default(1) }).parse(input),
    execute: async ({ count }) => {
      runs += 1;
      if (wait) await wait;
      return { status: "succeeded", count };
    },
  });
  return { action, runs: () => runs };
}

function runnerFor(): ActionRunner {
  return new ActionRunner({ position: () => ({ dimension: "overworld", x: 0, y: 64, z: 0 }) });
}

/** A row the store holds for an admission whose answer was lost: no terminal, so the previous runtime never settled it. */
function openRow(actionId: string, submissionId: string): ExecutionRecord {
  return {
    actionId, submissionId, action: "work", arguments: { count: 1 }, admittedAt: "2026-12-22T00:00:00.000Z",
    requestId: 1, rationale: null, resultRetrieved: false, checkpoint: null, terminal: null,
  };
}

/** Parsed rows of one bot, straight from the table, in insertion order. */
function storedRecords(data: SqlBotData, botId: string): Array<Record<string, unknown>> {
  return data.read("SELECT record_json FROM action_executions WHERE bot_id = ? ORDER BY rowid", botId)
    .map((row) => JSON.parse(String(row.record_json)) as Record<string, unknown>);
}

const INTERRUPTED_BY_STORE = "[RUNTIME_INTERRUPTED] The store lost this action's answer while it was admitted; it does not run. World effects are unknown; execution was not replayed.";

test("a lost admission answer leaves an open row: the retry is accepted, its wait settles it at once, and the action never runs (proof A by submission id)", async (t) => {
  const data = temporaryBotData({ botId: "B", closeAfter: t });
  const store = new ExecutionStore(data, "B");
  const work = countingAction();
  const runner = runnerFor();
  let lose = true;
  const service = new AsyncActions(runner, runner.run, {
    findByAction: (id) => store.findByAction(id), findBySubmission: (id) => store.findBySubmission(id),
    write: async (records) => {
      await store.write(records);
      if (lose) { lose = false; throw new Error("bot-data worker lost"); }
    },
  });
  const first = await service.submit(work.action, {}, { submission_id: "submission-1" }, 1);
  assert.equal(first.state, "refused");
  const retries = await Promise.all([
    service.submit(work.action, {}, { submission_id: "submission-1" }, 2),
    service.submit(work.action, {}, { submission_id: "submission-1" }, 3),
  ]);
  const retry = retries[0];
  if (retry.state !== "accepted") return assert.fail("the retry is accepted");
  for (const answer of retries) {
    assert.equal(answer.state, "accepted");
    if (answer.state === "accepted") assert.equal(answer.actionId, retry.actionId, "two retries at once answer one execution");
  }
  const settled = await service.wait(retry.actionId, 0);
  assert.equal(settled.state, "settled");
  if (settled.state === "settled") {
    assert.equal(settled.output.result.status, "failed");
    assert.equal("error" in settled.output.result ? settled.output.result.error : "", INTERRUPTED_BY_STORE);
  }
  assert.equal(work.runs(), 1, "only the withdrawn first admission ran; the interrupted retry does not run");
  assert.equal(storedRecords(data, "B")[0]?.resultRetrieved, true, "the interrupted terminal is written and retrieved");
  const next = await service.submit(work.action, {}, { submission_id: "submission-2" }, 3);
  assert.equal(next.state, "accepted");
  if (next.state !== "accepted") return;
  assert.equal((await service.wait(next.actionId, 1000)).state, "settled", "the next action finishes");
  assert.equal(work.runs(), 2);
  assert.equal(storedRecords(data, "B").length, 2, "the lost admission's row and the next submission's row: the two retries add none");
});

test("a stored admission with no terminal is interrupted through its action id: wait settles it, cancel answers settled (proof A by action id)", async (t) => {
  const data = temporaryBotData({ botId: "B", closeAfter: t });
  const store = new ExecutionStore(data, "B");
  await store.write([openRow("action-1", "submission-1")]);
  const work = countingAction();
  const runner = runnerFor();
  const waited = await new AsyncActions(runner, runner.run, store).wait("action-1", 0);
  assert.equal(waited.state, "settled");
  if (waited.state === "settled") assert.equal("error" in waited.output.result ? waited.output.result.error : "", INTERRUPTED_BY_STORE);
  await store.write([openRow("action-2", "submission-2")]);
  const cancelled = await new AsyncActions(runner, runner.run, store).cancel("action-2", "stop");
  assert.deepEqual(cancelled, { state: "settled", actionId: "action-2" });
  assert.match(JSON.stringify(storedRecords(data, "B")[1]?.terminal), /RUNTIME_INTERRUPTED/, "the terminal is written without a wait");
  assert.equal(work.runs(), 0);
});

test("a stored row with a terminal is read back unchanged", async (t) => {
  const data = temporaryBotData({ botId: "B", closeAfter: t });
  const store = new ExecutionStore(data, "B");
  const output = { action: "work", durationMs: 4, result: { kind: "succeeded", status: "succeeded", count: 1 } };
  await store.write([{ ...openRow("action-1", "submission-1"), terminal: { output } } as unknown as ExecutionRecord]);
  const runner = runnerFor();
  const service = new AsyncActions(runner, runner.run, store);
  const answer = await service.wait("action-1", 0);
  assert.equal(answer.state, "settled");
  if (answer.state === "settled") assert.deepEqual(answer.output, output);
});

for (const inFlight of [false, true]) test(`a stop keeps the finished action's terminal, checkpoint write in flight: ${inFlight} (proof B)`, async (t) => {
  captureStderr(t);
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
  const gate = commitGate();
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: storage.root }, identity: { worldId: "w", scope: { kind: "shared" } },
    commitHold: gate.commitHold, timers: realBotDataTimers,
  });
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const work = countingAction(done);
  const runner = runnerFor();
  const service = new AsyncActions(runner, runner.run, new ExecutionStore(data, "B"));
  const accepted = await service.submit(work.action, {}, { submission_id: "s" }, 1);
  assert.equal(accepted.state, "accepted");
  if (accepted.state !== "accepted") return;
  gate.arm();
  if (inFlight) {
    await clock.advance(5000); // the checkpoint interval: its write is held in the store's thread
    assert.equal(data.diagnostics().queue.pending, 1, "the checkpoint write is in flight");
  }
  finish();
  await service.settled(); // AttachedMinecraftRuntime.#stopEverything: settled(), then the stack closes the store
  const closing = data.close();
  gate.release();
  await closing;
  assert.equal(clock.pendingGlobalTimers(), 0, "the close leaves no deadline or checkpoint timer");
  const reopened = storage.open("w");
  const record = JSON.parse(String(reopened.read("SELECT record_json FROM action_executions WHERE bot_id = ?", "B")[0]!.record_json));
  assert.equal(record.terminal?.output.result.status, "succeeded");
  const reopenedRunner = runnerFor();
  const restarted = new AsyncActions(reopenedRunner, reopenedRunner.run, new ExecutionStore(reopened, "B"), await openExecutionRecords(reopened, "B"));
  const kept = await restarted.wait(accepted.actionId, 0);
  assert.equal(kept.state, "settled");
  if (kept.state === "settled") assert.equal(kept.output.result.status, "succeeded");
  const next = await restarted.submit(work.action, {}, { submission_id: "s2" }, 2);
  assert.equal(next.state, "accepted");
  if (next.state === "accepted") assert.equal((await restarted.wait(next.actionId, 1000)).state, "settled");
});

test("a terminal write that fails still answers the wait, with the result and storage_failed", async (t) => {
  const data = temporaryBotData({ botId: "B", closeAfter: t });
  const store = new ExecutionStore(data, "B");
  const work = countingAction();
  const runner = runnerFor();
  const service = new AsyncActions(runner, runner.run, {
    findByAction: (id) => store.findByAction(id), findBySubmission: (id) => store.findBySubmission(id),
    write: async (records) => {
      if (records.some((record) => record.terminal)) throw new Error("Disk unavailable");
      await store.write(records);
    },
  });
  const accepted = await service.submit(work.action, {}, { submission_id: "s" }, 1);
  assert.equal(accepted.state, "accepted");
  if (accepted.state !== "accepted") return;
  const answer = await service.wait(accepted.actionId, 1000);
  assert.equal(answer.state, "storage_failed");
  if (answer.state === "storage_failed") assert.equal(answer.output.result.status, "succeeded");
});
