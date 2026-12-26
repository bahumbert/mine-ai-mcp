// Tests of accepts talked over, lines overtaken by a hand-over, hand-offs already given or broken meanwhile, and a payment-first wait.
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Agent } from "../agent.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { TradeBoard } from "../relations/board.ts";
import type { Handoff } from "../relations/handoff.ts";
import { withTrade } from "../relations/record.ts";
import { agreeTrade } from "../relations/trade.ts";
import type { Trade } from "../relations/types.ts";
import { until, type FakeRuntime } from "../testing.ts";
import { agentFor, answersTo, clockUntil, heardOnce, onClock, others, say, type Scope, talkOptions, toAyla } from "./agent-fixtures.test.ts";
import { ACCEPT, ACCEPT_THEO, PREFS, THEO_OFFER, moodyAgent, takenObjectives, tradingRuntime } from "./trade-fixtures.test.ts";

const COMING = "I am coming with your bread.";
const LATE_LINE = { ...toAyla, asks: "", language: "English", say: COMING, request: "" };
const DROPPED_LOG = "  overtaken: a hand-over with Theo moved while the model thought; the line is dropped";

/** What happens in the game while the model writes. */
type Meanwhile = (runtime: FakeRuntime, relations: AgentRelations) => Promise<void>;

/** Theo drops his 5 iron_ingot at her feet: her poll credits it, she gives her bread and the trade ends done. */
const theoPays: Meanwhile = async (runtime, relations) => {
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "iron_ingot", count: 5 }] };
  await until(() => relations.book.trades()[0]?.state === "done");
};

/** Sets fields of the agreed trade, as a tick of the trade controller would. */
const tradeChanges = (change: Partial<Trade>): Meanwhile => async (_runtime, relations) => {
  await relations.book.update("Theo", (r) => ({ ...r, trades: r.trades.map((trade) => ({ ...trade, ...change })) }));
};

/**
 * Ayla with Theo's trade agreed (he pays first). His next line is held back in the model while `meanwhile` happens, then it
 * answers `reply`; `theoIsBot` false makes him a player, `refuses` (given: with a board he hears answers on) whether she turns down what he asks.
 */
async function answeredLate(clock: FakeClock, scope: Scope, o: { readonly reply: Record<string, unknown>; readonly meanwhile?: Meanwhile; readonly theoIsBot?: boolean; readonly refuses?: boolean }) {
  const runtime = tradingRuntime();
  const board = new TradeBoard();
  const answers = answersTo(board, "Theo");
  board.post(THEO_OFFER);
  const built = moodyAgent(scope, runtime, o.refuses === true ? -8 : 0, o.refuses === true ? 0.9 : 0, {}, talkOptions({ ...(o.refuses !== undefined && { tradeBoard: board }), otherAgents: o.theoIsBot === false ? others() : others("Theo") }));
  built.chat.reply(ACCEPT_THEO);
  await clock.settle(built.agent.handle(say("Theo", "Ayla, take the deal")), 60_000);
  const relations = (built.agent as unknown as { relations: AgentRelations }).relations;
  await clockUntil(clock, () => relations.book.trades()[0]?.state === "agreed");
  const release = built.chat.hold();
  built.chat.reply(o.reply);
  const handling = built.agent.handle(say("Theo", "Ayla, where are you?"));
  await clockUntil(clock, () => built.chat.requests.length === 2);
  if (o.meanwhile !== undefined) await clock.settle(o.meanwhile(runtime, relations), 60_000);
  release();
  await clock.settle(handling, 60_000);
  await clock.advance(5_000); // the reply is only queued when handle returns: give it the time to be sent
  const rows = built.events.flatMap((event) => (event.kind === "chat" && event.text === "Ayla, where are you?" ? [event] : []));
  return { ...built, runtime, relations, answers, row: rows[0] };
}

const saidComing = (runtime: FakeRuntime): boolean => runtime.said.some((line) => line.startsWith(COMING));

