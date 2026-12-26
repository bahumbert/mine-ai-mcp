// Tests of the agent's reads made once at its start while its body is away (run 63: a restart while the brain started
// ended it for the whole run): each read waits for the body, and one that is given up costs only what it reads.
import assert from "node:assert/strict";
import test from "node:test";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { Agent } from "../agent.ts";
import { INSTANT_TYPING } from "../body.ts";
import type { BrainEvent } from "../brain-log.ts";
import { shelterNotesQuery } from "../apart-notes.ts";
import { memoryNote, type KnownFarm, type KnownPen, type ShelterHole } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import { restartedError } from "../runtime-errors.ts";
import { McpBotRuntime, type ProtectedArea, type ToolClient } from "../runtime-client.ts";
import { FakeRuntime, scriptedMind, testPersona, until } from "../testing.ts";
import { bodyDownAt, clockedAgentFor, clockedJournaledAgent, others, say, talk } from "./agent-fixtures.test.ts";
import { newWork } from "./work.ts";

/** The reads made once at the start, in the order the agent makes them. */
const START_READS = ["events", "fights", "memory", "shelter", "areas", "status"] as const;
type StartCall = (typeof START_READS)[number];

/** The longest any case here waits on the fake clock for the bot to begin (31 waits of 10 s is the longest). */
const BEGINS_WITHIN_MS = 400_000;

const listening = (logs: readonly string[]) => until(() => logs.some((line) => line.startsWith("listening as")));
const linesStarting = (logs: readonly string[], prefix: string) => logs.filter((line) => line.startsWith(prefix));
const otherError = () => new Error("[QUERY_FAILED] the row does not parse");
const unresponsive = () => bodyDownAt(60_000);

const HOME: HomeRecord = { name: "your house", door: { x: 0, y: 64, z: 2 }, facing: "north", dimension: "overworld", min: { x: -2, y: 63, z: -1 }, max: { x: 2, y: 68, z: 3 }, house: { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials: {}, dimension: "overworld" } };
const PLACE = { name: "the old mine", detail: "at 40 60 8" };
const FARM: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: 9, y: 63, z: 9 }, madeAt: "t0", tendedAt: "t0", dimension: "overworld", state: { planted: 8, ripe: 0, empty: 0 } };
const PEN: KnownPen = { state: "ready", box: { min: { x: -2, y: 63, z: -5 }, max: { x: 2, y: 65, z: -1 } }, gate: { x: 0, y: 64, z: -1 }, facing: "north", size: 3, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: { x: 0, y: 64, z: 0 }, regionId: 7 };
const HOLE: ShelterHole = { x: 0, y: 64, z: 0, depth: 3, roofed: true, at: "2026-12-23T10:00:00.000Z" };
const AREA: ProtectedArea = { regionId: 1, label: "home", owner: "Ayla", min: { x: -4, y: 60, z: -4 }, max: { x: 4, y: 70, z: 4 } };

/** A runtime that has a home, a place, a farm, a pen, a shelter hole, a chosen stance and one protected area. */
function rememberingRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.notes = [
    memoryNote({ kind: "home", home: HOME }), memoryNote({ kind: "place", place: PLACE }), memoryNote({ kind: "farm", farm: FARM }),
    memoryNote({ kind: "pen", pen: PEN }), memoryNote({ kind: "combat_stance", name: "stand_and_fight" }), memoryNote({ kind: "shelter", hole: HOLE }),
  ];
  runtime.areas = [AREA];
  return runtime;
}

/**
 * Wraps the runtime call behind each start read: a call first throws what `fail` gives for its turn (from 1, counted by
 * read), else answers as before. `calls` counts every call of each read, failed ones included.
 */
