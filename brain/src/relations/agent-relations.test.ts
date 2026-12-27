import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Body, INSTANT_TYPING } from "../body.ts";
import { BodyDown } from "../body-down.ts";
import { grantSql } from "../bot-data-sql.ts";
import { orderRefusalNote } from "../chat-reply-checks.ts";
import { FakeRuntime, movedClocks, scriptedMind, testPersona, until, untrustingPersona } from "../testing.ts";
import { answersTo, clockUntil } from "../agent/agent-fixtures.test.ts";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { OrderStock } from "../agent/order-stock.ts";
import { newWork, type StepRun } from "../agent/work.ts";
import { chargeStock } from "../agent/stock-charge.ts";
import type { Step } from "../actions.ts";
import { snapshotWith } from "../prompt-fixtures.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { AgentRelations, type AgentRelationsDeps } from "./agent-relations.ts";
import { ChestBoard } from "./chest-board.ts";
import { TradeBoard } from "./board.ts";
import { EARLIER_GAIN_MS, EARLIER_GIVE_MS } from "./earlier.ts";
import { obeyChance } from "./obey.ts";
import { GIVE_OUTSIDE_TRADE } from "./order-refusal.ts";
import { newRelation, parseRelationNote, relationNote, withTrade } from "./record.ts";
import { openRequest } from "./requests.ts";
import type { RelationEvent } from "./types.ts";

const OBEY_CURVE = { zeroAt: -60, chanceAtZero: 0.7, fullAt: 100 };

/** A test on its own mocked clock: installed for the body (`using`) and gone when it returns; its waits and yields move that clock. */
function mockedTest(name: string, body: (timers: FakeClock) => void | Promise<void>): void {
  test(name, async () => {
    const timers = createFakeClock({ mode: "mocked" });
    using _timers = timers.install();
    await body(timers);
  });
}

function relationsWithClock(timers: FakeClock, over: Partial<AgentRelationsDeps> = {}) {
  const rows: RelationEvent[] = [];
  const runtime = new FakeRuntime();
  let statusCalls = 0;
  const status = runtime.status.bind(runtime);
  runtime.status = async () => { statusCalls += 1; return status(); };
  const clock = { now: () => time.at, sleep: async () => {} };
  const time = { at: 1_000_000 };
  const relations = new AgentRelations({
    persona: testPersona(), mind: scriptedMind().mind, runtime, body: {} as Body, takeHandoff: () => {},
    isAgent: () => false, lacks: () => [], shortOfObjective: () => [], journal: (event) => { if (event.kind === "relation") rows.push(event); }, log: () => {}, clock, monotonic: () => time.at,
    hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0, ...over,
  });
  const look = async () => { relations.look(new Set(), new Set(), new AbortController().signal); await timers.advance(5); };
  return { relations, time, look, rows, calls: () => statusCalls, timers };
}

const MIN = 60_000;
const IRON_TRADE = { action: "accept" as const, give: [{ item: "bread", count: 5 }], get: [{ item: "iron_ingot", count: 5 }], first: "them" as const };

/** Relations over a runtime whose two clocks (the wall `Date.now` and the monotonic `performance.now`) are moved by hand: `time.offset` moves both, `clocks` each alone. */
function relationsOverTime(t: TestContext, persona = testPersona()) {
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const clocks = movedClocks(t);
  const time = clocks;
  /** Armed, the journal throws on the next `received` event: a tick that fails after it credited a payment. */
  const journal = { failOnReceived: false };
  const relations = new AgentRelations({
    persona, mind: scriptedMind().mind, runtime, body: {} as Body, takeHandoff: () => {},
    isAgent: () => false, lacks: () => [], shortOfObjective: () => [], log: (line) => logs.push(line), hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false, obeyRandom: () => 0,
    journal: (event) => {
      if (journal.failOnReceived && event.kind === "trade" && event.event === "received") {
        journal.failOnReceived = false;
        throw new Error("journal down");
      }
    },
  });
  const carry = (iron: number) => { runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, inventory: [{ name: "bread", count: 10 }, ...(iron > 0 ? [{ name: "iron_ingot", count: iron }] : [])], players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] }; };
  carry(0);
  /** One look; when it starts a tick, waits for the tick to end. */
  const look = async (yields: string[] = []) => {
    const answer = relations.look(new Set(yields), new Set(), new AbortController().signal);
    await until(() => !(relations as unknown as { looking: boolean }).looking);
    return answer;
  };
  const trade = () => relations.book.get("Theo")?.trades.at(-1);
  const keptLines = () => logs.filter((line) => line.includes("picked up while a player talked"));
  return { relations, runtime, logs, time, clocks, journal, carry, look, trade, keptLines };
}

test("the earlier give window runs on the monotonic clock: a wall clock stepped back 2 s does not keep a give of 10 min ago", async (t) => {
  const h = relationsOverTime(t);
  await h.relations.trades.gaveOutside("Theo", "bread", 5);
  h.clocks.monotonic(EARLIER_GIVE_MS + 1_000);
  h.clocks.wall(-2_000);
  await h.relations.trades.onDecision({ ...IRON_TRADE, first: "me" }, "Theo", h.runtime.snapshot);
  assert.equal(h.trade()?.state, "agreed", "the give of 10 min ago is no credit of the new trade");
  assert.deepEqual(h.relations.trades.leftToGive(h.trade()!.id), [{ item: "bread", count: 5 }]);
});

test("a window closed by monotonic time stays closed when the wall clock is stepped back", async (t) => {
  const h = relationsOverTime(t);
  h.relations.trades.heardLine("Theo", Date.now(), 2);
  assert.equal(await h.look(), "ticked");
  h.clocks.monotonic(EARLIER_GAIN_MS + 1_000);
  h.clocks.wall(-2_000);
  assert.equal(await h.look(), "idle", "10 min of monotonic time are over");
});

test("the trade's times are wall times: an agreement written through the relations is a date of today, not a monotonic reading", async (t) => {
  const h = relationsOverTime(t);
  await h.relations.trades.onDecision(IRON_TRADE, "Theo", h.runtime.snapshot);
  assert.ok((h.trade()?.agreedAt ?? 0) > 1_700_000_000_000, `agreed at ${h.trade()?.agreedAt}`);
});

test("B2: hours of own work after a window closed by time are not kept as a talking player's earlier gain", async (t) => {
  const h = relationsOverTime(t);
  h.relations.trades.heardLine("Theo", Date.now(), 2);
  assert.equal(await h.look(), "ticked");
  h.time.offset += 11 * MIN;
  assert.equal(await h.look(), "idle", "the window closed by time");
  h.time.offset += 60 * MIN;
  h.carry(20);
  h.relations.trades.heardLine("Theo", Date.now(), 2);
  assert.equal(await h.look(), "ticked");
  assert.deepEqual(h.keptLines(), []);
  await h.relations.trades.onDecision(IRON_TRADE, "Theo", h.runtime.snapshot);
  assert.equal(h.trade()?.state, "agreed");
  assert.deepEqual(h.trade()?.received, []);
});

test("B2: the same when the window was kept open by a fresh gain that then lapsed", async (t) => {
  const h = relationsOverTime(t);
  h.relations.trades.heardLine("Theo", Date.now(), 2);
  await h.look();
  h.time.offset += 1 * MIN;
  h.carry(5);
  await h.look();
  assert.equal(h.keptLines().length, 1, "the 5 iron picked up while Theo talked");
  h.time.offset += 12 * MIN;
  assert.equal(await h.look(), "idle", "the gain's 10 min are over");
  h.time.offset += 60 * MIN;
  h.carry(25);
  h.relations.trades.heardLine("Theo", Date.now(), 2);
  await h.look();
  assert.ok(!h.logs.some((line) => line.includes("20 iron_ingot")), h.logs.join("\n"));
});

test("B3: a tick whose status failed restarts the baseline: the next one counts no gain", async (t) => {
  const h = relationsOverTime(t);
  await h.relations.trades.onDecision(IRON_TRADE, "Theo", h.runtime.snapshot);
  await h.look();
  h.carry(3);
  const status = h.runtime.status.bind(h.runtime);
  h.runtime.status = async () => { throw new Error("status down"); };
  assert.equal(await h.look(["iron_ingot"]), "ticked");
  assert.ok(h.logs.some((line) => line.includes("trade check failed")));
  h.runtime.status = status;
  h.time.offset += 3_000;
  assert.equal(await h.look(), "ticked");
  assert.deepEqual(h.keptLines(), []);
  assert.deepEqual(h.trade()?.received, [], "the step's iron is not Theo's payment");
});

test("R1: a tick that fails after it read the status keeps its baseline: the payment tossed next is still credited", async (t) => {
  const h = relationsOverTime(t);
  const owing = { ...IRON_TRADE, get: [{ item: "iron_ingot", count: 5 }, { item: "oak_log", count: 2 }] };
  await h.relations.trades.onDecision(owing, "Theo", h.runtime.snapshot);
  await h.look();
  h.time.offset += 1_000;
  h.carry(5);
  h.journal.failOnReceived = true;
  await h.look();
  assert.ok(h.logs.some((line) => line.includes("trade check failed")), h.logs.join("\n"));
  assert.deepEqual(h.trade()?.received, [{ item: "iron_ingot", count: 5 }], "the iron was credited before the journal failed");
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [...h.runtime.snapshot.inventory, { name: "oak_log", count: 2 }] };
  h.time.offset += 1_000;
  await h.look();
  assert.deepEqual(h.trade()?.received, [{ item: "iron_ingot", count: 5 }, { item: "oak_log", count: 2 }]);
  assert.equal(h.trade()?.state, "they_gave");
});

test("R1: a hand-off check that throws before the tick forgets the baseline like a failed status", async (t) => {
  const h = relationsOverTime(t);
  await h.relations.trades.onDecision(IRON_TRADE, "Theo", h.runtime.snapshot);
  await h.look();
  h.carry(3);
  const reconcile = h.relations.trades.reconcileHandoffs.bind(h.relations.trades);
  h.relations.trades.reconcileHandoffs = () => { throw new Error("stack unreadable"); };
  await h.look(["iron_ingot"]);
  assert.ok(h.logs.some((line) => line.includes("stack unreadable")));
  h.relations.trades.reconcileHandoffs = reconcile;
  h.time.offset += 3_000;
  await h.look();
  assert.deepEqual(h.keptLines(), []);
  assert.deepEqual(h.trade()?.received, [], "the step's iron is not Theo's payment");
});

test("an open trade keeps its baseline between ticks: a payment tossed in between is credited", async (t) => {
  const h = relationsOverTime(t);
  await h.relations.trades.onDecision(IRON_TRADE, "Theo", h.runtime.snapshot);
  await h.look();
  h.time.offset += 1_000;
  h.carry(5);
  assert.equal(await h.look(), "ticked");
  assert.deepEqual(h.trade()?.received, [{ item: "iron_ingot", count: 5 }]);
});

mockedTest("look() answers idle with nothing busy, busy_wait inside the throttle or while a tick runs, ticked otherwise", async (timers) => {
  const { relations, time, look } = relationsWithClock(timers);
  const signal = new AbortController().signal;
  assert.equal(relations.look(new Set(), new Set(), signal), "idle");
  relations.trades.heardLine("Theo", Date.now(), 2);
  assert.equal(relations.look(new Set(), new Set(), signal), "ticked");
  assert.equal(relations.look(new Set(), new Set(), signal), "busy_wait", "a tick is running");
  await timers.advance(5);
  assert.equal(relations.look(new Set(), new Set(), signal), "busy_wait", "inside the watch throttle");
  time.at += 2_000;
  assert.equal(relations.look(new Set(), new Set(), signal), "ticked");
  await look();
  assert.equal(relations.look(new Set(), new Set(), AbortSignal.abort()), "idle", "aborted");
});

mockedTest("with only a window open look() polls status at most every 2 s", async (timers) => {
  const { relations, time, look, calls } = relationsWithClock(timers);
  relations.trades.heardLine("Theo", Date.now(), 2);
  await look();
  await look();
  assert.equal(calls(), 1, "a second look in the same instant does not poll");
  time.at += 1_999;
  await look();
  assert.equal(calls(), 1);
  time.at += 1;
  await look();
  assert.equal(calls(), 2);
});

/** A snapshot with the bot at the origin and the named players at the given x (null: online but not loaded). */
const around = (players: Record<string, number | null>): BotSnapshot => ({
  ...new FakeRuntime().snapshot, position: { x: 0, y: 64, z: 0 },
  players: Object.entries(players).map(([username, x]) => ({ username, position: x === null ? null : { x, y: 64, z: 0 } })),
});
const refusal = (n = 1) => ({ say: "", route: "talk" as const, request: "", myRequest: { n, answer: "refused" as const } });

mockedTest("a refusal heard scores the speaker", async (timers) => {
  const { relations, rows } = relationsWithClock(timers);
  relations.asked(["Theo"], "5 oak_log", null, around({ Theo: 3 }));
  await clockUntil(timers,() => relations.book.get("Theo")?.requests.length === 1);
  await relations.answered(refusal(), "Theo");
  const theo = relations.book.get("Theo")!;
  assert.deepEqual([theo.score, theo.requests, theo.ledger.map((e) => e.kind)], [-3, [], ["request_refused"]]);
  assert.deepEqual(rows.map((r) => [r.scoreKind, r.delta, r.score]), [["request_refused", -3, -3]]);
});

mockedTest("an answer that names no open request moves nothing", async (timers) => {
  const { relations, rows } = relationsWithClock(timers);
  await relations.answered(refusal(), "Theo");
  assert.equal(relations.book.get("Theo"), null, "no record is made for it");
  relations.asked(["Theo"], "bread", null, around({ Theo: 3 }));
  await clockUntil(timers,() => relations.book.get("Theo")?.requests.length === 1);
  await relations.answered(refusal(2), "Theo");
  assert.deepEqual([relations.book.get("Theo")?.requests.length, rows.length], [1, 0]);
});

