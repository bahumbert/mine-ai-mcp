import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { setTimeout as realDelay } from "node:timers/promises";
import { z } from "zod";
import { defineAction, actionResultSchema } from "../actions/action.js";
import { loadOpenExecutionsOp } from "../bot-data/operations/executions.js";
import { temporaryBotData } from "../test-support/bot-data.js";
import { createFakeClock } from "../test-support/fake-bot/index.js";
import { ActionRunner } from "./action-runner.js";
import { AsyncActions, ExecutionStore, openExecutionRecords } from "./async-actions.js";
import { RequestProgress, progressChange } from "./progress.js";

function fixture() {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  let attempts = 0;
  const runner = new ActionRunner({ position: () => ({ dimension: "overworld", x: 0, y: 64, z: 0 }) });
  const action = defineAction({
    name: "work", description: "Retain observed work", inputSchema: z.object({ count: z.number().default(1) }),
    resultSchema: actionResultSchema({ count: z.number() }), formatResult: (result) => `Count: ${result.count}`,
    execution: { kind: "task" }, parse: (input) => z.object({ count: z.number().default(1) }).parse(input),
    execute: async ({ count }, context) => {
      attempts++;
      context.observeProgress?.(() => ({ baseline: 0, checkpoint: { gained: attempts }, completion: { kind: "current", observed: false, owes: "Finish work" } }));
      await Promise.race([gate, new Promise<void>((resolve) => context.signal?.addEventListener("abort", () => resolve(), { once: true }))]);
      context.signal?.throwIfAborted();
      return { status: "succeeded", count };
    },
  });
  const service = new AsyncActions(runner, runner.run);
  return { runner, service, action, finish, attempts: () => attempts };
}

/** Parsed rows of one bot, straight from the table, in insertion order. */
function storedRecords(data: ReturnType<typeof temporaryBotData>, botId: string): Array<Record<string, unknown>> {
  return data.read("SELECT record_json FROM action_executions WHERE bot_id = ? ORDER BY rowid", botId)
    .map((row) => JSON.parse(String(row.record_json)) as Record<string, unknown>);
}

/** Two submits that both read the store before either claims the id: the first to claim wins, the other waits for it. */
function racingLookups() {
  let asked = 0;
  let bothAsked!: () => void;
  const askedBoth = new Promise<void>((resolve) => { bothAsked = resolve; });
  return { findBySubmission: async () => { if (++asked === 2) bothAsked(); await askedBoth; return undefined; } };
}

test("submission deduplicates, timed waits preserve execution, and final retrieval gates the successor", async () => {
  const f = fixture();
  const accepted = await f.service.submit(f.action, {}, { submission_id: "first" }, 1);
  assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
  const poll = await f.service.wait(accepted.actionId, 0);
  assert.equal(poll.state, "pending");
  assert.equal((await f.service.submit(f.action, {}, { submission_id: "first" }, 2)).state, "accepted");
  assert.equal((await f.service.submit(f.action, { count: 2 }, { submission_id: "first" }, 3)).state, "refused");
  assert.equal((await f.service.submit(f.action, {}, { submission_id: "second" }, 4)).state, "refused");
  const abort = new AbortController();
  const waiting = f.service.wait(accepted.actionId, 10000, abort.signal);
  abort.abort(new Error("Stop only this wait"));
  await assert.rejects(waiting, /Stop only this wait/);
  assert.equal(f.runner.status().busy, true);
  f.finish();
  await f.service.settled();
  const refused = await f.service.submit(f.action, {}, { submission_id: "second" }, 5);
  assert.equal(refused.state, "refused");
  if (refused.state === "refused") assert.equal(refused.code, "RESULT_NOT_RETRIEVED");
  assert.equal(f.service.status().awaitingResult?.actionId, accepted.actionId);
  await f.service.cancel(accepted.actionId, "Already finished");
  assert.equal(f.service.status().awaitingResult?.actionId, accepted.actionId);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(f.service.wait(accepted.actionId, 0, aborted.signal));
  assert.equal(f.service.status().awaitingResult?.actionId, accepted.actionId);
  const final = await f.service.wait(accepted.actionId, 1000);
  assert.equal(final.state, "settled"); if (final.state !== "settled") return;
  assert.equal(final.output.result.status, "succeeded");
  assert.equal(f.attempts(), 1);
  assert.deepEqual(await f.service.wait(accepted.actionId, 0), final);
  assert.equal(f.service.status().awaitingResult, null);
  const next = await f.service.submit(f.action, {}, { submission_id: "second" }, 6);
  assert.equal(next.state, "accepted");
  if (next.state === "accepted") await f.service.wait(next.actionId, 1000);
  assert.deepEqual(await f.service.wait(accepted.actionId, 0), final);
});

test("targeted cancellation leaves a reflex alive, waits for release, and never cancels a newer ID", async () => {
  const f = fixture();
  const accepted = await f.service.submit(f.action, {}, { submission_id: "first" }, 1);
  assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
  await realDelay(0);
  let release!: () => void;
  let reflexSignal: AbortSignal | null = null;
  const claim = f.runner.claim("hostile", "defend", async (signal) => {
    reflexSignal = signal;
    await new Promise<void>((resolve) => { release = resolve; });
    return { value: null, continuation: { kind: "resume" } };
  });
  await realDelay(0);
  await f.service.cancel(accepted.actionId, "Choose a different objective");
  assert.equal((reflexSignal as AbortSignal | null)?.aborted, false);
  assert.equal((await f.service.wait(accepted.actionId, 0)).state, "pending");
  release();
  if (claim.kind === "claimed") await claim.outcome;
  const result = await f.service.wait(accepted.actionId, 1000);
  assert.equal(result.state, "settled");
  assert.equal(f.attempts(), 1);
  assert.equal((await f.service.cancel("unknown", "old ID")).state, "refused");
  if (result.state === "settled") {
    assert.equal("error" in result.output.result ? result.output.result.error : "", "Choose a different objective");
    const successor = await f.service.submit(f.action, {}, { submission_id: "successor" }, 2);
    assert.equal(successor.state, "accepted");
    await f.service.cancel(accepted.actionId, "Stale cancellation");
    assert.equal(f.runner.status().busy, true);
    f.finish();
    if (successor.state === "accepted") assert.equal((await f.service.wait(successor.actionId, 1000)).state, "settled");
  }
});

