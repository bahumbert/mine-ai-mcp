// The supervisor after a lost Minecraft connection: the wait before each try to join again, the outage in diagnostics,
// the refusals that are never retried, and the budgets a reconnect leaves alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  errorMessageOf,
  eventsOf,
  fakeSupervised,
  fastRestart,
  hangNewest,
  mcpCall,
  whenFailed,
  whenHealthy,
  whenStartRetryArmed,
  type FakeSupervised,
} from "../test-support/supervised-runtime.js";
import type { FinalRefusal } from "./lost-connection.js";
import { RUNTIME_RESTART } from "./runtime-liveness.js";

const TEN_MINUTES = 600_000;
const LOSS = "the server closed the connection";

const diagnosticsOf = async (url: string) => (await fetch(`${url}/diagnostics/runtime`)).json();

/** The newest child reports its lost connection; returns the saved failure's `/health`. */
async function loseNewest(runtime: FakeSupervised, final: FinalRefusal | null = null) {
  runtime.children.at(-1)!.loseConnection(LOSS, final);
  return (await whenFailed(runtime.url)).status;
}

/** Moves the clock in one-second steps until the child count reaches `count`; returns the milliseconds that took. */
async function untilSpawn(runtime: FakeSupervised, count: number, limitMs: number): Promise<number> {
  const start = runtime.clock.now();
  while (runtime.children.length < count) {
    if (runtime.clock.now() - start > limitMs) throw new Error(`no spawn within ${limitMs} ms of clock`);
    await runtime.clock.advance(1_000, 1_000);
  }
  return runtime.clock.now() - start;
}

test("a lost connection fails the runtime as RUNTIME_DISCONNECTED and starts it again after the first wait", async (t) => {
  const runtime = await fakeSupervised(t, "reconnect-first", { restartWindowMs: TEN_MINUTES });
  const { runtime: { failure } } = await loseNewest(runtime);
  assert.equal(failure.code, "RUNTIME_DISCONNECTED");
  assert.match(
    failure.message,
    /^The Minecraft connection was lost: the server closed the connection\. Failure observed at \S+; the runtime joins the server again at \S+ \(try 1\)\.$/,
  );
  assert.equal(failure.restart.attempt, 1);
  assert.equal("of" in failure.restart, false);
  assert.deepEqual(await diagnosticsOf(runtime.url).then((body) => body.outage), { reason: LOSS, final: null, attempt: 1, retrying: true });

  // The first try's wait is bounded by the 20-minute outage test below (try 1: 5 s backoff, plus up to 5 s).
  await untilSpawn(runtime, 2, 10_000);
  await whenHealthy(runtime.url);
  assert.ok(eventsOf(runtime.lines).some((row) => row.event === "runtime_ready"), "the reconnect's ready is printed");
  const body = await diagnosticsOf(runtime.url);
  assert.equal(body.outage, null);
  assert.equal(body.restarts.used, 0);
});

test("a 20-minute outage: each try waits its backoff, and the first ready ends the outage", async (t) => {
  const runtime = await fakeSupervised(t, "reconnect-outage", { restartWindowMs: TEN_MINUTES, autoReady: false });
  const first = await loseNewest(runtime);
  assert.equal(first.runtime.failure.restart.attempt, 1);
  let total = 0;
  for (let attempt = 1; attempt <= 9; attempt += 1) {
    // Try n waits 5 s doubling to 5 min, plus a random 0 to 5 s; the clock steps are one second.
    const base = Math.min(5_000 * 2 ** (attempt - 1), 300_000);
    const waited = await untilSpawn(runtime, attempt + 1, base + 5_000);
    assert.ok(waited >= base && waited < base + 6_000, `try ${attempt} waited ${waited} ms, backoff ${base} ms`);
    total += waited;
    if (attempt < 9) {
      const status = await loseNewest(runtime);
      assert.equal(status.runtime.failure.restart.attempt, attempt + 1);
    }
  }
  assert.ok(total >= 1_200_000, `the outage lasted ${total} ms`);
  void runtime.children.at(-1)!.ready();
  await whenHealthy(runtime.url);
  assert.equal((await diagnosticsOf(runtime.url)).outage, null);

  // A new loss after ten minutes of play (healthyMs) starts a new count.
  await play(runtime, RUNTIME_RESTART.healthyMs);
  const again = await loseNewest(runtime);
  assert.equal(again.runtime.failure.restart.attempt, 1);
});

/** The newest child lives `ms` of clock, beating as a live one does: a ready child silent for 1 s is a stall. */
async function play(runtime: FakeSupervised, ms: number): Promise<void> {
  const stop = runtime.clock.every(() => runtime.children.at(-1)!.beat(), 250);
  await runtime.clock.advance(ms, 250);
  stop();
}