mockedTest("an ignored request scores after 2 min with no brain tick in between", async (timers) => {
  const { relations, time, look, rows } = relationsWithClock(timers);
  relations.asked(["Theo"], "5 oak_log", null, around({ Theo: 3 }));
  await clockUntil(timers,() => relations.book.get("Theo")?.requests.length === 1);
  await look();
  time.at += 110_000;
  await look();
  assert.equal(relations.book.get("Theo")!.ledger.length, 0, "not yet");
  time.at += 10_000;
  await look();
  await clockUntil(timers,() => relations.book.get("Theo")!.ledger.length === 1);
  const theo = relations.book.get("Theo")!;
  assert.deepEqual([theo.requests, theo.ledger[0]?.kind, theo.ledger[0]?.why], [[], "request_ignored", "did not answer when you asked for 5 oak_log"]);
  assert.deepEqual(rows.map((r) => r.scoreKind), ["request_ignored"]);
  time.at += 10 * MIN;
  await look();
  assert.equal(relations.book.get("Theo")!.ledger.length, 1, "scored once");
});

mockedTest("the request check is throttled on the monotonic clock: the wall clock moving does not run it, 5 s of monotonic time does", async (timers) => {
  const mono = { at: 1_000 };
  const { relations, time, look, rows } = relationsWithClock(timers, { monotonic: () => mono.at });
  relations.asked(["Theo"], "5 oak_log", null, around({ Theo: 3 }));
  await clockUntil(timers,() => relations.book.get("Theo")?.requests.length === 1);
  await look();
  time.at += 3 * MIN;
  await look();
  assert.equal(rows.length, 0, "the check ran 0 s of monotonic time ago");
  mono.at += 4_000;
  await look();
  assert.equal(rows.length, 0, "the check ran 4 s of monotonic time ago, under its 5 s bound");
  mono.at += 5_000;
  await look();
  await clockUntil(timers,() => relations.book.get("Theo")!.ledger.length === 1);
  assert.deepEqual(rows.map((r) => r.scoreKind), ["request_ignored"]);
});

mockedTest("the first request check runs at once in a process whose monotonic reading is small", async (timers) => {
  const { relations, time, look, rows } = relationsWithClock(timers, { monotonic: () => 1_000 });
  relations.asked(["Theo"], "5 oak_log", null, around({ Theo: 3 }));
  await clockUntil(timers,() => relations.book.get("Theo")?.requests.length === 1);
  time.at += 3 * MIN;
  await look();
  await clockUntil(timers,() => relations.book.get("Theo")!.ledger.length === 1);
  assert.deepEqual(rows.map((r) => r.scoreKind), ["request_ignored"]);
});

mockedTest("the look of a watching bot is throttled on the monotonic clock: the wall clock moving does not poll the status", async (timers) => {
  const mono = { at: 1_000 };
  const { relations, time, look, calls } = relationsWithClock(timers, { monotonic: () => mono.at });
  relations.trades.heardLine("Theo", Date.now(), 2);
  await look();
  time.at += 5_000;
  await look();
  assert.equal(calls(), 1, "the wall clock moved 5 s, the monotonic one 0");
  mono.at += 2_000;
  await look();
  assert.equal(calls(), 2);
});

mockedTest("out of range is never ignored", async (timers) => {
  const { relations, time, look } = relationsWithClock(timers, { hearingRange: 32 });
  relations.asked(["Theo"], "bread", null, around({ Theo: 80 }));
  await clockUntil(timers,() => relations.book.get("Theo")?.requests.length === 1);
  assert.equal(relations.book.get("Theo")?.requests[0]?.inRange, false);
  await look();
  time.at += 10 * MIN;
  await look();
  await clockUntil(timers,() => relations.book.get("Theo")!.requests.length === 0);
  assert.equal(relations.book.get("Theo")!.ledger.length, 0);
});

mockedTest("whisper to an offline player is never ignored", async (timers) => {
  const online = new Set<string>();
  const { relations, time, look } = relationsWithClock(timers, { isOnline: (name) => online.has(name) });
  relations.book.load([newRelation("Zed", time.at, 0)]);
  relations.asked(["Zed"], "bread", "Zed", around({}));
  await clockUntil(timers,() => relations.book.get("Zed")?.requests.length === 1);
  assert.equal(relations.book.get("Zed")?.requests[0]?.inRange, false, "offline: nobody heard the whisper");
  relations.asked(["Theo"], "wool", "Theo", around({ Theo: null }));
  await clockUntil(timers,() => relations.book.get("Theo")?.requests.length === 1);
  assert.equal(relations.book.get("Theo")?.requests[0]?.inRange, true, "online but not loaded: a whisper reaches them");
  online.add("Zed");
  await look();
  time.at += 10 * MIN;
  await look();
  await clockUntil(timers,() => relations.book.get("Zed")!.requests.length === 0);
  assert.equal(relations.book.get("Zed")!.ledger.length, 0);
});

mockedTest("a name that is neither in the book nor online asks nothing", async (timers) => {
  const { relations } = relationsWithClock(timers);
  relations.asked(["Nobody", "Ayla"], "bread", null, around({}));
  await timers.advance(5);
  assert.deepEqual([relations.book.get("Nobody"), relations.book.get("Ayla")], [null, null]);
});

mockedTest("opening's asks_of opens a request", async (timers) => {
  const { relations } = relationsWithClock(timers);
  relations.forConversations().asked(["theo"], "iron_ingot", around({ Theo: 5 }), "Theo, got iron?");
  await clockUntil(timers,() => relations.book.get("Theo")?.requests.length === 1);
  assert.deepEqual(relations.book.get("Theo")?.requests.map((q) => [q.what, q.inRange, q.agreed, q.line]), [["iron_ingot", true, false, "Theo, got iron?"]]);
});

mockedTest("a reply stuck in the model queue is not ignored", async (timers) => {
  let waiting = true;
  const { relations, time, look, rows } = relationsWithClock(timers, { waitingFrom: () => waiting });
  relations.asked(["Theo"], "5 oak_log", null, around({ Theo: 3 }));
  await clockUntil(timers,() => relations.book.get("Theo")?.requests.length === 1);
  await look();
  time.at += 5 * MIN;
  await look();
  assert.deepEqual([relations.book.get("Theo")!.requests.length, rows.length], [1, 0], "their line is waiting for a model slot");
  await relations.answered(refusal(), "Theo");
  assert.deepEqual(rows.map((r) => r.scoreKind), ["request_refused"]);
  waiting = false;
  time.at += 10 * MIN;
  await look();
  assert.equal(relations.book.get("Theo")!.ledger.length, 1);
});

mockedTest("an ask the other bot agreed to outlasts 30 minutes of its work and three later asks, and its done then scores request_helped", async (timers) => {
  const board = new TradeBoard();
  const { relations, time, look, rows } = relationsWithClock(timers, { board });
  answersTo(board, "Theo");
  const line = "Theo, could you build me a house?";
  relations.asked(["Theo"], "a house", null, around({ Theo: 3 }), line);
  await clockUntil(timers, () => relations.book.get("Theo")?.requests.length === 1);
  await board.askAnswered("Ayla", "Theo", line, "agreed");
  time.at += 31 * MIN;
  await look();
  for (const what of ["bread", "wool", "coal"]) relations.asked(["Theo"], what, null, around({ Theo: 3 }), `Theo, any ${what}?`);
  await clockUntil(timers, () => relations.book.get("Theo")?.requests.some((q) => q.what === "coal") === true);
  await board.askAnswered("Ayla", "Theo", line, "done");
  assert.deepEqual([relations.book.get("Theo")!.requests.map((q) => q.what), rows.map((r) => r.scoreKind)], [["wool", "coal"], ["request_helped"]]);
});

mockedTest("restart drops an ask code agreed: the order it waits for is gone with the old brain", (timers) => {
  const { relations, time } = relationsWithClock(timers);
  const agreed = { what: "a house", at: time.at - MIN, inRange: true, agreed: true, heard: true, byCode: true as const, line: "Theo, a house?" };
  relations.load({ relations: [{ ...newRelation("Theo", time.at - MIN, 0), requests: [agreed] }], skipped: 0 });
  assert.deepEqual([relations.book.get("Theo")?.requests, relations.book.get("Theo")?.ledger], [[], []]);
});

mockedTest("restart drops stale requests", (timers) => {
  const { relations, time } = relationsWithClock(timers);
  const stale = { ...newRelation("Theo", time.at - 10 * MIN, 0), requests: [{ what: "bread", at: time.at - 5 * MIN, inRange: true, agreed: false, heard: false }, { what: "wool", at: time.at - 1_000, inRange: true, agreed: false, heard: false }] };
  relations.load({ relations: [stale], skipped: 0 });
  assert.deepEqual(relations.book.get("Theo")?.requests.map((q) => q.what), ["wool"]);
  assert.equal(relations.book.get("Theo")?.ledger.length, 0);
});

mockedTest("the chat block shows the speaker's open requests, numbered", async (timers) => {
  const { relations, time } = relationsWithClock(timers);
  relations.asked(["Theo"], "5 oak_log", null, around({ Theo: 3 }));
  await clockUntil(timers,() => relations.book.get("Theo")?.requests.length === 1);
  time.at += 90_000;
  const block = relations.chatBlock("Theo", [], around({ Theo: 3 }));
  assert.deepEqual(block.requests, ["1. You asked Theo for 5 oak_log 1 min ago."]);
  assert.deepEqual(relations.chatBlock("Bruno", [], around({})).requests, []);
});

mockedTest("the relations block names the speaker once when the conversation lists them", (timers) => {
  const { relations } = relationsWithClock(timers);
  const summaries = (others: readonly string[]) => relations.chatBlock("Theo", others, around({ Theo: 3 })).block.split("\n").filter((line) => /^You (and|have not dealt with) Theo/u.test(line));
  assert.equal(summaries(["Theo", "Steve"]).length, 1, "the same name");
  assert.equal(summaries(["theo"]).length, 1, "another case");
  assert.equal(summaries(["Steve"]).length, 1);
});

mockedTest("a whisper makes only the one whispered to hear: the others it asks are out of range", async (timers) => {
  const { relations } = relationsWithClock(timers);
  relations.asked(["Ayla2", "Bob"], "bread", "Ayla2", around({ Ayla2: 2, Bob: 200 }));
  await clockUntil(timers,() => relations.book.get("Bob")?.requests.length === 1 && relations.book.get("Ayla2")?.requests.length === 1);
  assert.deepEqual([relations.book.get("Ayla2")?.requests[0]?.inRange, relations.book.get("Bob")?.requests[0]?.inRange], [true, false]);
});

mockedTest("an answer journals only its own scored row, not one another writer queued before it", async (timers) => {
  const { relations, rows } = relationsWithClock(timers);
  relations.asked(["Theo"], "bread", null, around({ Theo: 3 }));
  await clockUntil(timers,() => relations.book.get("Theo")?.requests.length === 1);
  rows.length = 0;
  void relations.book.score("Theo", { kind: "trade_done", why: "paid" });
  await relations.answered(refusal(), "Theo");
  assert.deepEqual(rows.map((r) => r.scoreKind), ["request_refused"]);
});

/** A hit that took `lost` health points (none reported when undefined), dated by the book's clock. */
const hit = (attacker: string, lost: number | undefined, at: number, over: { direct?: string; kind?: string } = {}) =>
  ({ attacker, direct: null, at, ...(lost !== undefined && { lost }), ...over });

const hitRows = (rows: readonly RelationEvent[]) => rows.map((r) => [r.partner, r.scoreKind, r.delta, r.score, r.hits, r.grudge]);

mockedTest("three merged hits each journal their own amount, with the score, the count and the grudge", async (timers) => {
  const { relations, time, rows } = relationsWithClock(timers);
  for (let i = 0; i < 3; i++) {
    void relations.hurt(hit("Theo", 7, time.at));
    time.at += 400;
  }
  await clockUntil(timers,() => rows.length === 3);
  assert.deepEqual(hitRows(rows), [["Theo", "hurt", -14, -14, 1, 14], ["Theo", "hurt", -14, -28, 2, 28], ["Theo", "hurt", -14, -42, 3, 42]]);
  assert.deepEqual(relations.book.get("Theo")?.ledger.map((e) => e.delta), [-42]);
});

mockedTest("a hit that reports no health lost is journaled with 0 and counts; a thorns hit writes no record and no row", async (timers) => {
  const { relations, time, rows } = relationsWithClock(timers);
  await relations.hurt(hit("Ayla", 4, time.at, { kind: "thorns" }));
  assert.deepEqual([relations.book.get("Ayla"), rows.length, relations.recentHits("Ayla")], [null, 0, 0]);
  await relations.hurt(hit("Theo", undefined, time.at));
  assert.deepEqual(hitRows(rows), [["Theo", "hurt", 0, 0, 1, 0]]);
});

mockedTest("recentHits counts the hits of the last 10 minutes, at the time it is asked", async (timers) => {
  const { relations, time } = relationsWithClock(timers);
  assert.equal(relations.recentHits("Theo"), 0, "a stranger");
  const start = time.at;
  for (const minute of [0, 9, 18]) {
    time.at = start + minute * MIN;
    await relations.hurt(hit("Theo", 1, time.at));
  }
  assert.equal(relations.recentHits("theo"), 2);
  time.at = start + 19 * MIN + 1;
  assert.equal(relations.recentHits("Theo"), 1, "no hit since: the one at 9 min has left the window");
});

mockedTest("a stranger hit is created at the first impression; the why names the weapon", async (timers) => {
  const { relations, time, rows } = relationsWithClock(timers);
  assert.equal(relations.book.get("Theo"), null);
  void relations.hurt(hit("Theo", 2, time.at));
  void relations.hurt(hit("Ayla", 2, time.at, { direct: "arrow" }));
  await clockUntil(timers,() => rows.length === 2);
  assert.deepEqual([relations.book.get("Theo")?.score, ...rows.map((r) => r.why)], [-4, "hit you", "shot you"]);
});

/** Relations whose notes really go through a body over a fake runtime, so the notes written can be counted. */
function relationsWithNotes(timers: FakeClock) {
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const made = relationsWithClock(timers, { runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), log: (line) => logs.push(line) });
  return { ...made, notes: runtime.notes, logs };
}
const askTheo = async (c: ReturnType<typeof relationsWithClock>) => {
  c.relations.asked(["Theo"], "4 coal", null, around({ Theo: 3 }));
  await clockUntil(c.timers, () => c.relations.book.get("Theo")?.requests.length === 1);
};

mockedTest("a line from the asked partner stops the ignored score", async (timers) => {
  const c = relationsWithClock(timers);
  await askTheo(c);
  c.time.at += 10_000;
  c.relations.heardFrom("Theo");
  c.time.at += 3 * MIN;
  await c.look();
  await clockUntil(timers,() => c.relations.book.get("Theo")!.requests.length === 0);
  assert.deepEqual([c.rows.length, c.relations.book.get("Theo")!.ledger.length], [0, 0]);
});

