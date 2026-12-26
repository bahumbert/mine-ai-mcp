// Tests of the brain's first contact with a bot's host: it waits for a starting body, and a bot whose body does not come
// up does not stop the others.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { tmpfsDirectory } from "../../src/test-support/bot-data.ts";
import { createFakeClock, type FakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";
import { botsReached, meetBot, openBrainLog, type FirstContact } from "./first-contact.ts";
import { McpBotRuntime } from "./runtime-client.ts";

/** The supervisor's answer on `/mcp` and `/health` while its runtime is not ready (`runtime-supervisor-requests.ts`). */
const notReady = (error = "Minecraft runtime is starting or saving its failure.") =>
  Response.json({ ok: false, runtime: { state: "starting", failure: null }, minecraft: { connected: false }, error }, { status: 503 });
/** Its saved failure answering one MCP call (`runtime-supervisor-failure.ts` `answerFailure`). */
const savedFailure = (id: unknown, message = "[RUNTIME_EXITED] the runtime exited") =>
  Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message, data: { code: "RUNTIME_EXITED", restart: null, message } } });
const stoppedFailure = "[RUNTIME_EXITED] [RUNTIME_STOPPED] stays down";
const refused = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
const HOST_URL = "http://127.0.0.1:1/mcp";

/** What a host answers in place of a ready one, by the turn (from 1) of the call: its health, and the session's opening. */
interface HostAnswers {
  readonly health?: (turn: number) => Response | undefined;
  readonly connect?: (turn: number, id: unknown) => Response | undefined;
}

/** One bot's host as `fetch` sees it: `asked` holds the clock's reading at each health call and each session opening. */
function fakeHost(clock: FakeClock, answers: HostAnswers = {}) {
  const directory = mkdtempSync(join(tmpfsDirectory(), "first-contact-"));
  const asked = { health: [] as number[], connect: [] as number[] };
  const ready = { ok: true, minecraft: { connected: true, botData: { file: join(directory, "bot.db") } } };
  const fetch: FetchLike = async (url, init) => {
    if (new URL(url).pathname === "/health") {
      asked.health.push(clock.now());
      return answers.health?.(asked.health.length) ?? Response.json(ready);
    }
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const message = JSON.parse(String(init.body)) as { id?: unknown; method: string; params?: { protocolVersion?: string } };
    if (message.method === "initialize") {
      asked.connect.push(clock.now());
      const opened = { protocolVersion: message.params?.protocolVersion, capabilities: {}, serverInfo: { name: "host", version: "0" } };
      return answers.connect?.(asked.connect.length, message.id) ?? Response.json({ jsonrpc: "2.0", id: message.id, result: opened });
    }
    if (message.id === undefined) return new Response(null, { status: 202 });
    const query = { status: "succeeded", query: { columns: [], rows: [], returnedRows: 0, truncated: false } };
    return Response.json({ jsonrpc: "2.0", id: message.id, result: { content: [], structuredContent: { response: { format: "json", data: { result: query } } } } });
  };
  return { fetch, asked, brainLog: join(directory, "brain.jsonl"), [Symbol.dispose]: () => rmSync(directory, { recursive: true, force: true }) };
}

/** A bot's first contact as `main.ts` makes it. */
function meet(host: ReturnType<typeof fakeHost>, name: string) {
  const logs: string[] = [];
  const log = (line: string) => void logs.push(line);
  const connect = (contact: FirstContact) => McpBotRuntime.connect(HOST_URL, `agent-${name}`, name, contact);
  return { logs, log, contact: meetBot(HOST_URL, connect, { log, fetch: host.fetch }) };
}