function startCalls(runtime: FakeRuntime, fail: Partial<Record<StartCall, (turn: number) => Error | undefined>> = {}): Record<StartCall, number> {
  const calls = Object.fromEntries(START_READS.map((name) => [name, 0])) as Record<StartCall, number>;
  const turn = (name: StartCall) => {
    calls[name] += 1;
    const error = fail[name]?.(calls[name]);
    if (error !== undefined) throw error;
  };
  const events = runtime.readEvents.bind(runtime), fights = runtime.loadFights.bind(runtime), query = runtime.queryBotData.bind(runtime);
  const areas = runtime.protectedRegions.bind(runtime), status = runtime.status.bind(runtime);
  const shelterSql = shelterNotesQuery("Ayla");
  runtime.readEvents = async () => { turn("events"); return events(); };
  runtime.loadFights = async (username) => { turn("fights"); return fights(username); };
  // The memory's query is the only one that joins several kinds of notes.
  runtime.queryBotData = async (sql) => {
    if (sql === shelterSql) turn("shelter");
    else if (sql.includes(" UNION ")) turn("memory");
    return query(sql);
  };
  runtime.protectedRegions = async () => { turn("areas"); return areas(); };
  runtime.status = async () => { turn("status"); return status(); };
  return calls;
}

/** Throws `errors` in turn, then nothing. */
const inTurn = (...errors: (() => Error)[]) => (turn: number) => errors[turn - 1]?.();
/** Throws on each of the first `count` calls. */
const first = (count: number, error: () => Error) => (turn: number) => (turn <= count ? error() : undefined);
const always = (error: () => Error) => first(Number.POSITIVE_INFINITY, error);

/**
 * A clocked agent over `runtime` with its log lines, and a helper that runs the clock until it listens. `atListening`:
 * `calls` as they were when it began to listen, before its polls count among them.
 */
function startingAgent(clock: FakeClock, runtime: FakeRuntime, calls?: Record<StartCall, number>) {
  const logs: string[] = [];
  const atListening: Partial<Record<StartCall, number>> = {};
  const log = (line: string) => {
    if (line.startsWith("listening as")) Object.assign(atListening, calls);
    logs.push(line);
  };
  const started = clockedJournaledAgent(clock, runtime, {}, { log });
  return { ...started, logs, atListening, begins: (maxMs = BEGINS_WITHIN_MS) => clock.settle(listening(logs), maxMs, 500) };
}

/** What the agent knows from its start reads. */
function known(agent: Agent) {
  const memory = agent["memory"];
  return { home: memory.home, places: memory.places, farms: memory.farms, pens: memory.pens, shelter: memory.shelter, areas: memory.areas, stance: agent["stanceKeeper"].chosen };
}
const ALL_KNOWN = { home: HOME, places: [PLACE], farms: [FARM], pens: [PEN], shelter: HOLE, areas: [AREA], stance: "stand_and_fight" };

/** The next action from the state after the start: an objective is decided and its step runs. */
async function makesAStep(clock: FakeClock, runtime: FakeRuntime, started: ReturnType<typeof startingAgent>): Promise<void> {
  started.action.reply({ step: { skill: "collect_block", block: "oak_log", count: 1 } });
  started.agent["stack"].push(newWork({ text: "gather", requester: null, purpose: null }));
  await clock.settle(until(() => runtime.submitted.some((call) => call.tool === "collect_block")), 10_000);
}

/** A tool client over one bot's runtime that answers each call of the start and of a `go_to` step. */
function answeringClient(names: string[]): ToolClient {
  const data = (value: unknown) => ({ structuredContent: { response: { format: "json", data: value } } });
  const situation = { position: { x: 0, y: 64, z: 0 }, dimension: "overworld", vitals: { health: 20, food: 20 }, inventory: { stacks: [] }, nearby: { players: [] } };
  return {
    close: async () => {},
    callTool: async ({ name }) => {
      names.push(name);
      if (name === "view_status") return data({ result: { situation } });
      if (name === "read_recent_events") return data({ result: { events: [], remainingEventCount: 0 } });
      if (name === "query_bot_data") return data({ result: { status: "succeeded", query: { columns: [], rows: [], returnedRows: 0, truncated: false } } });
      return data({ state: "settled", actionId: "a1", output: { result: { status: "succeeded" } } });
    },
  };
}

