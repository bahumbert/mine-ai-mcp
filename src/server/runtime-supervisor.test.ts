import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test, { type TestContext } from "node:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { RUNTIME_RESTART_WINDOW_MS, type RestartSettings } from "./runtime-liveness.js";
import { INCIDENT_HISTORY_MS } from "../diagnostics/incident-recorder.js";
import { createFakeRuntimeChild } from "../test-support/fake-runtime-child.js";
import { createFakeClock } from "../test-support/fake-bot/fake-clock.js";
import {
  errorMessageOf,
  eventsOf,
  executable,
  fakeSupervised,
  fastDeadlines,
  fastRestart,
  hangNewest,
  mcpCall,
  stateOf,
  supervised,
  whenFailed,
  whenHealthy,
  whenReported,
  type FakeSupervised,
} from "../test-support/supervised-runtime.js";
import { setImmediate as nextTurn } from "node:timers/promises";

/** The original shared-pause case's 2.5 s blind gap and 100 ms offset, now advanced explicitly. */
const SUPERVISOR_PAUSE_MS = 2_500;
const SUPERVISOR_PAUSE_DELAY_MS = 100;
/** The liveness deadline of the two pause tests below. */
const PAUSE_TEST_UNRESPONSIVE_MS = 1_500;

/**
 * One late watchdog tick models the supervisor's blind gap. A child resumes either within or past the fresh window.
 */
async function pauseBothLoopsUntilRuntimeBack(runtime: Awaited<ReturnType<typeof fakeSupervised>>, pauseMs: number) {
  const { clock, fake, url } = runtime;
  const heartbeatMs = 250;
  const blindGap = heartbeatMs + SUPERVISOR_PAUSE_MS;
  await clock.advance(blindGap, blindGap);
  assert.equal(await stateOf(url), "ready", "a late tick starts a fresh window");
  const paused = await (await fetch(`${url}/diagnostics/runtime`)).json();
  assert.equal(paused.heartbeatAgeMs, blindGap);
  if (pauseMs - blindGap >= PAUSE_TEST_UNRESPONSIVE_MS) {
    await clock.advance(PAUSE_TEST_UNRESPONSIVE_MS - 1);
    assert.equal(await stateOf(url), "ready", "the entire fresh liveness window must elapse before failure");
    await clock.advance(1);
    await whenFailed(url);
  } else {
    await clock.advance(pauseMs - blindGap);
    fake.beat();
  }
  return (await fetch(`${url}/diagnostics/runtime`)).json();
}

test(
  "a shared scheduling pause gets a fresh liveness window when the supervisor resumes",
  async (t) => {
    // The child pauses 3 s, the supervisor 2.5 s: past its 1.5 s deadline, so it sees its own blind gap. The child
    // resumes half a second after it, inside the fresh 1.5 s window. The supervisor cannot diagnose a child-only hang
    // during its own blind gap.
    const runtime = await fakeSupervised(t, "observer-stall", { deadlines: { startupMs: 10_000, unresponsiveMs: PAUSE_TEST_UNRESPONSIVE_MS } });
    const { url } = runtime;
    await whenHealthy(url);

    const diagnostics = await pauseBothLoopsUntilRuntimeBack(runtime, 3_000);

    assert.equal(diagnostics.state, "ready", "The supervisor must not blame the child for its own blind gap.");
    assert.equal((await fetch(`${url}/health`)).status, 200);
    assert.ok(
      diagnostics.heartbeatAgeMs < 1000,
      "Fresh child heartbeats must resume after the supervisor can observe them.",
    );
  },
);

test(
  "a runtime still paused when the fresh liveness window after the supervisor's blind gap ends is declared hung",
  async (t) => {
    // The child pauses 5 s: 2.4 s after the supervisor resumes, past the fresh 1.5 s window.
    const runtime = await fakeSupervised(t, "observer-stall-hang", { deadlines: { startupMs: 10_000, unresponsiveMs: PAUSE_TEST_UNRESPONSIVE_MS } });
    const { url, clock } = runtime;
    await whenHealthy(url);

    const pausedAt = clock.now();
    const diagnostics = await pauseBothLoopsUntilRuntimeBack(runtime, 5_000);
    const failedSeenAfterMs = clock.now() - pausedAt;

    assert.equal(diagnostics.state, "failed");
    const { runtime: failedRuntime } = await (await fetch(`${url}/health`)).json();
    assert.equal(failedRuntime.failure.code, "RUNTIME_UNRESPONSIVE");
    const records = await readFile(failedRuntime.failure.incident.artifact.path, "utf8");
    const resumed = records.trim().split("\n").map((line) => JSON.parse(line)).find((row) => row.kind === "supervisor_observation_resumed");
    assert.equal(resumed.supervisorTickDelayMs, SUPERVISOR_PAUSE_MS);
    assert.equal(resumed.heartbeatAgeMs, 250 + SUPERVISOR_PAUSE_MS);
    // Timed here, not read from the message ("absent for N ms" counts from the last heartbeat the supervisor holds, and
    // one drained at its resume is as late as the resume itself): the failure may come no sooner than the supervisor's
    // own pause plus the fresh window after it, whichever heartbeat it holds.
    const freshWindowEndsMs = SUPERVISOR_PAUSE_DELAY_MS + SUPERVISOR_PAUSE_MS + PAUSE_TEST_UNRESPONSIVE_MS;
    assert.ok(failedSeenAfterMs >= freshWindowEndsMs, `Declared after the fresh window (${freshWindowEndsMs} ms after the pause), not at the first tick: failed seen after ${Math.round(failedSeenAfterMs)} ms.`);
  },
);