test("storage failure retains the result gate without repeating physical work", async (t) => {
  const data = temporaryBotData({ botId: "AsyncBot", closeAfter: t });
  const store = new ExecutionStore(data, "AsyncBot");
  const f = fixture();
  let fail = true;
  let failRetrieval = false;
  const service = new AsyncActions(f.runner, f.runner.run, {
    findByAction: (id) => store.findByAction(id), findBySubmission: (id) => store.findBySubmission(id),
    write: async (records) => {
      if (fail || (failRetrieval && records.some((record) => record.resultRetrieved))) throw new Error("Disk unavailable");
      await store.write(records);
    },
  });
  assert.equal((await service.submit(f.action, {}, { submission_id: "durable" }, 1)).state, "refused");
  // The write is a promise now: its failure comes after the action started in the same stretch (plan B3b item 3), and cancels it.
  assert.equal(f.attempts(), 1);
  fail = false;
  const first = await service.submit(f.action, {}, { submission_id: "durable" }, 1, "Original intent");
  assert.equal(first.state, "accepted"); if (first.state !== "accepted") return;
  fail = true;
  f.finish();
  const unpersisted = await service.wait(first.actionId, 1000);
  assert.equal(unpersisted.state, "storage_failed");
  assert.equal(service.status().awaitingResult?.actionId, first.actionId);
  assert.equal((await service.submit(f.action, {}, { submission_id: "next" }, 2)).state, "refused");
  // Attempt 2 is the accepted retry of "durable"; the refused "next" starts nothing.
  assert.equal(f.attempts(), 2);
  fail = false;
  failRetrieval = true;
  assert.equal((await service.wait(first.actionId, 0)).state, "storage_failed");
  assert.equal(storedRecords(data, "AsyncBot")[0]?.resultRetrieved, false);
  assert.equal(service.status().awaitingResult?.actionId, first.actionId);
  assert.equal((await service.submit(f.action, {}, { submission_id: "next" }, 2)).state, "refused");
  failRetrieval = false;
  const final = await service.wait(first.actionId, 0);
  assert.equal(final.state, "settled"); if (final.state !== "settled") return;
  assert.equal((await service.submit(f.action, { count: "invalid" }, { submission_id: "next" }, 2)).state, "refused");
  assert.equal(storedRecords(data, "AsyncBot")[0]?.resultRetrieved, true);
  let release!: () => void;
  const reflex = f.runner.claim("idle-protection", "Protect the idle bot", async () => {
    await new Promise<void>((resolve) => { release = resolve; });
    return { value: null, continuation: { kind: "resume" as const } };
  });
  await realDelay(0);
  assert.equal((await service.submit(f.action, {}, { submission_id: "next" }, 2)).state, "refused");
  assert.equal(storedRecords(data, "AsyncBot")[0]?.resultRetrieved, true);
  release();
  if (reflex.kind === "claimed") await reflex.outcome;
  fail = true;
  assert.equal((await service.submit(f.action, {}, { submission_id: "next" }, 3)).state, "refused");
  assert.equal(storedRecords(data, "AsyncBot")[0]?.resultRetrieved, true);
  fail = false;
  const next = await service.submit(f.action, {}, { submission_id: "next" }, 4);
  assert.equal(next.state, "accepted");
  if (next.state === "accepted") await service.wait(next.actionId, 1000);
  assert.equal(storedRecords(data, "AsyncBot")[0]?.rationale, "Original intent");
  assert.deepEqual(await service.wait(first.actionId, 0), final);
});

test("retained storage recovers unread results and interrupts unfinished work without replay", async (t) => {
  const data = temporaryBotData({ botId: "AsyncBot", closeAfter: t });
  const f = fixture();
  const store = new ExecutionStore(data, "AsyncBot");
  const service = new AsyncActions(f.runner, f.runner.run, store);
  const accepted = await service.submit(f.action, {}, { submission_id: "durable" }, 1);
  assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
  const recovered = new AsyncActions(new ActionRunner(), f.runner.run, store, await openExecutionRecords(data, "AsyncBot"));
  assert.equal(recovered.status().awaitingResult?.actionId, accepted.actionId);
  const result = await recovered.wait(accepted.actionId, 0);
  assert.equal(result.state, "settled");
  if (result.state === "settled") {
    assert.equal(result.output.result.status, "failed");
    assert.match("error" in result.output.result ? result.output.result.error : "", /RUNTIME_INTERRUPTED/);
    assert.equal(recovered.status().awaitingResult, null);
  }
  f.finish();
  await service.wait(accepted.actionId, 1000);
  const latest = new AsyncActions(new ActionRunner(), f.runner.run, store, await openExecutionRecords(data, "AsyncBot"));
  assert.equal(latest.status().awaitingResult, null);
  assert.equal((await latest.submit(f.action, {}, { submission_id: "durable" }, 2)).state, "accepted");
  assert.equal(f.attempts(), 1);
});

