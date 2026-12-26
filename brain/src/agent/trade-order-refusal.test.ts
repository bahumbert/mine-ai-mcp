// Tests of orders a roll or an open trade refuses: mood rolls, orders during a trade not taken, the line re-stating the agreed trade.
import assert from "node:assert/strict";
import test from "node:test";
import type { BrainEvent } from "../brain-log.ts";
import type { Persona } from "../persona.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { TradeBoard } from "../relations/board.ts";
import { obeyChance } from "../relations/obey.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { FakeRuntime, testPersona, until } from "../testing.ts";
import { agentFor, answersTo, clockUntil, heardOnce, onClock, others, restingAgent, say, type Scope, talkOptions, toAyla } from "./agent-fixtures.test.ts";
import { ACCEPT, ACCEPT_THEO, BUILD_ORDER, GIVE_STEPS, moodyAgent, PREFS, savedRelations, takenObjectives, THEO_OFFER, tradingRuntime, withAgreedTrade } from "./trade-fixtures.test.ts";

const GIVE_ORDER = { say: "Fine.", route: "act", request: "give Theo 5 bread" };
// The chance (percent) an order from a speaker rated -8 is taken, from the test persona's `relations.obey`; a roll at or above it refuses.
const CHANCE_AT_MINUS_8 = Math.round(obeyChance(-8, testPersona().settings.relations.obey) * 100);
const REFUSING_ROLL = 0.9;

/** The words of a refusal: what the send-back asks for. */
const NO = { say: "No, not today.", route: "talk", request: "" };
const rolledNo = (request: string) => `not taken: Theo rated -8, chance ${CHANCE_AT_MINUS_8} %, rolled no (${JSON.stringify(request)})`;
const chatRows = (events: ReturnType<typeof moodyAgent>["events"]) => events.flatMap((event) => (event.kind === "chat" ? [event] : []));

test("a yes the roll turns down is sent back and the no is spoken: the model is told before it answers (plan 2026-12-23-relation-score-range-a7 Task 29)", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat, events } = moodyAgent(t, runtime, -8, REFUSING_ROLL);
  chat.reply(GIVE_ORDER, NO);
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  assert.match(chat.requests[0]?.[1]?.content ?? "", /You don't feel like doing what Theo asks right now \(you rate them -8\)\./u);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /A stop is still "stop"\./u, "the line leaves a stop alone");
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /you do not follow Theo's orders now, so "act" and "later" would start nothing/u);
  assert.deepEqual([takenObjectives(events), runtime.said, chatRows(events).map((row) => row.unspoken)], [[], ["No, not today."], [undefined]]);
});

test("a second yes is not spoken: no order, no request of mine opened, the log has the chance and the journal row says unspoken", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat, logs, events } = moodyAgent(t, runtime, -8, REFUSING_ROLL);
  const yes = { ...GIVE_ORDER, asks_of: ["Theo"], asks_what: "iron_ingot" };
  chat.reply(yes, yes);
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  assert.deepEqual([takenObjectives(events), runtime.said, chatRows(events).map((row) => [row.say, row.unspoken])], [[], [], [["", true]]]);
  assert.deepEqual((agent as unknown as { relations: AgentRelations }).relations.book.get("Theo")?.requests ?? [], []);
  assert.ok(logs.includes(rolledNo(GIVE_ORDER.request)), logs.join("\n"));
  assert.equal(chat.requests.length, 2);
});

test("a dropped trade's yes is not spoken: a trade the checks refused twice leaves no trade", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat, events, logs } = moodyAgent(t, runtime, -8, REFUSING_ROLL);
  const unaffordable = { ...GIVE_ORDER, trade: { action: "propose", give: [{ item: "bread", count: 50 }], get: [{ item: "iron_ingot", count: 5 }], first: "me" } };
  chat.reply(unaffordable, unaffordable);
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  assert.ok(logs.some((line) => line.startsWith("  trade refused again")), logs.join("\n"));
  assert.deepEqual([takenObjectives(events), runtime.said, chat.requests.length], [[], [], 2]);
});

/** The mood is rolled anew on each line: with rolls [0.1, REFUSING_ROLL] the first order is taken and every later line's roll says no. */
const rolledEachLine = () => {
  const { settings } = testPersona();
  return { ...settings, relations: { ...settings.relations, obey: { ...settings.relations.obey, moodMinutes: 0 } } };
};

test("'thanks, no rush' read as later for the order on the stack is spoken: a repeat is neither sent back nor silenced", async (t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action, events, rolled } = moodyAgent(t, runtime, 0, [0.1, REFUSING_ROLL], { settings: rolledEachLine() });
  chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" }, { say: "No rush!", route: "later", request: "Collect 16 oak_log." });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  await agent.handle(say("Theo", "Ayla, get me 16 logs"));
  await agent.handle(say("Theo", "Ayla, thanks, no rush"));
  await until(() => runtime.said.length === 2);
  assert.deepEqual([chat.requests.length, rolled.count, runtime.said, takenObjectives(events)], [2, 2, ["On it.", "No rush!"], ["Theo: collect 16 oak_log"]]);
});

test("a repeat of a placed order that names no place is a repeat; the same words for another place are a new order", async (t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action, events } = moodyAgent(t, runtime, 0, [0.1, REFUSING_ROLL], { settings: rolledEachLine() });
  const thanks = { say: "No rush!", route: "later", request: "collect 16 oak_log" };
  const here = { say: "On it.", route: "act", request: "collect 16 oak_log", place: "speaker" };
  chat.reply(here, thanks);
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  await agent.handle(say("Theo", "Ayla, get me 16 logs here"));
  await agent.handle(say("Theo", "Ayla, thanks, no rush"));
  await until(() => runtime.said.length === 2);
  assert.deepEqual([chat.requests.length, runtime.said], [2, ["On it.", "No rush!"]]);
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 9, y: 64, z: 0 } }] };
  chat.reply(here, here);
  await agent.handle(say("Theo", "Ayla, get me 16 logs here"));
  assert.deepEqual([chat.requests.length, chatRows(events).at(-1)?.unspoken], [4, true]);
});

