// Native trial terminal provenance through the real client protocol and scheduler boundary.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { spawn } from "bun";
import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { watch } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { MinecraftServer, scenarioSchema, type ClientAhead, type ScenarioTrialOptions } from "mine-labs";
import { runScenario, runScenarioTrial, runVerificationTrial } from "../../../node_modules/mine-labs/src/trial/run.ts";
import { createFakeClock, createFakeServer } from "../../../src/test-support/fake-bot/index.js";
import { startDaemon } from "./daemon.ts";
import { FakeFactory } from "./fake-servers.ts";
import { loadScenarioServerConfig } from "./config.ts";

const requestName = "trial-terminal-request.json";
const ackName = "trial-terminal-ack.json";
const finalName = "trial-terminal.json";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Only the documented client JSONL handshake is constructed (client/process.ts); no game packets. */
function protocolClient(events: string[], stop: () => void, complete: boolean) {
  const closed = Promise.withResolvers<void>();
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null });
  let sink: Parameters<ClientAhead["takeOver"]>[0];
  const send = (type: string, extra = {}) => sink({ stream: "stdout", line: JSON.stringify({ type, ...extra }) });
  child.stdin.on("data", data => {
    const command = JSON.parse(String(data));
    if (command.type === "init") send("ready");
    if (command.type === "arranged") send("prepared");
    if (command.type === "start") { events.push("start"); if (complete) send("finish", { completion: { status: "succeeded" } }); }
    if (command.type === "stop") {
      events.push("stop"); stop(); child.exitCode = 0; child.emit("exit", 0, null);
      child.stdin.end(); child.stdout.end(); child.stderr.end(); child.emit("close", 0, null); closed.resolve();
    }
  });
  return { child: child as unknown as ClientAhead["child"], closed: closed.promise, spawnError: () => undefined,
    recentOutput: () => [], takeOver(next) { sink = next; return 0; } } satisfies ClientAhead;
}

/** RCON seams from native run.test.ts: completion goal needs only presence and gametime, no physics answer. */
async function fixture(options: { fault?: string; ack?: string; cancel?: string; opted?: boolean; runDir?: string; noCompletion?: boolean } = {}) {
  const root = options.runDir ?? await mkdtemp("/dev/shm/trial-terminal-");
  const artifacts = join(root, "artifacts");
  await mkdir(artifacts, { recursive: true });
  const abort = new AbortController();
  const events: string[] = [];
  const error = new Error("client stop failed");
  let transportFailure: string | undefined;
  const ahead = protocolClient(events, () => {
    if (options.cancel === "cleanup") abort.abort("during cleanup");
    if (options.cancel === "transport") transportFailure = "disconnected";
    if (options.fault === "stop" || options.fault?.includes("+stop")) throw error;
  }, !options.noCompletion);
  const rcon = { command: async (command: string) => command === "time query gametime" ? "The time is 100" : "",
    executeChecked: async () => "", playerOnline: async () => true, preparePlayerMetrics: async () => {}, playerDeaths: async () => 0,
    transportFailures: 0, failureSince: () => transportFailure };
  const server = new MinecraftServer({ version: "1.21.4", host: "127.0.0.1", worldDir: join(root, "world"), gamePort: 0,
    rconPort: 0, rconPassword: "x", worldType: "flat", structures: false, operators: [] }, "unused.jar", () => {}, { gamePort: 0, rconPort: 0, release() {} });
  server.rcon = rcon as unknown as NonNullable<typeof server.rcon>;
  const scenario = scenarioSchema.parse({ name: "terminal", players: [{ name: "Actor" }],
    client: { command: "unused", env: options.opted === false ? {} : { MINE_AI_RAISED_STEP_TERMINAL: "1" } }, goal: { kind: "completion" } });
  let request: Record<string, unknown> | undefined;
  let ack: Record<string, unknown> | undefined;
  let reading: Promise<void> | undefined;
  let observerError: unknown;
  const observer = watch(artifacts, (_event, name) => {
    if (name !== requestName || reading || options.fault?.startsWith("request-rename")) return;
    reading = (async () => {
      const raw = await readFile(join(artifacts, requestName), "utf8");
      request = JSON.parse(raw);
      events.push("cutoff");
      if (options.cancel === "request") abort.abort("before ack");
      if (options.ack === "missing") { abort.abort("missing ack bound"); return; }
      ack = { version: 1, token: request!.token, runDir: resolve(root), scenario: request!.scenario, requestDigest: digest(raw),
        lastAdmissibleFrame: 7, lastAdmissiblePacket: 9, lastAdmissibleEpoch: 2, cutoffDigest: digest("sealed stream") };
      if (options.ack === "wrong") ack.token = "wrong";
      if (options.ack === "digest") ack.requestDigest = digest("other request");
      if (options.ack === "negative") ack.lastAdmissiblePacket = -1;
      if (options.ack === "overflow") ack.lastAdmissibleFrame = Number.MAX_SAFE_INTEGER + 1;
      if (options.ack === "zero") ack.lastAdmissiblePacket = 0;
      if (options.ack === "malformed") ack = {};
      await writeFile(join(artifacts, `${ackName}.tmp`), JSON.stringify(ack));
      await rename(join(artifacts, `${ackName}.tmp`), join(artifacts, ackName));
    })().catch(error => { observerError = error; abort.abort(error); });
  });
  const opts: ScenarioTrialOptions = { scenario, server, runDir: root, onPrepared: () => { if (options.cancel === "prepared") abort.abort("before start"); }, log: line => {
    if (line.startsWith("goal satisfied") && options.cancel === "goal") abort.abort("after goal");
  }, signal: abort.signal, clientProvider: () => ahead, arrangeSettleMs: 0, settle: async () => {}, onStarted: async () => {
    if (options.fault?.startsWith("request-write")) await mkdir(join(artifacts, `${requestName}.tmp`));
    if (options.fault?.startsWith("request-rename")) await mkdir(join(artifacts, requestName));
    if (options.fault === "final-write") await mkdir(join(artifacts, `${finalName}.tmp`));
    if (options.fault === "final-rename") await mkdir(join(artifacts, finalName));
  } };
  return { root, artifacts, events, opts, abort, error, request: () => request, ack: () => ack,
    failTransport: () => { transportFailure = "disconnected"; },
    async dispose() { observer.close(); await reading; assert.equal(observerError, undefined); await rm(root, { recursive: true, force: true }); } };
}