test("distance counts real segments across routes, excludes jumps, and freezes its final snapshot", () => {
  const p = new RequestProgress({ dimension: "overworld", x: 0, y: 64, z: 0 });
  p.sample({ dimension: "overworld", x: 3, y: 64, z: 4 }, false);
  p.transition("suspended");
  p.sample({ dimension: "overworld", x: 0, y: 64, z: 0 }, true);
  assert.equal(p.snapshot().distanceTravelledBlocks, 10);
  assert.equal(p.snapshot().reflexDistanceBlocks, 5);
  assert.equal(p.snapshot().distanceFromStartBlocks, 0);
  p.sample({ dimension: "the_nether", x: 1000, y: 64, z: 0 }, true, "portal");
  assert.equal(p.snapshot().distanceTravelledBlocks, 10);
  assert.equal(p.snapshot().distanceFromStartBlocks, null);
  const final = p.finish();
  p.sample({ dimension: "the_nether", x: 1010, y: 64, z: 0 }, false);
  assert.deepEqual(p.snapshot(), final);
});

type StoreRecord = Parameters<ExecutionStore["write"]>[0][number];
function storedRecord(index: number, state: "retrieved" | "unretrieved" | "pending"): StoreRecord {
  return {
    actionId: `action-${index}`, submissionId: `submission-${index}`, action: "work", arguments: {},
    admittedAt: new Date(index * 1000).toISOString(), requestId: index, rationale: null,
    resultRetrieved: state === "retrieved", checkpoint: null,
    terminal: state === "pending" ? null : { output: { action: "work", durationMs: 1, result: { kind: "runtime_failure", status: "failed", error: `stored ${index}` } } },
  };
}

test("a restart parses only open and unretrieved executions", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = new ExecutionStore(data, "Bot");
  await store.write(Array.from({ length: 1000 }, (_, index) => storedRecord(index, "retrieved")));
  await store.write([storedRecord(1000, "unretrieved"), storedRecord(1001, "pending")]);
  const f = fixture();
  const run = data.run.bind(data);
  let rowsLoaded = 0;
  data.run = (async (operation: Parameters<typeof run>[0], args: Parameters<typeof run>[1]) => {
    const result = await run(operation, args);
    if (operation.name === loadOpenExecutionsOp.name) rowsLoaded += (result as unknown[]).length;
    return result;
  }) as typeof data.run;
  const open = await openExecutionRecords(data, "Bot");
  assert.equal(rowsLoaded, 2);
  assert.deepEqual(open.map((record) => record.actionId), ["action-1000", "action-1001"]);
  const service = new AsyncActions(f.runner, f.runner.run, store, open);
  const refusal = await service.submit(f.action, {}, { submission_id: "fresh" }, 1);
  assert.equal(refusal.state, "refused");
  if (refusal.state === "refused") {
    assert.equal(refusal.code, "RESULT_NOT_RETRIEVED");
    assert.equal(refusal.unretrievedActionId, "action-1000");
  }
  assert.match(JSON.stringify((await store.findByAction("action-1001"))?.terminal), /RUNTIME_INTERRUPTED/);
});

test("rows written with the earlier acknowledgement field are open until acknowledged", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = new ExecutionStore(data, "Bot");
  const legacy = (index: number, acknowledged: boolean) => {
    const { resultRetrieved, ...record } = storedRecord(index, "retrieved");
    return JSON.stringify({ ...record, acknowledged });
  };
  data.transaction((db) => {
    const put = db.prepare("INSERT INTO action_executions VALUES (?, ?, ?, ?)");
    put.run("Bot", "action-1", "submission-1", legacy(1, true));
    put.run("Bot", "action-2", "submission-2", legacy(2, false));
  }, { name: "seed-legacy-executions" });
  assert.deepEqual((await openExecutionRecords(data, "Bot")).map((record) => record.actionId), ["action-2"]);
  assert.equal((await store.findByAction("action-1"))?.resultRetrieved, true);
});

test("a restart loads only the rows of its own bot", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  await new ExecutionStore(data, "Other").write([storedRecord(1, "unretrieved"), storedRecord(2, "pending")]);
  const mine = new ExecutionStore(data, "Mine");
  assert.deepEqual(await openExecutionRecords(data, "Mine"), []);
  assert.equal(await mine.findByAction("action-1"), undefined);
  assert.equal(await mine.findBySubmission("submission-1"), undefined);
  const f = fixture();
  assert.equal(new AsyncActions(f.runner, f.runner.run, mine, await openExecutionRecords(data, "Mine")).status().awaitingResult, null);
});

test("concurrent waits retain independent baselines and dispose their own abort listeners", async () => {
  const f = fixture();
  const accepted = await f.service.submit(f.action, {}, { submission_id: "waiters" }, 1);
  assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
  const controller = new AbortController();
  const first = f.service.wait(accepted.actionId, 1000, controller.signal);
  const poll = await f.service.wait(accepted.actionId, 5, controller.signal);
  assert.equal(poll.state, "pending");
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  const second = f.service.wait(accepted.actionId, 1000, controller.signal);
  f.finish();
  assert.deepEqual(await first, await second);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("progress marks absent physics samples and retains regressing inventory evidence", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: Date.parse("2026-10-21T00:00:00.000Z") });
  using _timers = clock.install();
  const p = new RequestProgress({ dimension: "overworld", x: 0, y: 64, z: 0 });
  const before = p.snapshot();
  p.transition("suspended");
  await clock.advance(10);
  p.transition("resuming");
  await clock.advance(10);
  assert.ok(p.snapshot().suspendedMs >= 15);
  p.transition("running");
  await clock.advance(1010);
  const stale = p.snapshot();
  assert.equal(stale.movementCoverage.complete, false);
  assert.ok(stale.positionAgeMs! >= 1000);
  p.sample({ dimension: "overworld", x: 100, y: 64, z: 0 }, false);
  assert.equal(p.snapshot().distanceTravelledBlocks, 0);
  const evidence = (gained: number) => ({ baseline: null, checkpoint: { items: [{ item: "iron_ingot", gained }] },
    completion: { kind: "current" as const, observed: false, owes: "Keep the requested items" } });
  assert.equal(progressChange(before, p.snapshot(), evidence(5), evidence(2)).checkpointDelta["items.iron_ingot.gained"], -3);
});