test("a yes that restates the agreed trade, and a reminder of it, are spoken on a turned-down roll and not sent back", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat } = moodyAgent(t, runtime, 0, [0.1, REFUSING_ROLL], { settings: rolledEachLine(), preferences: PREFS });
  const reminder = { spoken_to: ["Ayla"], say: "Here it comes.", route: "act", request: "give Theo 5 bread", work: "none" };
  chat.reply(ACCEPT_THEO, { ...ACCEPT_THEO, say: "Coming with your bread.", route: "act", request: "give Theo 5 bread" }, reminder);
  await agent.handle(say("Theo", "Ayla, take the deal"));
  await until(() => savedRelations(runtime)[0]?.trades[0]?.state === "agreed");
  await agent.handle(say("Theo", "Ayla, so, the bread?"));
  await agent.handle(say("Theo", "Ayla, where is my bread?"));
  await until(() => runtime.said.length === 3);
  assert.deepEqual([chat.requests.length, runtime.said], [3, ["Deal!", "Coming with your bread.", "Here it comes."]]);
});

test("with a trade open, a turned-down order for an activity is still sent back and left unspoken", async (t) => {
  const runtime = tradingRuntime();
  const board = new TradeBoard();
  board.post(THEO_OFFER);
  const { agent, chat, events } = moodyAgent(t, runtime, -8, REFUSING_ROLL, { preferences: PREFS }, { tradeBoard: board });
  chat.reply(BUILD_ORDER, BUILD_ORDER);
  await agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
  assert.deepEqual([chat.requests.length, runtime.said, takenObjectives(events), chatRows(events).map((row) => row.unspoken)], [2, [], [], [true]]);
});

test("an unspoken yes is no line of the talk, and its goodbye still ends it", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat } = moodyAgent(t, runtime, -8, REFUSING_ROLL, {}, talkOptions({ otherAgents: others("Theo") }));
  const talks = (agent as unknown as { talks: { readonly current: { readonly lines: number } | null } }).talks;
  chat.reply({ ...toAyla, say: "Hi." });
  await agent.handle(say("Theo", "Ayla, got a minute?"));
  const lines = talks.current!.lines;
  chat.reply(GIVE_ORDER, GIVE_ORDER);
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  assert.equal(talks.current?.lines, lines + 1, "only Theo's line counts");
  chat.reply({ ...GIVE_ORDER, close: true }, { ...GIVE_ORDER, close: true });
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  assert.equal(talks.current, null);
  assert.deepEqual(runtime.said, ["Hi."]);
});

test("an order from a name the persona lists in authority is taken with no roll, where the same roll refuses a stranger", async (t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action, events, logs, rolled } = moodyAgent(t, runtime, -8, REFUSING_ROLL, { authority: ["Server", "*"] });
  chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  await agent.handle(say("Server", "Ayla, collect 16 oak_log"));
  assert.deepEqual(takenObjectives(events), ["Server: collect 16 oak_log"]);
  assert.doesNotMatch(chat.requests[0]?.[1]?.content ?? "", /You don't feel like/u);
  assert.equal(rolled.count, 0, "the listed name is not rolled");
  const no = { say: "No.", route: "later", request: "give Theo 5 bread" };
  chat.reply(no, no);
  await agent.handle(say("Theo", "Ayla, give me 5 bread when you can"));
  assert.equal(rolled.count, 1, "a stranger is rolled");
  assert.ok(logs.includes(`not taken: Theo rated -8, chance ${CHANCE_AT_MINUS_8} %, rolled no ("give Theo 5 bread")`), logs.join("\n"));
  assert.deepEqual(takenObjectives(events), ["Server: collect 16 oak_log"]);
});

test("a listed name keeps the trade refusals and skips only the roll", async (t) => {
  const board = new TradeBoard();
  board.post(THEO_OFFER);
  const { agent, chat, action, events, logs, rolled } = moodyAgent(t, tradingRuntime(), -8, 0.99, { preferences: PREFS, authority: ["Theo"] }, { tradeBoard: board });
  // With his offer waiting, each of her lines is read for an answer to it: none here.
  chat.reply({ ...GIVE_ORDER, work: "none" }, { answer: "none" }, BUILD_ORDER, { answer: "none" });
  action.reply({ give_up: "test" });
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  assert.deepEqual(takenObjectives(events), []);
  assert.ok(logs.includes(NOT_TAKEN_OPEN(GIVE_ORDER.request)), logs.join("\n"));
  await agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
  assert.ok(takenObjectives(events).includes("Theo: build a small shelter right here first"), takenObjectives(events).join("\n"));
  assert.ok(logs.some((line) => line.startsWith("taken during trade Theo-Ayla-1 with Theo")), logs.join("\n"));
  assert.equal(rolled.count, 0, "the listed name is never rolled");
  assert.ok(!logs.some((line) => line.includes("rolled no")), logs.join("\n"));
});

test("an order the roll lets through is taken, and the model is told nothing", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat, action, events } = moodyAgent(t, runtime, -8, 0.1);
  chat.reply(GIVE_ORDER);
  action.reply(...GIVE_STEPS);
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  await until(() => runtime.submitted.some((call) => call.tool === "drop_item"));
  assert.doesNotMatch(chat.requests[0]?.[1]?.content ?? "", /You don't feel like/u);
  assert.deepEqual(takenObjectives(events), ["Theo: give Theo 5 bread"]);
});

test("three identical orders from a refused speaker: one roll, three 'not taken', the own work goes on", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action, planner, logs, events, rolled } = moodyAgent(t, runtime, -8, REFUSING_ROLL, { goal: "build yourself a base" });
  planner.reply({ objective: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply(...Array<typeof GIVE_ORDER>(6).fill(GIVE_ORDER)); // each line's yes goes back once
  for (let i = 0; i < 3; i++) await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  assert.equal(logs.filter((line) => line.startsWith("not taken: Theo rated -8")).length, 3);
  assert.equal(rolled.count, 1, "repeating the request does not roll again");
  assert.deepEqual(takenObjectives(events), []);
  assert.ok(events.some((event) => event.kind === "objective" && event.event === "own" && event.text === "collect 16 oak_log"), "the own objective started");
  assert.equal(runtime.cancelled.length, 0, "the own step runs on");
}));