test("a plain line written before the hand-over ended is not said after it", onClock(async (clock, scope) => {
  const late = await answeredLate(clock, scope, { reply: LATE_LINE, meanwhile: theoPays });
  assert.equal(saidComing(late.runtime), false, late.runtime.said.join(" / "));
  assert.ok(late.logs.includes(DROPPED_LOG), late.logs.join("\n"));
  assert.deepEqual([late.row?.overtaken, late.row?.superseded], [true, false]);
  // The talk is still on and the next line of theirs is answered.
  const ended = () => late.events.filter((event) => event.kind === "conversation" && event.event === "ended");
  assert.equal(ended().length, 0);
  late.chat.reply(LATE_LINE);
  await clock.settle(late.agent.handle(say("Theo", "Ayla, thanks")), 60_000);
  await clockUntil(clock, () => saidComing(late.runtime));
  assert.equal(ended().length, 0);
}));

test("a line is said when the trade did not move while the model thought", onClock(async (clock, scope) => {
  const late = await answeredLate(clock, scope, { reply: LATE_LINE });
  assert.equal(saidComing(late.runtime), true, late.runtime.said.join(" / "));
  assert.equal(late.row?.overtaken, undefined);
}));

for (const [field, change] of [["receivedAt", { receivedAt: 5 }], ["gaveAt", { gaveAt: 5 }], ["endedAt", { state: "broken", endedAt: 5 }]] as const) {
  test(`a trade whose ${field} changed while the model thought drops the plain line`, onClock(async (clock, scope) => {
    const late = await answeredLate(clock, scope, { reply: LATE_LINE, meanwhile: tradeChanges(change) });
    assert.equal(saidComing(late.runtime), false, late.runtime.said.join(" / "));
    assert.equal(late.row?.overtaken, true);
  }));
}

test("a player's line is answered although the hand-over moved meanwhile", onClock(async (clock, scope) => {
  const late = await answeredLate(clock, scope, { reply: LATE_LINE, meanwhile: theoPays, theoIsBot: false });
  assert.equal(saidComing(late.runtime), true, late.runtime.said.join(" / "));
  assert.equal(late.row?.overtaken, undefined);
}));

test("an overtaken goodbye is not said but still ends the talk", onClock(async (clock, scope) => {
  const late = await answeredLate(clock, scope, { reply: { ...LATE_LINE, close: true }, meanwhile: theoPays });
  assert.equal(saidComing(late.runtime), false, late.runtime.said.join(" / "));
  assert.deepEqual(late.events.flatMap((event) => (event.kind === "conversation" && event.event === "ended" ? [event.reason] : [])), ["goodbye"]);
}));

for (const [refuses, type, told] of [[true, "request", ["refused"]], [true, "remark", []], [false, "request", []]] as const) {
  test(`a ${type} ${refuses ? "she turns down" : "she would take"}, its reply overtaken by the hand-over, tells its asker ${told[0] ?? "nothing"}`, onClock(async (clock, scope) => {
    const late = await answeredLate(clock, scope, { reply: { ...LATE_LINE, type }, meanwhile: tradeChanges({ state: "done", gaveAt: 5, endedAt: 5 }), refuses });
    assert.equal(late.row?.overtaken, true);
    assert.deepEqual(late.answers, told);
  }));
}

for (const [name, reply] of [
  ["an order", { ...LATE_LINE, route: "act", request: "chop some oak logs" }],
  ["a trade part", { ...LATE_LINE, trade: { action: "cancel", give: [], get: [], first: "me" } }],
] as const) {
  test(`an overtaken reply that carries ${name} is handled as before`, onClock(async (clock, scope) => {
    const late = await answeredLate(clock, scope, { reply, meanwhile: theoPays });
    assert.equal(saidComing(late.runtime), true, late.runtime.said.join(" / "));
    assert.equal(late.row?.overtaken, undefined);
  }));
}