/** Waits for the planned try's spawn and its `ready`; `attempt` of the wait is checked against its backoff. */
async function rejoinAfterBackoff(runtime: FakeSupervised, attempt: number): Promise<void> {
  const base = Math.min(5_000 * 2 ** (attempt - 1), 300_000);
  const waited = await untilSpawn(runtime, runtime.children.length + 1, base + 5_000);
  assert.ok(waited >= base && waited < base + 6_000, `try ${attempt} waited ${waited} ms, backoff ${base} ms`);
  await whenHealthy(runtime.url);
}

for (const [label, options] of [
  ["window", { restartWindowMs: TEN_MINUTES }],
  ["delays", { restart: fastRestart }],
] as const) {
  test(`rule ${label}: a bot let in and lost again after seconds waits longer each time`, async (t) => {
    const runtime = await fakeSupervised(t, `reconnect-loop-${label}`, options);
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const status = await loseNewest(runtime);
      assert.equal(status.runtime.failure.restart.attempt, attempt);
      assert.equal((await diagnosticsOf(runtime.url)).outage.attempt, attempt);
      await rejoinAfterBackoff(runtime, attempt);
      assert.equal((await diagnosticsOf(runtime.url)).outage, null);
      await play(runtime, 3_000);
    }
  });
}

for (const [played, attempt] of [[60_000, 1], [59_999, 2]] as const) {
  test(`a loss after ${played} ms of play, of 60 000 healthy, is try ${attempt}`, async (t) => {
    const runtime = await fakeSupervised(t, `reconnect-healthy-${played}`, { restart: fastRestart });
    await loseNewest(runtime);
    await rejoinAfterBackoff(runtime, 1);
    await play(runtime, played);
    assert.equal((await loseNewest(runtime)).runtime.failure.restart.attempt, attempt);
  });
}

test("play before a stall ends the reconnect count, though the restarted runtime is lost after seconds", async (t) => {
  const runtime = await fakeSupervised(t, "reconnect-played-stall", { restart: fastRestart });
  await loseNewest(runtime);
  await rejoinAfterBackoff(runtime, 1);
  await play(runtime, fastRestart.healthyMs);
  assert.match(await hangNewest(runtime, 1), /restart 1 of 2/);
  assert.equal((await loseNewest(runtime)).runtime.failure.restart.attempt, 1);
});

test("the time a stalled runtime is down is not play: a loss before its next ready goes on counting", async (t) => {
  const slowRestart = { delays: [{ minMs: 100_000, maxMs: 100_000 }], attempts: 2, healthyMs: 60_000 };
  const runtime = await fakeSupervised(t, "reconnect-down-time", { restart: slowRestart, silentStart: (start) => start === 3 });
  await loseNewest(runtime);
  await rejoinAfterBackoff(runtime, 1);
  const request = mcpCall(runtime.url, 1, "hang");
  await runtime.children.at(-1)!.arrived("/hang");
  await runtime.clock.advance(1_250);
  await errorMessageOf(await request);
  await untilSpawn(runtime, 3, 110_000);
  assert.equal((await loseNewest(runtime)).runtime.failure.restart.attempt, 2);
});

test("a lost connection after three stalls in the window restarts once more, without using the stall budget", async (t) => {
  const runtime = await fakeSupervised(t, "reconnect-budget", { restartWindowMs: TEN_MINUTES, restartsPerWindow: 3 });
  // The newest child beats on the clock, as a live one does: a ready child silent for 1 s is a stall, not a try.
  t.after(runtime.clock.every(() => runtime.children.at(-1)!.beat(), 250));
  await whenHealthy(runtime.url);
  for (let id = 1; id <= 3; id += 1) assert.match(await hangNewest(runtime, id), /\[RUNTIME_UNRESPONSIVE\]/);
  const status = await loseNewest(runtime);
  assert.equal(status.runtime.failure.code, "RUNTIME_DISCONNECTED");
  assert.equal(status.runtime.failure.restart.attempt, 1);
  // Steps of one heartbeat interval: the new child's beats keep up with the 1 s unresponsive deadline.
  await runtime.clock.advance(10_000, 250);
  await whenHealthy(runtime.url);
  assert.equal(runtime.children.length, 5);
  assert.equal((await diagnosticsOf(runtime.url)).restarts.used, 3);
});

test("under rule delays, play before a lost connection resets the stall streak", async (t) => {
  const settings = { delays: [{ minMs: 0, maxMs: 0 }, { minMs: 100, maxMs: 100 }], attempts: 2, healthyMs: 60_000 };
  const runtime = await fakeSupervised(t, "reconnect-streak", { restart: settings });
  t.after(runtime.clock.every(() => runtime.children.at(-1)!.beat(), 250));
  await whenHealthy(runtime.url);
  assert.match(await hangNewest(runtime, 1), /restart 1 of 2/);
  // Two minutes of play before the loss: that play ends the stall streak, as a failure after it would.
  await runtime.clock.advance(120_000, 250);
  const lost = await loseNewest(runtime);
  assert.equal(lost.runtime.failure.code, "RUNTIME_DISCONNECTED");
  assert.equal("of" in lost.runtime.failure.restart, false);
  await runtime.clock.advance(11_000, 250);
  await whenHealthy(runtime.url);
  // The stall after the reconnect is the first of its streak: its restart has no delay, so the answer is read before any wait.
  const request = mcpCall(runtime.url, 2, "hang");
  await runtime.children.at(-1)!.arrived("/hang");
  await runtime.clock.advance(1_250);
  assert.match(await errorMessageOf(await request), /restart 1 of 2/);
});