test("a later order refused by the roll is not queued behind the order being worked", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  // Steve's roll lets him through (0.1 < the chance at -8), Theo's does not (REFUSING_ROLL).
  const { agent, chat, action, events } = moodyAgent(t, runtime, -8, [0.1, REFUSING_ROLL]);
  chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  await agent.handle(say("Steve", "Ayla, collect 16 oak_log"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "collect_block"));
  const later = { say: "Later.", route: "later", request: "give Theo 5 bread" };
  chat.reply(later, later);
  await agent.handle(say("Theo", "Ayla, give me 5 bread when you can"));
  assert.equal(chat.requests.length, 3, "Theo's line was answered");
  assert.deepEqual(takenObjectives(events), ["Steve: collect 16 oak_log"]);
  assert.ok(!events.some((event) => event.kind === "objective" && event.event === "queued"), "not queued either");
}));

test("a stop with a request from a refused speaker still stops, and the request is not taken", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action, planner, events, logs } = moodyAgent(t, runtime, -8, REFUSING_ROLL, { goal: "build yourself a base" });
  planner.reply({ objective: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply({ say: "Stopping.", route: "stop", request: "give Theo 5 bread" });
  await agent.handle(say("Theo", "Ayla, stop and give me 5 bread"));
  await clockUntil(clock, () => runtime.cancelled.length >= 1);
  assert.ok(!takenObjectives(events).some((line) => line.startsWith("Theo:")));
  assert.ok(logs.some((line) => line.startsWith("not taken: Theo rated -8")));
}));

test("with relations off the order is taken as before: no roll, no mood line", async (t) => {
  const runtime = tradingRuntime();
  const { settings } = testPersona();
  const { agent, chat, action, events, rolled } = moodyAgent(t, runtime, -8, 0.99, { settings: { ...settings, relations: { ...settings.relations, enabled: false } } });
  chat.reply(GIVE_ORDER);
  action.reply(...GIVE_STEPS);
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  await until(() => runtime.submitted.some((call) => call.tool === "drop_item"));
  assert.deepEqual([takenObjectives(events), rolled.count], [["Theo: give Theo 5 bread"], 0]);
});

test("an order from a speaker whose offer is on the board is not taken, whatever the line's work; taken again once the offer is gone", async (t) => {
  // s3h: Theo's line had no trade, no purpose, and only Ayla's proposal on the board; he gave 18 cobblestone outside the trade.
  const runtime = tradingRuntime();
  const board = new TradeBoard();
  board.post(THEO_OFFER);
  const { agent, chat, action, events, logs } = moodyAgent(t, runtime, 0, 0, { preferences: PREFS }, { tradeBoard: board });
  // With his offer waiting, her line is read for an answer to it: none here.
  chat.reply({ ...GIVE_ORDER, work: "none" }, { answer: "none" }, { ...GIVE_ORDER, work: "none" });
  action.reply(...GIVE_STEPS);
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  assert.deepEqual(takenObjectives(events), []);
  assert.ok(logs.includes("not taken: Theo and I have trade Theo-Ayla-1 open; its hand-off is how items move (\"give Theo 5 bread\")"), logs.join("\n"));
  board.withdraw("Theo-Ayla-1");
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  await until(() => runtime.submitted.some((call) => call.tool === "drop_item"));
  assert.deepEqual(takenObjectives(events), ["Theo: give Theo 5 bread"]);
});

test("an order from a speaker with an open trade of mine is not taken", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat, logs, events } = moodyAgent(t, runtime, 0, 0, { preferences: PREFS });
  chat.reply({ ...ACCEPT, route: "talk", trade: { ...ACCEPT.trade, action: "propose", first: "them" } }, { ...GIVE_ORDER, work: "none" });
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await until(() => savedRelations(runtime)[0]?.trades[0]?.state === "proposed");
  await agent.handle(say("Theo", "Ayla, give me 5 bread now"));
  assert.deepEqual(takenObjectives(events), []);
  assert.ok(logs.some((line) => line.startsWith("not taken: Theo and I have trade ")), logs.join("\n"));
});

test("an order from a speaker is taken again once my trade with them ended", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat, action, events } = moodyAgent(t, runtime, 0, 0);
  chat.reply({ ...ACCEPT, route: "talk", trade: { ...ACCEPT.trade, action: "propose", first: "them" } }, GIVE_ORDER, { ...ACCEPT, route: "talk", trade: { ...ACCEPT.trade, action: "cancel" } }, GIVE_ORDER);
  action.reply(...GIVE_STEPS);
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await until(() => savedRelations(runtime)[0]?.trades[0]?.state === "proposed");
  await agent.handle(say("Theo", "Ayla, give me 5 bread now"));
  await agent.handle(say("Theo", "Ayla, forget the trade"));
  await until(() => savedRelations(runtime)[0]?.trades[0]?.state === "cancelled");
  await agent.handle(say("Theo", "Ayla, give me 5 bread now"));
  await until(() => runtime.submitted.some((call) => call.tool === "drop_item"));
  assert.deepEqual(takenObjectives(events), ["Theo: give Theo 5 bread"]);
});