/** The attribution test's incident ring age, short so the rows age out in seconds of fake clock; the child waits it too (`historyMs`). */
const SHORT_HISTORY_MS = 3_000;

test(
  "retains active request and restored phase after the client and entry event are gone",
  async (t) => {
    const { url, clock, fake, directory } = await fakeSupervised(t, "attribution", { historyMs: SHORT_HISTORY_MS });
    // The runtime beats every 250 ms of the clock the watchdog ticks on; the beat is a no-op once the child is silent.
    t.after(clock.every(() => fake.beat(), 250));
    await whenHealthy(url);
    assert.equal(await (await fetch(`${url}/background`)).text(), "accepted");
    fake.beat();
    const diagnostics = await whenReported(url);
    assert.equal(diagnostics.activity.active[0].owner.requestId, 812);
    assert.ok(diagnostics.heartbeat.memory.rss > 0);

    // The ring holds the transitions before they age: a fault capture now carries them.
    fake.fault(aFault("before ageing"));
    const [early] = await processFaultIncidents(directory);
    assert.ok(early!.some((row) => row.kind === "execution"), "The ring held the original transitions.");

    // The runtime wedges on its own timer, after the ring's age; the supervisor then declares the failure itself.
    await clock.advance(SHORT_HISTORY_MS + 2_000 - 250, 250);
    assert.equal(await stateOf(url), "ready", "The runtime wedges only after the ring's age.");
    // Last beat at 5 000 ms, failure at 6 000 ms of clock.
    await clock.advance(250 + fastDeadlines.unresponsiveMs + 250, 250);
    const { httpStatus, status } = await whenFailed(url);

    assert.equal(httpStatus, 503);
    const reference = status.runtime.failure.incident;
    assert.equal(status.runtime.failure.actionId, "background-action-812");
    assert.equal(status.runtime.failure.activity.active[0].owner.requestId, 812);
    assert.equal(reference.requestId, 812);
    const records = (await readFile(reference.artifact.path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(records[0].requestId, 812);
    assert.equal(records[0].history.durationMs, SHORT_HISTORY_MS, "The option reaches the supervisor's ring.");
    assert.ok(!records.some((row) => row.kind === "execution"), "The original transitions have aged out.");
    const failure = records.find((row) => row.kind === "runtime_failure");
    assert.equal(failure.activity.active.length, 1);
    assert.equal(failure.activity.active[0].owner.operation, "navigate");
    assert.equal(failure.activity.active[0].activePhase, "route", "Nested return must restore the outer phase.");
    assert.ok(
      failure.pending.every(
        (entry: { tool: string | null; path: string }) => entry.tool === null && entry.path === "/health",
      ),
    );
  },
);

for (const fault of ["hang", "microtask", "sse-hang", "crash"] as const) {
  test(`supervisor returns a saved failure when the runtime ${fault}s`, async (t) => {
    const { url, fake, clock } = await fakeSupervised(t, fault);
    await whenHealthy(url);

    const request = fetch(`${url}/${fault}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 73, method: "tools/call", params: { name: fault } }),
    });
    await fake.arrived(`/${fault}`);
    if (fault !== "crash") await clock.advance(1_250);
    await whenFailed(url);
    const response = await request;
    const body = await response.text();
    assert.equal(response.status, 200, "MCP errors must remain protocol responses, not transport errors.");
    assert.match(body, fault === "crash" ? /RUNTIME_EXITED/ : /RUNTIME_UNRESPONSIVE/);
    assert.match(body, /"id":73/);

    const health = await fetch(`${url}/health`);
    assert.equal(health.status, 503);
    const status = await health.json();
    assert.equal(status.runtime.state, "failed");
    assert.ok(Number.isFinite(Date.parse(status.runtime.failure.observedAt)));
    assert.match(status.runtime.failure.message, /\[RUNTIME_STOPPED\]/);
    assert.equal(status.runtime.failure.incident.artifact.kind, "written");
    const incident = await readFile(status.runtime.failure.incident.artifact.path, "utf8");
    assert.equal(
      JSON.parse(incident.split("\n")[0]).history.durationMs,
      INCIDENT_HISTORY_MS,
      "Without the option the ring keeps production's age.",
    );
    assert.equal(INCIDENT_HISTORY_MS, 20_000);
    assert.match(incident, /runtime_failure/);
    assert.match(incident, /"tool":"(?:hang|microtask|sse-hang|crash)"/);
    if (fault !== "crash") assert.match(incident, /fault_injection/);

    const subsequent = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 74, method: "tools/list" }),
    });
    assert.equal(subsequent.status, 200);
    assert.match(await subsequent.text(), /"id":74/);
  });
}

test("a long operation with a live event loop is not timed out", async (t) => {
  // The operation (2 s) outlasts the silence deadline (1 s).
  const { supervisor, url, fake, clock } = await fakeSupervised(t, "healthy", { slowMs: 2_000 });
  await whenHealthy(url);

  const cancellation = new AbortController();
  const cancelled = fetch(`${url}/slow`, { signal: cancellation.signal });
  await fake.arrived("/slow");
  cancellation.abort();
  await assert.rejects(cancelled);

  assert.equal((await fetch(`${url}/health`)).status, 200, "Client cancellation must not kill a healthy runtime.");
  // The forwarded request is present before watchdog time moves beyond its liveness deadline.
  const finished = fetch(`${url}/slow`);
  await fake.arrived("/slow");
  const removeBeat = clock.every(() => fake.beat(), 250);
  await clock.advance(2_000);
  removeBeat();
  assert.equal(await (await finished).text(), "finished");
  assert.equal((await fetch(`${url}/health`)).status, 200);
  await supervisor.close();
  assert.ok(supervisor.child.exitCode !== null || supervisor.child.signalCode !== null, "close must reap its runtime.");
});

// limit: 49 ms measured n=10 at load 25-26, 2026-11-22
test("a runtime launch failure stays observable and can be closed", { timeout: 1_000 }, async (t) => {
  // A window of 0 restarts nothing, a start-up included: the launch failure is final at once.
  const { supervisor, url } = await supervised(
    t,
    "launch-failure",
    (directory) => ({ executable: path.join(directory, "missing-runtime-executable"), args: [] }),
    undefined,
    0,
  );

  const { status } = await whenFailed(url);
  assert.match(JSON.stringify(status), /RUNTIME_EXITED/);

  await Promise.all([supervisor.close(), supervisor.close()]);
});

test("a runtime silent before ready for longer than the heartbeat deadline is not killed", async (t) => {
  // Live 2026-10-11: a host was killed at start while its module graph loaded.
  const { url, clock, fake } = await fakeSupervised(t, "slow-start", { startReady: false, deadlines: { startupMs: 4_000, unresponsiveMs: 1_000 } });
  await clock.advance(1_500);
  assert.equal(await stateOf(url), "starting");
  await fake.ready();
  await whenHealthy(url);
  assert.equal((await fetch(`${url}/health`)).status, 200);
});

test("a runtime silent past the startup deadline before ready is killed as unresponsive", async (t) => {
  const { url, clock } = await fakeSupervised(t, "stuck-start", { startReady: false, deadlines: { startupMs: 2_000, unresponsiveMs: 1_000 } });
  await clock.advance(2_000);
  const { status } = await whenFailed(url);
  assert.match(JSON.stringify(status), /RUNTIME_UNRESPONSIVE/);
});

test("a start-up that stays silent past its deadline is killed and started again after the start-up delay", async (t) => {
  const runtime = await fakeSupervised(t, "stuck-start-retry", {
    startReady: false,
    autoReady: false,
    restartWindowMs: RUNTIME_RESTART_WINDOW_MS,
    deadlines: { startupMs: 2_000, unresponsiveMs: 1_000 },
  });
  const { url, clock, children } = runtime;
  await clock.advance(2_000);
  await whenStartRetryArmed(url);
  assert.equal((await restartsOf(url)).startRetries, 1, "the silent start-up counts as a failed start-up");
  assert.equal(children.length, 1, "no spawn before the start-up delay");
  await clock.advance(30_000);
  assert.equal(children.length, 2, "the retry spawns after 30 s");
  await children.at(-1)!.ready();
  await whenHealthy(url);
});

test("a ready runtime's heartbeat deadline counts from ready, not from the silence before it", async (t) => {
  // The silence before ready (1.5 s) is past the 1 s heartbeat deadline, so the last heartbeat the supervisor holds is
  // from its own start. Kept, it would declare the runtime hung at the first watchdog tick after ready.
  const { supervisor, url, clock, fake } = await fakeSupervised(t, "ready-clock", { startReady: false, deadlines: { ...fastDeadlines, heartbeatMs: 1 } });
  await clock.advance(1_500);
  await fake.ready();
  await clock.advance(500);
  assert.equal(await stateOf(url), "ready", "Half the heartbeat deadline after ready the runtime is still ready: the clock starts at ready.");
  await clock.advance(499);
  assert.equal(await stateOf(url), "ready");
  await clock.advance(2);
  const { status } = await whenFailed(url);
  assert.match(JSON.stringify(status), /RUNTIME_UNRESPONSIVE/);
  assert.deepEqual(fake.kills, ["SIGKILL"]);
  await supervisor.close();
  assert.equal(clock.pendingTimers(), 0);
});

test("a heartbeat at 900 ms resets the window", async (t) => {
  const clock = createFakeClock({ mode: "manual" });
  const fake = createFakeRuntimeChild();
  const { url } = await supervised(t, "fake-beat", undefined, fastDeadlines, null, undefined, { clock, spawnRuntime: () => fake });
  t.after(() => fake.close());
  await fake.ready();
  await clock.advance(900);
  fake.beat();
  await clock.advance(999);
  assert.equal(await stateOf(url), "ready");
});

/** The restart waits of `fastRestart` and `waiting` below end within this much clock (their longest is 2 000 ms): a restart that is going to happen has happened by then. */
const PAST_ANY_RESTART_WAIT_MS = 10_000;

const mcpListCall = (url: string, id: number) =>
  fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" }),
  });
/**
 * After a failed start-up, wait for `starting` before the clock moves: the retry's timer is set only once the incident
 * is written (`failing` until then). Call only once the failure is decided (suite red 2026-12-24).
 */
const whenStartRetryArmed = async (url: string) => { while ((await stateOf(url)) !== "starting") await nextTurn(); };
const restartsOf = async (url: string) => (await (await fetch(`${url}/diagnostics/runtime`)).json()).restarts;
/** The restart decision of the rule `window` for the failure `/health` shows: the `restart` of its `runtime_failure` incident row. */
async function decisionOf(status: { runtime: { failure: { incident: { artifact: { path: string } } } } }): Promise<unknown> {
  const records = (await readFile(status.runtime.failure.incident.artifact.path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  return records.filter((row) => row.kind === "runtime_failure").at(-1).restart;
}

/** The latest runtime child gets a call that never returns: after the silence deadline and a watchdog tick (1 250 ms of the clock) the supervisor declares it unresponsive and answers the call with the failure. */
async function hangLatest(runtime: Awaited<ReturnType<typeof fakeSupervised>>, id: number): Promise<string> {
  const { url, clock, children } = runtime;
  const request = mcpCall(url, id, "hang");
  await children.at(-1)!.arrived("/hang");
  await clock.advance(1_250);
  return (await request).text();
}

/** After a failure: the clock runs through the restart wait until the `count`-th runtime child is the one answering as ready. */
async function untilRestarted(runtime: Awaited<ReturnType<typeof fakeSupervised>>, count: number): Promise<void> {
  const { url, clock, children } = runtime;
  while (children.length < count || (await stateOf(url)) !== "ready") await clock.advance(250);
}

// limit: 2 936 ms measured n=10 at load 25-26, 2026-11-22
test("a runtime killed as unresponsive is started again; a second failure inside healthyMs restarts it again and answers", { timeout: 6_000 }, async (t) => {
  const { supervisor, url, lines } = await supervised(t, "restart-twice", undefined, fastDeadlines, fastRestart);
  await whenHealthy(url);
  const firstPid = supervisor.child.pid;
  assert.match(await (await mcpCall(url, 91, "hang")).text(), /RUNTIME_UNRESPONSIVE/, "the call that met the hang is answered with the failure");
  await whenHealthy(url);
  assert.notEqual(supervisor.child.pid, firstPid, "the restarted child is a new process");
  const reply = await (await mcpCall(url, 92, "hang")).text();
  // Read from the reply, not from /health: the wait is 100-200 ms. The first child's exit, seen while the supervisor
  // was failed, did not count as a failure: this one is attempt 2, not a give-up.
  assert.match(reply, /starts again at .* \(restart 2 of 2\)/);
  const { data } = JSON.parse(reply).error;
  assert.equal(data.restart.attempt, 2);
  // server-metrics.py parses `"code":"RUNTIME_UNRESPONSIVE","observedAt"` from the printed failure.
  const keys = Object.keys(data);
  assert.deepEqual(keys[0] === "actionId" ? keys.slice(1, 3) : keys.slice(0, 2), ["code", "observedAt"]);
  assert.equal(keys.at(-1), "restart", "restart is the last field");

  await whenHealthy(url);
  assert.equal(await stateOf(url), "ready");
  const events = eventsOf(lines);
  assert.deepEqual(
    events.map((row) => `${row.event}:${row.attempt}`),
    ["restart_scheduled:1", "runtime_ready:1", "restart_scheduled:2", "runtime_ready:2"],
  );
  const [scheduled] = events;
  assert.deepEqual(Object.keys(scheduled!), [
    "instanceId", "event", "observedAt", "attempt", "of", "delayMs", "supervisorTickDelayMs", "maxTickDelayMs", "loadavg", "hostFreeMemMB",
  ]);
  assert.deepEqual(Object.keys(events[1]!), ["instanceId", "event", "observedAt", "attempt"]);
  assert.equal(scheduled!.instanceId, "restart-twice", "a line names its host: with the brain owning the hosts there is no host log per bot (spec D2)");
  assert.equal(scheduled!.of, 2);
  assert.equal((scheduled!.loadavg as number[]).length, 3);
  assert.ok((scheduled!.hostFreeMemMB as number) > 0);
  assert.ok(Number.isFinite(Date.parse(scheduled!.observedAt as string)));
});

test("a failure past the attempts stays down and says so", async (t) => {
  const runtime = await fakeSupervised(t, "restart-given-up", { deadlines: fastDeadlines, restart: fastRestart, historyMs: 120_000 });
  const { url, clock, children } = runtime;
  await whenHealthy(url);
  await hangLatest(runtime, 94);
  await untilRestarted(runtime, 2);
  await hangLatest(runtime, 95);
  await untilRestarted(runtime, 3);
  const reply = JSON.parse(await hangLatest(runtime, 96));
  assert.match(reply.error.message, /stays down after 2 restarts in a row without 1 min of play: restart the host/);
  assert.equal(reply.error.data.restart, null);

  await whenFailed(url);
  await clock.advance(PAST_ANY_RESTART_WAIT_MS);
  assert.equal(children.length, 3, "no runtime was started after the give-up");
  const status = await (await fetch(`${url}/health`)).json();
  assert.equal(status.runtime.state, "failed");
  const records = (await readFile(status.runtime.failure.incident.artifact.path, "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.filter((row) => row.kind === "runtime_restarted").length, 2);
  // The next call is answered with the failure, not hung.
  const afterwards = await mcpListCall(url, 93);
  assert.match(await afterwards.text(), /stays down after 2 restarts/);
  // The brain reads the mark: a body that stays down for good is stopped under either rule.
  assert.match(reply.error.message, /\[RUNTIME_STOPPED\]/);
});

test("failures 2 and 3 inside the window are restarted; the fourth stays down with [RUNTIME_STOPPED]", async (t) => {
  const runtime = await fakeSupervised(t, "restart-budget", { restartWindowMs: RUNTIME_RESTART_WINDOW_MS });
  const { url, clock, children } = runtime;
  t.after(clock.every(() => children.at(-1)!.beat(), 250));
  await whenHealthy(url);
  for (let hang = 1; hang <= 3; hang++) {
    assert.match(await hangNewest(runtime, 90 + hang), new RegExp(`the runtime is being started again \\(restart ${hang} of 3 in 600 s\\)`));
  }
  assert.match(
    await hangNewest(runtime, 94),
    /^\[RUNTIME_UNRESPONSIVE\].*\[RUNTIME_STOPPED\] the runtime will not be started again: 3 restarts in the last 600 s\. Restart the host\./,
  );
  const { httpStatus, status } = await whenFailed(url);
  assert.equal(httpStatus, 503);
  assert.equal(status.runtime.state, "failed");
  // The failure's `restart` says when the runtime starts again (null: it stays down); the rule's decision is in the incident row.
  assert.equal(status.runtime.failure.restart, null);
  assert.match(await errorMessageOf(await mcpListCall(url, 95)), /\[RUNTIME_STOPPED\] the runtime will not be started again: 3 restarts/);
  assert.deepEqual(await decisionOf(status), { next: "none", after: "stall", used: 3, budget: 3, windowMs: 600_000, delayMs: 0 });
});

/** A supervisor allowing one stall restart per 10 s window; its child beats on the clock, so only the hangs fail. */
async function oneRestartPer10s(t: TestContext, instanceId: string): Promise<FakeSupervised> {
  const runtime = await fakeSupervised(t, instanceId, { restartWindowMs: 10_000, restartsPerWindow: 1 });
  t.after(runtime.clock.every(() => runtime.children.at(-1)!.beat(), 250));
  await whenHealthy(runtime.url);
  assert.match(await hangNewest(runtime, 91), /\(restart 1 of 1 in 10 s\)/);
  return runtime;
}

// The watchdog decides on its 250 ms tick, so a hang started 9 999 ms after the restart is decided about 9 750 ms after
// it (inside the 10 s window); a hang started 10 751 ms after is decided past it (outside).
test("a failure decided inside the window still counts against the budget of one", async (t) => {
  const runtime = await oneRestartPer10s(t, "window-inside");
  await runtime.clock.advance(9_999 - 1_250);
  assert.match(
    await hangNewest(runtime, 92),
    /^\[RUNTIME_UNRESPONSIVE\].*\[RUNTIME_STOPPED\] the runtime will not be started again: 1 restarts in the last 10 s\. Restart the host\./,
  );
});

test("a failure decided after the window has passed is restarted again: the old restart no longer counts", async (t) => {
  const runtime = await oneRestartPer10s(t, "window-outside");
  await runtime.clock.advance(10_751 - 1_250);
  assert.match(await hangNewest(runtime, 92), /\(restart 1 of 1 in 10 s\)/);
});

/** A ready runtime hangs once: its restart is spawned and left unready (the start-up tests' first step). */
async function restartLeftUnready(runtime: Pick<FakeSupervised, "url" | "clock" | "children">): Promise<void> {
  const request = mcpCall(runtime.url, 91, "hang");
  await runtime.children.at(-1)!.arrived("/hang");
  await runtime.clock.advance(1_250);
  assert.match(await errorMessageOf(await request), /\(restart 1 of 3 in 600 s\)/);
}

test("a child that exits while starting is started again after the start-up delay", async (t) => {
  const runtime = await fakeSupervised(t, "start-retry", { restartWindowMs: RUNTIME_RESTART_WINDOW_MS, autoReady: false });
  const { url, clock, children } = runtime;
  await whenHealthy(url);
  await restartLeftUnready(runtime);
  children.at(-1)!.exit(1, null); // A start-up failure: the restarted child dies before `ready`.
  await whenStartRetryArmed(url);
  assert.equal((await mcpListCall(url, 92)).status, 503, "a call during the start-up delay is answered 503");
  assert.equal((await restartsOf(url)).startRetries, 1);
  await clock.advance(29_999);
  assert.equal(children.length, 2, "no spawn before the start-up delay");
  await clock.advance(1);
  assert.equal(children.length, 3, "the retry spawns at 30 s");
  await children.at(-1)!.ready();
  await whenHealthy(url);
  assert.equal((await restartsOf(url)).startRetries, 0, "a ready resets the start-up count");
});

test("a window of 0 restarts no start-up either: the first failed start-up is final", async (t) => {
  const runtime = await fakeSupervised(t, "window-zero-start", { startReady: false, deadlines: { startupMs: 2_000, unresponsiveMs: 1_000 } });
  const { url, clock, children } = runtime;
  await clock.advance(2_000);
  const { status } = await whenFailed(url);
  assert.equal(status.runtime.failure.restart, null);
  assert.deepEqual(await decisionOf(status), { next: "none", after: "start-up", used: 1, budget: 3, windowMs: 0, delayMs: 30_000 });
  assert.match(JSON.stringify(status), /\[RUNTIME_STOPPED\]/);
  await clock.advance(60_000);
  assert.equal(children.length, 1, "no spawn: a window of 0 never restarts");
});

test("a killed child's late exit during a start-up delay is not a second failed start-up", async (t) => {
  // The killed child has not exited yet (a stub kill): its exit event comes after the failure is decided, while the retry waits.
  const runtime = await fakeSupervised(t, "late-exit", {
    startReady: false,
    autoReady: false,
    restartWindowMs: RUNTIME_RESTART_WINDOW_MS,
    deadlines: { startupMs: 2_000, unresponsiveMs: 1_000 },
  });
  const { url, clock, children } = runtime;
  const killed = children[0]!;
  killed.kill = () => true;
  await clock.advance(2_000);
  await whenStartRetryArmed(url);
  killed.exit(null, "SIGKILL");
  assert.equal((await restartsOf(url)).startRetries, 1, "the late exit is not a second failed start-up");
  await clock.advance(30_000);
  assert.equal(children.length, 2, "one retry spawns after 30 s");
  await clock.advance(30_000);
  assert.equal(children.length, 2, "no second retry is left pending");
});

test("four failed start-ups in a row are final", async (t) => {
  const runtime = await fakeSupervised(t, "start-final", { restartWindowMs: RUNTIME_RESTART_WINDOW_MS, autoReady: false });
  const { url, clock, children } = runtime;
  await whenHealthy(url);
  await restartLeftUnready(runtime);
  for (let failure = 1; failure <= 3; failure++) {
    children.at(-1)!.exit(1, null);
    await whenStartRetryArmed(url);
    await clock.advance(30_000);
  }
  children.at(-1)!.exit(1, null);
  const { status } = await whenFailed(url);
  assert.equal(children.length, 5, "three retries spawned three children after the first");
  assert.equal(status.runtime.failure.code, "RUNTIME_EXITED");
  assert.match(
    status.runtime.failure.message,
    /\[RUNTIME_STOPPED\] the runtime will not be started again: 4 failed start-ups in a row\. Restart the host\.$/,
  );
  assert.equal((await restartsOf(url)).used, 1, "the stall budget is untouched by start-ups");
});

test("a stop during a start-up delay spawns nothing", async (t) => {
  const runtime = await fakeSupervised(t, "start-stop", { restartWindowMs: RUNTIME_RESTART_WINDOW_MS, autoReady: false });
  const { supervisor, url, clock, children } = runtime;
  await whenHealthy(url);
  await restartLeftUnready(runtime);
  children.at(-1)!.exit(1, null);
  await whenStartRetryArmed(url);
  await supervisor.close();
  await clock.advance(30_000);
  assert.equal(children.length, 2, "the close cancels the delayed spawn");
});

test("the calls pending at a final failure carry [RUNTIME_STOPPED]", async (t) => {
  const { url, clock, fake } = await fakeSupervised(t, "pending-stopped");
  await whenHealthy(url);
  const hung = mcpCall(url, 91, "hang");
  const streaming = fetch(`${url}/sse-hang`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 92, method: "tools/call", params: { name: "sse-hang" } }),
  });
  await fake.arrived("/hang");
  await fake.arrived("/sse-hang");
  await clock.advance(1_250);
  await whenFailed(url);
  assert.match(await errorMessageOf(await hung), /\[RUNTIME_STOPPED\] the runtime will not be started again: 0 restarts/);
  assert.match(await (await streaming).text(), /\[RUNTIME_STOPPED\]/);
});

test("/diagnostics/runtime reports the restarts", async (t) => {
  const runtime = await fakeSupervised(t, "restarts-report", { restartWindowMs: RUNTIME_RESTART_WINDOW_MS });
  t.after(runtime.clock.every(() => runtime.children.at(-1)!.beat(), 250));
  await whenHealthy(runtime.url);
  assert.match(await hangNewest(runtime, 91), /\(restart 1 of 3 in 600 s\)/);
  assert.deepEqual(await restartsOf(runtime.url), { used: 1, budget: 3, windowMs: 600_000, startRetries: 0 });
});

test("no restart option never restarts", async (t) => {
  // `restart: null` is the rule `delays` without settings; the helper's default is the rule `window` with a window of 0.
  const runtime = await fakeSupervised(t, "restart-null", { deadlines: fastDeadlines, restart: null });
  const { url, clock, children, lines } = runtime;
  await whenHealthy(url);
  const reply = JSON.parse(await hangLatest(runtime, 97));
  assert.match(reply.error.message, /runtime has been stopped and requires a restart\./);
  assert.equal(reply.error.data.restart, null);
  await whenFailed(url);
  await clock.advance(PAST_ANY_RESTART_WAIT_MS);
  assert.equal(await stateOf(url), "failed");
  assert.equal(children.length, 1, "no runtime was started after the failure");
  assert.deepEqual(eventsOf(lines), []);
});

test("a supervisor closed while a restart waits spawns nothing", async (t) => {
  const longWait = 2_000;
  const waiting: RestartSettings = { ...fastRestart, delays: [{ minMs: 0, maxMs: 0 }, { minMs: longWait, maxMs: longWait }] };
  const runtime = await fakeSupervised(t, "restart-close-waiting", { deadlines: fastDeadlines, restart: waiting });
  const { supervisor, clock, children } = runtime;
  await whenHealthy(runtime.url);
  await hangLatest(runtime, 101);
  await untilRestarted(runtime, 2);
  assert.match(await hangLatest(runtime, 102), /\(restart 2 of 2\)/);
  const killed = supervisor.child;
  await supervisor.close();
  await clock.advance(longWait + 500);
  assert.equal(supervisor.child, killed, "no child was spawned after close");
  assert.equal(children.length, 2, "the restart wait ended with no start");
});

/** A runtime that reports ready on a port nobody serves and then ignores SIGTERM, as a runtime whose own close hangs. */
const sigtermIgnoringRuntime = (): { executable: string; args: string[] } => ({
  executable,
  args: ["-e", 'process.on("SIGTERM", () => {}); process.once("disconnect", () => process.exit(0)); process.send({ kind: "ready", port: 1 }); setInterval(() => {}, 1_000);'],
});

// limit: 270 ms measured n=10 at load 25-26, 2026-11-22
test("a runtime that ignores SIGTERM is killed once the kill grace has passed", { timeout: 1_000 }, async (t) => {
  const { supervisor, url } = await supervised(t, "kill-grace", sigtermIgnoringRuntime, { startupMs: 60_000, unresponsiveMs: 60_000, killGraceMs: 200 });
  while ((await stateOf(url)) !== "ready") await nextTurn();
  // The 200 ms kill grace of a real process is the subject: `close` returns only once it was killed, so the test's own limit above is its bound.
  await supervisor.close();
  assert.ok(supervisor.child.exitCode !== null || supervisor.child.signalCode !== null, "close must reap the runtime that ignored SIGTERM");
});

test("the watchdog judges the runtime only on its own ticks, every heartbeatMs", async (t) => {
  // A watchdog interval past the silence deadline: a gap of one interval is the watchdog's own rhythm, not a blind gap.
  const { url, clock, fake } = await fakeSupervised(t, "heartbeat-interval", { deadlines: { startupMs: 10_000, unresponsiveMs: 500, heartbeatMs: 3_000 } });
  const started = clock.now();
  await whenHealthy(url);
  const request = mcpCall(url, 98, "hang");
  await fake.arrived("/hang");
  await clock.advance(2_999);
  assert.equal(await stateOf(url), "ready");
  await clock.advance(1);
  await whenFailed(url);
  assert.match(await (await request).text(), /RUNTIME_UNRESPONSIVE/);
  const declaredAfterMs = clock.now() - started;
  assert.ok(declaredAfterMs >= 2_950, `the hang was declared ${Math.round(declaredAfterMs)} ms after start, before the first 3 s tick`);
});

// limit: 1 333 ms measured n=10 at load 25-26, 2026-11-22
test("a supervisor stopped during a restart leaves no runtime behind", { timeout: 3_000 }, async (t) => {
  const { supervisor, url } = await supervised(t, "restart-stop", undefined, fastDeadlines, fastRestart);
  await whenHealthy(url);
  await mcpCall(url, 95, "hang");
  // Right after the hang reply `supervisor.child` is still the killed one: close only once the restarted child spawned.
  while (!["starting", "ready"].includes(await stateOf(url))) await nextTurn();
  const restarted = supervisor.child;
  await supervisor.close();
  assert.ok(restarted.exitCode !== null || restarted.signalCode !== null, "close must reap the restarted runtime");
});

test("a restarted runtime that misses its start-up deadline is restarted again", async (t) => {
  // Run 34 (Tom, Vex): the restarted runtime was silent 30073 / 30022 ms, the start-up deadline, and stayed down.
  // Start 2 (the first restart) never reports ready; start 3 does.
  const { url, clock, children, lines } = await fakeSupervised(t, "restart-startup-miss", {
    deadlines: { startupMs: 6_000, unresponsiveMs: 1_000 },
    restart: { ...fastRestart, attempts: 4 },
    silentStart: (start) => start === 2,
  });
  await whenHealthy(url);
  const request = mcpCall(url, 103, "hang");
  await children[0]!.arrived("/hang");
  await clock.advance(1_250);
  await request;
  while (children.length < 3 || (await stateOf(url)) !== "ready") await clock.advance(500);
  assert.equal(children.length, 3);
  assert.ok(eventsOf(lines).some((row) => row.event === "restart_scheduled" && row.attempt === 2), "the start-up miss was attempt 2");
});

const aFault = (message: string) => ({ kind: "unhandled_rejection" as const, message, stack: null, observedAt: new Date().toISOString(), repeats: 0 });

type IncidentRecord = Record<string, any>;
/** The records of each incident file in the directory that holds a `process_fault` record, waited for up to 5 s. */
async function processFaultIncidents(directory: string, wanted = 1): Promise<IncidentRecord[][]> {
  const deadline = performance.now() + 5_000;
  for (;;) {
    const incidents: IncidentRecord[][] = [];
    for (const name of await readdir(directory).catch(() => [] as string[])) {
      const records: IncidentRecord[] = (await readFile(path.join(directory, name), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      if (records.some((row) => row.kind === "process_fault")) incidents.push(records);
    }
    if (incidents.length >= wanted || performance.now() > deadline) return incidents;
    await nextTurn();
  }
}

test("a fault message from the runtime records a process_fault incident", async (t) => {
  const { url, directory } = await fakeSupervised(t, "fault-ready");
  await whenHealthy(url);
  await fetch(`${url}/fault`);

  const [incident] = await processFaultIncidents(directory);
  assert.ok(incident, "an incident with a process_fault record was written");
  const record = incident.find((row) => row.kind === "process_fault")!;
  assert.equal(record.fault.message, "raised while ready");
  assert.equal(record.origin, "runtime");
  assert.equal((await fetch(`${url}/health`)).status, 200, "a fault is recorded, the runtime keeps serving");
  assert.equal(await stateOf(url), "ready");
});

test("a fault while an action runs names that request in the incident", async (t) => {
  const { url, directory } = await fakeSupervised(t, "fault-request");
  await whenHealthy(url);
  await fetch(`${url}/fault-during-request`);

  const [incident] = await processFaultIncidents(directory);
  assert.equal(incident?.[0]?.requestId, 812);
});

test("a fault reported before the runtime is ready is recorded without a request", async (t) => {
  const { url, directory, fake } = await fakeSupervised(t, "fault-start", { startReady: false });
  fake.fault(aFault("raised before ready"));
  await fake.ready();
  await whenHealthy(url);

  const [incident] = await processFaultIncidents(directory);
  assert.equal(incident?.[0]?.requestId, null);
  assert.equal(incident?.find((row) => row.kind === "process_fault")?.fault.message, "raised before ready");
  assert.equal(await stateOf(url), "ready");
});

test("two distinct faults are both recorded", async (t) => {
  const { url, directory, clock } = await fakeSupervised(t, "fault-twice");
  await whenHealthy(url);
  await fetch(`${url}/fault-twice`);

  await clock.advance(500);
  const messages = (await processFaultIncidents(directory, 2)).flat().filter((row) => row.kind === "process_fault").map((row) => row.fault.message);
  assert.ok(messages.includes("first distinct fault"), `recorded: ${messages.join(", ")}`);
  assert.ok(messages.includes("second distinct fault"), `recorded: ${messages.join(", ")}`);
});

test("a fault reported by the supervisor's own process is recorded as such", async (t) => {
  const { supervisor, url, directory } = await fakeSupervised(t, "fault-own");
  await whenHealthy(url);
  supervisor.reportProcessFault(aFault("host promise rejected"));

  const [incident] = await processFaultIncidents(directory);
  const record = incident?.find((row) => row.kind === "process_fault");
  assert.equal(record?.origin, "supervisor");
  assert.equal(record?.fault.message, "host promise rejected");
});

test("a fault reported after the supervisor closed writes no new incident", async (t) => {
  const { supervisor, url, directory, clock } = await fakeSupervised(t, "fault-closed");
  await whenHealthy(url);
  await supervisor.close();
  const before = (await readdir(directory).catch(() => [] as string[])).length;
  assert.doesNotThrow(() => supervisor.reportProcessFault(aFault("late")));
  await clock.advance(300);
  assert.equal((await readdir(directory).catch(() => [] as string[])).length, before);
});

/** Each restart rule with the restart sentence its first hang is answered with. */
const SPAWN_THROWS_CASES = [
  { rule: "window", restart: RUNTIME_RESTART_WINDOW_MS, sentence: /being started again \(restart 1 of 3/ },
  { rule: "delays", restart: fastRestart, sentence: /RUNTIME_UNRESPONSIVE.*starts again at .* \(restart 1 of 2\)/ },
] as const;

for (const { rule, restart, sentence } of SPAWN_THROWS_CASES) test(`a restart whose spawn throws leaves the supervisor failed with RUNTIME_RESTART_FAILED, not failing (rule ${rule})`, async (t) => {
  let starts = 0;
  const clock = createFakeClock({ mode: "manual" });
  const fake = createFakeRuntimeChild();
  const { url } = await supervised(
    t,
    `restart-spawn-throws-${rule}`,
    undefined,
    fastDeadlines,
    restart,
    undefined,
    { clock, spawnRuntime: () => {
      if (starts++ > 0) throw new TypeError("runtime spawn failed");
      return fake;
    } },
  );
  t.after(() => fake.close());
  await fake.ready();
  await whenHealthy(url);
  const request = mcpCall(url, 96, "hang");
  await fake.arrived("/hang");
  await clock.advance(1_250);
  await whenFailed(url);
  assert.match(await (await request).text(), sentence, "the call that met the hang is answered with the failure and the restart decision");

  // Rule `delays`: the first `failed` is the scheduled wait; the spawn that throws comes after it.
  let body: string;
  do {
    await clock.advance(250);
    body = await (await fetch(`${url}/health`)).text();
  } while (!body.includes("RUNTIME_RESTART_FAILED"));
  assert.match(body, /"state":"failed"/);
  assert.match(body, /\[RUNTIME_RESTART_FAILED\].*\[RUNTIME_STOPPED\]/);
  const afterwards = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 97, method: "tools/list" }),
  });
  assert.match(await afterwards.text(), /\[RUNTIME_RESTART_FAILED\].*\[RUNTIME_STOPPED\]/, "later calls get the restart failure, not a hang");
});

test("the chat command routes answer 403 to a request whose Host is not local, even with the control header", async (t) => {
  const { url } = await fakeSupervised(t, "chat-commands-host");
  const status = (path: string, method: string, host: string) =>
    new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${url}${path}`, { method, headers: { host, "x-mine-ai-control": "1" } }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on("error", reject);
      request.end();
    });

  assert.equal(await status("/chat-commands", "GET", "evil.example"), 403);
  assert.equal(await status("/chat-commands/whisper", "POST", "evil.example:25575"), 403);
});
