// Actual directed YAML placement and scheduler arguments reach the native terminal producer.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { EventEmitter, getEventListeners } from "node:events";
import { watch } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { loadScenario, MinecraftServer, type ClientAhead } from "mine-labs";
import { runScenarioTrial } from "../../../node_modules/mine-labs/src/trial/run.ts";
import { createTerminalEvidence } from "../../../node_modules/mine-labs/src/trial/terminal-evidence.ts";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { createFakeServer } from "../../../src/test-support/fake-bot/fake-server.ts";
import { laneOf } from "../arena/lanes.ts";
import { settingsOf } from "../arena/settings.ts";
import { shiftScenario } from "../arena/shift-scenario.ts";
import { loadScenarioServerConfig } from "./config.ts";
import { FakeFactory } from "./fake-servers.ts";
import { placeScenario } from "./placement.ts";
import { ServerPool } from "./pool.ts";
import { Scheduler, type SubmissionEvent, type SubmissionHandle } from "./scheduler.ts";
import type { TrialRunInput } from "./trial.ts";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Construct the injected RCON boundary shared by isolated and overlapping trials. */
function dispatchServer(clock: FakeClock, rate: number, worldDir: string, failureSince: () => string | undefined = () => undefined) {
  const server = new MinecraftServer({ version: "1.21.4", host: "127.0.0.1", worldDir, gamePort: 0, rconPort: 0,
    rconPassword: "x", worldType: "flat", structures: false, operators: [] }, "unused.jar", () => {}, { gamePort: 0, rconPort: 0, release() {} });
  const serverClock = createFakeServer(clock, { ticksPerSecond: rate, startAge: 0 });
  server.rcon = { command: async (command: string) => command === "time query gametime" ? `The time is ${serverClock.gameTime}` : "",
    executeChecked: async () => "", playerOnline: async () => true, preparePlayerMetrics: async () => {},
    playerDeaths: async () => 0, countPlayerItems: async () => 1, transportFailures: 0, failureSince } as unknown as NonNullable<typeof server.rcon>;
  return { server, stop: () => serverClock.stop(), [Symbol.dispose]: () => serverClock.stop() };
}

for (const rate of [20, 10]) test(`dispatch RCON reads the shared clock without creating ticks at ${rate} tps`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  using rig = dispatchServer(clock, rate, "unused-world");
  const read = () => rig.server.rcon!.command("time query gametime");
  assert.equal(await read(), "The time is 0");
  assert.equal(await read(), "The time is 0");
  await clock.advance(1_000);
  assert.equal(await read(), `The time is ${rate}`);
  rig.stop();
  await clock.advance(1_000);
  assert.equal(await read(), `The time is ${rate}`);
});

/** Cancel and join submissions before stopping their pool, preserving any earlier error. */
function submissionCleanup(clock: FakeClock, pool: ServerPool, handles: SubmissionHandle[]): AsyncDisposable {
  return { async [Symbol.asyncDispose]() {
    await using _pool = { [Symbol.asyncDispose]: () => pool.stopAll() };
    await using _drain = { async [Symbol.asyncDispose]() {
      await clock.settle(Promise.all(handles.map(handle => handle.finished)), 70_000);
    } };
    for (const handle of handles) handle.cancel("test cleanup");
  } };
}

function client(events: string[], onStart: () => void): ClientAhead {
  const closed = Promise.withResolvers<void>();
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null });
  let sink: Parameters<ClientAhead["takeOver"]>[0];
  const send = (type: string, extra = {}) => sink({ stream: "stdout", line: JSON.stringify({ type, ...extra }) });
  child.stdin.on("data", data => {
    const command = JSON.parse(String(data));
    if (command.type === "init") send("ready");
    if (command.type === "arranged") send("prepared");
    if (command.type === "start") { events.push("start"); onStart(); send("finish", { completion: { status: "succeeded" } }); }
    if (command.type === "stop") { events.push("stop"); child.exitCode = 0; child.emit("exit", 0, null); child.stdin.end(); child.stdout.end(); child.stderr.end(); child.emit("close", 0, null); closed.resolve(); }
  });
  return { child: child as unknown as ClientAhead["child"], closed: closed.promise, spawnError: () => undefined,
    recentOutput: () => [], takeOver(next) { sink = next; return 0; } };
}