test("an accept decided on the main path closes only the offer it read: replaced while the model thought, it is refused", async (t) => {
  const runtime = tradingRuntime();
  const board = new TradeBoard();
  const built = moodyAgent(t, runtime, 0, 0, {}, talkOptions({ tradeBoard: board, otherAgents: others("Theo") }));
  built.chat.reply({ ...toAyla, say: "Hi." });
  await built.agent.handle(say("Theo", "Ayla, got a minute?"));
  board.post(THEO_OFFER);
  const release = built.chat.hold();
  built.chat.reply(ACCEPT_THEO);
  const handling = built.agent.handle(say("Theo", "Ayla, take the deal", false));
  await until(() => built.chat.requests.length === 2);
  board.withdraw("Theo-Ayla-1");
  board.post({ ...THEO_OFFER, id: "Theo-Ayla-2", postedAt: 2 });
  release();
  await handling;
  assert.deepEqual((built.agent as unknown as { relations: AgentRelations }).relations.book.get("Theo")?.trades ?? [], []);
  assert.ok(built.logs.some((line) => line.includes("offer changed since I read it (Theo-Ayla-1 -> Theo-Ayla-2)")), built.logs.join("\n"));
});

test("an order whose trade the checks dropped is not taken (the line's trade came to nothing)", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat, logs, events } = moodyAgent(t, runtime, 0, 0, { preferences: PREFS });
  // 50 bread are offered, 10 carried: the checks refuse the proposal, and again when the model restates it.
  const unaffordable = { ...GIVE_ORDER, work: "none", trade: { action: "propose", give: [{ item: "bread", count: 50 }], get: [{ item: "iron_ingot", count: 5 }], first: "me" } };
  chat.reply(unaffordable, unaffordable);
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  assert.deepEqual(takenObjectives(events), []);
  assert.ok(logs.includes("not taken: the line's trade with Theo came to nothing (\"give Theo 5 bread\")"), logs.join("\n"));
});

const NOT_TAKEN_OPEN = (request: string) => `not taken: Theo and I have trade Theo-Ayla-1 open; its hand-off is how items move (${JSON.stringify(request)})`;

// Each line during an open trade is refused: a narration, a trade errand, and an order with no work (a persona with no preferences keeps the refusal).
const NOT_TAKEN_DURING_TRADE = [
  { name: "a narration of the partner's act is not taken during a trade", line: "Ayla gives Lena bread", reply: { say: "Fine.", route: "act", request: "Ayla gives Lena bread", work: "none" }, request: "Ayla gives Lena bread", persona: { preferences: PREFS } },
  { name: "a trade errand during a trade is not taken", line: "Ayla, go trade with Lena", reply: { say: "Fine.", route: "act", request: "trade with Lena", work: "trading" }, request: "trade with Lena", persona: { preferences: PREFS } },
  { name: "an order with no work during a trade is not taken: a persona with no preferences keeps the refusal", line: "Ayla, can you build a small shelter right here first?", reply: BUILD_ORDER, request: BUILD_ORDER.request, persona: {} },
] as const;
for (const { name, line, reply, request, persona } of NOT_TAKEN_DURING_TRADE) {
  test(name, async (t) => {
    const runtime = tradingRuntime();
    const board = new TradeBoard();
    board.post(THEO_OFFER);
    const { agent, chat, events, logs } = moodyAgent(t, runtime, 0, 0, persona, { tradeBoard: board });
    // Trading with no terms goes back once; with his offer waiting, her line is then read for an answer to it: none here.
    chat.reply(...("work" in reply && reply.work === "trading" ? [reply, reply] : [reply]), { answer: "none" });
    await agent.handle(say("Theo", line));
    assert.deepEqual(takenObjectives(events), []);
    assert.ok(logs.includes(NOT_TAKEN_OPEN(request)), logs.join("\n"));
  });
}

test("s3s: a build order whose line re-states the agreed trade is taken during the trade, with no mark", async (t) => {
  const { agent, chat, action, events, logs, id } = await withAgreedTrade(t);
  // One reply for the build line: its accept re-states the agreed trade, so nothing is sent back.
  chat.reply({ ...ACCEPT_THEO, ...BUILD_ORDER });
  action.reply({ give_up: "test" });
  await agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
  assert.ok(takenObjectives(events).includes("Theo: build a small shelter right here first"), takenObjectives(events).join("\n"));
  assert.ok(logs.some((line) => line.startsWith(`taken during trade ${id} with Theo`)), logs.join("\n"));
  assert.ok(!logs.some((line) => line.includes("came to nothing")), logs.join("\n"));
  assert.ok(!logs.some((line) => line.startsWith("not taken:")), logs.join("\n"));
  const taken = events.find((event) => event.kind === "objective" && event.event === "taken" && event.requester === "Theo");
  assert.equal(taken?.kind === "objective" && taken.duringTrade, id, "the journal says which trade it was let through");
  assert.equal(chat.requests.length, 2, "one chat call per line");
});

test("a give order whose line re-states the agreed trade is refused with the open-trade line", async (t) => {
  const { agent, chat, events, logs, id } = await withAgreedTrade(t);
  chat.reply({ ...ACCEPT_THEO, ...GIVE_ORDER, work: "none" });
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  // The agreed trade's own hand-off (a wait for their side, no requester) is taken meanwhile; the order of Theo's is not.
  assert.deepEqual(takenObjectives(events).filter((line) => line.startsWith("Theo:")), []);
  assert.ok(logs.includes(`not taken: Theo and I have trade ${id} open; its hand-off is how items move (${JSON.stringify(GIVE_ORDER.request)})`), logs.join("\n"));
  assert.ok(!logs.some((line) => line.includes("came to nothing")), logs.join("\n"));
});

test("a talk line re-stating the agreed trade leaves the trade as it is", async (t) => {
  const { agent, chat, relations, id } = await withAgreedTrade(t);
  chat.reply({ ...ACCEPT_THEO, route: "talk" });
  await agent.handle(say("Theo", "Ayla, remember, 5 iron_ingot for your 5 bread"));
  assert.deepEqual(relations.book.trades().map((trade) => [trade.id, trade.state]), [[id, "agreed"]]);
  assert.equal(chat.requests.length, 2, "one chat call for that line");
});

