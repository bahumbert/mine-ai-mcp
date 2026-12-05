import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as mineLabs from "mine-labs";
import { parseClientEvent, type ClientCompletion } from "mine-labs/client";
import { CLIENT_BOOTED_MESSAGE } from "./client-boot-marker.ts";
import { createFakeBot, createFakeClock, listenerCounts } from "../../src/test-support/fake-bot/index.ts";
import { arenaFrame, ZERO_ARENA } from "./arena/frame.ts";
import type { NodeClientSession } from "mine-labs/client";
import { columnRevision } from "../../src/world/column-changes.ts";
import { observeResidualTerminal } from "./drivers/residual-terminal.ts";
import { createTerminalEvidence } from "../../node_modules/mine-labs/src/trial/terminal-evidence.ts";

/**
 * The real client host, booted ahead of its trial and handed over (Mine Labs' `clientProvider`), or started the old way.
 * No Minecraft server runs: the host fails or stops before it needs one, or logs the refused connection.
 */
const CLIENT_HOST = join(import.meta.dirname, "client-host.ts");
const MARKER_DRIVER = (marker: string) => `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "loaded");
export async function run() { return { status: "succeeded" }; }
`;

let directory: string;
test.before(async () => {
  directory = await mkdtemp(join(tmpdir(), "client-host-test-"));
});
test.after(async () => {
  await rm(directory, { recursive: true, force: true });
});

function clientSpec(driver: string, env: Record<string, string> = {}) {
  return mineLabs.scenarioSchema.parse({
    name: "client-host-fixture",
    client: { command: process.execPath, args: [CLIENT_HOST, driver], env },
    players: [{ name: "Walker" }],
    goal: { kind: "completion", who: "Walker" },
  });
}