test("two bots, one whose host answers 503 twice at the health call and at the connect: both get a brain log and a runtime", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  using ready = fakeHost(clock);
  const twice = (turn: number) => (turn <= 2 ? notReady() : undefined);
  using starting = fakeHost(clock, { health: twice, connect: twice });
  const bots = [meet(ready, "Ayla"), meet(starting, "Brea")];
  const met = await clock.settle(botsReached(bots), 60_000, 500);
  assert.deepEqual(met.map((bot) => bot?.brainLog?.path), [ready.brainLog, starting.brainLog]);
  assert.deepEqual(starting.asked, { health: [0, 5_000, 10_000], connect: [10_000, 15_000, 20_000] });
  assert.deepEqual(ready.asked, { health: [0], connect: [0] });
  assert.deepEqual(bots[0]!.logs, []);
  assert.equal(bots[1]!.logs.length, 2, "one line for the brain log's wait and one for the connection's, however many tries");
  assert.match(bots[1]!.logs[0]!, /^the brain log waits for the starting body: .*Minecraft runtime is starting/u);
  assert.match(bots[1]!.logs[1]!, /^the connection waits for the starting body: Error: .*Minecraft runtime is starting/u);
  for (const bot of met) assert.deepEqual(await bot!.runtime.queryBotData("SELECT 1"), [], "the next call over the reached session is answered");
  await Promise.all(met.map((bot) => bot!.runtime.close()));
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a supervisor's saved failure answering the connect is waited for, and each distinct one is logged once", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  using host = fakeHost(clock, { connect: (turn, id) => (turn <= 4 ? savedFailure(id, `[RUNTIME_EXITED] exit ${turn <= 2 ? 1 : 2}`) : undefined) });
  const logs: string[] = [];
  const runtime = await clock.settle(McpBotRuntime.connect(HOST_URL, "agent-brea", "Brea", { log: (line) => logs.push(line), fetch: host.fetch }), 60_000, 500);
  assert.deepEqual(host.asked.connect, [0, 5_000, 10_000, 15_000, 20_000]);
  assert.equal(logs.length, 2);
  await runtime.close();
});

/** 5 minutes of tries 5 s apart, the first one included. */
const TRIES_IN_THE_LIMIT = 61;

for (const { down, outcome } of [
  { down: TRIES_IN_THE_LIMIT - 1, outcome: "a runtime" },
  { down: TRIES_IN_THE_LIMIT, outcome: "today's result" },
]) {
  test(`a host that answers 503 ${down} times at the connect ends in ${outcome}, 5 minutes on`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    using host = fakeHost(clock, { connect: (turn) => (turn <= down ? notReady() : undefined) });
    const connecting = McpBotRuntime.connect(HOST_URL, "agent-brea", "Brea", { log: () => {}, fetch: host.fetch }).then(
      (runtime) => runtime.close().then(() => "a runtime"),
      (error: unknown) => (error instanceof StreamableHTTPError && error.code === 503 ? "today's result" : String(error)),
    );
    assert.equal(await clock.settle(connecting, 400_000, 500), outcome);
    assert.equal(host.asked.connect.length, TRIES_IN_THE_LIMIT);
    assert.equal(host.asked.connect.at(-1), 300_000);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

test("a health that says not connected but names its bot data opens the brain log at once", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  using data = fakeHost(clock);
  const disconnected = { ok: false, minecraft: { connected: false, botData: { file: join(data.brainLog, "..", "bot.db") } } };
  using host = fakeHost(clock, { health: () => Response.json(disconnected, { status: 503 }) });
  const log = await clock.settle(openBrainLog(HOST_URL, { fetch: host.fetch }), 10_000, 500);
  assert.equal(log?.path, data.brainLog);
  assert.equal(host.asked.health.length, 1);
});

/** The saved failure answering a `/health` call the runtime held when it failed (`answerFailure`: a GET has no id, so 503 and no `minecraft`). */
const failedInFlight = (message: string) =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code: -32603, message, data: { code: "RUNTIME_EXITED", restart: null, message } } }, { status: 503 });