// Answers between bots (plan 2026-12-23-relation-score-range-a3 Task 16): an order from another bot of this brain is answered on the board,
// and the asker's record of this bot scores the answer. Two real bots share one board; their lines are handed over by the test.
const ASK = (doer: string, asker = "Ayla") => ({ spoken_to: [asker], asks: "", language: "English", say: `${doer}, could you give me 5 bread?`, route: "talk", request: "", asks_of: [doer], asks_what: "5 bread" });
const GIVE_BREAD = (to: string) => ({ spoken_to: [to], say: "On it.", route: "act", request: `give ${to} 5 bread` });
const GIVE_BREAD_STEPS = (to: string) => [{ step: { skill: "give_item", player: to, item: "bread", count: 5 } }, { done: `${to} has the bread` }] as const;
/** A runtime with 10 bread and `peer` two blocks away. */
function breadNear(peer: string): FakeRuntime {
  const runtime = new FakeRuntime();
  // Steve is the player who speaks to the asker in these tests: a speaker the snapshot does not list is not heard.
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 10 }], players: [{ username: peer, position: { x: 2, y: 64, z: 0 } }, { username: "Steve", position: { x: 2, y: 64, z: 0 } }] };
  return runtime;
}

/** A bot of this brain on `board`, carrying bread with `peer` near; `persona` adds to its name. */
function botOn(t: Scope, board: TradeBoard, name: string, peer: string, persona: Partial<Persona> = {}) {
  const runtime = breadNear(peer);
  return { name, runtime, ...agentFor(t, runtime, { id: name.toLowerCase(), username: name, ...persona }, talkOptions({ tradeBoard: board, otherAgents: others(peer) })) };
}

const ASK_LINE = (doer: string) => `${doer}, could you give me 5 bread?`;
/** Longer than the 10 s the old time match allowed, shorter than the 2 minutes an ask waits for its answer. */
const LATE_MS = 60_000;

/** `asking`'s own line asks `doer` for 5 bread; resolves once its record holds the ask. */
async function askFor(clock: FakeClock, asking: ReturnType<typeof botOn>, doer: string) {
  const recordOfDoer = () => savedRelations(asking.runtime).find((r) => r.partner === doer);
  asking.chat.reply(ASK(doer, asking.name));
  // A player asks the asker: a bot's line outside a conversation is not heard by the chat tier.
  await asking.agent.handle(say("Steve", `${asking.name}, what do you need?`));
  await clockUntil(clock, () => recordOfDoer()?.requests.length === 1);
  return recordOfDoer;
}

/**
 * `asking` asks `doing` for 5 bread and `doing` gives it; the line reaches `doing` `waitedMs` after it was asked (a busy
 * inbox). Resolves with the asker's record of the doer once the answer is in.
 */
async function askedAndHelped(clock: FakeClock, asking: ReturnType<typeof botOn>, doing: ReturnType<typeof botOn>, waitedMs = 0) {
  const asker = asking.name;
  const recordOfDoer = await askFor(clock, asking, doing.name);
  if (waitedMs > 0) await clock.advance(waitedMs);
  doing.chat.reply(GIVE_BREAD(asker), { say: "There." });
  doing.action.reply(...GIVE_BREAD_STEPS(asker));
  const left = () => {
    const inventory = doing.runtime.snapshot.inventory.map((stack) => (stack.name === "bread" ? { ...stack, count: stack.count - 5 } : stack));
    doing.runtime.snapshot = { ...doing.runtime.snapshot, inventory };
  };
  doing.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: true, collectedCount: 5, settled: true }, effect: left });
  const line = say(asker, ASK_LINE(doing.name));
  await doing.agent.handle(line, heardOnce(line));
  await clockUntil(clock, () => recordOfDoer()?.ledger.some((entry) => entry.kind === "request_helped") === true);
  return recordOfDoer()!;
}

test("a bot's order done, its line handled long after it arrived: the asker's record of the doer journals request_helped +6", onClock(async (clock, t) => {
  const board = new TradeBoard();
  const theo = await askedAndHelped(clock, botOn(t, board, "Ayla", "Theo"), botOn(t, board, "Theo", "Ayla"), LATE_MS);
  assert.deepEqual([theo.requests, theo.ledger.map((entry) => entry.kind), theo.score], [[], ["request_helped"], 6]);
}));

test("two bots that help each other on one board both end above their start, with each order's costs charged", onClock(async (clock, t) => {
  const { settings } = testPersona();
  // Friends at the start (60): a give of 5 of 40 bread is within a friend's share. No trusted list: each order and gift is charged.
  const friend: Partial<Persona> = { settings: { ...settings, safety: { ...settings.safety, trusted: [] }, relations: { ...settings.relations, temperament: { ...settings.relations.temperament, defaultOpinion: 60 } } } };
  const board = new TradeBoard();
  const ayla = botOn(t, board, "Ayla", "Theo", friend);
  const theo = botOn(t, board, "Theo", "Ayla", friend);
  for (const bot of [ayla, theo]) bot.runtime.snapshot = { ...bot.runtime.snapshot, inventory: [{ name: "bread", count: 40 }] };
  await askedAndHelped(clock, ayla, theo);
  await askedAndHelped(clock, theo, ayla);
  for (const [bot, other] of [[ayla, "Theo"], [theo, "Ayla"]] as const) {
    const record = () => savedRelations(bot.runtime).find((r) => r.partner === other)!;
    await clockUntil(clock, () => ["request_helped", "order_followed", "stock_given"].every((kind) => record().ledger.some((entry) => entry.kind === kind)));
    assert.ok(record().score > 60, `${bot.name} rates ${other} ${record().score}`);
  }
}));