/** Launch the host on `driver`: `spawnEnv` at spawn, `launchEnv` as the scenario's client.env at the launch (init.env when ahead). */
function launch(driver: string, options: { ahead: boolean; artifacts?: string; spawnEnv?: Record<string, string>; launchEnv?: Record<string, string> }) {
  const logs: string[] = [];
  const completions: ClientCompletion[] = [];
  const { client } = clientSpec(driver, options.spawnEnv);
  const ahead = options.ahead ? mineLabs.spawnClientAhead(client) : undefined;
  const { client: launchClient, ...definition } = clientSpec(driver, options.launchEnv);
  const process_ = mineLabs.launchScenarioClient({
    client: launchClient, scenario: definition, host: "127.0.0.1", port: 1, username: "Walker", version: "1.21.4", artifactsDirectory: options.artifacts ?? join(directory, "artifacts"),
    clientProvider: ahead && (() => ahead), log: (message) => logs.push(message), onChat: () => {}, onCompletion: (completion) => completions.push(completion),
  });
  process_.ready.catch(() => undefined);
  return { client: process_, ahead, logs, completions };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function writeDriver(name: string, source: string): Promise<string> {
  const file = join(directory, name);
  await writeFile(file, source);
  return file;
}

test("a host booted ahead has loaded its driver before init arrives", { timeout: 60_000 }, async () => {
  const marker = join(directory, "loaded-before-init");
  const driver = await writeDriver("marker-driver.ts", MARKER_DRIVER(marker));
  const spec = clientSpec(driver).client;
  const ahead = mineLabs.spawnClientAhead(spec);
  try {
    await until(() => existsSync(marker), "the driver import");
    assert.equal(ahead.child.exitCode, null, "the host waits for init after loading");
  } finally {
    ahead.child.kill();
  }
});

test("a driver import that fails reaches the trial as a failed completion once init arrives, booted ahead or not", { timeout: 60_000 }, async () => {
  const driver = await writeDriver("broken-driver.ts", `import "./does-not-exist.ts";\nexport async function run() { return { status: "succeeded" }; }\n`);
  for (const ahead of [false, true]) {
    const root = join(directory, `broken-import-${ahead}`), artifacts = join(root, "artifacts"); mkdirSync(artifacts, { recursive: true });
    const { client, completions } = launch(driver, { ahead, artifacts, spawnEnv: { MINE_AI_RAISED_STEP_TERMINAL: "1" }, launchEnv: { MINE_AI_RAISED_STEP_TERMINAL: "1" } });
    await until(() => completions.length > 0, `the completion (ahead ${ahead})`);
    assert.equal(completions[0]!.status, "failed");
    assert.match(completions[0]!.detail ?? "", /does-not-exist/u, `ahead ${ahead}`);
    const rejection = JSON.parse(readFileSync(join(artifacts, "trial-terminal-rejected.json"), "utf8"));
    assert.match(rejection.error, /does-not-exist/u); assert.equal(rejection.runDir, root); assert.equal(rejection.scenario, "client-host-fixture");
    await client.stop("test complete");
  }
});

test("a lane value in init.env wins over the one the host was spawned with, and the spawn value still serves a client without init.env", { timeout: 60_000 }, async () => {
  const driver = await writeDriver("arena-driver.ts", MARKER_DRIVER(join(directory, "arena-driver-loaded")));
  const lane = JSON.stringify({ x: 3, z: 4 });

  // Booted with a bad value, handed the lane's value in init.env: the host gets past the arena and reaches the absent server and fails there.
  const good = launch(driver, { ahead: true, spawnEnv: { MINE_AI_ARENA: "not json" }, launchEnv: { MINE_AI_ARENA: lane } });
  await until(() => good.completions.length > 0, "the refused connection");
  assert.match(good.completions[0]!.detail ?? "", /ECONNREFUSED/u, "the failure is the missing server, not the arena");
  await good.client.stop("test complete");

  // The old way: the env is the process's own, init has no env, and a bad value still fails the client as it always did.
  const old = launch(driver, { ahead: false, spawnEnv: { MINE_AI_ARENA: "not json" }, launchEnv: { MINE_AI_ARENA: "not json" } });
  await until(() => old.completions.length > 0, "the arena failure of the old path");
  assert.match(old.completions[0]!.detail ?? "", /JSON|Unexpected|parse/iu);
  await old.client.stop("test complete");
});

test("a host booted ahead says so once its driver is loaded, and still waits for init", { timeout: 60_000 }, async () => {
  const driver = await writeDriver("booted-driver.ts", MARKER_DRIVER(join(directory, "booted-driver-loaded")));
  const ahead = mineLabs.spawnClientAhead(clientSpec(driver).client);
  try {
    await until(() => ahead.recentOutput().some(({ line }) => line.includes(CLIENT_BOOTED_MESSAGE)), "the booted line");
    assert.equal(ahead.child.exitCode, null, "the host waits for init after it said it booted");
    const lines = ahead.recentOutput().filter(({ line }) => line.includes(CLIENT_BOOTED_MESSAGE));
    assert.equal(lines.length, 1);
    assert.deepEqual(parseClientEvent(lines[0]!.line), { type: "log", message: CLIENT_BOOTED_MESSAGE }, "a log event the protocol accepts: Mine Labs logs it and goes on");
  } finally {
    ahead.child.kill();
  }
});

test("driver loader preserves the optional runtime hook and old drivers", async () => {
  const { loadDriver } = await import("./client-host.ts");
  const old = await loadDriver("tests/minecraft/drivers/single-action.ts");
  assert.equal(typeof old.run, "function");
  assert.equal(old.scenarioRuntimeOptions, undefined);
  const driver = await loadDriver("tests/minecraft/risk-curve/driver.ts");
  assert.equal(typeof driver.scenarioRuntimeOptions, "function");
});

test("runtime is disposed on driver failure and abort", async () => {
  for (const exit of ["failure", "abort"] as const) {
  const { runWithRuntime } = await import("./client-host.ts");
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = createFakeBot({ clock });
  bot.setMaxListeners(40);
  columnRevision(bot);
  const before = listenerCounts(bot);
  const inventoryBefore = listenerCounts(bot.inventory);
  const clientBefore = listenerCounts(bot._client);
  const timersBefore = clock.pendingGlobalTimers();
  const controller = new AbortController();
  const { client: _client, ...scenario } = clientSpec("unused");
  const session: NodeClientSession = {
    host: "127.0.0.1", port: 1, username: "Walker", version: "1.21.4", scenario,
    env: {}, arranged: Promise.resolve(), start: Promise.resolve(), signal: controller.signal,
    ready() {}, prepared() {}, log() {}, progress() {}, chat() {}, finish() {},
  };
  const run = async () => {
    if (exit === "abort") controller.abort(new Error("cancelled"));
    throw new Error("driver failure");
  };
  if (exit === "abort") await assert.rejects(runWithRuntime({ run }, bot, session, arenaFrame(ZERO_ARENA)), /cancelled/);
  else assert.equal((await runWithRuntime({ run }, bot, session, arenaFrame(ZERO_ARENA))).status, "failed");
  assert.deepEqual(listenerCounts(bot), { ...before, windowOpen: (before.windowOpen ?? 0) + 1 });
  assert.deepEqual(listenerCounts(bot.inventory), inventoryBefore);
  assert.deepEqual(listenerCounts(bot._client), clientBefore);
  assert.equal(clock.pendingGlobalTimers(), timersBefore);
  await clock.advance(60_000);
  assert.equal(clock.pendingGlobalTimers(), timersBefore);
  }
});

test("timed driver failure rejects only without a usable participant at both rates", async () => {
  const { runWithRuntime } = await import("./client-host.ts");
  for (const rate of [20, 10]) for (const state of ["absent", "live", "returned", "publication", "accepted", "malformed", "foreign", "probe-publication"] as const) {
    const root = await mkdtemp("/dev/shm/timed-host-"), artifacts = join(root, "artifacts"); mkdirSync(artifacts);
    const clock = createFakeClock({ mode: "mocked" }), h = createFakeBot({ clock, server: { ticksPerSecond: rate } });
    h.bot.setMaxListeners(40);
    const abort = new AbortController(), { client: _client, ...scenario } = clientSpec("unused");
    const session: NodeClientSession = { host: "localhost", port: 1, version: "1.21.4", username: "Walker", scenario,
      env: { MINE_AI_RAISED_STEP_TERMINAL: "1", MINE_LABS_ARTIFACTS_DIR: artifacts }, signal: abort.signal,
      start: Promise.resolve(), arranged: Promise.resolve(), ready() {}, prepared() {}, log() {}, progress() {}, chat() {}, finish() {} };
    const producer = createTerminalEvidence({ scenario: mineLabs.scenarioSchema.parse({ ...scenario, client: { command: "unused", env: session.env } }),
      runDir: root, signal: abort.signal })!; producer.measurementStarted = true;
    const consumer = ["live", "accepted"].includes(state) ? observeResidualTerminal({ artifacts, scenario: scenario.name!, signal: abort.signal,
      seal: () => ({ digest: "a".repeat(64), lastAdmissibleFrame: 0, lastAdmissiblePacket: 0, lastAdmissibleEpoch: 0 }), flush() {}, fail() {} }) : undefined;
    const native = { scenario: scenario.name!, outcome: "fail" as const, elapsedMs: 0, goal: { state: "failed" as const, detail: "product failed" }, goalText: "completion" };
    try {
      if (state === "publication" || state === "probe-publication") mkdirSync(join(artifacts, "trial-terminal-rejected.json"));
      if (["malformed", "foreign", "probe-publication"].includes(state)) writeFileSync(join(artifacts, "trial-terminal-participant.json"), state === "foreign" ? JSON.stringify({ version: 1, runDir: "/foreign", scenario: scenario.name }) : "{");
      if (state === "accepted") { await producer.cutoff(native); await consumer!.acknowledged; consumer!.close(); }
      let answer: ClientCompletion;
      { using _timers = clock.install(); answer = await runWithRuntime({ run: async () => {
        if (state === "returned") return { status: "failed", detail: "returned failure" };
        throw new Error("original timed failure");
      } }, h.bot, session, arenaFrame(ZERO_ARENA)); }
      assert.equal(answer.status, "failed");
      if (state === "returned") assert.equal(existsSync(join(artifacts, "trial-terminal-rejected.json")), false);
      else if (state === "publication" || state === "probe-publication") {
        assert.match(answer.detail!, /original timed failure.*publication failed/u);
        if (state === "probe-publication") assert.match(answer.detail!, /ownership probe failed.*JSON.*publication failed/iu);
      }
      else {
        if (state !== "accepted") await clock.settle(producer.cutoff(native), 1_000);
        if (["absent", "malformed", "foreign"].includes(state)) {
          await assert.rejects(producer.finalize(native), /original timed failure/u);
          assert.match(JSON.parse(readFileSync(join(artifacts, "trial-terminal-rejected.json"), "utf8")).error, /original timed failure/u);
          if (state !== "absent") assert.match(answer.detail!, /ownership probe failed/u);
        } else { await consumer!.acknowledged; await producer.finalize(native); assert.equal(existsSync(join(artifacts, "trial-terminal-rejected.json")), false); }
      }
      assert.equal(abort.signal.aborted, false);
    } finally { consumer?.close(); abort.abort(); h.server.stop(); await rm(root, { recursive: true, force: true }); }
  }
});