mockedTest("a line from someone else does not stop it", async (timers) => {
  const c = relationsWithClock(timers);
  await askTheo(c);
  c.time.at += 10_000;
  c.relations.heardFrom("Ayla");
  c.time.at += 3 * MIN;
  await c.look();
  await clockUntil(timers,() => c.rows.length === 1);
  assert.equal(c.rows[0]?.scoreKind, "request_ignored");
});

mockedTest("a line read before the ask does not count", async (timers) => {
  const c = relationsWithClock(timers);
  c.relations.book.load([newRelation("Theo", c.time.at, 0)]);
  c.relations.heardFrom("Theo");
  c.time.at += 1_000;
  await askTheo(c);
  c.time.at += 3 * MIN;
  await c.look();
  await clockUntil(timers,() => c.rows.length === 1);
  assert.equal(c.rows[0]?.scoreKind, "request_ignored");
});

mockedTest("a heard line writes no note when nothing changes", async (timers) => {
  const c = relationsWithNotes(timers);
  await askTheo(c);
  c.time.at += 1_000;
  c.relations.heardFrom("Theo");
  await clockUntil(timers,() => c.relations.book.get("Theo")!.requests[0]?.heard === true);
  await timers.advance(10);
  const saved = c.notes.length;
  c.relations.heardFrom("Theo");
  c.relations.heardFrom("Nobody");
  await timers.advance(10);
  assert.equal(c.notes.length, saved);
  assert.equal(c.relations.book.get("Nobody"), null, "a stranger gets no record");
});

mockedTest("heardFrom while the ask's update is still queued marks it", async (timers) => {
  const c = relationsWithClock(timers);
  c.relations.book.load([newRelation("Theo", c.time.at, 0)]);
  c.time.at += 1_000;
  c.relations.asked(["Theo"], "4 coal", null, around({ Theo: 3 }));
  c.time.at += 1_000;
  c.relations.heardFrom("Theo");
  await clockUntil(timers,() => c.relations.book.get("Theo")?.requests[0]?.heard === true);
});

mockedTest("a dropped heard request is logged and scores nothing", async (timers) => {
  const c = relationsWithNotes(timers);
  await askTheo(c);
  c.time.at += 1_000;
  c.relations.heardFrom("Theo");
  c.time.at += 3 * MIN;
  await c.look();
  await clockUntil(timers,() => c.relations.book.get("Theo")!.requests.length === 0);
  assert.deepEqual(c.logs.filter((l) => l.includes("dropped")), ["request to Theo for 4 coal dropped: they spoke since"]);
  assert.equal(c.rows.length, 0);
});

mockedTest("heardFrom stamps the line at the time it was read, not when it is noted", async (timers) => {
  const c = relationsWithClock(timers);
  c.relations.book.load([newRelation("Theo", c.time.at, 0)]);
  const readAt = c.time.at + 500;
  c.time.at += 1_000;
  await askTheo(c);
  c.time.at += 1_000;
  c.relations.heardFrom("Theo", readAt);
  await timers.advance(10);
  assert.equal(c.relations.book.get("Theo")!.requests[0]?.heard, false, "read before the ask");
});

const MOOD_LINE = /You don't feel like doing what Bruno asks right now \(you rate them -15\)\./u;

/** Relations that rate Bruno at `score`, rolling with the given sequence of random numbers. */
function relationsRating(timers: FakeClock, score: number, rolls: number[], over: Partial<AgentRelationsDeps> = {}) {
  const h = relationsWithClock(timers, { obeyRandom: () => rolls.shift() ?? 0, ...over });
  h.relations.load({ relations: [newRelation("Bruno", h.time.at, score)], skipped: 0 });
  return { ...h, rolls };
}

mockedTest("the chat block tells the model it does not feel like obeying when the roll says no, and not when it says yes", (timers) => {
  const no = relationsRating(timers,-15, [0.99]);
  const told = no.relations.chatFields("Bruno", [], around({ Bruno: 2 }));
  assert.match(told.relations?.block ?? "", MOOD_LINE);
  assert.match(told.relations?.block ?? "", /say no in your own words/u);
  assert.equal(told.orderRefusal, orderRefusalNote("Bruno"), "the reply is held to it");
  assert.equal(told.relations?.refuses, true, "and the checks after it read it");
  assert.deepEqual(no.relations.obeys("Bruno"), { obeys: false, chance: obeyChance(-15, OBEY_CURVE), score: -15 });
  const yes = relationsRating(timers,-15, [0]);
  const willing = yes.relations.chatFields("Bruno", [], around({ Bruno: 2 }));
  assert.doesNotMatch(willing.relations?.block ?? "", /don't feel like|say no in your own words/u);
  assert.equal("orderRefusal" in willing, false);
  assert.equal("refuses" in willing.relations!, false);
  assert.equal(yes.relations.obeys("Bruno")?.obeys, true);
});

// Spec 2026-12-23-collab-s1-move-in D4 "Feeling": a call that shows the speaker's offer carries no order line, the roll is made all the same.
mockedTest("an answer to an offer leaves the not-obeying line out and keeps the roll for its orders", (timers) => {
  const h = relationsRating(timers, -15, [0.99]);
  assert.doesNotMatch(h.relations.chatBlock("Bruno", [], around({ Bruno: 2 }), undefined, true).block, /don't feel like/u);
  assert.equal(h.relations.obeys("Bruno")?.obeys, false, "the roll holds: an order of Bruno's is still refused");
  assert.match(h.relations.chatBlock("Bruno", [], around({ Bruno: 2 })).block, MOOD_LINE, "the line is back once no offer is shown");
});

// What the code does now, no spec decides it: `chatFields` reads the roll for the send-back note, whatever `answering` left out of the block.
mockedTest("with a village offer or vote shown and the roll saying no, the block has no not-obeying line, and the order refusal note and the refuses mark are set all the same (the join of main's orderRefusal send-back and the collaboration track's answering call)", (timers) => {
  const h = relationsRating(timers, -15, [0.99]);
  const shown = h.relations.chatFields("Bruno", [], around({ Bruno: 2 }), undefined, true);
  assert.doesNotMatch(shown.relations?.block ?? "", /don't feel like|say no in your own words/u);
  assert.equal(shown.orderRefusal, `you do not follow Bruno's orders now, so "act" and "later" would start nothing: say so in your own way, or offer something else, with "route" "talk"`);
  assert.equal(shown.relations?.refuses, true);
});

mockedTest("a turned-down roll marks the chat input and says what to answer; a yes or a listed name marks nothing", (timers) => {
  const no = relationsRating(timers, -15, [0.99]).relations.chatBlock("Bruno", [], around({ Bruno: 2 }));
  assert.equal(no.refuses, true);
  assert.match(no.block, /anything new they ask you to do or hand over is "talk": say no in your own words \(you may offer a trade when they want items\)\. Answer a question or small talk as usual\./u);
  assert.equal(relationsRating(timers, -15, [0]).relations.chatBlock("Bruno", [], around({ Bruno: 2 })).refuses, undefined);
  const listed = relationsWithClock(timers, { persona: testPersona({ authority: ["Bruno"] }), obeyRandom: () => 0.99 });
  assert.equal(listed.relations.chatBlock("Bruno", [], around({ Bruno: 2 })).refuses, undefined);
  // An open trade is marked beside the turned-down roll, and only beside it.
  const board = new TradeBoard();
  board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [], get: [], first: "me", postedAt: 1 });
  const marks = (roll: number, over: Partial<AgentRelationsDeps> = {}) => {
    const chat = relationsRating(timers, -15, [roll], over).relations.chatBlock("Bruno", [], around({ Bruno: 2 }));
    return [chat.refuses, chat.tradeOpen];
  };
  assert.deepEqual([marks(0.99, { board }), marks(0, { board }), marks(0.99)], [[true, true], [undefined, undefined], [true, undefined]]);
});

mockedTest("a retry of the chat call inside the mood window reuses the roll, and the line shows the score as it is now", async (timers) => {
  const h = relationsRating(timers,-15, [0.99, 0]);
  h.relations.chatBlock("Bruno", [], around({ Bruno: 2 }));
  await h.relations.book.update("Bruno", (r) => ({ ...r, score: -7 }));
  const again = h.relations.chatBlock("Bruno", [], around({ Bruno: 2 })).block;
  assert.match(again, /you rate them -7\)/u);
  assert.deepEqual(h.rolls, [0], "the second roll was never drawn");
});

mockedTest("obeys reads the stored roll after the window ran out, and answers null before any", (timers) => {
  const h = relationsRating(timers,-15, [0.99]);
  assert.equal(h.relations.obeys("Bruno"), null);
  h.relations.chatBlock("Bruno", [], around({ Bruno: 2 }));
  h.time.at += 30 * MIN;
  assert.equal(h.relations.obeys("Bruno")?.obeys, false);
});

mockedTest("the score that is rolled has drifted back with forgiveness", (timers) => {
  const h = relationsRating(timers,-30, [0.5]);
  h.time.at += 3_600_000 * 5;
  h.relations.chatBlock("Bruno", [], around({ Bruno: 2 }));
  assert.equal(h.relations.obeys("Bruno")?.score, -5);
});

mockedTest("a name the persona lists in authority is never rolled, whatever its score; anyone else is", (timers) => {
  let draws = 0;
  const h = relationsWithClock(timers, { persona: testPersona({ authority: ["Server", "Tom", "*"] }), isAgent: (name) => name === "Tom", obeyRandom: () => { draws += 1; return 0.99; } });
  h.relations.load({ relations: [newRelation("Server", h.time.at, -15)], skipped: 0 });
  for (const speaker of ["Server", "server"]) assert.doesNotMatch(h.relations.chatBlock(speaker, [], around({})).block, /don't feel like/u);
  assert.doesNotMatch(h.relations.chatBlock("Tom", [], around({ Tom: 2 })).block, /don't feel like/u);
  assert.equal(h.relations.obeys("Server"), null);
  assert.equal(h.relations.obeys("server"), null);
  assert.equal(h.relations.obeys("Tom"), null);
  assert.equal(draws, 0, "no roll was drawn for a listed name");
  assert.equal(h.relations.rating("Server"), -15, "the score is kept as it is");
  assert.match(h.relations.chatBlock("Steve", [], around({ Steve: 1 })).block, /You don't feel like doing what Steve asks right now \(you rate them 0\)\./u);
  assert.deepEqual(h.relations.obeys("Steve"), { obeys: false, chance: obeyChance(0, OBEY_CURVE), score: 0 });
  assert.equal(draws, 1, "a stranger is rolled once");
});

mockedTest("a speaker with no record is rolled at the first impression, a player and a bot alike", (timers) => {
  for (const isAgent of [false, true]) {
    const h = relationsWithClock(timers, { obeyRandom: () => 0.99, isAgent: () => isAgent });
    h.relations.chatBlock("Steve", [], around({ Steve: 1 }));
    assert.deepEqual([h.relations.obeys("Steve")?.score, h.relations.obeys("Steve")?.obeys], [0, false]);
  }
});

mockedTest("the chat block adds the speaker's offer to me as a line after the trade block, keeps its id and logs it", (timers) => {
  const board = new TradeBoard();
  const logs: string[] = [];
  const h = relationsRating(timers, 0, [], { board, log: (line) => logs.push(line) });
  const carrying = { ...around({ Bruno: 2 }), inventory: [{ name: "cobblestone", count: 10 }] };
  const before = h.relations.chatBlock("Bruno", [], carrying);
  assert.equal(before.seenOfferId, undefined);
  board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "cooked_beef", count: 1 }], get: [{ item: "cobblestone", count: 10 }], first: "them", postedAt: 1 });
  const { block, seenOfferId } = h.relations.chatBlock("Bruno", [], carrying);
  assert.equal(block, `${before.block}\nBruno has offered you a trade that waits for your answer: they give 1 cooked_beef, you give 10 cobblestone (you carry 10), you first. Put your answer in "trade": accept, decline, or propose your own. A yes in words alone agrees nothing.`);
  assert.equal(seenOfferId, "Bruno-Ayla-1");
  assert.deepEqual(logs.filter((line) => line.startsWith("trade:")), ["trade: offer of Bruno shown"]);
});

mockedTest("with the chat mod the chat block shows the offer too, with nothing about a place or a walk", (timers) => {
  const board = new TradeBoard();
  const logs: string[] = [];
  const h = relationsRating(timers, 0, [], { board, localized: true, log: (line) => logs.push(line), told: () => ({ x: 300, y: 64, z: 0 }) });
  board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "cooked_beef", count: 1 }], get: [{ item: "cobblestone", count: 10 }], first: "them", postedAt: 1 });
  const { block, seenOfferId } = h.relations.chatBlock("Bruno", [], around({ Bruno: 2 }));
  const line = block.split("\n").find((text) => text.includes("has offered you a trade")) ?? "";
  assert.match(line, /^Bruno has offered you a trade that waits for your answer: they give 1 cooked_beef, you give 10 cobblestone/u);
  assert.match(line, /A yes in words alone agrees nothing\.$/u, "nothing after it: no distance, no walk");
  assert.equal(seenOfferId, "Bruno-Ayla-1");
  assert.deepEqual(logs.filter((text) => text.startsWith("trade:")), ["trade: offer of Bruno shown"]);
});

mockedTest("after I decline a board offer the next chat block has no line for it", async (timers) => {
  const board = new TradeBoard();
  const h = relationsRating(timers, 0, [], { board });
  board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "bread", count: 1 }], get: [], first: "me", postedAt: 1 });
  assert.match(h.relations.chatBlock("Bruno", [], around({ Bruno: 2 })).block, /has offered you a trade/u);
  await h.relations.trades.onDecision({ action: "decline", give: [], get: [], first: "me" }, "Bruno", around({ Bruno: 2 }));
  assert.doesNotMatch(h.relations.chatBlock("Bruno", [], around({ Bruno: 2 })).block, /has offered you a trade/u);
});

mockedTest("after I decline an offer I cannot pay, the offer is gone and the next chat block has no line for it", async (timers) => {
  const board = new TradeBoard();
  const h = relationsRating(timers, 0, [], { board });
  board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "cooked_beef", count: 1 }], get: [{ item: "cobblestone", count: 10 }], first: "them", postedAt: 1 });
  const broke = around({ Bruno: 2 });
  assert.match(h.relations.chatBlock("Bruno", [], broke).block, /you give 10 cobblestone \(you carry 0, not enough\), you first\. You cannot pay this now\./u);
  await h.relations.trades.onDecision({ action: "decline", give: [], get: [], first: "me" }, "Bruno", broke);
  assert.doesNotMatch(h.relations.chatBlock("Bruno", [], broke).block, /has offered you a trade/u);
  assert.equal(h.relations.chatBlock("Bruno", [], broke).seenOfferId, undefined);
});