test("a bot's order its roll turns down, handled long after it arrived: the asker's record journals request_refused -3 once", onClock(async (clock, t) => {
  const board = new TradeBoard();
  const askerRuntime = breadNear("Theo");
  const asking = agentFor(t, askerRuntime, { id: "ayla", username: "Ayla" }, { tradeBoard: board, otherAgents: others("Theo") });
  const giving = moodyAgent(t, breadNear("Ayla"), -8, REFUSING_ROLL, { id: "theo", username: "Theo" }, talkOptions({ tradeBoard: board, otherAgents: others("Ayla") }));
  asking.chat.reply(ASK("Theo"));
  await asking.agent.handle(say("Steve", "Ayla, what do you need?"));
  await clockUntil(clock, () => savedRelations(askerRuntime)[0]?.requests.length === 1);
  await clock.advance(LATE_MS);
  giving.chat.reply(GIVE_BREAD("Ayla"), GIVE_BREAD("Ayla"));
  const line = say("Ayla", ASK_LINE("Theo"));
  await giving.agent.handle(line, heardOnce(line));
  await clockUntil(clock, () => savedRelations(askerRuntime)[0]?.ledger.length === 1);
  const theo = savedRelations(askerRuntime)[0]!;
  assert.deepEqual([theo.requests, theo.ledger.map((entry) => entry.kind), theo.score], [[], ["request_refused"], -3]);
  assert.ok(giving.logs.some((line) => line.startsWith("not taken: Ayla rated -8")), giving.logs.join("\n"));
}));

// What a bot asker hears of a yes (plan 2026-12-23-relation-score-range-a7 Task 34): left unspoken, it is told "refused" once, whatever refuses the order.
const SURE = { spoken_to: ["Ayla"], say: "Sure!", route: "act", request: "give Ayla 5 bread", type: "request", work: "none" };
const UNAFFORDABLE = { action: "propose", give: [{ item: "bread", count: 50 }], get: [{ item: "iron_ingot", count: 5 }], first: "me" };
// Nothing to cancel: no trade comes of the line, which stays spoken, and only the order's own refusal answers.
const CANCEL_OF_NOTHING = { action: "cancel", give: [], get: [], first: "me" };
const YES_TO_AN_ASKER = [
  { name: "a bot's ask the mood turns down is told 'refused' once", reply: SURE, away: 2, bot: true, said: [], told: ["refused"] },
  { name: "a bot's ask whose trade was dropped twice is told 'refused'", reply: { ...SURE, trade: UNAFFORDABLE }, away: 2, bot: true, said: [], told: ["refused"] },
  { name: "a bot's trade errand out of reach, turned down, is told 'refused'", reply: { ...SURE, request: "trade 5 bread with Ayla", work: "trading" }, away: 60, bot: true, said: [], told: ["refused"] },
  { name: "a bot's ask refused after a spoken yes is told 'refused' once", reply: { ...SURE, work: "mining", trade: CANCEL_OF_NOTHING }, away: 2, bot: true, said: ["Sure!"], told: ["refused"] },
  { name: "a player's unspoken yes is told to no board", reply: SURE, away: 2, bot: false, said: [], told: [] },
];
for (const { name, reply, away, bot, said, told } of YES_TO_AN_ASKER) {
  test(name, onClock(async (clock, t) => {
    const board = new TradeBoard();
    const answers = answersTo(board, "Ayla");
    const runtime = breadNear("Ayla");
    runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Ayla", position: { x: away, y: 64, z: 0 } }] };
    // Preferences: without them the reply's "work" is dropped, and neither the errand nor the activity is read.
    const theo = moodyAgent(t, runtime, -8, REFUSING_ROLL, { id: "theo", username: "Theo", preferences: PREFS }, talkOptions({ tradeBoard: board, otherAgents: others(bot ? "Ayla" : "Vex") }));
    theo.chat.reply(reply, reply);
    await theo.agent.handle(say("Ayla", ASK_LINE("Theo")));
    await clock.advance(2_000);
    assert.deepEqual([runtime.said, answers], [said, told], theo.logs.join("\n"));
  }));
}

test("a line that asks nothing, turned down by the roll seconds after an ask, scores nothing on the asker's record", onClock(async (clock, t) => {
  const board = new TradeBoard();
  const ayla = botOn(t, board, "Ayla", "Theo");
  const theo = moodyAgent(t, breadNear("Ayla"), -8, REFUSING_ROLL, { id: "theo", username: "Theo" }, talkOptions({ tradeBoard: board, otherAgents: others("Ayla") }));
  const recordOfTheo = await askFor(clock, ayla, "Theo");
  const no = { spoken_to: ["Ayla"], say: "No.", route: "act", request: "come to Ayla" };
  theo.chat.reply(no, no);
  await theo.agent.handle(say("Ayla", "Theo, come here"));
  assert.ok(theo.logs.some((line) => line.startsWith("not taken: Ayla rated -8")), theo.logs.join("\n"));
  await clock.advance(1_000);
  assert.deepEqual([recordOfTheo()!.requests.length, recordOfTheo()!.ledger], [1, []]);
}));

test("a bot's request turned down in words tells its asker 'refused'; its remark tells nothing", onClock(async (clock, t) => {
  const board = new TradeBoard();
  const ayla = botOn(t, board, "Ayla", "Theo");
  const theo = moodyAgent(t, breadNear("Ayla"), -8, REFUSING_ROLL, { id: "theo", username: "Theo" }, talkOptions({ tradeBoard: board, otherAgents: others("Ayla") }));
  const recordOfTheo = await askFor(clock, ayla, "Theo");
  theo.chat.reply({ spoken_to: ["Ayla"], say: "Nice day.", route: "talk", request: "", type: "remark" }, { spoken_to: ["Ayla"], say: "No way.", route: "talk", request: "", type: "request" });
  await theo.agent.handle(say("Ayla", "Theo, nice day"));
  await clock.advance(1_000);
  assert.deepEqual([recordOfTheo()!.requests.length, recordOfTheo()!.ledger], [1, []]);
  await theo.agent.handle(say("Ayla", ASK_LINE("Theo")));
  await clockUntil(clock, () => recordOfTheo()?.ledger.length === 1);
  assert.deepEqual([recordOfTheo()!.requests, recordOfTheo()!.ledger.map((entry) => entry.kind)], [[], ["request_refused"]]);
}));