test("each waiter sees only tool changes since its own progress baseline", () => {
  let durabilityLeft = 9;
  const p = new RequestProgress(null, () => ({ tools: [{ class: "pickaxe", rank: 3, item: "iron_pickaxe", slot: 36,
    durabilityLeft, maximumDurability: 250 }], armour: [] }));
  const first = p.snapshot();
  durabilityLeft = 4;
  const second = p.snapshot();
  assert.deepEqual(progressChange(first, second, null, null).toolChanges.map((change) => change.reason), ["durability_used"]);
  assert.deepEqual(progressChange(second, second, null, null).toolChanges, []);
});

test("a broken progress reader reports missing evidence without replacing the physical result", async () => {
  const f = fixture();
  const action = defineAction({ ...f.action, execute: async (_request, context) => {
    context.observeProgress?.(() => { throw new Error("World observation unavailable"); });
    return { status: "succeeded" as const, count: 7 };
  } });
  const accepted = await f.service.submit(action, {}, { submission_id: "broken-reader" }, 1);
  assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
  const result = await f.service.wait(accepted.actionId, 1000);
  assert.equal(result.state, "settled"); if (result.state !== "settled") return;
  assert.equal(result.output.result.status, "succeeded");
  assert.equal(result.output.request?.evidence, null);
  assert.match(result.output.request?.observationError ?? "", /World observation unavailable/);
});

function countingStore(store: ExecutionStore) {
  const calls = { action: 0 };
  return { calls, store: {
    write: (records: Parameters<ExecutionStore["write"]>[0]) => store.write(records),
    findByAction: (id: string) => { calls.action++; return store.findByAction(id); },
    findBySubmission: (id: string) => store.findBySubmission(id),
  } };
}

async function runRetrieved(service: AsyncActions, f: ReturnType<typeof fixture>, count: number) {
  f.finish();
  const accepted: string[] = [];
  for (let index = 0; index < count; index++) {
    const submitted = await service.submit(f.action, { count: index + 1 }, { submission_id: `s${index}` }, index);
    assert.equal(submitted.state, "accepted"); if (submitted.state !== "accepted") return accepted;
    assert.equal((await service.wait(submitted.actionId, 2000)).state, "settled");
    accepted.push(submitted.actionId);
  }
  return accepted;
}

test("waiting on an execution evicted from memory reads it from the store", async (t) => {
  const counted = countingStore(new ExecutionStore(temporaryBotData({ closeAfter: t }), "Bot"));
  const f = fixture();
  const service = new AsyncActions(f.runner, f.runner.run, counted.store);
  const ids = await runRetrieved(service, f, 60);
  assert.equal(ids.length, 60);
  const first = await service.wait(ids[0]!, 0);
  assert.equal(first.state, "settled");
  if (first.state === "settled") assert.deepEqual(first.output.result, { status: "succeeded", count: 1 });
  assert.equal(counted.calls.action, 1);
  assert.equal((await service.wait(ids[0]!, 0)).state, "settled");
  assert.equal(counted.calls.action, 1, "the looked-up execution is cached");
  assert.equal((await service.wait(ids[59]!, 0)).state, "settled");
  assert.equal(counted.calls.action, 1, "a recent execution never reads the store");
});

test("a submission_id replayed after eviction returns the first acceptance or a conflict", async (t) => {
  const f = fixture();
  const service = new AsyncActions(f.runner, f.runner.run, new ExecutionStore(temporaryBotData({ closeAfter: t }), "Bot"));
  const ids = await runRetrieved(service, f, 60);
  const replay = await service.submit(f.action, { count: 1 }, { submission_id: "s0" }, 100);
  assert.equal(replay.state, "accepted");
  if (replay.state === "accepted") assert.equal(replay.actionId, ids[0]);
  const conflict = await service.submit(f.action, { count: 7 }, { submission_id: "s0" }, 101);
  assert.equal(conflict.state, "refused");
  if (conflict.state === "refused") assert.equal(conflict.code, "SUBMISSION_CONFLICT");
  assert.equal(f.attempts(), 60, "a replay never runs the work again");
});

function unstorableService(t: { after(fn: () => void): void }, result: unknown) {
  const f = fixture();
  const action = { ...f.action, outputSchema: z.any() } as typeof f.action;
  const output = { action: "work", durationMs: 1, result };
  const service = new AsyncActions(f.runner, () => Promise.resolve(output as never), new ExecutionStore(temporaryBotData({ closeAfter: t }), "Bot"));
  return { service, action };
}

test("outputs that cannot be cloned or written as JSON settle and free the body", async (t) => {
  const circular: Record<string, unknown> = { status: "succeeded", count: 1 };
  circular.self = circular;
  for (const result of [{ status: "succeeded", count: () => 1 }, circular]) {
    const { service, action } = unstorableService(t, result);
    const accepted = await service.submit(action, {}, { submission_id: "unstorable" }, 1);
    assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
    const settled = await service.wait(accepted.actionId, 1000);
    assert.equal(settled.state, "settled"); if (settled.state !== "settled") return;
    assert.match("error" in settled.output.result ? settled.output.result.error : "", /^\[EXECUTION_OUTPUT_UNSTORABLE\] /);
    const successor = await service.submit(action, {}, { submission_id: "after" }, 2);
    assert.equal(successor.state, "accepted");
    if (successor.state === "accepted") await service.wait(successor.actionId, 1000);
  }
});