/** Ayla talking with the bot Theo, whose offer of 5 iron_ingot for 5 bread is on the board: his next line is held back in the model while he talks again, so her reply to it is talked over. */
async function talkedOverByTheo(t: Parameters<typeof agentFor>[0], reply: Record<string, unknown>, meanwhile: (board: TradeBoard, agent: Agent) => void = () => undefined, speaker = "Theo", before: (relations: AgentRelations, runtime: FakeRuntime) => Promise<void> = async () => undefined) {
  const runtime = tradingRuntime();
  const board = new TradeBoard();
  const built = moodyAgent(t, runtime, 0, 0, {}, talkOptions({ tradeBoard: board, otherAgents: others(speaker) }));
  built.chat.reply({ ...toAyla, say: "Hi." });
  await built.agent.handle(say(speaker, "Ayla, got a minute?"));
  await before((built.agent as unknown as { relations: AgentRelations }).relations, runtime);
  board.post({ ...THEO_OFFER, proposer: speaker, id: `${speaker}-Ayla-1` });
  const release = built.chat.hold();
  built.chat.reply(reply);
  const line = say(speaker, "Ayla, take the deal", false);
  const handling = built.agent.handle(line, heardOnce(line));
  await until(() => built.chat.requests.length === 2);
  (built.agent as unknown as { inbox: { push(message: ReturnType<typeof say>): void } }).inbox.push(say(speaker, "and quickly", false));
  meanwhile(board, built.agent);
  release();
  await handling;
  const relations = (built.agent as unknown as { relations: AgentRelations }).relations;
  return { ...built, runtime, board, trades: relations.book.get(speaker)?.trades ?? [] };
}

test("a talked-over accept of a bot's offer is kept: the trade is agreed, the line is not spoken", async (t) => {
  const { runtime, logs, trades } = await talkedOverByTheo(t, ACCEPT_THEO);
  assert.deepEqual(trades.map((trade) => [trade.id, trade.state]), [["Theo-Ayla-1", "agreed"]]);
  assert.ok(logs.includes("  superseded: the line is dropped, its trade accept is kept"), logs.join("\n"));
  assert.deepEqual(runtime.said, ["Hi."]);
});

/** How often Theo's talked-over line, which refuses a request of hers beside `reply`, was counted as that refusal. */
async function refusalsCounted(t: Parameters<typeof agentFor>[0], reply: Record<string, unknown>, meanwhile: (agent: Agent) => void = () => undefined): Promise<number> {
  const { agent } = await talkedOverByTheo(t, { ...reply, my_request: { n: 1, answer: "refused" } }, (_board, built) => meanwhile(built), "Theo", async (relations, runtime) => {
    relations.asked(["Theo"], "4 coal", null, runtime.snapshot);
    await until(() => relations.book.get("Theo")?.requests.length === 1);
  });
  return (agent as unknown as { relations: AgentRelations }).relations.book.get("Theo")?.ledger.filter((row) => row.kind === "request_refused").length ?? 0;
}

test("a talked-over line that also refuses a request of hers counts it once: with its accept kept, and when it could not be put back to be read again", async (t) => {
  assert.equal(await refusalsCounted(t, ACCEPT_THEO), 1, "the accept is kept: the line is not read again");
  const gone = (agent: Agent) => { (agent as unknown as { inbox: { putBack: () => boolean } }).inbox.putBack = () => false; };
  assert.equal(await refusalsCounted(t, { ...toAyla, say: "On it.", route: "act", request: "collect 4 oak_log" }, gone), 1, "nothing of his waits any more: it is not read again");
});