mockedTest("the offer line counts what another agreed trade holds back of my cobblestone", async (timers) => {
  const board = new TradeBoard();
  const h = relationsWithClock(timers, { board });
  board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "cooked_beef", count: 1 }], get: [{ item: "cobblestone", count: 10 }], first: "them", postedAt: 1 });
  await h.relations.trades.onDecision({ action: "accept", give: [{ item: "cobblestone", count: 5 }], get: [{ item: "bread", count: 1 }], first: "me" }, "Theo", around({ Theo: 2 }));
  const twelve = { ...around({ Bruno: 2 }), inventory: [{ name: "cobblestone", count: 12 }] };
  assert.match(h.relations.chatBlock("Bruno", [], twelve).block, /you give 10 cobblestone \(you carry 12, 7 of them free, not enough\)/u, "5 of 12 are promised to Theo");
});

mockedTest("the chat block shows no offer of a third bot to me, nor one I made", (timers) => {
  const board = new TradeBoard();
  const h = relationsRating(timers, 0, [], { board });
  board.post({ id: "Theo-Ayla-1", proposer: "Theo", partner: "Ayla", give: [{ item: "bread", count: 1 }], get: [], first: "me", postedAt: 1 });
  board.post({ id: "Ayla-Bruno-2", proposer: "Ayla", partner: "Bruno", give: [{ item: "bread", count: 1 }], get: [], first: "me", postedAt: 2 });
  const { block, seenOfferId } = h.relations.chatBlock("Bruno", [], around({ Bruno: 2 }));
  assert.doesNotMatch(block, /has offered you a trade/u);
  assert.equal(seenOfferId, undefined);
});

// Plan a7 Task 41: with something of mine riding on a trade, goods the speaker hands over are its payment, so no gift is asked about.
mockedTest("the chat block marks a swap open with the speaker by a board offer that asks something of mine, either way", (timers) => {
  const bread = [{ item: "bread", count: 1 }];
  const open = (proposer: string, partner: string, give: typeof bread, get: typeof bread) => {
    const board = new TradeBoard();
    board.post({ id: `${proposer}-${partner}-1`, proposer, partner, give, get, first: "me", postedAt: 1 });
    return relationsRating(timers, 0, [], { board }).relations.chatBlock("Bruno", [], around({ Bruno: 2 })).swapOpen;
  };
  assert.deepEqual(
    [open("Bruno", "Ayla", [], bread), open("Ayla", "Bruno", bread, []), open("Bruno", "Ayla", bread, []), open("Ayla", "Bruno", [], bread)],
    [true, true, undefined, undefined],
  );
});

mockedTest("the chat block marks a swap open with the speaker by my own trades, a gift they owe me aside", async (timers) => {
  const mark = async (give: { item: string; count: number }[], action: "propose" | "accept") => {
    const h = relationsRating(timers, 0, []);
    const before = h.relations.chatBlock("Bruno", [], around({ Bruno: 2 })).swapOpen;
    await h.relations.trades.onDecision({ action, give, get: [{ item: "bread", count: 1 }], first: "them" }, "Bruno", around({ Bruno: 2 }));
    assert.equal(h.relations.book.get("Bruno")?.trades.length, 1);
    return [before, h.relations.chatBlock("Bruno", [], around({ Bruno: 2 })).swapOpen];
  };
  const dirt = [{ item: "dirt", count: 1 }];
  assert.deepEqual([await mark(dirt, "accept"), await mark(dirt, "propose"), await mark([], "accept"), await mark([], "propose")], [[undefined, true], [undefined, true], [undefined, undefined], [undefined, undefined]]);
});

mockedTest("the chat block states the speaker's open offer from my side, who goes first, and that an accept takes it", (timers) => {
  const board = new TradeBoard();
  const h = relationsRating(timers, 0, [], { board });
  const read = (planks = 12) => h.relations.chatBlock("Bruno", [], { ...around({ Bruno: 2 }), inventory: [{ name: "oak_planks", count: planks }] }).block;
  assert.doesNotMatch(read(), /offered you/u);
  const offer = { id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "oak_log", count: 10 }], get: [{ item: "oak_planks", count: 12 }], first: "me" as const, postedAt: 1 };
  board.post(offer);
  assert.match(read(), /Bruno has offered you a trade that waits for your answer: they give 10 oak_log, you give 12 oak_planks \(you carry 12\), they first\./u);
  assert.match(read(), /"trade": accept/u);
  assert.doesNotMatch(read(), /cannot pay/u);
  assert.match(read(11), /12 oak_planks \(you carry 11, not enough\).*You cannot pay this now\./u, "one short");
  board.post({ ...offer, get: [], first: "them" });
  assert.match(read(), /they give 10 oak_log, you give nothing, they first\./u, "a gift has one giver, whoever the offer says goes first");
  board.post({ ...offer, first: "them" });
  assert.match(read(), /you first\./u);
  assert.doesNotMatch(h.relations.chatBlock("Theo", ["Bruno"], around({ Bruno: 2, Theo: 2 })).block, /offered you/u, "an accept answers the speaker's offer only");
  board.withdraw(offer.id);
  assert.doesNotMatch(read(), /offered you/u);
});

mockedTest("tradeOpenWith names my open trade, else a board offer either way, else null", async (timers) => {
  const board = new TradeBoard();
  const h = relationsRating(timers,0, [], { board });
  assert.equal(h.relations.tradeOpenWith("Bruno"), null);
  board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [], get: [], first: "me", postedAt: 1 });
  assert.equal(h.relations.tradeOpenWith("bruno"), "Bruno-Ayla-1");
  board.withdraw("Bruno-Ayla-1");
  board.post({ id: "Ayla-Bruno-2", proposer: "Ayla", partner: "Bruno", give: [], get: [], first: "me", postedAt: 2 });
  assert.equal(h.relations.tradeOpenWith("Bruno"), "Ayla-Bruno-2");
  board.withdraw("Ayla-Bruno-2");
  await h.relations.trades.onDecision({ action: "propose", give: [{ item: "bread", count: 1 }], get: [], first: "me" }, "Bruno", around({ Bruno: 2 }));
  assert.equal(h.relations.tradeOpenWith("Bruno"), h.relations.book.get("Bruno")?.trades.at(-1)?.id);
});

mockedTest("decided closes only the offer the line read: an accept of a replaced offer is refused, of the same one agreed", async (timers) => {
  const board = new TradeBoard();
  const h = relationsRating(timers,0, [], { board });
  const offer = { id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "iron_ingot", count: 1 }], get: [{ item: "bread", count: 1 }], first: "me" as const, postedAt: 1 };
  const accept = { say: "ok", route: "talk" as const, request: "", trade: { action: "accept" as const, give: [], get: [], first: "them" as const } };
  board.post(offer);
  assert.equal(await h.relations.decided(accept, "Bruno", around({ Bruno: 2 }), { heardAt: 5, seenOfferId: "Bruno-Ayla-2" }), null, "the line read another offer");
  assert.equal(h.relations.book.get("Bruno")?.trades.length ?? 0, 0);
  assert.equal(await h.relations.decided(accept, "Bruno", around({ Bruno: 2 }), { heardAt: 5, seenOfferId: "Bruno-Ayla-1" }), "Bruno-Ayla-1");
  assert.equal(h.relations.book.get("Bruno")?.trades.at(-1)?.state, "agreed");
});

mockedTest("decided passes the spoken line on: a proposal whose words give another number than the terms logs it", async (timers) => {
  const logs: string[] = [];
  const h = relationsRating(timers,0, [], { log: (line) => logs.push(line) });
  const propose = { say: "Bruno, 16 bread for 3 iron ingots?", route: "talk" as const, request: "", trade: { action: "propose" as const, give: [{ item: "bread", count: 1 }], get: [{ item: "iron_ingot", count: 3 }], first: "me" as const } };
  assert.notEqual(await h.relations.decided(propose, "Bruno", around({ Bruno: 2 }), { heardAt: 5 }), null);
  assert.ok(logs.includes("trade: terms differ from the words: bread 1 in terms, 16 in the line"), logs.join("\n"));
});

mockedTest("offerStillStands: only the offer that was read, and only when one was read", (timers) => {
  const board = new TradeBoard();
  const h = relationsRating(timers,0, [], { board });
  board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [], get: [], first: "me", postedAt: 1 });
  assert.deepEqual([h.relations.offerStillStands("Bruno", "Bruno-Ayla-1"), h.relations.offerStillStands("Bruno", "Bruno-Ayla-2"), h.relations.offerStillStands("Bruno", undefined)], [true, false, false]);
  board.withdraw("Bruno-Ayla-1");
  assert.equal(h.relations.offerStillStands("Bruno", "Bruno-Ayla-1"), false);
});

mockedTest("the rating is the drifted score, the first impression for a stranger", (timers) => {
  const h = relationsRating(timers,-30, [0.5]);
  assert.equal(h.relations.rating("Bruno"), -30);
  assert.equal(h.relations.rating("Nobody"), 0);
});

mockedTest("a trade the checks refuse is dropped and the decision says so, whether the re-answer keeps it or leaves it out", async (timers) => {
  const first = { say: "Here.", route: "act" as const, request: "give bread", trade: { action: "propose" as const, give: [{ item: "bread", count: 5 }], get: [], first: "me" as const } };
  const snapshot = { ...new FakeRuntime().snapshot, inventory: [] };
  const input = { persona: testPersona(), message: { username: "Bruno", channel: "chat" as const, message: "give me bread", addressed: true }, history: [], snapshot, activity: "idle", places: [], areas: [], relations: { block: "", tradeOn: true } };
  for (const second of [first, { say: "No.", route: "act" as const, request: "give bread" }]) {
    const { chat, mind } = scriptedMind();
    chat.reply(second);
    const h = relationsWithClock(timers, { mind });
    const { decision: out } = await h.relations.checkedTrade(first, input, { speaker: "Bruno", heardAt: Date.now(), snapshot, signal: new AbortController().signal });
    assert.deepEqual([out.trade, out.tradeDropped, out.route], [undefined, true, "act"]);
  }
});

mockedTest("an accept is judged on the terms of the offer on the board, with what the bot carries and lacks, before it counts", async (timers) => {
  const board = new TradeBoard();
  const { chat, mind } = scriptedMind();
  const snapshot = { ...around({ Bruno: 2 }), inventory: [{ name: "diamond", count: 6 }] };
  const runtime = new FakeRuntime();
  runtime.snapshot = snapshot;
  const h = relationsRating(timers, 0, [], { mind, runtime, board, lacks: () => ["bread"] });
  board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "dirt", count: 2 }], get: [{ item: "diamond", count: 6 }], first: "them", postedAt: 1 });
  chat.reply({ hand_over: "rare", receive: "common", verdict: "bad" }, { say: "No.", route: "talk", request: "", trade: { action: "decline", give: [], get: [] } });
  // The reply names 1 diamond; the offer it accepts asks 6.
  const first = { say: "Deal.", route: "act" as const, request: "", trade: { action: "accept" as const, give: [{ item: "diamond", count: 1 }], get: [{ item: "dirt", count: 2 }], first: "me" as const } };
  const input = { persona: testPersona(), message: { username: "Bruno", channel: "chat" as const, message: "Ayla, 2 dirt for 6 diamonds?", addressed: true }, history: [], snapshot, activity: "idle", places: [], areas: [], relations: { block: "", tradeOn: true } };
  const { decision } = await h.relations.checkedTrade(first, input, { speaker: "Bruno", heardAt: Date.now(), snapshot, signal: new AbortController().signal });
  const asked = chat.requests[0]?.map((turn) => turn.content).join("\n") ?? "";
  assert.match(asked, /you give 6 diamond, you get 2 dirt/u);
  assert.match(asked, /You carry: 6 diamond\./u);
  assert.match(asked, /lacks: bread/u);
  assert.equal(decision.trade?.action, "decline");
});

mockedTest("a swap is judged with what my own chests hold, and a whisper's judging waits in the queue as its reply does", async (timers) => {
  const { chat, mind } = scriptedMind();
  const runtime = new FakeRuntime();
  const chestAt = (x: number, item: string) => ({ x, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item, count: 10 }], placedBy: "Ayla" });
  runtime.containers = [chestAt(10, "bread"), chestAt(20, "bread"), chestAt(65, "coal")];
  runtime.snapshot = { ...around({ Steve: 2 }), inventory: [] };
  const { snapshot } = runtime;
  const board = new TradeBoard();
  const h = relationsRating(timers, 0, [], { mind, runtime, board, lacks: (inventory) => ["bread", "coal", "iron_ingot"].filter((item) => !(inventory ?? []).some((held) => held.name === item)) });
  await h.relations.ownStock(snapshot);
  const trade = { action: "propose" as const, give: [{ item: "bread", count: 8 }], get: [{ item: "iron_ingot", count: 2 }], first: "me" as const };
  for (const [channel, addressed, priority] of [["whisper", false, 0], ["chat", true, 0], ["chat", false, 1]] as const) {
    chat.reply({ hand_over: "easy", receive: "useful", verdict: "fair" });
    const input = { persona: testPersona(), message: { username: "Steve", channel, message: "8 bread for 2 iron?", addressed }, history: [], snapshot, activity: "idle", places: [], areas: [], relations: { block: "", tradeOn: true } };
    await h.relations.checkedTrade({ say: "Deal.", route: "talk", request: "", trade }, input, { speaker: "Steve", heardAt: Date.now(), snapshot, signal: new AbortController().signal });
    assert.equal(chat.options.at(-1)?.priority, priority, `${channel}, addressed ${addressed}`);
  }
  const asked = chat.requests[0]?.map((turn) => turn.content).join("\n") ?? "";
  assert.match(asked, /You carry: nothing\. Food \d+\/20\.\nYour own chests within 64 blocks hold 20 bread: in a trade these count as carried\.\nYour current objective lacks: iron_ingot\./u);
  // The same for the reading of a line that answers an offer in words only.
  board.post({ id: "Steve-Ayla-1", proposer: "Steve", partner: "Ayla", give: [{ item: "iron_ingot", count: 2 }], get: [{ item: "bread", count: 8 }], first: "me", postedAt: 1 });
  chat.reply({ answer: "none" });
  await h.relations.withSpokenAnswer({ say: "Hm.", route: "talk", request: "" }, { persona: testPersona(), message: { username: "Steve", channel: "whisper", message: "ready?", addressed: false }, history: [], snapshot, activity: "idle", places: [], areas: [], relations: { block: "", tradeOn: true, seenOfferId: "Steve-Ayla-1" } }, new AbortController().signal);
  assert.deepEqual([chat.requests.length, chat.options.at(-1)?.priority], [4, 0]);
});