test("a waiter listener that throws does not keep the others waiting", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const f = fixture();
  const accepted = await f.service.submit(f.action, {}, { submission_id: "listeners" }, 1);
  assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
  const broken = { aborted: false, throwIfAborted() {}, addEventListener() {}, removeEventListener() { throw new Error("listener broke"); } } as unknown as AbortSignal;
  const first = f.service.wait(accepted.actionId, 5000, broken);
  const second = f.service.wait(accepted.actionId, 5000);
  f.finish();
  const secondOutcome = await clock.settle(second, 2000);
  assert.equal(secondOutcome.state, "settled");
  await clock.settle(first, 2000);
  assert.equal(f.service.status().active, null);
  assert.equal(f.runner.status().busy, false);
});

/** A caller signal whose cleanup throws, with dispatch retained for the abort path. */
function brokenWaitSignal() {
  let removeCalls = 0;
  let listener: (() => void) | undefined;
  const reason = new Error("Stop only this wait");
  const signal = {
    aborted: false, reason, throwIfAborted() {},
    addEventListener(_event: string, callback: () => void) { listener = callback; },
    removeEventListener() { removeCalls++; throw new Error("listener broke"); },
  } as unknown as AbortSignal;
  return { signal, reason, removeCalls: () => removeCalls, abort: () => listener?.() };
}

test("a wait whose timeout fires while the signal's cleanup throws returns pending and lets no error out", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const f = fixture();
  const broken = brokenWaitSignal();
  const errors: Error[] = [];
  const onError = (error: Error) => { errors.push(error); };
  process.on("uncaughtException", onError);
  try {
    const accepted = await f.service.submit(f.action, {}, { submission_id: "timeout-cleanup" }, 1);
    assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
    const outcome = await clock.settle(f.service.wait(accepted.actionId, 20, broken.signal), 30, 10);
    assert.equal(outcome.state, "pending");
    if (outcome.state === "pending") assert.equal(outcome.wakeReason, "timeout");
    await clock.advance(100);
    assert.deepEqual(errors, []);
    assert.equal(broken.removeCalls(), 1);
    f.finish();
    assert.equal((await f.service.wait(accepted.actionId, 1000)).state, "settled");
    assert.equal(f.service.status().awaitingResult, null);
  } finally {
    f.finish();
    await f.service.settled();
    process.off("uncaughtException", onError);
  }
});

test("a completion after a clock change runs the cleanup once and nothing fires later", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const f = fixture();
  const broken = brokenWaitSignal();
  const errors: Error[] = [];
  const onError = (error: Error) => { errors.push(error); };
  process.on("uncaughtException", onError);
  try {
    const accepted = await f.service.submit(f.action, {}, { submission_id: "clock-cleanup" }, 1);
    assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
    const waiting = f.service.wait(accepted.actionId, 50, broken.signal);
    clock.stepWallClock(1_000);
    f.finish();
    assert.equal((await waiting).state, "settled");
    await clock.advance(100);
    assert.deepEqual(errors, []);
    assert.equal(broken.removeCalls(), 1);
  } finally {
    f.finish();
    await f.service.settled();
    process.off("uncaughtException", onError);
  }
});

test("an abort while the signal's cleanup throws rejects with the reason and lets no error out", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const f = fixture();
  const broken = brokenWaitSignal();
  const errors: Error[] = [];
  const onError = (error: Error) => { errors.push(error); };
  process.on("uncaughtException", onError);
  try {
    const accepted = await f.service.submit(f.action, {}, { submission_id: "abort-cleanup" }, 1);
    assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
    const waiting = f.service.wait(accepted.actionId, 50, broken.signal);
    const rejected = assert.rejects(waiting, (error: unknown) => error === broken.reason);
    assert.doesNotThrow(() => broken.abort());
    await rejected;
    f.finish();
    assert.equal((await f.service.wait(accepted.actionId, 1000)).state, "settled");
    await clock.advance(100);
    assert.deepEqual(errors, []);
    assert.equal(broken.removeCalls(), 1);
  } finally {
    f.finish();
    await f.service.settled();
    process.off("uncaughtException", onError);
  }
});

test("a lookup whose store read throws answers EXECUTION_LOOKUP_FAILED and leaves the execution unchanged", async (t) => {
  const real = new ExecutionStore(temporaryBotData({ closeAfter: t }), "Bot");
  await real.write([storedRecord(1, "retrieved")]);
  let broken = true;
  const failing = async <T>(read: () => Promise<T>): Promise<T> => { if (broken) throw new Error("database is locked"); return read(); };
  const store = { write: (records: Parameters<ExecutionStore["write"]>[0]) => real.write(records),
    findByAction: (id: string) => failing(() => real.findByAction(id)),
    findBySubmission: (id: string) => failing(() => real.findBySubmission(id)) };
  const f = fixture();
  const service = new AsyncActions(f.runner, f.runner.run, store);
  const waited = await service.wait("action-1", 0);
  assert.equal(waited.state, "refused");
  if (waited.state === "refused") { assert.equal(waited.code, "EXECUTION_LOOKUP_FAILED"); assert.match(waited.error, /database is locked.*Retry wait_for_action/); }
  const cancelled = await service.cancel("action-1", "stop");
  assert.equal(cancelled.state, "refused");
  if (cancelled.state === "refused") assert.equal(cancelled.code, "EXECUTION_LOOKUP_FAILED");
  const submitted = await service.submit(f.action, {}, { submission_id: "submission-1" }, 1);
  assert.equal(submitted.state, "refused");
  if (submitted.state === "refused") assert.equal(submitted.code, "EXECUTION_LOOKUP_FAILED");
  assert.equal(f.attempts(), 0);
  broken = false;
  assert.equal((await service.wait("action-1", 0)).state, "settled");
});