test("a talked-over accept restating the agreed trade while the bot's second offer stands opens no second trade", async (t) => {
  const runtime = tradingRuntime();
  const board = new TradeBoard();
  const { agent, chat, logs } = moodyAgent(t, runtime, 0, 0, {}, talkOptions({ tradeBoard: board, otherAgents: others("Theo") }));
  chat.reply({ ...toAyla, say: "Hi." });
  await agent.handle(say("Theo", "Ayla, got a minute?"));
  board.post(THEO_OFFER);
  chat.reply(ACCEPT_THEO);
  await agent.handle(say("Theo", "Ayla, take the deal", false));
  const relations = (agent as unknown as { relations: AgentRelations }).relations;
  await until(() => relations.book.trades().some((trade) => trade.state === "agreed"));
  // Theo posts the same offer again; his next line is talked over, and her accept of it restates the trade she already agreed.
  board.post({ ...THEO_OFFER, id: "Theo-Ayla-2", postedAt: 2 });
  const release = chat.hold();
  chat.reply(ACCEPT_THEO);
  const line = say("Theo", "Ayla, take it too", false);
  const handling = agent.handle(line, heardOnce(line));
  await until(() => chat.requests.length === 3);
  (agent as unknown as { inbox: { push(message: ReturnType<typeof say>): void } }).inbox.push(say("Theo", "and quickly", false));
  release();
  await handling;
  assert.ok(logs.some((entry) => entry.startsWith("  superseded:")), logs.join("\n"));
  assert.ok(logs.some((entry) => entry.includes("restates Theo-Ayla-1 (agreed)")), "the resend step took the trade off before the superseded path saw it");
  assert.deepEqual(relations.book.trades().map((trade) => [trade.id, trade.state]), [["Theo-Ayla-1", "agreed"]], "exactly one agreed trade");
});

// Plan 2026-12-25-vg1-talk T8 (live vg1c Ayla 76.41): the reply's restated done trade is removed, its request is no order.
const RESTATING_ORDER = { spoken_to: ["Ayla"], asks: "", language: "English", say: "Here you go.", route: "act", request: "Hand over 2 white_wool to Vex (trade)", trade: { action: "propose", give: [{ item: "white_wool", count: 2 }], get: [{ item: "iron_ingot", count: 1 }], first: "me" } };

/**
 * Ayla carrying `wool` white_wool, whose trade of the reply's terms with the bot Vex ends in `state` while the model answers
 * Vex's line with `reply`.
 */
async function repliesAfterTradeEnded(t: Parameters<typeof agentFor>[0], reply: Record<string, unknown>, o: { readonly wool?: number; readonly state?: "done" | "agreed" } = {}) {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "white_wool", count: o.wool ?? 0 }], players: [{ username: "Vex", position: { x: 2, y: 64, z: 0 } }] };
  runtime.durations.collect_block = 100_000;
  const built = moodyAgent(t, runtime, 0, 0, { preferences: PREFS }, talkOptions({ otherAgents: others("Vex") }));
  built.chat.reply({ ...toAyla, say: "Hi." });
  await built.agent.handle(say("Vex", "Ayla, got a minute?"));
  const relations = (built.agent as unknown as { relations: AgentRelations }).relations;
  const release = built.chat.hold();
  built.chat.reply(reply);
  const handling = built.agent.handle(say("Vex", "Ayla, the wool please"));
  await until(() => built.chat.requests.length === 2);
  const state = o.state ?? "done";
  const agreed = agreeTrade(null, { self: "Ayla", partner: "Vex", give: [{ item: "white_wool", count: 2 }], get: [{ item: "iron_ingot", count: 1 }], first: "me", now: Date.now() });
  await relations.book.update("Vex", (r) => withTrade(r, { ...agreed, state, ...(state === "done" && { endedAt: Date.now() }) }));
  release();
  await handling;
  return { ...built, id: agreed.id };
}

const ORDER_TAKEN = `Vex: ${RESTATING_ORDER.request}`;
const { trade: _restated, ...ORDER_WITHOUT_TRADE } = RESTATING_ORDER;
const doneRefusal = (id: string): string => `not taken: the line repeats trade ${id} with Vex, which is done`;