const TALKED = { spoken_to: ["Ayla"], say: "Coming, coming!", route: "talk", request: "", type: "request" };
const COUNTER = { ...TALKED, say: "For an ingot, sure.", trade: { action: "propose", give: [{ item: "bread", count: 1 }], get: [{ item: "iron_ingot", count: 1 }], first: "them" } };
const ON_MY_WAY = { spoken_to: ["Ayla"], say: "On my way.", route: "act", request: "come to Ayla" };
/** `lines`: how often Ayla asks; `replies`: the chat model's answers in order (an order taken sums its conversation up). */
const NO_SCORE = [
  { name: "a bot's talk on an obeying roll tells its asker no 'refused'", rolls: 0.1, lines: 1, replies: [TALKED], offer: false },
  { name: "a bot's talk with a counter-offer tells its asker no 'refused'", rolls: REFUSING_ROLL, lines: 1, replies: [COUNTER], offer: false },
  { name: "a bot's talk during an open trade tells its asker no 'refused'", rolls: REFUSING_ROLL, lines: 1, replies: [TALKED], offer: true },
  { name: "a bot's talk about an order already agreed to tells its asker no 'refused'", rolls: [0.1, REFUSING_ROLL], lines: 2, replies: [ON_MY_WAY, { gist: "Ayla asked Theo to come." }, TALKED], offer: false },
];
for (const { name, rolls, lines, replies, offer } of NO_SCORE) {
  test(name, async (t) => {
    const board = new TradeBoard();
    if (offer) board.post({ ...THEO_OFFER, id: "Ayla-Theo-1", proposer: "Ayla", partner: "Theo" });
    const answers = answersTo(board, "Ayla");
    const runtime = breadNear("Ayla");
    runtime.durations.navigate = 100_000;
    const theo = moodyAgent(t, runtime, 0, rolls, { id: "theo", username: "Theo", settings: rolledEachLine() }, talkOptions({ tradeBoard: board, otherAgents: others("Ayla") }));
    theo.action.reply({ step: { skill: "goto", x: 9, y: 64, z: 9 } });
    theo.chat.reply(...replies);
    for (let i = 0; i < lines; i++) await theo.agent.handle(say("Ayla", "Theo, come here"));
    assert.ok(theo.logs.some((line) => line.startsWith("Ayla: \"Theo, come here\" -> talk")), theo.logs.join("\n"));
    assert.ok(!answers.includes("refused"), answers.join());
  });
}

test("an order its asker stops leaves the asker no open ask of it, and no score", onClock(async (clock, t) => {
  const board = new TradeBoard();
  const ayla = botOn(t, board, "Ayla", "Theo");
  const theo = botOn(t, board, "Theo", "Ayla");
  const recordOfTheo = await askFor(clock, ayla, theo.name);
  theo.chat.reply(GIVE_BREAD("Ayla"), { say: "There." });
  const release = theo.action.hold();
  const line = say("Ayla", ASK_LINE("Theo"));
  await theo.agent.handle(line, heardOnce(line));
  await clockUntil(clock, () => recordOfTheo()?.requests[0]?.byCode === true);
  theo.chat.reply({ spoken_to: ["Ayla"], say: "Okay.", route: "stop", request: "" }, { say: "There." });
  await theo.agent.handle(say("Ayla", "Theo, stop"));
  await clockUntil(clock, () => recordOfTheo()?.requests.length === 0);
  assert.deepEqual(recordOfTheo()!.ledger, []);
  theo.action.reply({ give_up: "stopped" });
  release();
}));

test("a player's order is taken and answered on no board", async () => {
  const board = new TradeBoard();
  const answers = answersTo(board, "Mia");
  const bot = restingAgent(new FakeRuntime(), 1, {}, { tradeBoard: board, otherAgents: others("Theo") });
  bot.chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" });
  await bot.agent.handle(say("Mia", "Ayla, get me 16 logs"));
  assert.deepEqual(takenObjectives(bot.events), ["Mia: collect 16 oak_log"]);
  assert.deepEqual(answers, [], "a player is not a bot of this brain: no answer goes to any board");
});

// A gift a player hands over (plan 2026-12-23-relation-score-range-a7 Task 30): taken as an accept of nothing for it.
const NOTHING_LIES = "[NO_MATCHING_ITEMS] No matching loaded dropped items were observed in the area.";
const gift = (item: string, count: number, route = "talk") => ({ ...ACCEPT, say: "Thanks.", route, request: route === "act" ? `give Theo ${count} ${item}` : "", trade: { action: "accept", give: [], get: [{ item, count }], first: "them" } });
const giftTrades = (runtime: FakeRuntime) => savedRelations(runtime)[0]?.trades ?? [];
const scoreRows = (events: readonly BrainEvent[]) => events.flatMap((event) => (event.kind === "relation" ? [[event.scoreKind, event.delta]] : []));
const pickUp = (item: string, count: number) => `own: pick up ${count} ${item} the partner of my trade gave me (trade)`;

/** Ayla with Theo two blocks away and nothing on the ground until `toss`: a pick-up then fails as the game answers. */
function giftScene(t: Scope, o: { readonly goal?: string } = {}) {
  const runtime = tradingRuntime();
  runtime.simulateInventory = true;
  runtime.failures.pick_up_items = NOTHING_LIES;
  const toss = (item: string, count: number) => { delete runtime.failures.pick_up_items; runtime.groundItems.push({ item, count }); };
  const looks = () => runtime.submitted.filter((call) => call.tool === "pick_up_items").length;
  return { runtime, toss, looks, ...moodyAgent(t, runtime, 0, 0, { preferences: PREFS, ...(o.goal !== undefined && { goal: o.goal }) }) };
}

test("a player's gift tossed right after the reply is picked up and scored with no further line, and no wait for them is taken on", onClock(async (clock, t) => {
  const { runtime, toss, looks, agent, chat, events } = giftScene(t);
  chat.reply(gift("cobblestone", 64));
  await agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
  assert.equal(looks(), 0, "nothing lies there yet");
  toss("cobblestone", 64);
  await clockUntil(clock, () => giftTrades(runtime)[0]?.state === "done", 30_000);
  assert.deepEqual(scoreRows(events), [["gift_received", 12]]);
  assert.deepEqual(takenObjectives(events), [pickUp("cobblestone", 64)]);
  assert.equal(looks(), 1);
}));