test("wait accepts a timeout from 0 to 120000 ms and refuses others", async () => {
  const f = fixture();
  const accepted = await f.service.submit(f.action, {}, { submission_id: "first" }, 1);
  assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
  f.finish();
  await f.service.settled();
  const settled = await f.service.wait(accepted.actionId, 120000);
  assert.equal(settled.state, "settled");
  for (const timeoutMs of [120001, -1, 1.5]) {
    const refusal = await f.service.wait(accepted.actionId, timeoutMs);
    assert.equal(refusal.state, "refused");
    if (refusal.state === "refused") {
      assert.equal(refusal.code, "INVALID_ARGUMENTS");
      assert.equal(refusal.error, "timeout_ms must be an integer from 0 to 120000.");
    }
  }
});

test("two concurrent submits with one new submission id start one action", async () => {
  const f = fixture();
  const service = new AsyncActions(f.runner, f.runner.run, { ...racingLookups(), findByAction: async () => undefined, write: async () => {} });
  const [first, second] = await Promise.all([
    service.submit(f.action, {}, { submission_id: "racing" }, 1),
    service.submit(f.action, {}, { submission_id: "racing" }, 2),
  ]);
  assert.equal(first.state, "accepted"); if (first.state !== "accepted") return;
  assert.equal(second.state, "accepted");
  if (second.state === "accepted") assert.equal(second.actionId, first.actionId);
  f.finish();
  assert.equal((await service.wait(first.actionId, 1000)).state, "settled");
  assert.equal(f.attempts(), 1, "the work ran once");
});

test("a failed admission refuses both concurrent submits and cancels the run", async (t) => {
  const f = fixture();
  const cancel = t.mock.method(f.runner, "cancelRequest");
  let failing = true;
  const service = new AsyncActions(f.runner, f.runner.run, { ...racingLookups(), findByAction: async () => undefined,
    write: async () => { if (failing) throw new Error("Disk unavailable"); } });
  const [first, second] = await Promise.all([
    service.submit(f.action, {}, { submission_id: "refused-admission" }, 1),
    service.submit(f.action, {}, { submission_id: "refused-admission" }, 2),
  ]);
  for (const answer of [first, second]) {
    assert.equal(answer.state, "refused");
    if (answer.state === "refused") {
      assert.equal(answer.code, "ADMISSION_STORAGE_FAILED");
      assert.match(answer.error, /the world may have changed/);
    }
  }
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(service.status().active, null);
  assert.equal(service.status().awaitingResult, null);
  // The answer comes after the physical end, so the runner is already free here.
  assert.equal(f.runner.status().busy, false);
  failing = false;
  const next = await service.submit(f.action, {}, { submission_id: "after-refusal" }, 3);
  assert.equal(next.state, "accepted"); if (next.state !== "accepted") return;
  assert.equal((await service.wait(next.actionId, 0)).state, "pending");
  f.finish();
  assert.equal((await service.wait(next.actionId, 1000)).state, "settled");
});

test("a direct action during a held admission write is refused and the admitted action runs on", async () => {
  const f = fixture();
  let entered!: () => void;
  const enteredWrite = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const service = new AsyncActions(f.runner, f.runner.run, {
    findByAction: async () => undefined, findBySubmission: async () => undefined, write: async () => { entered(); await held; },
  });
  const admitting = service.submit(f.action, {}, { submission_id: "held" }, 1);
  await enteredWrite;
  assert.equal(f.runner.status().busy, true, "the runner is reserved while the admission write is held");
  const direct = await service.submit(f.action, {}, { submission_id: "other" }, 2);
  assert.equal(direct.state, "refused");
  if (direct.state === "refused") assert.equal(direct.code, "ACTION_BUSY");
  const other = fixture();
  const directRun = await f.runner.run(other.action, {}, undefined, 3, "direct-run");
  assert.notEqual(directRun.result.status, "succeeded", "a second run on the runner is refused while the body is reserved");
  assert.equal(other.attempts(), 0, "the refused direct run never executed");
  release();
  const admitted = await admitting;
  assert.equal(admitted.state, "accepted"); if (admitted.state !== "accepted") return;
  f.finish();
  assert.equal((await service.wait(admitted.actionId, 1000)).state, "settled");
  assert.equal(f.attempts(), 1);
});

test("wait answers after its retrieved write", async () => {
  const f = fixture();
  let holdRetrieval = false;
  let enteredRetrieval!: () => void;
  const retrievalEntered = new Promise<void>((resolve) => { enteredRetrieval = resolve; });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const service = new AsyncActions(f.runner, f.runner.run, {
    findByAction: async () => undefined, findBySubmission: async () => undefined,
    write: async (records) => {
      if (!records.some((record) => record.resultRetrieved)) return;
      if (holdRetrieval) { enteredRetrieval(); await released; }
    },
  });
  f.finish();
  const accepted = await service.submit(f.action, {}, { submission_id: "retrieved" }, 1);
  assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
  await service.settled();
  holdRetrieval = true;
  let outcome: unknown = null;
  const waiting = service.wait(accepted.actionId, 1000).then((result) => { outcome = result; return result; });
  await retrievalEntered;
  await new Promise<void>((resolve) => setImmediate(resolve)); // one macrotask flush: an early answer would be set by now
  assert.equal(outcome, null, "the wait waits for its retrieved write");
  release();
  assert.equal((await waiting).state, "settled");
  assert.equal(service.status().awaitingResult, null);
});