test("a brain whose first call meets a restarted body plays: it listens and makes a step (run 63)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const names: string[] = [];
  const lost: ToolClient = { close: async () => {}, callTool: async () => { throw new StreamableHTTPError(404, "Session not found"); } };
  const runtime = McpBotRuntime.over(lost, "Ayla", async () => answeringClient(names));
  const logs: string[] = [];
  const tiers = scriptedMind();
  const agent = new Agent({ persona: testPersona(), runtime, mind: tiers.mind, otherAgents: others(), log: (line) => logs.push(line), typing: INSTANT_TYPING, pollMs: 5 });
  const controller = new AbortController();
  const running = agent.run(controller.signal);
  await clock.settle(Promise.race([listening(logs), running]), 60_000, 500);
  tiers.action.reply({ step: { skill: "go_to", x: 8, y: 64, z: 0 } });
  agent["stack"].push(newWork({ text: "walk east", requester: null, purpose: null }));
  await clock.settle(until(() => names.includes("navigate")), 10_000);
  controller.abort();
  await clock.settle(running, 10_000);
  assert.deepEqual(linesStarting(logs, "old chat unreadable"), ["old chat unreadable, retrying: Error: [BODY_RESTARTED] the body restarted: read_recent_events was not done"]);
});

for (const call of START_READS) {
  // A starting host's 503 reaches the agent as a restarted body (`runtime-client.ts` `noSession`), so it is the first failure.
  test(`the ${call} read meets a restarted body, a body down and a host that cannot be reached, then answers: the bot plays and knows each thing once`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = rememberingRuntime();
    const calls = startCalls(runtime, { [call]: inTurn(() => restartedError(call), unresponsive, () => new TypeError("fetch failed")) });
    const started = startingAgent(clock, runtime, calls);
    await started.begins();
    assert.deepEqual(known(started.agent), ALL_KNOWN);
    assert.equal(started.atListening[call], 4, "three failures, then the answer");
    for (const other of START_READS) if (other !== call && other !== "status") assert.equal(started.atListening[other], 1, `${other} is read once`);
    await makesAStep(clock, runtime, started);
    await started.stop();
  });
}

test("the fights read fails with the body away and a player speaks in the wait: the events are not read again and the bot answers that line", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const calls = startCalls(runtime, { fights: inTurn(unresponsive) });
  const started = startingAgent(clock, runtime);
  started.chat.reply(talk("hello Steve"));
  await clock.settle(until(() => calls.fights === 1), 10_000);
  runtime.inbox = [say("Steve", "Ayla, hello")];
  await started.begins();
  await clock.settle(until(() => runtime.said.length > 0), 10_000);
  assert.deepEqual(runtime.said, ["hello Steve"]);
  await started.stop();
});

test("a body away for 10 minutes: the brain waits, shows it, and then plays", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = rememberingRuntime();
  let away = true;
  const calls = startCalls(runtime, { events: () => (away ? unresponsive() : undefined) });
  const started = startingAgent(clock, runtime);
  const shown = () => started.events.filter((event): event is Extract<BrainEvent, { kind: "state" }> => event.kind === "state").map((event) => event.step);
  await clock.advance(600_000, 500);
  assert.deepEqual(linesStarting(started.logs, "listening as"), []);
  assert.deepEqual([calls.fights, calls.memory, calls.status], [0, 0, 0], "no later read is made in the wait");
  assert.match(shown().at(-1) ?? "", /^my body is /u, "the monitor shows the body down");
  assert.equal(linesStarting(started.logs, "old chat unreadable").length, 2, "one message is logged at its 1st and 10th try, not each");
  away = false;
  const before = shown().length;
  await started.begins();
  assert.equal(shown()[before], null, "the first read that works clears it");
  assert.ok(shown().slice(before).every((step) => !/^my body is /u.test(step ?? "")), "and it is not shown after the wait");
  assert.deepEqual(known(started.agent), ALL_KNOWN);
  await makesAStep(clock, runtime, started);
  await started.stop();
});