/** `refused`: the log line's start when the order must not be taken, else null. */
const RESTATEMENTS: readonly { readonly name: string; readonly reply: Record<string, unknown>; readonly wool?: number; readonly state?: "agreed"; readonly refused: ((id: string) => string) | null }[] = [
  { name: "a done trade restated, its items gone (the checks refuse it): not taken", reply: RESTATING_ORDER, refused: doneRefusal },
  { name: "a done trade restated, its items still carried (the checks pass it): not taken", reply: RESTATING_ORDER, wool: 2, refused: doneRefusal },
  { name: "a done trade restated with other work asked: taken", reply: { ...RESTATING_ORDER, work: "farming" }, refused: null },
  { name: "an agreed trade restated: refused for the open trade", reply: RESTATING_ORDER, wool: 2, state: "agreed", refused: (id) => `not taken: Vex and I have trade ${id} open; its hand-off is how items move` },
  { name: "a new order with no trade part: taken", reply: ORDER_WITHOUT_TRADE, refused: null },
];

for (const row of RESTATEMENTS) {
  test(`the request of a line after a trade ended, ${row.name}`, async (t) => {
    const { logs, events, chat, id } = await repliesAfterTradeEnded(t, row.reply, row);
    if (row.refused === null) return void await until(() => takenObjectives(events).includes(ORDER_TAKEN));
    assert.ok(logs.includes(`${row.refused(id)} (${JSON.stringify(RESTATING_ORDER.request)})`), logs.join("\n"));
    assert.ok(!takenObjectives(events).includes(ORDER_TAKEN), takenObjectives(events).join("\n"));
    assert.equal(chat.requests.length, 2, "no second model call");
  });
}

test("a talked-over accept is refused when the offer was withdrawn or replaced meanwhile", async (t) => {
  const withdrawn = await talkedOverByTheo(t, ACCEPT_THEO, (board) => board.withdraw("Theo-Ayla-1"));
  assert.deepEqual(withdrawn.trades, []);
  const replaced = await talkedOverByTheo(t, ACCEPT_THEO, (board) => { board.withdraw("Theo-Ayla-1"); board.post({ ...THEO_OFFER, id: "Theo-Ayla-2", postedAt: 2 }); });
  assert.deepEqual(replaced.trades, []);
  assert.ok(!replaced.logs.some((line) => line.includes("is kept")), "the newer offer is read next, the old accept is not applied to it");
});

test("a talked-over decline of a bot's offer is kept; a propose is dropped", async (t) => {
  const declined = await talkedOverByTheo(t, { ...ACCEPT_THEO, trade: { ...ACCEPT.trade, action: "decline" } });
  assert.ok(declined.logs.includes("  superseded: the line is dropped, its trade decline is kept"), declined.logs.join("\n"));
  assert.equal(declined.board.offerFrom("Theo", "Ayla"), undefined, "the offer was declined");
  const proposed = await talkedOverByTheo(t, { ...ACCEPT_THEO, trade: { ...ACCEPT.trade, action: "propose" } });
  assert.deepEqual(proposed.trades, []);
});

test("a talked-over accept from a player is dropped as before", async (t) => {
  const runtime = tradingRuntime();
  const board = new TradeBoard();
  board.post(THEO_OFFER);
  const { agent, chat } = moodyAgent(t, runtime, 0, 0, {}, { tradeBoard: board });
  chat.reply(ACCEPT_THEO);
  const line = say("Theo", "Ayla, take the deal");
  (agent as unknown as { inbox: { push(message: ReturnType<typeof say>): void } }).inbox.push(say("Theo", "and quickly"));
  await agent.handle(line, heardOnce(line));
  assert.deepEqual((agent as unknown as { relations: AgentRelations }).relations.book.get("Theo")?.trades ?? [], []);
});