for (const final of ["name_in_use", "banned", "not_whitelisted"] as const) {
  test(`a server refusal (${final}) after a lost connection is never retried`, async (t) => {
    const runtime = await fakeSupervised(t, `reconnect-refused-${final}`, { restartWindowMs: TEN_MINUTES });
    const { runtime: { failure } } = await loseNewest(runtime, final);
    assert.equal(failure.restart, null);
    assert.match(
      failure.message,
      new RegExp(`\\[RUNTIME_STOPPED\\] the server refused this bot \\(${final}\\): it does not try again\\. Fix that, then restart the host\\.$`),
    );
    await runtime.clock.advance(3_600_000, 1_000);
    assert.equal(runtime.children.length, 1);
    const outage = (await diagnosticsOf(runtime.url)).outage;
    assert.equal(outage.final, final);
    assert.equal(outage.retrying, false);
  });
}

test("a refusal after a quick rejoin still shows the tries made", async (t) => {
  const runtime = await fakeSupervised(t, "reconnect-refused-after-try", { restartWindowMs: TEN_MINUTES });
  await loseNewest(runtime);
  await rejoinAfterBackoff(runtime, 1);
  await loseNewest(runtime, "banned");
  assert.equal((await diagnosticsOf(runtime.url)).outage.attempt, 1);
});

test("a lost connection before the first ready is a failed join: one start-up retry, then down", async (t) => {
  const runtime = await fakeSupervised(t, "reconnect-join", {
    restartWindowMs: TEN_MINUTES,
    startReady: false,
    startRetries: 1,
    startRetryMs: 1_000,
    autoReady: false,
  });
  runtime.children[0]!.loseConnection(LOSS);
  await whenStartRetryArmed(runtime.url);
  await untilSpawn(runtime, 2, 5_000);
  const { runtime: { failure } } = await loseNewest(runtime);
  assert.equal(failure.code, "RUNTIME_EXITED");
  assert.match(failure.message, /^Runtime exited: the Minecraft join failed: the server closed the connection\. Failure observed at /);
  assert.equal(failure.restart, null);
  await runtime.clock.advance(3_600_000, 1_000);
  assert.equal(runtime.children.length, 2);
});

for (const [label, options] of [["window-0", { restartWindowMs: 0 }], ["restart-null", { restart: null }]] as const) {
  test(`with restarts off (${label}) a lost connection stays down, and says so`, async (t) => {
    const runtime = await fakeSupervised(t, `reconnect-off-${label}`, options);
    const { runtime: { failure } } = await loseNewest(runtime);
    assert.equal(failure.code, "RUNTIME_DISCONNECTED");
    assert.equal(failure.restart, null);
    assert.match(failure.message, /\[RUNTIME_STOPPED\] the runtime will not join the server again: restarts are off\. Restart the host\.$/);
    await runtime.clock.advance(3_600_000, 1_000);
    assert.equal(runtime.children.length, 1);
  });
}

test("closing the supervisor during the reconnect wait starts nothing", async (t) => {
  const runtime = await fakeSupervised(t, "reconnect-close", { restartWindowMs: TEN_MINUTES });
  await loseNewest(runtime);
  await runtime.supervisor.close();
  // A restart timer left armed by the close would fire here: no timer may remain.
  assert.equal(runtime.clock.pendingTimers(), 0);
  await runtime.clock.advance(10_000, 1_000);
  assert.equal(runtime.children.length, 1);
});

test("a reconnect try that stays silent ends as down, not retrying, once its start-up deadline passes", async (t) => {
  const runtime = await fakeSupervised(t, "reconnect-hang", {
    restartWindowMs: TEN_MINUTES,
    startRetries: 0,
    silentStart: (start) => start === 2,
  });
  await loseNewest(runtime);
  await untilSpawn(runtime, 2, 10_000);
  // The silent child gets the 10 s start-up deadline; with no start-up retry left, the supervisor stays down.
  await runtime.clock.advance(11_000, 1_000);
  const status = (await whenFailed(runtime.url)).status;
  assert.equal(status.runtime.failure.code, "RUNTIME_UNRESPONSIVE");
  assert.equal(status.runtime.failure.restart, null);
  const outage = (await diagnosticsOf(runtime.url)).outage;
  assert.equal(outage.retrying, false);
  assert.equal(outage.final, null);
});