for (const rate of [20, 10]) for (const mode of ["normal", "abort", "transport", "deadline", "observer"] as const) test(`directed ${rate} tps ${mode} reaches native terminal with own-server ownership`, async () => {
  const scenario = await loadScenario(`tests/minecraft/scenarios/bucket/raised-step-fall-rescue-${rate}.yaml`);
  scenario.client.env.MINE_AI_RAISED_STEP_TERMINAL = "1";
  const placement = placeScenario(scenario, {});
  assert.equal(placement.kind, "own");
  if (placement.kind !== "own") throw new Error("directed scenario placed in a lane");
  assert.equal(placement.reusable, false); assert.equal(placement.exclusive, true);
  assert.match(placement.reason, /exclusive/u);
  assert.equal(settingsOf(scenario, {}).settings.tickRate, rate);
  assert.ok(scenario.setup.includes(`tick rate ${rate}`)); assert.ok(scenario.reset.includes(`tick rate ${rate}`));
  assert.equal(shiftScenario(scenario, laneOf(1)).ok, false);
  const root = await mkdtemp("/dev/shm/raised-step-dispatch-");
  try {
    await using _root = { [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) };
    const clock = createFakeClock({ mode: "mocked", startMs: 100_000 });
    using _timers = clock.install();
    const factory = new FakeFactory(), config = loadScenarioServerConfig({ MINE_AI_SCENARIO_MAX_PLAYERS: "12" });
    const pool = new ServerPool(factory, config, () => {}), events: SubmissionEvent[] = [], phases: string[] = [];
    let entered = Promise.withResolvers<TrialRunInput>();
    const requestSeen = Promise.withResolvers<void>();
    void requestSeen.promise.catch(() => {});
    let startedAt = 0;
    let requestText = "", finalText = "", ackText = "", observedSignal: AbortSignal | undefined, cancelSubmission = () => {};
    let closed: Promise<void> | undefined, observerError: unknown;
    const submissions: SubmissionHandle[] = [];
    await using _submissions = submissionCleanup(clock, pool, submissions);
    let settlements = 0;
    const scheduler = new Scheduler({
      pool, config, now: clock.now, log: () => {},
      runIo: { open: async () => ({ log: () => {}, close: async () => {} }), writeResult: async () => {} },
      runTrial: async input => {
        try {
          startedAt = clock.now();
          entered.resolve(input);
          observedSignal = input.signal; assert.equal(input.signal.aborted, false);
          const artifacts = join(input.runDir, "artifacts"); await mkdir(artifacts, { recursive: true });
          const worldDir = join(root, "world"); await mkdir(worldDir, { recursive: true });
          let transportFailure: string | undefined;
          using rig = dispatchServer(clock, rate, worldDir, () => transportFailure);
          const { server } = rig;
          const ahead = client(phases, () => { if (mode === "abort") cancelSubmission(); if (mode === "transport") transportFailure = "disconnected"; });
          closed = ahead.closed;
          let reading: Promise<void> | undefined;
          const watcher = watch(artifacts, (_event, name) => {
            if (name !== "trial-terminal-request.json" || reading) return;
            reading = (async () => {
              requestText = await readFile(join(artifacts, mode === "observer" ? "missing-request" : name), "utf8"); const request = JSON.parse(requestText);
              phases.push("cutoff");
              requestSeen.resolve();
              if (mode === "deadline") return;
              if (input.signal.aborted) return;
              ackText = JSON.stringify({ version: 1, token: request.token, runDir: resolve(input.runDir), scenario: request.scenario,
                requestDigest: digest(requestText), lastAdmissibleFrame: 1, lastAdmissiblePacket: 1, lastAdmissibleEpoch: 0, cutoffDigest: digest("sealed") });
              await writeFile(join(artifacts, "trial-terminal-ack.json.tmp"), ackText);
              await rename(join(artifacts, "trial-terminal-ack.json.tmp"), join(artifacts, "trial-terminal-ack.json"));
            })().catch(error => { observerError = error; cancelSubmission(); });
          });
          watcher.on("error", error => { observerError = error; cancelSubmission(); });
          await using _watcher = { async [Symbol.asyncDispose]() {
            try { watcher.close(); } finally { await reading; }
          } };
          let failed = false;
          try {
            const result = await runScenarioTrial({ ...input, server, clientProvider: () => ahead, arrangeSettleMs: 0, settle: async () => {} });
            if (mode === "transport") assert.fail("known transport loss must reject acquisition");
            return result;
          } catch (error) {
            failed = true;
            if (mode === "transport" && !input.signal.aborted) assert.match(String(error), /terminal acquisition unavailable/u);
            throw error;
          }
          finally {
            try { finalText = await readFile(join(artifacts, "trial-terminal.json"), "utf8"); }
            catch (error) {
              if (!failed) throw error;
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("terminal final read failed", error);
            }
          }
        } catch (error) { requestSeen.reject(error); throw error; }
      },
    });
    using _transportSamples = { [Symbol.dispose]: mode === "transport" ? clock.onSlice("server", () => {
      if (scheduler.queuedCount > 0 && scheduler.runningCount === 0) scheduler.onSample({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }, clock.now());
    }) : () => {} };
    const handle = scheduler.submit({ entries: [{ name: scenario.name!, scenario, placement }], repeat: 1, maxLanes: null,
      lock: false, hold: false, outDir: root, emit: event => events.push(event) });
    submissions.push(handle);
    void handle.finished.then(() => { settlements++; });
    cancelSubmission = () => handle.cancel(`control ${mode}`);
    scheduler.onSample({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }, 100_000);
    const input = await clock.settle(entered.promise, 10_000);
    assert.equal(input.arena, undefined); assert.equal(input.reuseServer, false);
    assert.equal(input.scenario.client.env.MINE_AI_RAISED_STEP_TERMINAL, "1");
    assert.equal(settingsOf(input.scenario, {}).settings.tickRate, rate);
    if (mode === "deadline") {
      await clock.settle(requestSeen.promise, 10_000);
      const bound = 10_000 * (20 / rate) * 2 + config.trialSlackMs;
      await clock.advance(startedAt + bound - clock.now() - 1, startedAt + bound - clock.now() - 1);
      assert.equal(input.signal.aborted, false);
      await clock.advance(1);
      assert.equal(input.signal.aborted, true);
      assert.equal(input.signal.reason, "wall-clock bound");
    }
    const summary = await clock.settle(handle.finished, mode === "transport" ? 20_000 : 10_000);
    if (mode === "observer") assert.match(String(observerError), /ENOENT/u);
    else if (observerError !== undefined) throw observerError;
    assert.ok(closed); await clock.settle(closed, 10_000);
    assert.equal(summary.passed, mode === "normal" ? 1 : 0); assert.equal(factory.requests.length, mode === "transport" ? 2 : 1);
    assert.equal(phases.filter(phase => phase === "stop").length, mode === "transport" ? 2 : 1);
    const final = JSON.parse(finalText);
    assert.equal(final.qualified, mode === "normal");
    if (mode === "transport") {
      assert.equal(final.transportFailure, "disconnected"); assert.equal(final.ack, null); assert.equal(final.requestDigest, undefined);
      assert.deepEqual(phases, ["start", "stop", "start", "stop"]); assert.equal(requestText, ""); assert.equal(ackText, "");
      assert.equal(summary.infra, 1); assert.equal(summary.failed, 1); assert.equal(observedSignal!.aborted, false);
      const event = events.find(event => event.type === "result")!;
      assert.equal(event.class, "infra"); assert.equal(event.outcome, "error"); assert.match(event.error!, /terminal acquisition unavailable/u);
      assert.equal(final.runDir, resolve(event.runDir)); assert.equal(final.scenario, scenario.name);
    }
    if (mode === "normal") {
      assert.deepEqual(phases, ["start", "cutoff", "stop"]);
      const request = JSON.parse(requestText), ack = JSON.parse(ackText);
      for (const artifact of [request, ack, final]) {
        assert.equal(artifact.runDir, resolve(input.runDir)); assert.equal(artifact.scenario, scenario.name); assert.equal(artifact.token, request.token);
      }
      assert.equal(ack.requestDigest, digest(requestText)); assert.equal(final.requestDigest, ack.requestDigest); assert.deepEqual(final.ack, ack);
    }
    assert.equal(getEventListeners(observedSignal!, "abort").length, 0);
    assert.equal(events.filter(event => event.type === "result").length, 1);
    pool.reap(clock.now(), new Set());
    assert.equal(factory.created[0]?.stopped, true);
    entered = Promise.withResolvers<TrialRunInput>();
    const next = scheduler.submit({ entries: [{ name: scenario.name!, scenario, placement }], repeat: 1, maxLanes: null,
      lock: false, hold: false, outDir: root, emit: event => events.push(event) });
    submissions.push(next);
    void next.finished.then(() => { settlements++; });
    cancelSubmission = () => next.cancel("next admission cleanup");
    scheduler.onSample({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }, clock.now());
    const nextInput = await clock.settle(entered.promise, 10_000);
    assert.notEqual(nextInput.server.id, input.server.id);
    next.cancel("next admission cleanup");
    await clock.settle(next.finished, 10_000); await pool.stopAll();
    if (mode !== "observer" && observerError !== undefined) throw observerError;
    const count = events.length; await clock.advance(180_001, 180_001);
    assert.equal(events.length, count); assert.equal(settlements, 2);
    assert.equal(clock.pendingTimers(), 0); assert.equal(clock.pendingGlobalTimers(), 0);
  } catch (error) {
    if (error instanceof SuppressedError) console.error("cleanup failure", error.error, "original failure", error.suppressed);
    throw error;
  }
});