test("a player's accept talked over by another bot goes through: the trade is agreed and the line spoken (plan 2026-12-23-relation-score-range-a7 Task 29)", async (t) => {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [...runtime.snapshot.players, { username: "Vex", position: { x: 3, y: 64, z: 0 } }] };
  const { agent, chat, logs } = moodyAgent(t, runtime, 0, 0, {}, talkOptions({ otherAgents: others("Vex") }));
  chat.reply({ ...toAyla, say: "Hi." }, { ...toAyla, say: "Hello." });
  await agent.handle(say("Vex", "Ayla, got a minute?"));
  await agent.handle(say("Theo", "Ayla, hello"));
  const release = chat.hold();
  chat.reply({ ...ACCEPT, trade: { ...ACCEPT.trade, first: "them" } });
  const line = say("Theo", "Ayla, 5 iron_ingot for your 5 bread, you after me?");
  const handling = agent.handle(line, heardOnce(line));
  await until(() => chat.requests.length === 3);
  (agent as unknown as { inbox: { push(message: ReturnType<typeof say>): void } }).inbox.push(say("Vex", "nice weather", false));
  release();
  await handling;
  const relations = (agent as unknown as { relations: AgentRelations }).relations;
  await until(() => relations.book.trades().some((trade) => trade.state === "agreed"));
  assert.ok(runtime.said.includes("Deal."), runtime.said.join());
  assert.ok(!logs.some((entry) => entry.startsWith("  superseded")), logs.join("\n"));
});

test("a hand-off already given ends done without a give and the previous objective resumes", async (t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const events: BrainEvent[] = [];
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "build yourself a base" }, { journal: (event) => events.push(event) });
  planner.reply({ objective: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply({ ...ACCEPT, trade: { ...ACCEPT.trade, first: "them" } });
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread, you after me?"));
  const inside = agent as unknown as { relations: AgentRelations; takeHandoff(h: Handoff): void };
  await until(() => inside.relations.book.trades().some((trade) => trade.state === "agreed"));
  const id = inside.relations.book.trades()[0]!.id;
  // The give was made by another objective while the hand-off was waiting on the stack.
  await inside.relations.trades.gaveOutside("Theo", "bread", 5);
  inside.takeHandoff({ kind: "give", tradeId: id, partner: "Theo", items: [{ item: "bread", count: 5 }] });
  await until(() => action.requests.length === 2, 4_000);
  assert.match(action.requests[1]?.[1]?.content ?? "", /collect 16 oak_log/u, "the objective below takes its next step");
  assert.ok(!runtime.submitted.some((call) => call.tool === "drop_item"), "no give_item call");
  const finished = events.flatMap((event) => (event.kind === "objective" && event.event === "finished" && event.text.startsWith("hand over") ? [[event.outcome, event.detail]] : []));
  assert.deepEqual(finished, [["done", "already handed over"]]);
});

test("a queued give for a trade broken meanwhile ends failed, naming the trade over, without a give, and the previous objective resumes (review 2026-10-24, 4)", async (t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const events: BrainEvent[] = [];
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "build yourself a base" }, { journal: (event) => events.push(event) });
  planner.reply({ objective: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply({ ...ACCEPT, trade: { ...ACCEPT.trade, first: "them" } });
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread, you after me?"));
  const inside = agent as unknown as { relations: AgentRelations; takeHandoff(h: Handoff): void };
  await until(() => inside.relations.book.trades().some((trade) => trade.state === "agreed"));
  const id = inside.relations.book.trades()[0]!.id;
  // The deadline broke the trade while the give waited behind a long order.
  await inside.relations.book.update("Theo", (r) => ({ ...r, trades: r.trades.map((trade) => ({ ...trade, state: "broken" as const })) }));
  inside.takeHandoff({ kind: "give", tradeId: id, partner: "Theo", items: [{ item: "bread", count: 5 }] });
  await until(() => action.requests.length === 2, 4_000);
  assert.match(action.requests[1]?.[1]?.content ?? "", /collect 16 oak_log/u, "the objective below takes its next step");
  assert.ok(!runtime.submitted.some((call) => call.tool === "drop_item"), "no give_item call");
  const finished = events.flatMap((event) => (event.kind === "objective" && event.event === "finished" && event.text.startsWith("hand over") ? [[event.outcome, event.detail]] : []));
  assert.deepEqual(finished, [["failed", "the trade with Theo is over (broken): nothing given"]]);
});