const TABLE_TRADE = { action: "accept" as const, give: [{ item: "crafting_table", count: 1 }], get: [{ item: "iron_ingot", count: 1 }], first: "me" as const };

/** An agreed give of a crafting_table that is no longer carried (s3i), the planks to make it again, and a real body to run the hand-off with. */
async function tableOwedAndGone(t: TestContext) {
  const h = relationsOverTime(t);
  h.runtime.recipes = { crafting_table: { makes: 1, needs: [{ item: "oak_planks", count: 4 }] } };
  h.runtime.simulateInventory = true;
  h.runtime.walkOnNavigate = true;
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }], players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] };
  await h.relations.trades.onDecision(TABLE_TRADE, "Theo", h.runtime.snapshot);
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "oak_planks", count: 8 }] };
  const give = { kind: "give" as const, tradeId: h.trade()!.id, partner: "Theo", items: TABLE_TRADE.give };
  const context = { runtime: h.runtime, body: new Body(h.runtime, () => undefined), signal: new AbortController().signal };
  return { ...h, give, context, crafted: () => h.runtime.submitted.filter((call) => call.tool === "craft_item") };
}

test("a give whose owed item is gone gets it back through the agent's hand-off, and the context lists what the trades owe", async (t) => {
  const h = await tableOwedAndGone(t);
  assert.deepEqual(h.relations.trades.owed().map((o) => [o.item, o.count, o.partner]), [["crafting_table", 1, "Theo"]]);
  const end = await h.relations.runHandoff(h.give, h.context);
  assert.equal(end.outcome, "done");
  assert.equal(h.crafted().length, 1);
});

test("a get-back keeps a minute of the trade's clock for the give: with less left it is not tried at all", async (t) => {
  const h = await tableOwedAndGone(t);
  h.runtime.durations.craft_item = 10_000;
  h.time.offset += 9.5 * MIN;
  const end = await h.relations.runHandoff(h.give, h.context);
  assert.equal(end.outcome, "items_gone");
  assert.match(end.detail, /clock ran out/u);
  assert.equal(h.runtime.submitted.some((call) => call.tool === "drop_item"), false);
});

test("a give met by a body the supervisor keeps down is not a failed give: the hand-off throws and the trade stays open", async (t) => {
  const h = await tableOwedAndGone(t);
  const submit = h.runtime.submit.bind(h.runtime);
  let asked = false;
  h.runtime.submit = async (tool, input) => {
    if (tool !== "craft_item") return submit(tool, input);
    asked = true;
    throw new BodyDown(null, new Error("[RUNTIME_UNRESPONSIVE] Runtime event-loop heartbeat absent"));
  };
  await assert.rejects(h.relations.runHandoff(h.give, h.context), BodyDown);
  assert.ok(asked, "the body was asked to get the item back");
  assert.equal(h.relations.trades.closedAs(h.give.tradeId), null, "no failed give is counted against the trade");
});

test("a wait for the partner's side whose walk to them meets a body the supervisor keeps down throws it, and the wait is not ended", async (t) => {
  const h = relationsOverTime(t);
  const theirs = { action: "accept" as const, give: [{ item: "bread", count: 5 }], get: [{ item: "iron_ingot", count: 5 }], first: "them" as const };
  await h.relations.trades.onDecision(theirs, "Theo", h.runtime.snapshot);
  const id = h.trade()!.id;
  h.runtime.snapshot = { ...h.runtime.snapshot, players: [{ username: "Theo", position: { x: 60, y: 64, z: 0 } }] };
  h.runtime.submit = async () => {
    throw new BodyDown(null, new Error("[RUNTIME_UNRESPONSIVE] Runtime event-loop heartbeat absent"));
  };
  const context = { runtime: h.runtime, body: new Body(h.runtime, () => undefined), signal: new AbortController().signal };
  await assert.rejects(h.relations.runHandoff({ kind: "await", tradeId: id, partner: "Theo" }, context), BodyDown);
  assert.equal(h.relations.trades.awaits(id), true, "the trade still waits for their side");
});

test("B3: a wait for the partner's side whose trade I cancelled ends failed and says how it ended", async (t) => {
  const h = relationsOverTime(t);
  const theirs = { action: "accept" as const, give: [{ item: "bread", count: 5 }], get: [{ item: "iron_ingot", count: 5 }], first: "them" as const };
  await h.relations.trades.onDecision(theirs, "Theo", h.runtime.snapshot);
  const id = h.trade()!.id;
  await h.relations.trades.onDecision({ ...theirs, action: "cancel" }, "Theo", h.runtime.snapshot);
  const context = { runtime: h.runtime, body: new Body(h.runtime, () => undefined), signal: new AbortController().signal };
  const end = await h.relations.runHandoff({ kind: "await", tradeId: id, partner: "Theo" }, context);
  assert.equal(end.outcome, "failed");
  assert.match(end.detail, /the trade ended \(cancelled: I cancelled\) before Theo gave/u);
});

/** A stock that keeps `count` of `item` for `player`: an order of theirs fetched it. */
function fetchedFor(player: string, item: string, count: number): OrderStock {
  const stock = new OrderStock(() => 0);
  const order = newWork({ text: "fetch it", requester: player, purpose: null });
  const [before, after] = [snapshotWith([]), snapshotWith([{ name: item, count }])];
  stock.noteBagBeforeStep(testPersona(), order, before);
  stock.noteStepEnd(null, testPersona(), order, { skill: "collect_block", block: item, count }, { label: "collect", result: { status: "done", detail: "" }, started: 0, actions: [], phases: [], after, stalled: null, died: null }, before, stock.mark);
  return stock;
}

for (const { how, failure } of [
  { how: "fails", failure: new Error("status unavailable") },
  { how: "meets a body the supervisor keeps down", failure: new BodyDown(null, new Error("[RUNTIME_UNRESPONSIVE] Runtime event-loop heartbeat absent")) },
]) {
  test(`a gift of two items whose second hand-off ${how} still credits and settles the first`, async (t) => {
    const h = relationsOverTime(t);
    h.runtime.walkOnNavigate = true;
    h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "bread", count: 10 }, { name: "oak_log", count: 10 }], players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] };
    const items = [{ item: "bread", count: 5 }, { item: "oak_log", count: 3 }];
    await h.relations.trades.onDecision({ action: "accept", give: items, get: [], first: "me" }, "Theo", h.runtime.snapshot);
    const stock = fetchedFor("Theo", "bread", 8);
    h.relations.keepStock(stock);
    const status = h.runtime.status;
    // The first toss is taken; the next read of the status, the second item's walk, throws.
    h.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: true, collectedCount: 5 }, effect: () => {
      h.runtime.status = async () => { h.runtime.status = status; throw failure; };
    } });
    const tradeId = h.trade()!.id;
    const context = { runtime: h.runtime, body: new Body(h.runtime, () => undefined), signal: new AbortController().signal };
    const run = h.relations.runHandoff({ kind: "give", tradeId, partner: "Theo", items }, context);
    if (failure instanceof BodyDown) await assert.rejects(run, BodyDown);
    else assert.equal((await run).outcome, "failed");
    assert.deepEqual(h.relations.trades.leftToGive(tradeId), [{ item: "oak_log", count: 3 }], "the bread is credited as given");
    assert.equal(stock.keptFor(testPersona(), "Theo", "bread"), 3, "5 of the 8 kept for Theo are used up, once");
  });
}

test("a gift paid out of my own chest is charged by what the chest says it gave, with an empty bag before", async (t) => {
  const h = relationsOverTime(t, untrustingPersona());
  const runtime = h.runtime;
  runtime.walkOnNavigate = true;
  runtime.simulateInventory = true;
  runtime.containers = [{ x: 10, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "bread", count: 8 }], placedBy: "Ayla" }];
  runtime.succeedEffects.use_container = () => runtime.addItem("bread", 5);
  await h.relations.trades.onDecision({ action: "accept", give: [{ item: "bread", count: 5 }], get: [], first: "me" }, "Theo", runtime.snapshot);
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: true, collectedCount: 5 }, effect: () => runtime.addItem("bread", -5) });
  const context = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "Ayla" };
  const end = await h.relations.runHandoff({ kind: "give", tradeId: h.trade()!.id, partner: "Theo", items: [{ item: "bread", count: 5 }] }, context);
  assert.equal(end.outcome, "done", end.detail);
  await until(() => (h.relations.book.get("Theo")?.ledger ?? []).length > 0);
  assert.ok(h.relations.book.get("Theo")!.ledger.some((e) => e.kind === "stock_given"), JSON.stringify(h.relations.book.get("Theo")!.ledger));
});

/** A give that let the whole stack of `give` go: its run and the bag before it, as `chargeStock` reads them. */
function givenAll(give: { readonly item: string; readonly count: number }) {
  const run: StepRun = { after: snapshotWith([]), label: "give", result: { status: "done", detail: "" }, started: 0, actions: [], phases: [], stalled: null, died: null };
  return [run, snapshotWith([{ name: give.item, count: give.count }])] as const;
}

// Task 6a pin (Task 6b dropped 2026-12-26): goods fetched for the poster and handed over to it cost the taker nothing.
test("a need handed over from fetched goods changes the taker's score of the poster by 0", async (t) => {
  const h = relationsOverTime(t, untrustingPersona());
  const errand = () => newWork({ text: "fetch logs for Theo", requester: null, purpose: "woodcutting", needErrand: { needId: "n1", poster: "Theo", items: [{ item: "spruce_log", count: 8 }] } });
  const give = { skill: "give_item", player: "Theo", item: "spruce_log", count: 8 } satisfies Step;
  // The score change of the hand-over is `stockCost`, set at once (the book's write follows later): fetched goods change it by 0.
  const fetched = errand();
  chargeStock(h.relations, fetched, give, ...givenAll(give), () => 8);
  assert.equal(fetched.stockCost, 0, "fetched for the poster: its score changes by 0");
  assert.equal(fetched.stockCharged, false);
  // Control: the same hand-over of goods nobody fetched is charged, so the 0 above is the fetch, not a missing charge.
  const unfetched = errand();
  chargeStock(h.relations, unfetched, give, ...givenAll(give), () => 0);
  assert.equal(unfetched.stockCost, -4, "goods nobody fetched: stock_given at the whole stack");
});

test("a give of lent goods back is charged to the giver as stock_given, by what its bag gave", async (t) => {
  const h = relationsOverTime(t, untrustingPersona({ username: "Theo" }));
  const back = newWork({ text: "give the bread back to Ayla", requester: null, purpose: null });
  const give = { skill: "give_item", player: "Ayla", item: "bread", count: 64 } satisfies Step;
  chargeStock(h.relations, back, give, ...givenAll(give), () => 0);
  await until(() => (h.relations.book.get("Ayla")?.ledger ?? []).length > 0);
  const charged = (h.relations.book.get("Ayla")?.ledger ?? []).filter((e) => e.kind === "stock_given");
  assert.deepEqual(charged.map((e) => `${e.delta}: ${e.why}`), ["-4: you gave 64 bread"]);
});

/** An agreed trade with Theo in which I give 5 bread (and get 5 iron ingots), and the refusal text `giveOutsideTrade` gives for it. */
async function agreedBreadTrade(t: TestContext) {
  const h = relationsOverTime(t);
  await h.relations.trades.onDecision({ ...IRON_TRADE, first: "me" }, "Theo", h.runtime.snapshot);
  const open = (extra = "") => `${GIVE_OUTSIDE_TRADE} not given: Theo and I have trade ${h.trade()!.id} open; its hand-off is how items move between us${extra}`;
  return { ...h, open };
}

const CAME_TO_NOTHING = `${GIVE_OUTSIDE_TRADE} not given: the trade Theo spoke of with this order came to nothing; a give outside a trade is no part of it`;

test("giveOutsideTrade lets a give the agreed trade still owes run", async (t) => {
  const h = await agreedBreadTrade(t);
  assert.equal(h.relations.giveOutsideTrade("Theo", "bread", 5, false), null);
  assert.equal(h.relations.giveOutsideTrade("theo", "bread", 3, true), null, "another case of the name, and the came-to-nothing mark: the agreed trade counts the give");
});

test("giveOutsideTrade refuses more than the agreed trade owes", async (t) => {
  const h = await agreedBreadTrade(t);
  assert.equal(h.relations.giveOutsideTrade("Theo", "bread", 20, false), h.open(", which owes 5 bread more"));
});

test("giveOutsideTrade refuses once the side was credited", async (t) => {
  const h = await agreedBreadTrade(t);
  await h.relations.trades.gaveOutside("Theo", "bread", 5);
  assert.equal(h.relations.giveOutsideTrade("Theo", "bread", 1, false), h.open());
});

test("giveOutsideTrade refuses an item the trade does not owe", async (t) => {
  const h = await agreedBreadTrade(t);
  assert.equal(h.relations.giveOutsideTrade("Theo", "oak_log", 1, false), h.open());
});

test("giveOutsideTrade refuses a give before a proposal is agreed", async (t) => {
  const h = relationsOverTime(t);
  await h.relations.trades.onDecision({ action: "propose", give: [{ item: "bread", count: 5 }], get: [], first: "me" }, "Theo", h.runtime.snapshot);
  assert.equal(h.trade()?.state, "proposed");
  assert.equal(h.relations.giveOutsideTrade("Theo", "bread", 5, false), `${GIVE_OUTSIDE_TRADE} not given: Theo and I have trade ${h.trade()!.id} open; its hand-off is how items move between us`);
});

mockedTest("giveOutsideTrade refuses while only the speaker's board offer stands", (timers) => {
  const board = new TradeBoard();
  const h = relationsWithClock(timers, { board });
  board.post({ id: "Theo-Ayla-1", proposer: "Theo", partner: "Ayla", give: [{ item: "bread", count: 5 }], get: [], first: "me", postedAt: 1 });
  assert.equal(h.relations.giveOutsideTrade("Theo", "bread", 5, false), `${GIVE_OUTSIDE_TRADE} not given: Theo and I have trade Theo-Ayla-1 open; its hand-off is how items move between us`);
});