test("native producer obtains acknowledged cutoff before stopping and finalizes its owned cleanup", async () => {
  const rig = await fixture();
  try {
    let closed = false;
    void rig.opts.clientProvider!(rig.opts.scenario.client, "Actor")!.closed.then(() => { closed = true; });
    await Promise.resolve();
    assert.equal(closed, false, "client pipes stay open before the native stop");
    const result = await runScenarioTrial(rig.opts);
    assert.equal(closed, true, "native stop closes its owned client");
    assert.deepEqual(rig.events, ["start", "cutoff", "stop"], "native producer must await the cutoff before client stop");
    const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
    assert.equal(result.outcome, "pass");
    assert.equal(final.qualified, true);
    assert.equal(final.measurementStarted, true);
    assert.deepEqual(final.ack, rig.ack());
    assert.equal(final.requestDigest, digest(await readFile(join(rig.artifacts, requestName), "utf8")));
    assert.equal(final.cleanupScope, "non-reused-clients");
    assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0);
    await assert.rejects(runScenarioTrial(rig.opts), /unique run directory/u, "a duplicate invocation never overwrites its terminal witness");
  } finally { await rig.dispose(); }
});

test("terminal I/O failures reject after client cleanup and preserve the primary failure", async () => {
  for (const fault of ["request-write", "request-rename", "final-write", "final-rename", "request-rename+stop"]) {
    const rig = await fixture({ fault });
    try {
      await assert.rejects(runScenarioTrial(rig.opts), error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /EISDIR|EEXIST/u);
        if (fault.includes("+stop")) assert.deepEqual((error as Error & { cleanupErrors: unknown[] }).cleanupErrors, [rig.error]);
        return true;
      }, fault);
      assert.equal(rig.events.filter(event => event === "stop").length, 1, fault);
      assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0, fault);
    } finally { await rig.dispose(); }
  }
});

test("wrong, stale and missing acknowledgements cannot certify a product pass", async () => {
  for (const ack of ["wrong", "missing", "stale", "digest", "negative", "overflow", "malformed"]) {
    const rig = await fixture({ ack });
    try {
      if (ack === "stale") await writeFile(join(rig.artifacts, ackName), JSON.stringify({ version: 1, token: "old" }));
      await assert.rejects(runScenarioTrial(rig.opts), /ack|terminal/u);
      const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
      assert.equal(final.qualified, false);
      assert.equal(final.finalized, false);
      assert.equal(rig.events.filter(event => event === "stop").length, 1);
      assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0);
    } finally { await rig.dispose(); }
  }
});