for (const { message, outcome, opened, healthAt } of [
  { message: "[RUNTIME_UNRESPONSIVE] the runtime is silent", outcome: "is waited for", opened: true, healthAt: [0, 5_000] },
  { message: stoppedFailure, outcome: "of a body stopped for good ends the wait", opened: false, healthAt: [0] },
]) {
  test(`a supervisor's failure answering the health call in flight ${outcome}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    using host = fakeHost(clock, { health: (turn) => (turn === 1 ? failedInFlight(message) : undefined) });
    const log = await clock.settle(openBrainLog(HOST_URL, { log: () => {}, fetch: host.fetch }), 10_000, 500);
    assert.equal(log?.path ?? null, opened ? host.brainLog : null);
    assert.deepEqual(host.asked.health, healthAt);
  });
}

for (const { why, answers, error } of [
  { why: "a refused connection", answers: { health: refused, connect: refused }, error: /fetch failed/u },
  { why: "a body stopped for good", answers: { health: () => notReady(stoppedFailure), connect: (_turn: number, id: unknown) => savedFailure(id, stoppedFailure) }, error: /\[RUNTIME_STOPPED\]/u },
]) {
  test(`${why} fails at once: no brain log, no second try`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    using host = fakeHost(clock, answers);
    const logs: string[] = [];
    const contact = { log: (line: string) => void logs.push(line), fetch: host.fetch };
    assert.equal(await clock.settle(openBrainLog(HOST_URL, contact), 1_000, 500), null);
    await assert.rejects(clock.settle(McpBotRuntime.connect(HOST_URL, "agent-brea", "Brea", contact), 1_000, 500), error);
    assert.deepEqual([host.asked.health.length, host.asked.connect.length, logs.length], [1, 1, 0]);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

test("one bot whose body never comes up is left out after 5 minutes, and the others are reached", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  using ready = fakeHost(clock);
  using dead = fakeHost(clock, { health: () => notReady(), connect: () => notReady() });
  const bots = [meet(ready, "Ayla"), meet(dead, "Brea")];
  const [ayla, brea] = await clock.settle(botsReached(bots), 400_000, 500);
  assert.equal(clock.now(), 300_000, "the brain log and the connection share one wait of 5 minutes");
  assert.equal(brea, null);
  assert.equal(dead.asked.health.length, TRIES_IN_THE_LIMIT, "its health was asked until the limit");
  assert.deepEqual([ready.asked, dead.asked.connect], [{ health: [0], connect: [0] }, [300_000]], "the reached bot waits for nothing; the other's last try is at the limit");
  assert.deepEqual(await ayla!.runtime.queryBotData("SELECT 1"), []);
  assert.deepEqual(bots[0]!.logs, []);
  assert.match(bots[1]!.logs.at(-1)!, /^left out: its body did not come up: /u);
  await ayla!.runtime.close();
  assert.equal(clock.pendingGlobalTimers(), 0);
});

/** One bot's contact with a given end, for what `botsReached` does with it. */
const ends = <T>(contact: Promise<T>, logs: string[] = []) => ({ contact, log: (line: string) => void logs.push(line) });

for (const { why, error } of [
  { why: "a body stopped for good", error: new McpError(ErrorCode.InternalError, stoppedFailure, { code: "RUNTIME_EXITED" }) },
  { why: "a call never answered", error: new McpError(ErrorCode.RequestTimeout, "Request timed out") },
]) {
  test(`a bot with ${why} is left out and the others are reached; with no other, the brain ends with it`, async () => {
    const logs: string[] = [];
    assert.deepEqual(await botsReached([ends(Promise.resolve("Ayla")), ends<string>(Promise.reject(error), logs)]), ["Ayla", null]);
    assert.equal(logs.length, 1);
    await assert.rejects(botsReached([ends(Promise.reject<string>(error))]), error);
  });
}

test("a refused connection ends the brain at once, while another bot is still waited for", async () => {
  const error = new TypeError("fetch failed");
  await assert.rejects(botsReached([ends(new Promise<string>(() => {})), ends(Promise.reject<string>(error))]), error);
});