test("a queued give for a trade that ended done meanwhile (given outside the hand-off) ends done 'already handed over', never 'nothing given'", async (t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const events: BrainEvent[] = [];
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "build yourself a base" }, { journal: (event) => events.push(event) });
  planner.reply({ objective: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply({ ...ACCEPT, trade: { ...ACCEPT.trade, first: "them" } });
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread, you after me?"));
  const inside = agent as unknown as { relations: AgentRelations; takeHandoff(h: Handoff): void };
  await until(() => inside.relations.book.trades().some((trade) => trade.state === "agreed"));
  const id = inside.relations.book.trades()[0]!.id;
  // They paid, then another objective's give_item paid my side: the trade is done before the queued give runs.
  await inside.relations.book.update("Theo", (r) => ({ ...r, trades: r.trades.map((trade) => ({ ...trade, state: "done" as const, gaveAt: 1 })) }));
  inside.takeHandoff({ kind: "give", tradeId: id, partner: "Theo", items: [{ item: "bread", count: 5 }] });
  await until(() => action.requests.length === 2, 4_000);
  assert.ok(!runtime.submitted.some((call) => call.tool === "drop_item"), "no give_item call");
  const finished = events.flatMap((event) => (event.kind === "objective" && event.event === "finished" && event.text.startsWith("hand over") ? [[event.outcome, event.detail]] : []));
  assert.deepEqual(finished, [["done", "already handed over"]]);
});

test("an agreed trade where they pay first sets the own objective aside for a wait; the payment ends it, the give follows and the objective resumes", async (t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const events: BrainEvent[] = [];
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "build yourself a base" }, { journal: (event) => events.push(event) });
  planner.reply({ objective: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply({ ...ACCEPT, trade: { ...ACCEPT.trade, first: "them" } });
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread, you after me?"));
  await until(() => takenObjectives(events).includes("own: wait for Theo to give their side (trade)"), 4_000);
  assert.ok(runtime.cancelled.length >= 1, "the own step was aborted for the wait");
  const finishedWait = () => events.some((event) => event.kind === "objective" && event.event === "finished" && event.text.startsWith("wait for Theo"));
  assert.equal(finishedWait(), false, "the wait runs while nothing arrives");
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "iron_ingot", count: 5 }] };
  await until(() => runtime.submitted.some((call) => call.tool === "drop_item"), 4_000);
  await until(finishedWait, 4_000);
  const waits = events.flatMap((event) => (event.kind === "objective" && event.event === "finished" && event.text.startsWith("wait for Theo") ? [[event.outcome, event.detail]] : []));
  assert.deepEqual(waits, [["done", "they gave"]]);
  await until(() => action.requests.length >= 2, 4_000);
  assert.match(action.requests.at(-1)?.[1]?.content ?? "", /collect 16 oak_log/u, "the own objective resumes after the wait");
});

test("a stop during the wait for their side drops it: the trade stays open and the wait is not on the stack", async (t) => {
  const runtime = tradingRuntime();
  const events: BrainEvent[] = [];
  const { agent, chat } = agentFor(t, runtime, {}, { journal: (event) => events.push(event) });
  chat.reply({ ...ACCEPT, trade: { ...ACCEPT.trade, first: "them" } });
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread, you after me?"));
  await until(() => takenObjectives(events).includes("own: wait for Theo to give their side (trade)"), 4_000);
  const inside = agent as unknown as { relations: AgentRelations; stack: { objective: { handoff?: Handoff } }[] };
  chat.reply({ spoken_to: ["Ayla"], asks: "", language: "English", say: "Okay.", route: "stop", request: "" });
  await agent.handle(say("Theo", "Ayla, stop that"));
  await until(() => inside.stack.every((work) => work.objective.handoff === undefined), 4_000);
  assert.equal(inside.relations.book.trades()[0]?.state, "agreed", "the trade stays open");
  assert.equal(inside.relations.trades.awaits(inside.relations.book.trades()[0]!.id), true);
});