test("10 dirt taken as a gift: no score, no cost and no order", onClock(async (clock, t) => {
  const { runtime, toss, agent, chat, events } = giftScene(t);
  chat.reply(gift("dirt", 10, "act"));
  await agent.handle(say("Theo", "Ayla, a gift for you: 10 dirt"));
  toss("dirt", 10);
  await clockUntil(clock, () => giftTrades(runtime)[0]?.state === "done");
  assert.deepEqual(scoreRows(events), []);
  assert.deepEqual(takenObjectives(events), [pickUp("dirt", 10)]);
}));

test("the same gift line twice makes one trade and takes no order", onClock(async (clock, t) => {
  const { runtime, agent, chat, events, logs } = giftScene(t);
  chat.reply(gift("cobblestone", 64), gift("cobblestone", 64, "act"));
  await agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
  await clockUntil(clock, () => giftTrades(runtime).length === 1);
  await agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
  await clock.advance(10_000);
  assert.deepEqual(giftTrades(runtime).map((trade) => trade.state), ["agreed"]);
  assert.deepEqual(takenObjectives(events).filter((objective) => !objective.startsWith("own: ")), []);
  assert.ok(!logs.some((line) => line.includes("trade refused")), logs.join("\n"));
}));

test("a gift said again just before its goods are in takes no order, though the trade is done when the model answers", onClock(async (clock, t) => {
  const { runtime, toss, agent, chat, events, logs } = giftScene(t);
  // The second reply reads the line as work of hers too: only the gift's own trade keeps it from being an order.
  chat.reply(gift("cobblestone", 64), { ...gift("cobblestone", 64, "act"), work: "mining" });
  await agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
  await clockUntil(clock, () => giftTrades(runtime).length === 1);
  const release = chat.hold();
  const again = agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
  toss("cobblestone", 64);
  await clockUntil(clock, () => giftTrades(runtime)[0]?.state === "done", 30_000);
  release();
  await again;
  assert.deepEqual(takenObjectives(events).filter((objective) => !objective.startsWith("own: ")), [], logs.join("\n"));
  assert.equal(giftTrades(runtime).length, 1);
}));

test("a gift never tossed: her own step goes on uncut, and it ends with no score", onClock(async (clock, t) => {
  const { runtime, looks, agent, chat, action, planner, events } = giftScene(t, { goal: "build yourself a base" });
  runtime.durations.collect_block = 1_000_000;
  planner.reply({ objective: "collect 16 oak_log" });
  const step = { step: { skill: "collect_block", block: "oak_log", count: 16 } };
  action.reply(step, step, step, step, step, step);
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply(gift("cobblestone", 64));
  await agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
  await clock.advance(200_000);
  assert.deepEqual([looks(), runtime.submitted.filter((call) => call.tool === "collect_block").length], [0, 1], "her own step was never cut");
  assert.ok(!takenObjectives(events).some((objective) => objective.startsWith("own: wait for")), takenObjectives(events).join("\n"));
  await clock.advance(8 * 60_000);
  // The journal, not the note: the note's write waits behind her long step.
  assert.deepEqual(events.flatMap((event) => (event.kind === "trade" ? [[event.event, event.note]] : [])), [["agreed", ""], ["cancelled", "nobody gave"]]);
  assert.deepEqual(scoreRows(events), []);
}));

test("while a gift is still to come, its giver's order is taken and a new trade of theirs is agreed", onClock(async (clock, t) => {
  const { runtime, agent, chat, action, events, logs } = giftScene(t);
  // The second reply is the order's closing line (narrate tier).
  chat.reply(gift("cobblestone", 64), GIVE_ORDER, { say: "There." }, ACCEPT_THEO);
  action.reply(...GIVE_STEPS);
  await agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
  await clockUntil(clock, () => giftTrades(runtime).length === 1);
  await agent.handle(say("Theo", "Ayla, give me 5 bread"));
  assert.ok(takenObjectives(events).includes("Theo: give Theo 5 bread"), logs.join("\n"));
  await clockUntil(clock, () => runtime.said.includes("There."));
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await clockUntil(clock, () => giftTrades(runtime).length === 2);
  assert.deepEqual(giftTrades(runtime).map((trade) => trade.state).sort(), ["agreed", "agreed"]);
}));

test("a gift its giver takes back is cancelled", onClock(async (clock, t) => {
  const { runtime, agent, chat } = giftScene(t);
  chat.reply(gift("cobblestone", 64), { ...ACCEPT, say: "Fine.", trade: { ...gift("cobblestone", 64).trade, action: "cancel" } });
  await agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
  await clockUntil(clock, () => giftTrades(runtime).length === 1);
  await agent.handle(say("Theo", "Ayla, never mind the cobblestone"));
  await clockUntil(clock, () => giftTrades(runtime)[0]?.state === "cancelled");
  assert.deepEqual(giftTrades(runtime).map((trade) => trade.note), ["I cancelled"]);
}));

test("the item of a gift that her own step gathers meanwhile is not the gift", onClock(async (clock, t) => {
  const { runtime, agent, chat, action, logs } = giftScene(t);
  action.reply({ step: { skill: "collect_block", block: "cobblestone", count: 16 } }, { done: "got the stone" });
  chat.reply(gift("cobblestone", 64), { say: "On it.", route: "act", request: "collect 16 cobblestone" }, { say: "There." });
  await agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
  await clockUntil(clock, () => giftTrades(runtime).length === 1);
  await agent.handle(say("Steve", "Ayla, collect 16 cobblestone"));
  await clockUntil(clock, () => runtime.snapshot.inventory.some((stack) => stack.name === "cobblestone"));
  await clock.advance(10_000);
  assert.deepEqual(giftTrades(runtime).map((trade) => [trade.state, trade.received]), [["agreed", []]], logs.join("\n"));
}));