test("guard, death, goal timeout and stopped age retain native outcomes at 20 and 10 tps", async () => {
  for (const rate of [20, 10]) for (const reason of ["guard", "death", "timeout", "stopped"]) {
    const rig = await fixture({ noCompletion: true });
    const clock = createFakeClock({ mode: "mocked" });
    const serverClock = createFakeServer(clock, { ticksPerSecond: rate, startAge: 0 });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    let boundary: readonly number[] = [];
    rig.opts.scenario.goal.timeout = reason === "timeout" ? 1 : 120;
    if (reason === "death") {
      rig.opts.scenario.goal = { kind: "survive", seconds: 1 };
      rig.opts.server.rcon!.playerDeaths = async () => 1;
    }
    rig.opts.server.rcon!.command = async command => command === "time query gametime" ? `The time is ${serverClock.gameTime}` : "";
    rig.opts.onStarted = () => { started.resolve(); return release.promise; };
    rig.opts.log = line => {
      if (line.startsWith("goal failed") || line.startsWith("goal not satisfied") || line.startsWith("no progress")) {
        boundary = [serverClock.gameTime, clock.now()]; settled.resolve();
      }
    };
    rig.opts.goalStallMs = 1_000;
    const running = runScenarioTrial(rig.opts);
    try {
      await started.promise;
      if (reason === "stopped") serverClock.stop();
      { using _timers = clock.install(); release.resolve(); await clock.settle(settled.promise, 60_000, 250); }
      const result = await running;
      const expected = reason === "guard" || reason === "death" ? [520, rate === 20 ? 26_000 : 52_000]
        : reason === "stopped" ? [0, 1_000] : rate === 20 ? [25, 1_250] : [22, 2_250];
      assert.deepEqual(boundary, expected, `${rate} tps ${reason}: [world tick, fake ms]`);
      if (reason === "death") assert.match(result.goal.detail, /^dead/u);
      assert.equal(result.outcome, reason === "guard" || reason === "death" ? "fail" : "timeout", `${rate} tps ${reason}`);
      assert.equal(JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8")).qualified, true);
      assert.equal(clock.pendingGlobalTimers(), 0);
    } finally { release.resolve(); serverClock.stop(); await rig.dispose(); }
  }
});

test("real submit exits INFRA 3 after two native finalization failures that would have passed", async () => {
  const root = await mkdtemp("/dev/shm/terminal-submit-");
  const socketPath = join(root, "daemon.sock");
  const yaml = join(root, "trial.yaml");
  await writeFile(yaml, JSON.stringify({ name: "terminal", world: { type: "default" }, players: [{ name: "Actor" }],
    client: { command: "unused" }, goal: { kind: "completion" } }));
  const config = loadScenarioServerConfig({ MINE_AI_SCENARIO_SAMPLE_EVERY_MS: "20" });
  const attempts: string[][] = [];
  const results: string[] = [];
  const daemon = await startDaemon({ socketPath, generationRoot: join(root, "generations"), config, stateDir: join(root, "state"), portBlock: { first: 25200, last: 25239 },
    log: () => {}, factory: new FakeFactory(), machine: { read: async () => ({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }) },
    residentMbOf: async () => 0, runIo: { open: async () => ({ log: () => {}, close: async () => {} }), writeResult: async (_dir, result) => { results.push(result.outcome); } },
    runTrial: async input => {
      const rig = await fixture({ fault: "final-rename", runDir: input.runDir });
      attempts.push(rig.events);
      try { return await runScenarioTrial({ ...rig.opts, ...input, server: rig.opts.server, clientProvider: rig.opts.clientProvider, onStarted: rig.opts.onStarted, arrangeSettleMs: 0, settle: async () => {} }); }
      finally { await rig.dispose(); }
    },
  });
  try {
    const child = spawn([process.execPath, "tests/minecraft/shared/submit.ts", yaml, "--socket", socketPath, "--out", join(root, "runs")],
      { env: { ...process.env, MINE_AI_RAISED_STEP_TERMINAL: "1" }, stdout: "pipe", stderr: "pipe" });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    assert.equal(exit, 3, stdout + stderr);
    assert.match(stdout, /INFRA/u);
    assert.deepEqual(results, ["error", "error"]);
    assert.deepEqual(attempts, [["start", "cutoff", "stop"], ["start", "cutoff", "stop"]]);
  } finally { await daemon.stop(); await rm(root, { recursive: true, force: true }); }
});

test("cancellation at the goal, request or cleanup cannot qualify an earlier pass", async () => {
  for (const cancel of ["prepared", "goal", "request", "cleanup"]) {
    const rig = await fixture({ cancel });
    try {
      await runScenarioTrial(rig.opts).catch(error => assert.match(error.message, /terminal|ack/u));
      const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
      assert.equal(final.qualified, false, cancel);
      assert.equal(final.cancelled, true, cancel);
      assert.equal(final.measurementStarted, cancel !== "prepared");
      assert.equal(rig.events.filter(event => event === "stop").length, 1);
    } finally { await rig.dispose(); }
  }
});

test("unsupported terminal scopes are refused before arrangement or deferred restoration", async () => {
  for (const scope of ["reuseServer", "arena", "holdPreparedWorld", "verification", "signal"] as const) {
    const rig = await fixture();
    let arranged = false;
    let handedOff = false;
    const opts = { ...rig.opts, onArranged: () => { arranged = true; }, deferReset: () => { handedOff = true; } };
    if (scope === "reuseServer") opts.reuseServer = true;
    if (scope === "arena") opts.arena = { id: "unsupported", entityBox: { minX: 0, minY: -64, minZ: 0, maxX: 10, maxY: 100, maxZ: 10 }, controlChunk: { x: 0, z: 0 } };
    if (scope === "holdPreparedWorld") opts.holdPreparedWorld = true;
    if (scope === "signal") opts.signal = undefined;
    try {
      await assert.rejects((scope === "verification" ? runVerificationTrial : runScenarioTrial)(opts), /terminal.*(scope|signal)/u);
      assert.equal(arranged, false);
      assert.equal(handedOff, false);
      assert.deepEqual(rig.events, []);
      await assert.rejects(readFile(join(rig.artifacts, finalName)), /ENOENT/u);
    } finally { await rig.dispose(); }
  }
});

test("two interleaved native runs bind separate tokens and transport health after cleanup", async () => {
  const rigs = await Promise.all([fixture({ ack: "zero" }), fixture({ cancel: "transport" })]);
  try {
    const results = await Promise.all(rigs.map((rig, index) => runScenarioTrial({ ...rig.opts, onGoalProgress: () => { if (index === 0) rig.failTransport(); } })));
    assert.notEqual(rigs[0]!.request()!.token, rigs[1]!.request()!.token);
    for (const [index, rig] of rigs.entries()) {
      const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
      assert.equal(final.runDir, rig.root);
      assert.equal(final.qualified, false);
      assert.equal(final.transportFailure, "disconnected");
      assert.equal(results[index]!.transportFailure, "disconnected");
    }
  } finally { await Promise.all(rigs.map(rig => rig.dispose())); }
});

test("each failed owned client stop is retained independently", async () => {
  const rig = await fixture({ fault: "stop" });
  const secondary = new Error("second client stop failed");
  const other = protocolClient(rig.events, () => { throw secondary; }, true);
  rig.opts.scenario.players.push({ ...rig.opts.scenario.players[0]!, name: "Other" });
  const provider = rig.opts.clientProvider!;
  rig.opts.clientProvider = (spec, name) => name === "Other" ? other : provider(spec, name);
  try {
    await assert.rejects(runScenarioTrial(rig.opts), error => {
      assert.equal(error, rig.error);
      assert.deepEqual((error as Error & { cleanupErrors: unknown[] }).cleanupErrors, [secondary]);
      return true;
    });
    assert.equal(rig.events.filter(event => event === "stop").length, 2);
    assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0);
    assert.equal(JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8")).qualified, false);
  } finally { await rig.dispose(); }
});

test("unopted original and verification cleanup retain their prior behavior", async () => {
  for (const run of [runScenarioTrial, runVerificationTrial]) {
    const rig = await fixture({ opted: false });
    try {
      if (run === runVerificationTrial) rig.opts.server.rcon!.command = async () => "The time is 100";
      const result = await run(rig.opts);
      assert.equal(result.outcome, "pass");
      assert.deepEqual(rig.events, ["start", "stop"]);
      await assert.rejects(readFile(join(rig.artifacts, finalName)), /ENOENT/u);
    } finally { await rig.dispose(); }
  }
});

test("isolated native callers retain acquisition errors across server release", async () => {
  const rig = await fixture();
  await mkdir(join(rig.artifacts, `${finalName}.tmp`));
  rig.opts.server.rcon!.command = async () => { throw new Error("arrangement failed before its settle wait"); };
  const releaseError = new Error("server release failed");
  const create = mock.method(MinecraftServer, "create", async () => rig.opts.server);
  const start = mock.method(rig.opts.server, "start", async () => {});
  const stop = mock.method(rig.opts.server, "stop", async () => { throw releaseError; });
  try {
    await assert.rejects(runScenario(rig.opts), error => {
      assert.match((error as Error).message, /EISDIR|EEXIST/u);
      assert.deepEqual((error as Error & { cleanupErrors: unknown[] }).cleanupErrors, [releaseError]);
      return true;
    });
  } finally { create.mock.restore(); start.mock.restore(); stop.mock.restore(); await rig.dispose(); }
});
