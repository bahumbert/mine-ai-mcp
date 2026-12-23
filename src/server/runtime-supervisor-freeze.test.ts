/** The supervisor's freeze pipe: a runtime's freeze records are rows and the failure's `freeze`; unreadable lines, replaced and dead children. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { RUNTIME_RESTART_WINDOW_MS } from "./runtime-liveness.js";
import { FREEZE_PIPE_DRAIN_MS } from "./runtime-freeze-pipe.js";
import {
  args,
  errorMessageOf,
  executable,
  fakeSupervised,
  fastDeadlines,
  hangNewest,
  mcpCall,
  stateOf,
  supervised,
  whenFailed,
  whenHealthy,
  type FakeSupervised,
} from "../test-support/supervised-runtime.js";

/** A stall's freeze record as the runtime writes it on the pipe (the fields `writeFreezeRecord` gives it). */
const aFreezeRecord = {
  bot: "FreezeTest",
  stallStart: "2026-12-21T10:00:00.000Z",
  stalledForMs: 1300,
  stallMs: 1000,
  writtenAfterMs: 12,
  markers: [],
  openSections: [],
  sectionOverflow: 0,
  memory: { rss: 1 },
  stack: "at wedge",
};

/** The incident artifact's rows, one JSON object per line. */
async function rowsOf(status: any): Promise<any[]> {
  return (await readFile(status.runtime.failure.incident.artifact.path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

/** A ready runtime hangs once and is declared failed (no restart budget): the failure's saved status and its artifact rows. */
async function hangToFailure(runtime: Pick<FakeSupervised, "url" | "clock" | "fake">) {
  const request = mcpCall(runtime.url, 1, "hang");
  await runtime.fake.arrived("/hang");
  await runtime.clock.advance(1_250);
  await errorMessageOf(await request);
  const { status } = await whenFailed(runtime.url);
  return { status, rows: await rowsOf(status) };
}

test("the runtime is started with the freeze pipe unless the supervisor's freezePipe option turns it off", async (t) => {
  assert.deepEqual((await fakeSupervised(t, "pipe-on")).spawns, [true]);
  assert.deepEqual((await fakeSupervised(t, "pipe-off", { supervisorFreezePipe: false })).spawns, [false]);
});

test("a freeze record on the pipe is a freeze_record row, and the failure that follows carries it", async (t) => {
  const runtime = await fakeSupervised(t, "freeze-record", { freezePipe: true });
  await whenHealthy(runtime.url);
  await runtime.fake.sendFreeze(aFreezeRecord);
  const { rows } = await hangToFailure(runtime);
  assert.deepEqual(rows.find((row) => row.kind === "runtime_failure").freeze, aFreezeRecord);
  const frozen = rows.filter((row) => row.kind === "freeze_record");
  assert.equal(frozen.length, 1);
  assert.deepEqual(frozen[0].record, aFreezeRecord);
});

test("a replaced child's late freeze line, on a pipe still open at the restart, is dropped: the next failure carries none", async (t) => {
  const runtime = await fakeSupervised(t, "freeze-replaced", {
    freezePipe: true, freezePipeOutlivesExit: true, restartWindowMs: 10_000, restartsPerWindow: 1,
  });
  t.after(runtime.clock.every(() => runtime.children.at(-1)!.beat(), 250));
  await whenHealthy(runtime.url);
  assert.match(await hangNewest(runtime, 91), /\(restart 1 of 1 in 10 s\)/);
  const replaced = runtime.children[0]!;
  assert.equal(replaced.signalCode, "SIGKILL", "the first child is dead");
  assert.equal(replaced.freeze!.writableEnded, false, "its pipe is still open: a late line can arrive");
  await replaced.sendFreeze(aFreezeRecord);
  assert.match(await hangNewest(runtime, 92), /\[RUNTIME_STOPPED\]/);
  const { status } = await whenFailed(runtime.url);
  const rows = await rowsOf(status);
  assert.equal(rows.filter((row) => row.kind === "freeze_record").length, 0, "the replaced child's line is no row");
  assert.equal(rows.filter((row) => row.kind === "freeze_record_unreadable").length, 0);
  assert.equal(rows.filter((row) => row.kind === "runtime_failure").at(-1).freeze, null);
});

test("a freeze record the supervisor has not read when the child exits is still in that failure", async (t) => {
  const runtime = await fakeSupervised(t, "freeze-unread-at-exit", { freezePipe: true });
  await whenHealthy(runtime.url);
  // Node may report a child's exit before its pipe is drained: the line is in the pipe, the exit comes first, the read after.
  runtime.fake.freeze!.pause();
  runtime.fake.freeze!.write(`${JSON.stringify(aFreezeRecord)}\n`);
  runtime.fake.exit(23, null);
  runtime.fake.freeze!.resume();
  const { status } = await whenFailed(runtime.url);
  const rows = await rowsOf(status);
  assert.deepEqual(rows.find((row) => row.kind === "runtime_failure").freeze, aFreezeRecord);
  assert.equal(rows.filter((row) => row.kind === "freeze_record").length, 1);
});

test("a child that exits with its freeze pipe still open is declared failed at the drain bound, not before", async (t) => {
  const runtime = await fakeSupervised(t, "freeze-drain-bound", { freezePipe: true, freezePipeOutlivesExit: true });
  await whenHealthy(runtime.url);
  runtime.fake.exit(23, null);
  await runtime.clock.advance(FREEZE_PIPE_DRAIN_MS - 1);
  assert.equal(await stateOf(runtime.url), "ready", "the supervisor still waits for the pipe's last bytes");
  await runtime.clock.advance(1);
  const { status } = await whenFailed(runtime.url);
  assert.match(status.runtime.failure.message, /Runtime exited: code=23/);
  assert.equal(runtime.clock.pendingTimers(), 1, "only the watchdog's interval is left: the drain timer fired");
});

test("a freeze record that arrives after its child's failure is saved, before the restart, is no part of the next failure", async (t) => {
  const runtime = await fakeSupervised(t, "freeze-after-failure", {
    freezePipe: true, freezePipeOutlivesExit: true, restartWindowMs: RUNTIME_RESTART_WINDOW_MS, restartsPerWindow: 1, autoReady: false,
    historyMs: 60_000, // the 30 s start-up delay must not age the late row out of the incident ring
  });
  const { url, clock, children } = runtime;
  await whenHealthy(url);
  const request = mcpCall(url, 91, "hang");
  await children[0]!.arrived("/hang");
  await clock.advance(1_250);
  assert.match(await errorMessageOf(await request), /\(restart 1 of 1 in 600 s\)/); // child 1 is spawned and left unready
  const timersBeforeExit = clock.pendingTimers();
  children[1]!.exit(1, null); // its start-up fails; its pipe stays open, so the failure comes at the drain bound
  await clock.advance(FREEZE_PIPE_DRAIN_MS);
  // The failure is saved once the start-up retry's timer is set (the drain timer is gone); the dead child stays the
  // current one until that retry spawns.
  while (clock.pendingTimers() <= timersBeforeExit) await nextTurn();
  await children[1]!.sendFreeze(aFreezeRecord);
  await clock.advance(30_000);
  await children[2]!.ready();
  await whenHealthy(url);
  assert.match(await hangNewest({ url, clock, children }, 93), /\[RUNTIME_STOPPED\]/);
  const { status } = await whenFailed(url);
  const rows = await rowsOf(status);
  assert.equal(rows.filter((row) => row.kind === "freeze_record").length, 1, "the late line was read, as a row of its own");
  assert.equal(rows.filter((row) => row.kind === "runtime_failure").at(-1).freeze, null, "the retry's failure does not carry it");
});

test("a heartbeat after the freeze record ends its place on the failure: a later failure carries none", async (t) => {
  const runtime = await fakeSupervised(t, "freeze-cleared", { freezePipe: true });
  await whenHealthy(runtime.url);
  await runtime.fake.sendFreeze(aFreezeRecord);
  runtime.fake.beat();
  const { rows } = await hangToFailure(runtime);
  // The record was read (it is a row of its own), so the empty failure field is the heartbeat's doing, not a missing read.
  assert.equal(rows.filter((row) => row.kind === "freeze_record").length, 1);
  assert.equal(rows.find((row) => row.kind === "runtime_failure").freeze, null);
});

test("a freeze line that is not JSON is dropped and counted as freeze_record_unreadable", async (t) => {
  const runtime = await fakeSupervised(t, "freeze-garbage", { freezePipe: true });
  await whenHealthy(runtime.url);
  await runtime.fake.writeFreezeLine("{not json\n");
  assert.equal(await stateOf(runtime.url), "ready", "an unreadable line is not a failure");
  const { rows } = await hangToFailure(runtime);
  assert.equal(rows.filter((row) => row.kind === "freeze_record_unreadable").length, 1);
  assert.equal(rows.find((row) => row.kind === "runtime_failure").freeze, null);
});

test("a freeze line cut off by a kill (no newline at its end) is dropped and counted as unreadable", async (t) => {
  const runtime = await fakeSupervised(t, "freeze-cut", { freezePipe: true });
  await whenHealthy(runtime.url);
  await runtime.fake.writeFreezeLine('{"bot":"FreezeTest","stallSta');
  runtime.fake.exit(null, "SIGKILL");
  const { status } = await whenFailed(runtime.url);
  const rows = await rowsOf(status);
  assert.equal(rows.filter((row) => row.kind === "freeze_record_unreadable").length, 1);
  assert.equal(rows.find((row) => row.kind === "runtime_failure").freeze, null);
});

test("with the supervisor's freezePipe off, a record on the child's pipe is not read", async (t) => {
  const runtime = await fakeSupervised(t, "freeze-off", { freezePipe: true, supervisorFreezePipe: false });
  await whenHealthy(runtime.url);
  await runtime.fake.sendFreeze(aFreezeRecord);
  const { rows } = await hangToFailure(runtime);
  assert.equal(rows.filter((row) => row.kind === "freeze_record").length, 0);
  assert.equal(rows.find((row) => row.kind === "runtime_failure").freeze, null);
});

test("a stream error on the freeze pipe is counted; the runtime stays ready and a later failure still reports", async (t) => {
  const runtime = await fakeSupervised(t, "freeze-error", { freezePipe: true });
  await whenHealthy(runtime.url);
  runtime.fake.freeze!.emit("error", new Error("boom"));
  assert.equal(await stateOf(runtime.url), "ready");
  const { rows } = await hangToFailure(runtime);
  assert.deepEqual(rows.filter((row) => row.kind === "freeze_record_unreadable").map((row) => row.reason), ["freeze pipe error: boom"]);
});

// limit: 1.4 s measured (3 runs on WSL; a real child process and a 1 s hang deadline); 25 s is the supervisor tests' limit for a spawned runtime.
test("a real runtime's freeze record, written on its fd 4, reaches the failure", { timeout: 25_000 }, async (t) => {
  // The real child's side of the pipe: the spawn's fifth stdio entry, not a fake's stream.
  const { url } = await supervised(t, "real-freeze", () => ({ executable, args: [...args, "--freeze-on-hang"] }), fastDeadlines);
  await whenHealthy(url);
  await errorMessageOf(await mcpCall(url, 1, "hang"));
  const { status } = await whenFailed(url);
  const rows = await rowsOf(status);
  const record = rows.find((row) => row.kind === "freeze_record")?.record;
  assert.equal(record?.bot, "WatchdogTest");
  assert.deepEqual(rows.find((row) => row.kind === "runtime_failure").freeze, record);
});