test("a body stopped before the first read: the brain waits for it, says so once, and plays when it is back", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = rememberingRuntime();
  runtime.stopBody();
  const calls = startCalls(runtime);
  const started = startingAgent(clock, runtime);
  await clock.advance(600_000, 500);
  assert.equal(linesStarting(started.logs, "body stopped:").length, 1);
  assert.deepEqual([calls.fights, calls.memory, calls.status, linesStarting(started.logs, "listening as").length], [0, 0, 0, 0]);
  runtime.restoreBody();
  await started.begins();
  assert.equal(linesStarting(started.logs, "body back").length, 1);
  assert.deepEqual(started.logs.filter((line) => line.includes("unreadable")), [], "a stopped body is not asked as an unreadable one");
  assert.deepEqual(known(started.agent), ALL_KNOWN);
  await started.stop();
});

/** What a memory read that is given up costs. */
const MEMORY_LOST = { home: null, places: [], farms: [], pens: [], shelter: null, stance: "balanced" } as const;

for (const { restarts, outcome, lost, lines } of [
  { restarts: 30, outcome: "then an answer: the memory is recalled", lost: {}, lines: [] },
  { restarts: 31, outcome: "the read is given up and the bot plays without its memory", lost: MEMORY_LOST, lines: ["could not recall its memory: Error: [BODY_RESTARTED] the body restarted: query_bot_data was not done"] },
]) {
  test(`${restarts} restarted answers in a row at the memory read: ${outcome}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = rememberingRuntime();
    const calls = startCalls(runtime, { memory: first(restarts, () => restartedError("query_bot_data")) });
    const started = startingAgent(clock, runtime);
    await started.begins();
    assert.equal(calls.memory, 31);
    assert.deepEqual(known(started.agent), { ...ALL_KNOWN, ...lost });
    assert.deepEqual(linesStarting(started.logs, "could not recall its memory"), lines);
    await makesAStep(clock, runtime, started);
    await started.stop();
  });
}

test("a restarted answer between other errors does not count towards them, and restarted answers are counted in a row", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = rememberingRuntime();
  const restarted = () => restartedError("query_bot_data");
  // 20 restarted, a body down (the row starts again), 20 restarted, two other errors, then the answer.
  const calls = startCalls(runtime, { memory: inTurn(...Array<() => Error>(20).fill(restarted), unresponsive, ...Array<() => Error>(20).fill(restarted), otherError, otherError) });
  const started = startingAgent(clock, runtime);
  await started.begins(600_000);
  assert.ok(calls.memory > 40, "both rows of restarted answers were met");
  assert.deepEqual(known(started.agent), ALL_KNOWN);
  await started.stop();
});

test("other errors count in all, across a restart and a body down: the third gives the read up", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = rememberingRuntime();
  const calls = startCalls(runtime, { memory: inTurn(otherError, () => restartedError("query_bot_data"), otherError, unresponsive, otherError) });
  const started = startingAgent(clock, runtime);
  await started.begins();
  assert.equal(calls.memory, 5);
  assert.equal(started.agent["memory"].home, null);
  await started.stop();
});

for (const [name, error] of [["another error", otherError],["a request timeout", () => new McpError(ErrorCode.RequestTimeout, "Request timed out")]] as const) {
  test(`${name} at each read twice: the third try answers and nothing is lost`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = rememberingRuntime();
    const twice = first(2, error);
    startCalls(runtime, { events: twice, fights: twice, memory: twice, shelter: twice, areas: twice });
    const started = startingAgent(clock, runtime);
    await started.begins();
    assert.deepEqual(known(started.agent), ALL_KNOWN);
    assert.deepEqual(started.logs.filter((line) => line.startsWith("could not")), []);
    await started.stop();
  });
}

/** What each read that is given up logs and costs. */
const GIVEN_UP = [
  { call: "events", line: "could not discard the old chat: Error: [QUERY_FAILED] the row does not parse; plays on", lost: {} },
  { call: "fights", line: "fight history unreadable: Error: [QUERY_FAILED] the row does not parse; keeping streamed fights", lost: {} },
  { call: "memory", line: "could not recall its memory: Error: [QUERY_FAILED] the row does not parse", lost: MEMORY_LOST },
  { call: "shelter", line: "could not recall its shelter: Error: [QUERY_FAILED] the row does not parse", lost: { shelter: null } },
  { call: "areas", line: "could not read its protected areas: Error: [QUERY_FAILED] the row does not parse", lost: { areas: [] } },
] as const;

for (const { call, line, lost } of GIVEN_UP) {
  test(`the ${call} read failing for ever with another error is given up after 3 tries and costs only what it reads`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = rememberingRuntime();
    // Events and areas are read again later (each poll, each animal step): there only the start read's three tries fail.
    const calls = startCalls(runtime, { [call]: call === "events" || call === "areas" ? first(3, otherError) : always(otherError) });
    const started = startingAgent(clock, runtime, calls);
    await started.begins();
    if (call !== "events") assert.equal(started.atListening[call], 3);
    assert.deepEqual(known(started.agent), { ...ALL_KNOWN, ...lost });
    assert.deepEqual(started.logs.filter((entry) => entry.startsWith("could not") || entry.startsWith("fight history unreadable:")), [line]);
    await makesAStep(clock, runtime, started);
    await started.stop();
  });
}

test("the status read is never given up: it goes on past 30 restarted answers and 3 other errors", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const restarted = () => restartedError("view_status");
  startCalls(runtime, { status: inTurn(...Array<() => Error>(40).fill(restarted), ...Array<() => Error>(5).fill(otherError)) });
  const started = startingAgent(clock, runtime);
  await started.begins(600_000);
  await started.stop();
});

/** A read held in one of its two waits: a timed one (a body down) or the body wait (a stopped body). */
const HELD_AT = [
  { wait: "a timed wait", at: "events", arrange: (_runtime: FakeRuntime) => ({ events: always(unresponsive) }) },
  { wait: "a timed wait", at: "memory", arrange: (_runtime: FakeRuntime) => ({ memory: always(unresponsive) }) },
  { wait: "the body wait", at: "events", arrange: (runtime: FakeRuntime) => { runtime.stopBody(); return {}; } },
  { wait: "the body wait", at: "memory", arrange: (runtime: FakeRuntime) => ({ memory: () => { runtime.stopBody(); return undefined; } }) },
] as const;

for (const { wait, at, arrange } of HELD_AT) {
  test(`a brain stopped in ${wait} at the ${at} read ends at once: it never listens and reads no more`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = rememberingRuntime();
    const calls = startCalls(runtime, arrange(runtime));
    const started = startingAgent(clock, runtime);
    await clock.advance(1_000, 500);
    assert.equal(calls[at], 1);
    const atStop = { ...calls };
    await started.stop();
    await clock.advance(120_000, 1_000);
    assert.deepEqual(calls, atStop);
    assert.deepEqual([calls.areas, calls.status, runtime.queries.length], [0, 0, 0]);
    assert.deepEqual(linesStarting(started.logs, "listening as"), []);
    assert.deepEqual(started.logs.filter((line) => line.startsWith("could not")), []);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

test("a brain stopped while its status read is held ends without listening", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const held = runtime.holdNextStatus();
  const logs: string[] = [];
  const { stop } = clockedAgentFor(clock, runtime, {}, { log: (line) => logs.push(line) });
  await clock.settle(held.started, 10_000);
  const stopped = stop();
  held.release();
  await stopped;
  assert.deepEqual(linesStarting(logs, "listening as"), []);
  assert.equal(clock.pendingGlobalTimers(), 0);
});