test("giveOutsideTrade lets a held trade's awaited item go", async (t) => {
  const h = relationsOverTime(t);
  await h.relations.trades.onDecision({ ...IRON_TRADE, first: "me" }, "Theo", h.runtime.snapshot);
  const agreed = h.trade()!;
  // Their iron was credited, then my give failed: the trade ended with my side not given and their payment held.
  await h.relations.book.update("Theo", (r) => withTrade(r, { ...agreed, state: "broken", brokenBy: "me", received: [{ item: "iron_ingot", count: 5 }], endedAt: Date.now() }));
  assert.equal(h.relations.tradeOpenWith("Theo"), null);
  assert.equal(h.relations.giveOutsideTrade("Theo", "bread", 5, false), null, "my own side, paid late");
  assert.equal(h.relations.giveOutsideTrade("Theo", "iron_ingot", 5, false), null, "their payment, given back");
  assert.equal(h.relations.giveOutsideTrade("Theo", "oak_log", 1, true), CAME_TO_NOTHING, "an item no held trade awaits is no part of it");
});

mockedTest("giveOutsideTrade marks a give after a line's trade came to nothing", (timers) => {
  const h = relationsWithClock(timers);
  assert.equal(h.relations.giveOutsideTrade("Theo", "bread", 1, false), null);
  assert.equal(h.relations.giveOutsideTrade("Theo", "bread", 1, true), CAME_TO_NOTHING);
});

test("giveOutsideTrade lets a give run once the trade is done", async (t) => {
  const h = await agreedBreadTrade(t);
  await h.relations.book.update("Theo", (r) => withTrade(r, { ...h.trade()!, state: "done", endedAt: Date.now() }));
  assert.equal(h.relations.giveOutsideTrade("Theo", "bread", 5, false), null);
  assert.equal(h.relations.giveOutsideTrade("Theo", "bread", 5, true), CAME_TO_NOTHING, "the mark alone keeps a give refused once nothing counts it");
});

// The asker's side of the chest board (spec 2026-12-23-collab-s2a-chests D3, D8): what a look does with the owner's answer.
const THREE_BREAD = [{ item: "bread", count: 3 }];
const GRANT = { operation: "grant", owner: "Theo", items: THREE_BREAD, minutes: 10 };

/** Ayla's relations on a chest board where she has asked Theo for 3 bread; `answer` is Theo's answer, given at once. */
function askerOf(timers: FakeClock, over: Partial<AgentRelationsDeps> = {}, answer: "yes" | "no" | null = null) {
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  chestBoard.join("Ayla");
  chestBoard.join("Theo");
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const made = relationsWithClock(timers, { runtime, chestBoard, log: (line) => logs.push(line), ...over });
  chestBoard.post({ owner: "Theo", asker: "Ayla", items: THREE_BREAD, say: "Bread?", postedAt: made.time.at, dimension: "overworld" });
  if (answer !== null) chestBoard.answer("Theo", "Ayla", answer === "yes" ? { lend: "yes", places: [] } : { lend: "no" }, made.time.at);
  const scored = () => made.rows.map((row) => `${row.scoreKind} ${row.partner}: ${row.why}`);
  return { ...made, runtime, chestBoard, logs, scored };
}

mockedTest("the chest offer names a player's house: the brain's list of bots reaches the offer (spec D10)", (timers) => {
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  chestBoard.join("Ayla");
  const runtime = new FakeRuntime();
  const { relations } = relationsWithClock(timers, { runtime, chestBoard });
  const house = { owner: "Theo", kind: "structure" as const, own: false, claimedAt: "2026-12-23T10:00:00.000Z", min: { x: 4, y: 63, z: -1 }, max: { x: 6, y: 66, z: 1 }, door: { x: 5, y: 64, z: 0 } };
  assert.deepEqual(relations.chests?.offer([house], runtime.snapshot, ["bread"]), { owner: "Theo", lacked: ["bread"] });
});

mockedTest("a yes writes one grant of the asked counts for the grant's minutes, however many looks follow", async (timers) => {
  const h = askerOf(timers, {}, "yes");
  await h.look();
  await h.look();
  assert.deepEqual(h.runtime.chestAccesses, [GRANT]);
  assert.deepEqual(h.scored(), [], "a kept grant scores nothing here: the first use of it does (Task 11)");
});

mockedTest("a no scores the owner once and writes no grant", async (timers) => {
  const h = askerOf(timers, {}, "no");
  await h.look();
  await h.look();
  await h.look();
  assert.deepEqual(h.scored(), ["request_refused Theo: refused to lend you 3 bread"]);
  assert.deepEqual(h.runtime.chestAccesses, []);
});

/**
 * Theo's relations (his own name on the board) where Ayla asked him for `asked` bread and his yes lent it at once, with `held`
 * bread in his chests when he counted. `took` gives what a take of Ayla's out of the loan gave; `stock` reads the stock the
 * journal wrote for Ayla.
 */
function lenderTheo(timers: FakeClock, { asked, held, persona = untrustingPersona({ username: "Theo" }) }: { asked: number; held: number; persona?: ReturnType<typeof untrustingPersona> }) {
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  chestBoard.join("Ayla");
  chestBoard.join("Theo");
  const made = relationsWithClock(timers, { persona, runtime: new FakeRuntime(), chestBoard });
  chestBoard.post({ owner: "Theo", asker: "Ayla", items: [{ item: "bread", count: asked }], say: "Bread?", postedAt: made.time.at, dimension: "overworld" });
  chestBoard.answer("Theo", "Ayla", { lend: "yes", places: [], held: [{ item: "bread", count: held }] }, made.time.at);
  const took = (count: number) => chestBoard.took(chestBoard.loansTo("Ayla")[0]!, [{ item: "bread", count }]);
  const stock = () => made.rows.filter((row) => row.scoreKind === "stock_given").map((row) => `${row.partner} ${row.delta}: ${row.why}`);
  return { ...made, chestBoard, took, stock };
}