test("a held terminal write does not hold the body or the waiters, and the retrieved row follows it", async (t) => {
  const data = temporaryBotData({ botId: "AsyncBot", closeAfter: t });
  const store = new ExecutionStore(data, "AsyncBot");
  const f = fixture();
  let releaseTerminal!: () => void;
  const terminalHeld = new Promise<void>((resolve) => { releaseTerminal = resolve; });
  const kinds: string[] = [];
  const service = new AsyncActions(f.runner, f.runner.run, {
    findByAction: (id) => store.findByAction(id), findBySubmission: (id) => store.findBySubmission(id),
    write: async (records) => {
      const record = records[0]!;
      const kind = record.resultRetrieved ? "retrieved" : record.terminal ? "terminal" : "other";
      kinds.push(kind);
      if (kind === "terminal") await terminalHeld;
      await store.write(records);
    },
  });
  const accepted = await service.submit(f.action, {}, { submission_id: "held-terminal" }, 1);
  assert.equal(accepted.state, "accepted"); if (accepted.state !== "accepted") return;
  f.finish();
  await service.settled();
  assert.equal(service.status().active, null);
  assert.equal(f.runner.status().busy, false);
  let outcome: unknown = null;
  const waiting = service.wait(accepted.actionId, 1000).then((result) => { outcome = result; return result; });
  await new Promise<void>((resolve) => setImmediate(resolve)); // one macrotask flush: a wait that skipped its write would be answered by now
  assert.equal(outcome, null, "the wait waits for the terminal write");
  assert.deepEqual(kinds, ["other", "terminal"], "the retrieved row is issued only after the terminal row is stored");
  releaseTerminal();
  assert.equal((await waiting).state, "settled");
  assert.deepEqual(kinds, ["other", "terminal", "retrieved"]);
  assert.equal(storedRecords(data, "AsyncBot")[0]?.resultRetrieved, true);
});

test("a refusal after a failed admission waits for the reflex that holds the body; a submit meanwhile is refused busy", async () => {
  const f = fixture();
  let entered!: () => void;
  const enteredWrite = new Promise<void>((resolve) => { entered = resolve; });
  let fail!: () => void;
  const failNow = new Promise<void>((resolve) => { fail = resolve; });
  const service = new AsyncActions(f.runner, f.runner.run, {
    findByAction: async () => undefined, findBySubmission: async () => undefined,
    write: async () => { entered(); await failNow; throw new Error("Disk unavailable"); },
  });
  const answered: unknown[] = [];
  const admitting = service.submit(f.action, {}, { submission_id: "reflex-admission" }, 1).then((answer) => { answered.push(answer); return answer; });
  await enteredWrite;
  let reflexSignal: AbortSignal | null = null;
  let releaseReflex!: () => void;
  const claim = f.runner.claim("hostile", "defend", async (signal) => {
    reflexSignal = signal;
    await new Promise<void>((resolve) => { releaseReflex = resolve; });
    return { value: null, continuation: { kind: "resume" as const } };
  });
  assert.equal(claim.kind, "claimed");
  await new Promise<void>((resolve) => setImmediate(resolve)); // one macrotask flush: the reflex body starts
  fail();
  await new Promise<void>((resolve) => setImmediate(resolve)); // one macrotask flush: an early answer would be set by now
  assert.deepEqual(answered, [], "the refusal waits until the body is physically free");
  assert.equal(reflexSignal === null ? "no reflex body" : (reflexSignal as AbortSignal).aborted, false, "the reflex is untouched");
  assert.equal(f.runner.status().busy, true, "the reflex holds the body");
  const during = await service.submit(f.action, {}, { submission_id: "during-reflex" }, 2);
  assert.equal(during.state, "refused");
  if (during.state === "refused") assert.equal(during.code, "ACTION_BUSY");
  releaseReflex();
  if (claim.kind === "claimed") await claim.outcome;
  const refused = await admitting;
  assert.equal(refused.state, "refused");
  if (refused.state === "refused") assert.equal(refused.code, "ADMISSION_STORAGE_FAILED");
  assert.equal(service.status().active, null);
  assert.equal(f.runner.status().busy, false);
});

test("a withdrawn run is never cancelled once it has ended", async () => {
  const f = fixture();
  const g = fixture();
  let entered!: () => void;
  const enteredWrite = new Promise<void>((resolve) => { entered = resolve; });
  let fail!: () => void;
  const failNow = new Promise<void>((resolve) => { fail = resolve; });
  let writes = 0;
  const service = new AsyncActions(f.runner, f.runner.run, {
    findByAction: async () => undefined, findBySubmission: async () => undefined,
    write: async () => { writes++; entered(); await failNow; throw new Error("Disk unavailable"); },
  });
  f.finish();
  const admitting = service.submit(f.action, {}, { submission_id: "ended-run" }, 1);
  await enteredWrite;
  await new Promise<void>((resolve) => setImmediate(resolve)); // one macrotask flush: the short action ends while its write is held
  assert.equal(f.runner.status().busy, false, "the admitted action has ended");
  const direct = f.runner.run(g.action, {}, undefined, 2, "later-run");
  assert.equal(f.runner.status().busy, true, "a later run holds the body");
  fail();
  const refused = await admitting;
  assert.equal(refused.state, "refused");
  assert.equal(g.attempts(), 1);
  g.finish();
  assert.equal((await direct).result.status, "succeeded", "the later run is not cancelled by the withdrawal");
  assert.equal(writes, 1);
});