for (const rate of [20, 10]) for (const cross of [false, true]) test(`directed ${rate} tps interleaved ${cross ? "cross" : "own"} acknowledgements`, async () => {
  const scenario = await loadScenario(`tests/minecraft/scenarios/bucket/raised-step-fall-rescue-${rate}.yaml`);
  scenario.client.env.MINE_AI_RAISED_STEP_TERMINAL = "1";
  const placement = placeScenario(scenario, {});
  const root = await mkdtemp("/dev/shm/raised-step-interleaved-");
  try {
    await using _root = { [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) };
    const clock = createFakeClock({ mode: "mocked", startMs: 100_000 });
    using _timers = clock.install();
    const factory = new FakeFactory(), config = loadScenarioServerConfig({ MINE_AI_SCENARIO_MAX_PLAYERS: "12" });
    const pool = new ServerPool(factory, config, () => {});
    const handles: SubmissionHandle[] = [], events: SubmissionEvent[][] = [[], []];
    await using _submissions = submissionCleanup(clock, pool, handles);
    const requests = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
    for (const request of requests) void request.promise.catch(() => {});
    const inputs: TrialRunInput[] = [], clients: ClientAhead[] = [], phases: string[][] = [[], []], failures: unknown[] = [];
    let settlements = 0;
    const scheduler = new Scheduler({
      pool, config, now: clock.now, log: () => {},
      runIo: { open: async () => ({ log: () => {}, close: async () => {} }), writeResult: async () => {} },
      runTrial: async input => {
        const index = inputs.push(input) - 1;
        try {
          const artifacts = join(input.runDir, "artifacts");
          await mkdir(artifacts, { recursive: true });
          using rig = dispatchServer(clock, rate, join(root, `world-${index}`));
          const { server } = rig;
          const ahead = client(phases[index]!, () => {});
          clients[index] = ahead;
          let reading: Promise<void> | undefined;
          const watcher = watch(artifacts, (_event, name) => {
            if (name !== "trial-terminal-request.json" || reading) return;
            reading = readFile(join(artifacts, name), "utf8").then(requests[index]!.resolve, error => {
              requests[index]!.reject(error); handles[index]?.cancel("observer failure");
            });
          });
          watcher.on("error", error => { requests[index]!.reject(error); handles[index]?.cancel("observer failure"); });
          await using _watcher = { async [Symbol.asyncDispose]() {
            try { watcher.close(); } finally { await reading; }
          } };
          return await runScenarioTrial({ ...input, server, clientProvider: () => ahead, arrangeSettleMs: 0, settle: async () => {} });
        } catch (error) {
          requests[index]!.reject(error);
          failures[index] = error;
          handles[index]?.cancel("terminal refusal");
          throw error;
        }
      },
    });
    for (let index = 0; index < 2; index++) {
      const handle = scheduler.submit({ entries: [{ name: scenario.name!, scenario, placement }], repeat: 1, maxLanes: null,
        lock: false, hold: false, outDir: root, emit: event => events[index]!.push(event) });
      handles.push(handle);
      void handle.finished.then(() => { settlements++; });
    }
    scheduler.onSample({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }, clock.now());
    await clock.settle(requests[0]!.promise, 10_000);
    scheduler.onSample({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }, clock.now());
    const texts = await clock.settle(Promise.all(requests.map(request => request.promise)), 10_000);
    assert.equal(inputs.length, 2);
    assert.notEqual(inputs[0]!.server.id, inputs[1]!.server.id);
    assert.notEqual(inputs[0]!.runDir, inputs[1]!.runDir);
    const parsed = texts.map(text => JSON.parse(text));
    assert.notEqual(parsed[0].token, parsed[1].token);
    for (let index = 0; index < 2; index++) {
      const source = cross ? 1 - index : index;
      const request = parsed[source];
      const ack = { version: 1, token: request.token, runDir: request.runDir, scenario: request.scenario,
        requestDigest: digest(texts[source]!), lastAdmissibleFrame: 1, lastAdmissiblePacket: 1, lastAdmissibleEpoch: 0, cutoffDigest: digest("sealed") };
      const file = join(inputs[index]!.runDir, "artifacts", "trial-terminal-ack.json");
      await writeFile(`${file}.tmp`, JSON.stringify(ack));
      await rename(`${file}.tmp`, file);
    }
    const summaries = await clock.settle(Promise.all(handles.map(handle => handle.finished)), 10_000);
    for (let index = 0; index < 2; index++) {
      const input = inputs[index]!, request = parsed[index];
      const final = JSON.parse(await readFile(join(input.runDir, "artifacts", "trial-terminal.json"), "utf8"));
      assert.equal(input.arena, undefined); assert.equal(input.reuseServer, false);
      assert.equal(final.qualified, !cross);
      assert.equal(summaries[index]!.passed, cross ? 0 : 1);
      assert.equal(events[index]!.filter(event => event.type === "result").length, 1);
      assert.equal(phases[index]!.filter(phase => phase === "stop").length, 1);
      await clock.settle(clients[index]!.closed, 10_000);
      assert.equal(getEventListeners(input.signal, "abort").length, 0);
      if (cross) assert.match(String(failures[index]), /terminal ack mismatches/u);
      else {
        const ack = JSON.parse(await readFile(join(input.runDir, "artifacts", "trial-terminal-ack.json"), "utf8"));
        for (const record of [request, ack, final]) {
          assert.equal(record.token, request.token); assert.equal(record.runDir, resolve(input.runDir)); assert.equal(record.scenario, scenario.name);
        }
        assert.equal(ack.requestDigest, digest(texts[index]!)); assert.equal(final.requestDigest, ack.requestDigest); assert.deepEqual(final.ack, ack);
      }
    }
    pool.reap(clock.now(), new Set()); await pool.stopAll();
    assert.equal(factory.created.length, 2);
    assert.ok(factory.created.every(server => server.stopped));
    const count = events.flat().length; await clock.advance(180_001, 180_001);
    assert.equal(events.flat().length, count); assert.equal(settlements, 2);
    assert.equal(clock.pendingTimers(), 0); assert.equal(clock.pendingGlobalTimers(), 0);
  } catch (error) {
    if (error instanceof SuppressedError) console.error("cleanup failure", error.error, "original failure", error.suppressed);
    throw error;
  }
});

test("directed YAML refuses reused or lane terminal ownership before acquiring resources", async () => {
  for (const rate of [20, 10]) {
    const scenario = await loadScenario(`tests/minecraft/scenarios/bucket/raised-step-fall-rescue-${rate}.yaml`);
    scenario.client.env.MINE_AI_RAISED_STEP_TERMINAL = "1";
    const signal = new AbortController().signal;
    const base = { scenario, signal, runDir: "/dev/shm/unused-directed-scope" };
    const arena = { id: "lane", entityBox: { minX: 0, minY: -64, minZ: 0, maxX: 10, maxY: 100, maxZ: 10 }, controlChunk: { x: 0, z: 0 } };
    assert.throws(() => createTerminalEvidence({ ...base, reuseServer: true }), /terminal evidence scope/u);
    assert.throws(() => createTerminalEvidence({ ...base, arena }), /terminal evidence scope/u);
    assert.equal(getEventListeners(signal, "abort").length, 0);
  }
});