mockedTest("a loan is charged to its asker once, when it is over, for what its takes gave by then; nothing taken and a trusted asker cost nothing and write no record", async (timers) => {
  interface Loan {
    readonly name: string;
    readonly asked?: number;
    readonly trusted?: true;
    /** What happens between the yes and the owner's last looks. */
    readonly then: (h: ReturnType<typeof lenderTheo>) => void | Promise<void>;
    readonly charged: readonly string[];
  }
  const rows: readonly Loan[] = [
    { name: "25 of 100 held taken", then: (h) => h.took(25), charged: ["Ayla -2: you lent 25 bread"] },
    { name: "all of 100 held taken", asked: 100, then: (h) => h.took(100), charged: ["Ayla -4: you lent 100 bread"] },
    { name: "nothing taken, its minutes up", then: (h) => { h.time.at += 10 * MIN; }, charged: [] },
    { name: "stopped while a take is landing, landed before the owner looks", then: (h) => { h.took(10); h.chestBoard.stop("Theo", "Ayla"); h.took(15); }, charged: ["Ayla -2: you lent 25 bread"] },
    { name: "a take that lands after the charge is not charged", then: async (h) => { h.took(10); h.chestBoard.stop("Theo", "Ayla"); await h.look(); h.took(15); }, charged: ["Ayla -1: you lent 10 bread"] },
    {
      name: "a newer yes replaced it",
      then: (h) => {
        h.took(10);
        h.chestBoard.post({ owner: "Theo", asker: "Ayla", items: [{ item: "bread", count: 25 }], say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
        h.chestBoard.answer("Theo", "Ayla", { lend: "yes", places: [], held: [{ item: "bread", count: 100 }] }, h.time.at);
      },
      charged: ["Ayla -1: you lent 10 bread"],
    },
    { name: "the asker left with part taken", then: (h) => { h.took(10); h.chestBoard.leave("Ayla"); }, charged: ["Ayla -1: you lent 10 bread"] },
    { name: "the owner left and is back before the rest is taken", then: (h) => { h.took(5); h.chestBoard.leave("Theo"); h.chestBoard.join("Theo"); h.took(20); }, charged: ["Ayla -2: you lent 25 bread"] },
    { name: "a trusted asker", trusted: true, then: (h) => h.took(25), charged: [] },
  ];
  for (const { name, asked = 25, trusted, then, charged } of rows) {
    const h = lenderTheo(timers, { asked, held: 100, ...(trusted && { persona: untrustingPersona({ username: "Theo", authority: ["Ayla"] }) }) });
    await then(h);
    await h.look();
    await h.look();
    assert.deepEqual(h.stock(), charged, name);
    assert.equal(h.relations.book.get("Ayla") === null, charged.length === 0, `${name}: a record only where it is charged`);
  }
});

/** The owner's chat call showed it the ask: what makes its silence count. */
function markHeard(chestBoard: ChestBoard): void {
  chestBoard.ask("Theo", "Ayla")!.heard = true;
}

mockedTest("no answer in the answer minutes scores the owner once, and not before them", async (timers) => {
  const h = askerOf(timers);
  markHeard(h.chestBoard);
  h.time.at += 2 * MIN - 1;
  await h.look();
  assert.deepEqual(h.scored(), []);
  h.time.at += 1;
  await h.look();
  h.time.at += 10 * MIN;
  await h.look();
  assert.deepEqual(h.scored(), ["request_ignored Theo: did not answer when you asked for 3 bread from their chest"]);
});

mockedTest("an owner who left the game before the answer time is not scored for no answer", async (timers) => {
  const h = askerOf(timers, { isOnline: () => false });
  markHeard(h.chestBoard);
  h.time.at += 2 * MIN;
  await h.look();
  await h.look();
  assert.deepEqual(h.scored(), []);
  assert.equal(h.logs.filter((line) => line.includes("Theo is not in the game")).length, 1);
});

mockedTest("an owner's stop after the grant revokes it once and the ask is over", async (timers) => {
  const h = askerOf(timers, {}, "yes");
  await h.look();
  h.chestBoard.stop("Theo", "Ayla");
  await h.look();
  await h.look();
  assert.deepEqual(h.runtime.chestAccesses, [GRANT, { operation: "revoke", kind: "take", owner: "Theo" }]);
  assert.deepEqual(h.chestBoard.loansTo("Ayla"), []);
});

mockedTest("a stop before the grant is written writes none and still revokes, for an older grant of theirs", async (timers) => {
  const h = askerOf(timers, {}, "yes");
  h.chestBoard.stop("Theo", "Ayla");
  await h.look();
  await h.look();
  assert.deepEqual(h.runtime.chestAccesses, [{ operation: "revoke", kind: "take", owner: "Theo" }]);
});

for (const operation of ["grant", "revoke"] as const) {
  mockedTest(`a ${operation} the body cannot take is sent again after 5 s, not at every look, and once`, async (timers) => {
    const h = askerOf(timers, {}, "yes");
    if (operation === "revoke") {
      await h.look();
      h.chestBoard.stop("Theo", "Ayla");
    }
    const sent = () => h.runtime.chestAccesses.filter((call) => call.operation === operation).length;
    h.runtime.chestAccessFails.push("[RUNTIME_EXITED] gone");
    await h.look();
    h.time.at += 4_999;
    await h.look();
    assert.equal(sent(), 1, "no second try inside 5 s");
    h.time.at += 1;
    await h.look();
    h.time.at += 10_000;
    await h.look();
    assert.equal(sent(), 2);
    assert.equal(grantReads(h.runtime).length, operation === "grant" ? 1 : 0, "a revoke is sent again with no read");
    assert.equal(h.logs.filter((line) => line.includes("[RUNTIME_EXITED] gone")).length, 1);
    assert.equal(h.chestBoard.loansTo("Ayla").length, operation === "revoke" ? 0 : 1, "a revoked loan leaves the board");
  });
}

mockedTest("a grant the runtime refuses is logged and not asked again", async (timers) => {
  const h = askerOf(timers, {}, "yes");
  h.runtime.chestAccessRefusal = "[ACTION_FAILED] no store";
  await h.look();
  h.time.at += 60_000;
  await h.look();
  assert.equal(h.runtime.chestAccesses.length, 1);
  assert.equal(h.logs.filter((line) => line.includes("[ACTION_FAILED] no store")).length, 1);
});

mockedTest("a grant still unwritten when its minutes end is dropped, and so is the ask", async (timers) => {
  const h = askerOf(timers, {}, "yes");
  h.runtime.chestAccessFails.push("[RUNTIME_EXITED] gone");
  await h.look();
  h.time.at += 10 * MIN;
  await h.look();
  await h.look();
  assert.equal(h.runtime.chestAccesses.length, 1);
  assert.deepEqual(h.chestBoard.loansTo("Ayla"), []);
  assert.equal(h.chestBoard.ask("Theo", "Ayla"), undefined);
});

mockedTest("a grant written late gets only the minutes the loan has left", async (timers) => {
  const h = askerOf(timers, {}, "yes");
  h.runtime.chestAccessFails.push("[RUNTIME_EXITED] gone");
  await h.look();
  h.time.at += 9 * MIN;
  await h.look();
  assert.deepEqual(h.runtime.chestAccesses, [GRANT, { ...GRANT, minutes: 1 }]);
});

mockedTest("a late yes is logged once, after the silence was scored: no grant is written and the score stays", async (timers) => {
  const h = askerOf(timers);
  markHeard(h.chestBoard);
  h.time.at += 2 * MIN;
  await h.look();
  assert.equal(h.chestBoard.answer("Theo", "Ayla", { lend: "yes", places: [] }, h.time.at), false);
  await h.look();
  await h.look();
  assert.equal(h.logs.filter((line) => line === "Theo answered yes too late: nothing is lent").length, 1);
  assert.deepEqual(h.runtime.chestAccesses, []);
  assert.deepEqual(h.scored(), ["request_ignored Theo: did not answer when you asked for 3 bread from their chest"]);
});

mockedTest("an owner who left before answering is said once, the ask stays on the board and nothing is scored", async (timers) => {
  const h = askerOf(timers);
  markHeard(h.chestBoard);
  h.chestBoard.leave("Theo", h.time.at);
  await h.look();
  h.time.at += 2 * MIN;
  await h.look();
  assert.equal(h.logs.filter((line) => line === "Theo left the game: my ask for 3 bread is over").length, 1);
  assert.equal(h.chestBoard.state("Theo", "Ayla", h.time.at), "left");
  assert.deepEqual(h.scored(), []);
});

mockedTest("a yes that names no chest is written all the same and said once; a yes that names one is not", async (timers) => {
  const none = askerOf(timers, {}, "yes");
  await none.look();
  await none.look();
  assert.deepEqual(none.runtime.chestAccesses, [GRANT]);
  assert.equal(none.logs.filter((line) => line === "Theo said yes but named no chest that holds 3 bread").length, 1);
  const named = askerOf(timers);
  named.chestBoard.answer("Theo", "Ayla", { lend: "yes", places: [{ x: 1, y: 64, z: 1, blockName: "chest", items: THREE_BREAD }] }, named.time.at);
  await named.look();
  assert.deepEqual(named.runtime.chestAccesses, [GRANT]);
  assert.deepEqual(named.logs.filter((line) => line.includes("named no chest")), []);
});

const grantReads = (runtime: FakeRuntime) => runtime.queries.filter((sql) => sql.includes("FROM chest_grants"));

/** A yes whose first grant write threw (the body down, or the reply lost after the write): 5 s later the next look tries again. */
async function grantThrownOnce(timers: FakeClock, items = THREE_BREAD) {
  const h = askerOf(timers);
  h.chestBoard.post({ owner: "Theo", asker: "Ayla", items, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
  h.chestBoard.answer("Theo", "Ayla", { lend: "yes", places: [] }, h.time.at);
  h.runtime.chestAccessFails.push("[RUNTIME_EXITED] gone");
  await h.look();
  assert.deepEqual(grantReads(h.runtime), [], "a first write reads no row");
  h.time.at += 5_000;
  /** The loan's end on the wall clock, as the next look reads it. */
  const end = Date.now() + 10 * MIN - 5_000;
  const row = (item: string, remaining: number, endsAfterLoan = 0): [string, number, string] => [item, remaining, new Date(end + endsAfterLoan).toISOString()];
  return { ...h, row };
}

const TWO_ITEMS = [{ item: "bread", count: 3 }, { item: "dirt", count: 1 }];

/** The rows found at the retry, how far the wall clock stepped before it, and whether the grant is sent again. */
const RETRIES: readonly { readonly name: string; readonly sent: boolean; readonly items?: typeof TWO_ITEMS; readonly stepMs?: number; readonly rows: (row: (item: string, remaining: number, endsAfterLoan?: number) => [string, number, string]) => [string, number, string][] }[] = [
  { name: "rows as written", sent: false, rows: (row) => [row("bread", 3)] },
  { name: "rows with all taken", sent: false, rows: (row) => [row("bread", 0)] },
  { name: "rows ending 4 s before the loan", sent: false, rows: (row) => [row("bread", 3, -4_000)] },
  { name: "rows ending 6 s before the loan", sent: true, rows: (row) => [row("bread", 3, -6_000)] },
  { name: "a wall clock 2 s ahead", sent: false, stepMs: 2_000, rows: (row) => [row("bread", 3)] },
  { name: "a wall clock 6 s ahead", sent: true, stepMs: 6_000, rows: (row) => [row("bread", 3)] },
  { name: "no row", sent: true, rows: () => [] },
  { name: "another item's row", sent: true, rows: (row) => [row("dirt", 3)] },
  { name: "one item more than the loan's", sent: true, rows: (row) => [row("bread", 3), row("dirt", 1)] },
  { name: "a higher count", sent: true, rows: (row) => [row("bread", 4)] },
  { name: "both items of the loan", sent: false, items: TWO_ITEMS, rows: (row) => [row("bread", 3), row("dirt", 1)] },
  { name: "one of the loan's two items", sent: true, items: TWO_ITEMS, rows: (row) => [row("bread", 3)] },
];

for (const retry of RETRIES) {
  mockedTest(`a grant tried again with ${retry.name} is ${retry.sent ? "sent" : "not sent"}`, async (timers) => {
    const h = await grantThrownOnce(timers, retry.items);
    h.runtime.chestGrantRows = retry.rows(h.row);
    if (retry.stepMs !== undefined) timers.stepWallClock(retry.stepMs);
    await h.look();
    h.time.at += 60_000;
    await h.look();
    assert.equal(h.runtime.chestAccesses.length, retry.sent ? 2 : 1);
    assert.deepEqual(grantReads(h.runtime), [grantSql("Ayla", "Theo", "take")]);
    assert.equal(h.logs.filter((line) => line === "the chest grant for Theo is already written: not sent again").length, retry.sent ? 0 : 1);
  });
}

mockedTest("a grant whose rows cannot be read is not sent, and is read again 5 s later", async (timers) => {
  const h = await grantThrownOnce(timers);
  const read = h.runtime.queryBotData.bind(h.runtime);
  let reads = 0;
  h.runtime.queryBotData = async (sql) => {
    if (sql.includes("FROM chest_grants") && ++reads === 1) throw new Error("[RUNTIME_EXITED] still gone");
    return read(sql);
  };
  await h.look();
  h.time.at += 4_999;
  await h.look();
  assert.deepEqual([reads, h.runtime.chestAccesses.length], [1, 1], "no call, and no second read inside 5 s");
  h.time.at += 1;
  await h.look();
  assert.deepEqual([reads, h.runtime.chestAccesses.length], [2, 2]);
});

mockedTest("a look while a grant is still being written does not write it twice", async (timers) => {
  const h = askerOf(timers, {}, "yes");
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  h.runtime.chestAccess = async () => { calls += 1; await held; return { status: "succeeded", error: null }; };
  await h.look();
  await h.look();
  release();
  await h.look();
  assert.equal(calls, 1);
});

// What a take does to the two bots (plan 2026-12-23-collab-s2a-chests Task 11b): the help is scored, a loan all taken ends.
const HELPED = "request_helped Theo: lent you from their chest when you asked for 3 bread";
const helped = (scores: readonly string[]) => scores.filter((line) => line.startsWith("request_helped"));

mockedTest("the first take of a loan scores request_helped once over two takes, and a loan all taken ends at the next look with no revoke", async (timers) => {
  const h = askerOf(timers, {}, "yes");
  await h.look();
  const loan = h.chestBoard.loansTo("Ayla")[0]!;
  h.chestBoard.took(loan, [{ item: "bread", count: 2 }]);
  await h.look();
  assert.deepEqual(h.scored(), [HELPED]);
  assert.equal(h.chestBoard.loansTo("Ayla").length, 1, "1 bread is left: the loan stays");
  h.chestBoard.took(loan, [{ item: "bread", count: 1 }]);
  await h.look();
  await h.look();
  assert.deepEqual(h.scored(), [HELPED]);
  assert.deepEqual(h.chestBoard.loansTo("Ayla"), []);
  assert.equal(h.chestBoard.ask("Theo", "Ayla"), undefined);
  assert.deepEqual(h.runtime.chestAccesses, [GRANT], "the used-up grant rows are not revoked");
});

/** Each way a loan can be over before the asker's next look reads what was taken of it. */
const OVER_BEFORE_THE_LOOK: readonly { readonly how: string; readonly end: (h: ReturnType<typeof askerOf>) => void }[] = [
  { how: "expires", end: (h) => { h.time.at += 10 * MIN; } },
  { how: "is stopped", end: (h) => { h.chestBoard.stop("Theo", "Ayla"); } },
  {
    how: "is replaced by a new yes",
    end: (h) => {
      h.chestBoard.post({ owner: "Theo", asker: "Ayla", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
      h.chestBoard.answer("Theo", "Ayla", { lend: "yes", places: [] }, h.time.at);
    },
  },
];

for (const { how, end } of OVER_BEFORE_THE_LOOK) {
  mockedTest(`bread taken of a loan that ${how} before the next look is still scored request_helped, once`, async (timers) => {
    const h = askerOf(timers, {}, "yes");
    await h.look();
    h.chestBoard.took(h.chestBoard.loansTo("Ayla")[0]!, [{ item: "bread", count: 2 }]);
    end(h);
    await h.look();
    await h.look();
    assert.deepEqual(helped(h.scored()), [HELPED]);
  });
}

/** A character that never forgives, so the scores are the fights' own numbers. */
function unforgiving() {
  const base = testPersona();
  const { relations } = base.settings;
  return testPersona({ settings: { ...base.settings, relations: { ...relations, temperament: { ...relations.temperament, forgiveness: 0, gratitude: 0 } } } });
}

const hurtEvent = (attacker: string, lost: number, at: number) => ({ kind: "hurt" as const, hurt: hit(attacker, lost, at) });
const deathAt = (at: number) => ({ kind: "death" as const, at });
const fightEnd = (target: string, at: number, outcome = "target_died", hitsLanded = 4) => ({ kind: "fight" as const, target, outcome, hitsLanded, at });
const fightRows = (rows: readonly RelationEvent[]) => rows.filter((r) => r.scoreKind !== "hurt").map((r) => [r.partner, r.scoreKind, r.delta, r.score, r.hits, r.grudge]);
const scoreOf = (relations: AgentRelations, partner: string) => {
  const r = relations.book.get(partner);
  return r === null ? [0, 0] : [r.score, r.grudge];
};

/** The reads with no event after a fight's end: the window for a death passes, then the settling is applied. */
async function windowPasses(c: ReturnType<typeof relationsWithClock>) {
  c.time.at += 10_000;
  await c.relations.combat([]);
  await c.relations.combat([]);
}

mockedTest("a death within 5 s of their hit costs the killer 30 more, journaled with the count and the grudge; one with no hit writes nothing", async (timers) => {
  const { relations, time, rows } = relationsWithClock(timers);
  await relations.combat([deathAt(time.at - MIN)]);
  assert.deepEqual([rows.length, relations.book.records()], [0, []]);
  await relations.combat([hurtEvent("Theo", 20, time.at), deathAt(time.at + 5_000)]);
  assert.deepEqual(fightRows(rows), [["Theo", "killed", -30, -70, 1, 70]]);
  assert.deepEqual(rows.at(-1)?.why, "killed you");
});

mockedTest("a hit from before my last death did not kill me again", async (timers) => {
  const { relations, time, rows } = relationsWithClock(timers);
  await relations.combat([hurtEvent("Theo", 1, time.at), deathAt(time.at + 100)]);
  await relations.combat([deathAt(time.at + 2_000)]);
  assert.deepEqual(fightRows(rows).map((r) => r[1]), ["killed"]);
});

/** One side of a fight: a character's relations on its own book, under the name the other knows it by. */
const side = (timers: FakeClock, name: string) => ({ name, ...relationsWithClock(timers, { persona: unforgiving() }) });

/** `killer` starts on `victim` (or answers them) and kills them from 20 health; `killerTo` is read after the victim's own reading. */
async function kills(killer: ReturnType<typeof side>, victim: ReturnType<typeof side>, at: number, afterVictim: () => void) {
  killer.time.at = victim.time.at = at;
  await killer.relations.struckFirst(victim.name);
  await victim.relations.combat([hurtEvent(killer.name, 20, at), deathAt(at + 50)]);
  afterVictim();
  await killer.relations.combat([fightEnd(victim.name, at + 60)]);
  await windowPasses(killer);
}

mockedTest("kills and revenges in turn: the settling gives half back, and the one who did not start ends an enemy", async (timers) => {
  const a = side(timers, "A");
  const b = side(timers, "B");
  const start = a.time.at;
  const rounds: unknown[] = [];
  for (let round = 0; round < 7; round++) {
    const seen: unknown[] = [];
    const note = (of: ReturnType<typeof side>, about: ReturnType<typeof side>) => () => seen.push(scoreOf(of.relations, about.name));
    await kills(a, b, start + round * 20 * MIN, note(b, a));
    note(a, b)();
    await kills(b, a, start + round * 20 * MIN + 2 * MIN, note(a, b));
    note(b, a)();
    rounds.push(seen);
    const [aOfB, bOfA] = [scoreOf(a.relations, "B")[0]!, scoreOf(b.relations, "A")[0]!];
    if (round >= 3) assert.ok(aOfB <= -20 && bOfA <= -60, `round ${round + 1}: ${aOfB}, ${bOfA}`);
  }
  // Each round as [score, grudge]: B after A's kill, A after A's settle, A after B's kill, B after B's settle.
  assert.deepEqual(rounds.slice(0, 3), [
    [[-70, 70], [0, 0], [-35, 35], [-35, 0]],
    [[-100, 65], [-20, 0], [-55, 35], [-67, 0]],
    [[-100, 33], [-37, 0], [-72, 35], [-83, 0]],
  ]);
});

mockedTest("a settle from above dislike changes nothing and empties the grudge, journaled with 0", async (timers) => {
  const c = relationsWithClock(timers, { persona: unforgiving() });
  const { relations, time, rows } = c;
  relations.book.load([{ ...newRelation("Theo", time.at, 0), score: -2, grudge: 10 }]);
  await relations.combat([fightEnd("Theo", time.at)]);
  await windowPasses(c);
  assert.deepEqual(fightRows(rows), [["Theo", "settled", 0, -2, undefined, 0]]);
  assert.deepEqual([scoreOf(relations, "Theo"), relations.book.get("Theo")?.ledger], [[-2, 0], []]);
});

mockedTest("a fight with someone who owes me nothing writes no record and no row", async (timers) => {
  const c = relationsWithClock(timers);
  await c.relations.combat([fightEnd("Theo", c.time.at)]);
  await windowPasses(c);
  assert.deepEqual([c.rows.length, c.relations.book.records()], [0, []]);
});

mockedTest("a grudge saved in the note and loaded by another brain settles the same", async (timers) => {
  const before = relationsWithClock(timers);
  await before.relations.combat([hurtEvent("Theo", 20, before.time.at)]);
  const stored = parseRelationNote(relationNote(before.relations.book.get("Theo")!).note)!;
  const after = relationsWithClock(timers);
  after.relations.book.load([stored]);
  for (const side of [before, after]) {
    await side.relations.combat([fightEnd("Theo", side.time.at)]);
    await windowPasses(side);
  }
  assert.deepEqual(scoreOf(after.relations, "Theo"), scoreOf(before.relations, "Theo"));
  assert.deepEqual(scoreOf(after.relations, "Theo"), [-20, 0]);
});

mockedTest("a fight ended by my death settles nothing: the grudge stays for a later revenge", async (timers) => {
  // Each read is taken 100 ms after its last event, as the brain's poll takes it.
  const settles = async (reads: (end: number) => Parameters<AgentRelations["combat"]>[0][]) => {
    const c = relationsWithClock(timers);
    c.relations.book.load([{ ...newRelation("Theo", c.time.at, 0), score: -60, grudge: 40 }]);
    for (const read of reads(c.time.at + MIN)) {
      c.time.at = Math.max(c.time.at, ...read.map((e) => (e.kind === "hurt" ? e.hurt.at : e.at) + 100));
      await c.relations.combat(read);
    }
    await windowPasses(c);
    return c.rows.some((r) => r.scoreKind === "settled");
  };
  assert.equal(await settles((end) => [[fightEnd("Theo", end, "bot_died", 2)]]), false, "bot_died");
  assert.equal(await settles((end) => [[deathAt(end - 5_000), fightEnd("Theo", end, "interrupted", 2)]]), false, "died 5 s before the end");
  assert.equal(await settles((end) => [[deathAt(end - 5_000)], [fightEnd("Theo", end, "interrupted", 2)]]), false, "died in the read before");
  assert.equal(await settles((end) => [[fightEnd("Theo", end), deathAt(end + 5_000)]]), false, "died 5 s after the end, same read");
  assert.equal(await settles((end) => [[fightEnd("Theo", end)], [deathAt(end + 5_000)]]), false, "died 5 s after the end, a later read");
  assert.equal(await settles((end) => [[deathAt(end - 5_001), fightEnd("Theo", end, "called_off", 2)]]), true, "a death long before");
  assert.equal(await settles((end) => [[fightEnd("Theo", end)], [deathAt(end + 5_001)]]), true, "a death long after");
});

mockedTest("a settling waits until a read has covered the whole window for a death", async (timers) => {
  const c = relationsWithClock(timers);
  const end = c.time.at;
  c.relations.book.load([{ ...newRelation("Theo", end, 0), score: -60, grudge: 40 }]);
  await c.relations.combat([fightEnd("Theo", end)]);
  c.time.at = end + 5_001;
  await c.relations.combat([]);
  assert.deepEqual(fightRows(c.rows), [], "the read before this one was inside the window");
  await c.relations.combat([]);
  assert.deepEqual(fightRows(c.rows), [["Theo", "settled", 20, -40, undefined, 0]]);
});

mockedTest("what they did after my fight ended is not settled with it", async (timers) => {
  const c = relationsWithClock(timers, { persona: unforgiving() });
  c.relations.book.load([{ ...newRelation("Theo", c.time.at, 0), score: -60, grudge: 40 }]);
  await c.relations.combat([fightEnd("Theo", c.time.at), hurtEvent("Theo", 5, c.time.at + 10)]);
  await windowPasses(c);
  assert.deepEqual(scoreOf(c.relations, "Theo"), [-50, 10]);
});

mockedTest("a fight settles with a hit landed or the target dead, and only then", async (timers) => {
  const settles = async (outcome: string, hitsLanded: number) => {
    const c = relationsWithClock(timers);
    c.relations.book.load([{ ...newRelation("Theo", c.time.at, 0), score: -60, grudge: 40 }]);
    await c.relations.combat([fightEnd("Theo", c.time.at, outcome, hitsLanded)]);
    await windowPasses(c);
    return c.rows.length === 1;
  };
  assert.deepEqual([await settles("called_off", 2), await settles("target_died", 0), await settles("no_hit", 0), await settles("interrupted", 0)], [true, true, false, false]);
});

mockedTest("the hits and the fight of one read apply in their order", async (timers) => {
  const first = relationsWithClock(timers);
  await first.relations.combat([hurtEvent("Theo", 20, first.time.at), fightEnd("Theo", first.time.at)]);
  await windowPasses(first);
  assert.deepEqual(scoreOf(first.relations, "Theo"), [-20, 0]);
  const later = relationsWithClock(timers);
  await later.relations.combat([fightEnd("Theo", later.time.at), hurtEvent("Theo", 20, later.time.at)]);
  await windowPasses(later);
  assert.deepEqual(scoreOf(later.relations, "Theo"), [-40, 40]);
});

/** What their hit of 7 health costs now: 7 when I struck first, else 14. */
async function costOfTheirHit(c: ReturnType<typeof relationsWithClock>, name = "Theo") {
  c.time.at += 100;
  await c.relations.hurt(hit(name, 7, c.time.at));
  return -(c.rows.at(-1)?.delta ?? 0);
}

mockedTest("a strike that missed is taken back, by the step or by the fight's own end", async (timers) => {
  const byStep = relationsWithClock(timers);
  await byStep.relations.struckFirst("Theo");
  await byStep.relations.strikeMissed("theo");
  assert.equal(await costOfTheirHit(byStep), 14);
  const byEvent = relationsWithClock(timers);
  await byEvent.relations.struckFirst("Theo");
  await byEvent.relations.combat([fightEnd("Theo", byEvent.time.at + 10, "interrupted", 0)]);
  assert.equal(await costOfTheirHit(byEvent), 14);
  const dead = relationsWithClock(timers);
  await dead.relations.struckFirst("Theo");
  await dead.relations.combat([fightEnd("Theo", dead.time.at + 10, "target_died", 0)]);
  assert.equal(await costOfTheirHit(dead), 7, "the target died: the strike stands");
});

mockedTest("the end of an earlier fight does not take back the strike of a later one", async (timers) => {
  const c = relationsWithClock(timers);
  const earlier = c.time.at;
  c.time.at += 1_000;
  await c.relations.struckFirst("Theo");
  await c.relations.combat([fightEnd("Theo", earlier, "interrupted", 0)]);
  assert.equal(await costOfTheirHit(c), 7);
});

mockedTest("a later fight that missed does not take back the strike of one that landed", async (timers) => {
  const c = relationsWithClock(timers);
  await c.relations.struckFirst("Theo");
  c.time.at += MIN;
  await c.relations.struckFirst("Theo");
  await c.relations.strikeMissed("Theo");
  assert.equal(await costOfTheirHit(c), 7);
});

// Plan 2026-12-23-relation-score-range-a6 Task 25 (review slice1 S1): a claim their hit cleared is not brought back by a missed strike.
mockedTest("a strike their hit cleared stays cleared when the fight that claimed it misses", async (timers) => {
  const c = relationsWithClock(timers);
  await c.relations.struckFirst("Theo");
  await c.relations.hurt(hit("Theo", 7, c.time.at - 1_000));
  assert.equal(c.relations.book.get("Theo")?.struckAt, null, "their hit came first, inside the window, and there is no earlier claim: my claim is cleared");
  await c.relations.strikeMissed("Theo");
  assert.equal(c.relations.book.get("Theo")?.struckAt, null, "the missed strike does not bring the cleared claim back");
  assert.equal(await costOfTheirHit(c), 14, "a later hit of theirs is not halved: the restored claim would halve it to 7");
});

mockedTest("their hit that answers my first claim keeps that claim when a second one came after it", async (timers) => {
  const c = relationsWithClock(timers);
  await c.relations.struckFirst("Theo");
  const first = c.time.at;
  c.time.at += 4 * MIN;
  await c.relations.struckFirst("Theo");
  await c.relations.hurt(hit("Theo", 7, c.time.at - 1_000));
  assert.equal(c.relations.book.get("Theo")?.struckAt, first, "their hit is inside 5 min of my first strike: that claim stands");
  assert.equal(await costOfTheirHit(c), 7, "a later hit of theirs is halved, as my first strike answers it");
});

// Plan 2026-12-23-relation-score-range-a6 Task 27 (second review W5): the hit reads the claim before mine inside its own update.
mockedTest("a hit queued right behind a second strike of mine still finds my first claim", async (timers) => {
  const c = relationsWithClock(timers);
  await c.relations.struckFirst("Theo");
  const first = c.time.at;
  c.time.at += 4 * MIN;
  const second = c.relations.struckFirst("Theo");
  const theirs = c.relations.hurt(hit("Theo", 7, c.time.at - 1_000));
  await Promise.all([second, theirs]);
  assert.equal(c.relations.book.get("Theo")?.struckAt, first, "their hit is inside 5 min of my first strike: that claim stands");
});

mockedTest("a missed strike with none claimed writes nothing", async (timers) => {
  const { relations } = relationsWithClock(timers);
  await relations.strikeMissed("Theo");
  assert.equal(relations.book.get("Theo"), null);
});

mockedTest("a my_request refused for another open request just after scores nothing", async (timers) => {
  const board = new TradeBoard();
  const { relations, rows, time } = relationsWithClock(timers, { board });
  await relations.book.update("Theo", (r) => openRequest(openRequest(r, "5 oak_log", time.at, true, { line: "Theo, 5 oak_log?" }), "bread", time.at, true, { line: "Theo, bread?" }));
  await board.askAnswered("Ayla", "Theo", "Theo, bread?", "refused");
  const before = relations.book.get("Theo")!;
  assert.deepEqual(before.requests.map((q) => q.what), ["5 oak_log"], "the other bot refused the line that asked for bread, so code closed it");
  rows.length = 0;
  await relations.answered(refusal(1), "Theo");
  const after = relations.book.get("Theo")!;
  assert.deepEqual([after.score, after.requests.map((q) => q.what), rows.map((r) => r.scoreKind)], [before.score, ["5 oak_log"], []]);
});

/** Ayla's open requests to Theo, in order, each opened `secondsAgo` before the clock's time. */
const askTheoAt = async (h: ReturnType<typeof relationsWithClock>, ...asks: readonly (readonly [string, number])[]): Promise<void> => {
  await h.relations.book.update("Theo", (r) => asks.reduce((kept, [what, secondsAgo]) => openRequest(kept, what, h.time.at - secondsAgo * 1_000, true), r));
};
const openAsks = (h: ReturnType<typeof relationsWithClock>): string[] => h.relations.book.get("Theo")!.requests.map((q) => q.what);

// Run 19: "no diamonds", the answer to her chest ask, closed "6 cobblestone".
mockedTest("a no leaves a request asked before a chest ask of mine, answered or pending, and refuses one asked after it", async (timers) => {
  const answered = askerOf(timers, {}, "no");
  await askTheoAt(answered, ["6 cobblestone", 60]);
  await answered.relations.answered(refusal(1), "Theo");
  assert.deepEqual([openAsks(answered), answered.scored()], [["6 cobblestone"], []]);
  const h = askerOf(timers);
  h.time.at += 30_000;
  await askTheoAt(h, ["6 cobblestone", 60]);
  await h.relations.answered(refusal(1), "Theo");
  assert.deepEqual(openAsks(h), ["6 cobblestone"], "asked before the pending chest ask");
  await askTheoAt(h, ["help with my wall", 10]);
  await h.relations.answered(refusal(2), "Theo");
  assert.deepEqual(openAsks(h), ["6 cobblestone"]);
  assert.deepEqual(h.scored(), ["request_refused Theo: refused your request for help with my wall"]);
});

mockedTest("a no reaches only my last ask of them; a done still reaches the one it names", async (timers) => {
  const h = relationsWithClock(timers);
  await askTheoAt(h, ["6 cobblestone", 60], ["bread", 10]);
  await h.relations.answered(refusal(1), "Theo");
  assert.deepEqual([openAsks(h), h.rows.map((row) => row.scoreKind)], [["6 cobblestone", "bread"], []]);
  await h.relations.answered({ ...refusal(1), myRequest: { n: 1, answer: "done" } }, "Theo");
  assert.deepEqual(openAsks(h), ["bread"]);
});

mockedTest("a number read before a payment closed a request does not reach the one that moved into it", async (timers) => {
  const h = relationsWithClock(timers);
  await askTheoAt(h, ["6 cobblestone", 60], ["help with my wall", 10]);
  await h.relations.paid("Theo", ["cobblestone"]);
  await h.relations.answered(refusal(1), "Theo");
  assert.deepEqual([openAsks(h), h.rows.map((row) => row.scoreKind)], [["help with my wall"], []]);
});

mockedTest("the chest ask's monotonic time is read by its age beside the requests' wall times", async (timers) => {
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  chestBoard.join("Ayla");
  chestBoard.join("Theo");
  const h = relationsWithClock(timers, { chestBoard, monotonic: () => 5_000 });
  await askTheoAt(h, ["6 cobblestone", 60]);
  chestBoard.post({ owner: "Theo", asker: "Ayla", items: THREE_BREAD, say: "Bread?", postedAt: 5_000, dimension: "overworld" });
  await h.relations.answered(refusal(1), "Theo");
  assert.deepEqual(openAsks(h), ["6 cobblestone"]);
});

mockedTest("a take from, or a put into, a chest lent to me closes my request for those goods once: one asked since stays, also after a take of something else", async (timers) => {
  for (const op of ["take", "put"] as const) {
    const h = askerOf(timers);
    const chestBoard = h.chestBoard;
    chestBoard.post({ owner: "Theo", asker: "Ayla", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld", ...(op === "put" && { op }) });
    chestBoard.answer("Theo", "Ayla", { lend: "yes", places: [] }, h.time.at);
    await askTheoAt(h, ["some bread", 0], ["help with my wall", 0]);
    const loan = chestBoard.loan("Theo", "Ayla", h.time.at, 60 * MIN, op)!;
    chestBoard.took(loan, [{ item: "bread", count: 1 }]);
    h.time.at += 3_000;
    await h.look();
    assert.deepEqual(openAsks(h), ["help with my wall"], op);
    await askTheoAt(h, ["more bread", 0]);
    chestBoard.took(loan, [{ item: "apple", count: 1 }]);
    h.time.at += 3_000;
    await h.look();
    assert.deepEqual(openAsks(h), ["help with my wall", "more bread"], op);
  }
});

mockedTest("a my_request on a byCode request scores nothing", async (timers) => {
  const board = new TradeBoard();
  const { relations, rows, time } = relationsWithClock(timers, { board });
  await relations.book.update("Theo", (r) => openRequest(r, "5 oak_log", time.at, true, { line: "Theo, 5 oak_log?" }));
  await board.askAnswered("Ayla", "Theo", "Theo, 5 oak_log?", "agreed");
  assert.equal(relations.book.get("Theo")!.requests[0]?.byCode, true, "the other bot agreed on the board: the request is marked");
  const before = relations.book.get("Theo")!;
  rows.length = 0;
  await relations.answered({ ...refusal(1), myRequest: { n: 1, answer: "done" } }, "Theo");
  const after = relations.book.get("Theo")!;
  assert.deepEqual([after.score, after.requests.length, rows.map((r) => r.scoreKind)], [before.score, 1, []]);
});