test("a checkpoint tick writes nothing before the admission row is stored", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const f = fixture();
  const writes: number[] = [];
  let entered!: () => void;
  const enteredWrite = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const service = new AsyncActions(f.runner, f.runner.run, {
    findByAction: async () => undefined, findBySubmission: async () => undefined,
    write: async (records) => { writes.push(records.length); entered(); await held; },
  });
  const admitting = service.submit(f.action, {}, { submission_id: "checkpoint-gate" }, 1);
  await enteredWrite;
  await clock.advance(5000);
  assert.deepEqual(writes, [1], "only the admission row is written while it is held");
  release();
  const admitted = await admitting;
  assert.equal(admitted.state, "accepted");
  await clock.advance(5000);
  assert.equal(writes.length, 2, "the next tick writes the checkpoint");
  f.finish();
  await service.settled();
  assert.equal(writes.length, 3, "the terminal row is the last write");
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("an action whose first synchronous stretch throws leaves its admission row issued and settles failed", async (t) => {
  const data = temporaryBotData({ botId: "AsyncBot", closeAfter: t });
  const store = new ExecutionStore(data, "AsyncBot");
  const f = fixture();
  const issued: number[] = [];
  let issuedWhenRunWasCalled: number[] = [];
  const run = (() => { issuedWhenRunWasCalled = [...issued]; throw new Error("first stretch crashed"); }) as unknown as ActionRunner["run"];
  const service = new AsyncActions(f.runner, run, {
    findByAction: (id) => store.findByAction(id), findBySubmission: (id) => store.findBySubmission(id),
    write: (records) => { issued.push(records.length); return store.write(records); },
  });
  const admitted = await service.submit(f.action, {}, { submission_id: "crash" }, 1);
  assert.deepEqual(issuedWhenRunWasCalled, [1], "the admission row was issued before the run was called");
  assert.equal(admitted.state, "accepted"); if (admitted.state !== "accepted") return;
  const result = await service.wait(admitted.actionId, 1000);
  assert.equal(result.state, "settled"); if (result.state !== "settled") return;
  assert.match("error" in result.output.result ? result.output.result.error : "", /^\[EXECUTION_FAILED\] first stretch crashed/);
  assert.equal(service.status().active, null);
  assert.equal(storedRecords(data, "AsyncBot").length, 1);
  const next = await service.submit(f.action, {}, { submission_id: "after-crash" }, 2);
  assert.equal(next.state, "accepted");
});

/** A service whose admission write is held until `settle` stores it or fails it; `activeActionId` is read from a busy refusal. */
async function heldAdmission() {
  const f = fixture();
  let entered!: () => void;
  const enteredWrite = new Promise<void>((resolve) => { entered = resolve; });
  let held = false;
  let settle!: (outcome: "store" | "fail") => void;
  const outcome =new Promise<"store" | "fail">((resolve) => { settle = resolve; });
  const service = new AsyncActions(f.runner, f.runner.run, {
    findByAction: async () => undefined, findBySubmission: async () => undefined,
    write: async () => {
      if (held) return; // only the first write, the admission row, is held
      held = true;
      entered();
      if ((await outcome) === "fail") throw new Error("Disk unavailable");
    },
  });
  const admitting = service.submit(f.action, {}, { submission_id: "held" }, 1);
  await enteredWrite;
  const busy = await service.submit(f.action, {}, { submission_id: "probe" }, 2);
  assert.equal(busy.state, "refused");
  const activeActionId = busy.state === "refused" ? busy.activeActionId : undefined;
  assert.ok(activeActionId, "the busy refusal names the admitted action");
  return { f, service, admitting, settle, activeActionId: activeActionId! };
}

test("a cancel during a held admission write ends the action cancelled once the row is stored", async () => {
  const held = await heldAdmission();
  assert.equal((await held.service.cancel(held.activeActionId, "Changed my mind")).state, "cancellation_requested");
  await new Promise<void>((resolve) => setImmediate(resolve)); // one macrotask flush: the cancelled run ends while its write is held
  held.settle("store");
  const admitted = await held.admitting;
  assert.equal(admitted.state, "accepted"); if (admitted.state !== "accepted") return;
  const result = await held.service.wait(admitted.actionId, 1000);
  assert.equal(result.state, "settled"); if (result.state !== "settled") return;
  assert.equal("error" in result.output.result ? result.output.result.error : "", "Changed my mind");
  const next = await held.service.submit(held.f.action, {}, { submission_id: "after-cancel" }, 3);
  assert.equal(next.state, "accepted");
});

test("a cancel during a held admission write that then fails answers the refusal and frees the body", async () => {
  const held = await heldAdmission();
  assert.equal((await held.service.cancel(held.activeActionId, "Changed my mind")).state, "cancellation_requested");
  held.settle("fail");
  const refused = await held.admitting;
  assert.equal(refused.state, "refused");
  if (refused.state === "refused") assert.equal(refused.code, "ADMISSION_STORAGE_FAILED");
  assert.equal(held.f.runner.status().busy, false);
  assert.equal(held.service.status().active, null);
  assert.equal((await held.service.cancel(held.activeActionId, "Again")).state, "refused");
  const retry = await held.service.submit(held.f.action, {}, { submission_id: "held" }, 3);
  assert.equal(retry.state, "accepted");
});

test("a wait pending on an execution whose admission then fails answers a refusal, not pending", async () => {
  const held = await heldAdmission();
  const waiting = held.service.wait(held.activeActionId, 5000);
  held.settle("fail");
  assert.equal((await held.admitting).state, "refused");
  const answer = await waiting;
  assert.equal(answer.state, "refused");
  if (answer.state === "refused") assert.equal(answer.code, "ADMISSION_STORAGE_FAILED");
});

test("a withdrawn execution never writes a terminal row", async (t) => {
  const data = temporaryBotData({ botId: "AsyncBot", closeAfter: t });
  const store = new ExecutionStore(data, "AsyncBot");
  const f = fixture();
  let writes = 0;
  let outcome: Promise<unknown> = Promise.resolve();
  const run = ((...args: Parameters<ActionRunner["run"]>) => { outcome = f.runner.run(...args); return outcome; }) as ActionRunner["run"];
  const service = new AsyncActions(f.runner, run, {
    findByAction: (id) => store.findByAction(id), findBySubmission: (id) => store.findBySubmission(id),
    write: async (records) => { writes++; if (writes === 1) throw new Error("Disk unavailable"); await store.write(records); },
  });
  const refused = await service.submit(f.action, {}, { submission_id: "withdrawn" }, 1);
  assert.equal(refused.state, "refused");
  await outcome.catch(() => undefined);
  await new Promise<void>((resolve) => setImmediate(resolve)); // one macrotask flush: settling continues after the run's outcome
  assert.equal(writes, 1, "a withdrawn execution writes no terminal row");
  assert.deepEqual(storedRecords(data, "AsyncBot"), []);
});
