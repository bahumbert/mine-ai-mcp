// Tests of the trade hand-off and of chat lines that carry a trade: work resumes after a hand-off, gifts, refused trades, relations off, a trade line takes no order.
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { BrainEvent } from "../brain-log.ts";
import { memoryNote } from "../memory.ts";
import { newWork, type Work } from "./work.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { TradeBoard } from "../relations/board.ts";
import { newRelation, withTrade } from "../relations/record.ts";
import { agreeTrade } from "../relations/trade.ts";
import { tradingOrderUnderWait } from "../relations/handoff.ts";
import { orderVerdict } from "../relations/order-refusal.ts";
import type { ChatDecision } from "../mind.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { agentFor, answersTo, bodyCalls, clockUntil, onClock, others, say, steveAt, talkOptions } from "./agent-fixtures.test.ts";
import { ACCEPT, ACCEPT_THEO, acquaintanceNotes, failedIronObjective, MIN, moodyAgent, PREFS, savedRelations, shutInSmallHome, smallHomeNote, takenObjectives, THEO_OFFER, tradingRuntime } from "./trade-fixtures.test.ts";

const OPENING = { open: true, to: ["Theo"], topic: "iron", length: "short", say: "Theo, I need iron: what do you want for it?" };
/** The calls that move the body or dig with it, in order. */
const moves = (runtime: FakeRuntime) => bodyCalls(runtime).filter((tool) => tool === "raw_action" || tool === "navigate");

test("work resumes after a trade hand-off", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const events: BrainEvent[] = [];
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "build yourself a base" }, { journal: (event) => events.push(event) });
  planner.reply({ objective: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply(ACCEPT);
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
  await clockUntil(clock, () => events.some((event) => event.kind === "trade" && event.event === "gave"));
  const trade = savedRelations(runtime)[0]?.trades[0];
  assert.deepEqual([trade?.state, trade?.first], ["i_gave", "me"]);
  // I paid first: the agent waits for their side, which ends when Theo pays; then the earlier objective resumes.
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "iron_ingot", count: 5 }] };
  await clockUntil(clock, () => action.requests.length === 2);
  assert.match(action.requests[1]?.[1]?.content ?? "", /collect 16 oak_log/u, "the earlier objective's next step is asked for");
  assert.equal(runtime.cancelled.length, 1, "its running step was set aside for the give");
  assert.deepEqual(events.filter((event) => event.kind === "trade").map((event) => event.event).slice(0, 2), ["agreed", "gave"]);
  await clockUntil(clock, () => agent.activity === "idle");
}));

test("shelter keeps the trade due: a stop during the give drops the hand-off, the trade stays open and is given later, then broken at its deadline", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.durations.drop_item = 100_000;
  const { agent, chat } = agentFor(t, runtime);
  chat.reply(ACCEPT, { say: "Okay.", route: "stop", request: "" });
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
  await agent.handle(say("Steve", "Ayla, stop"));
  await clockUntil(clock, () => runtime.cancelled.length === 1);
  await clock.advance(100);
  assert.equal(agent.activity, "idle");
  assert.deepEqual([savedRelations(runtime)[0]?.trades[0]?.state, savedRelations(runtime)[0]?.trades[0]?.gaveAt], ["agreed", null], "the trade is still due");
  delete runtime.durations.drop_item;
  await clock.advance(31_000);
  await clock.advance(300);
  assert.equal(savedRelations(runtime)[0]?.trades[0]?.state, "i_gave", "taken again later and given");
  clock.stepWallClock(11 * MIN);
  await clock.advance(300);
  const broken = savedRelations(runtime)[0]?.trades[0];
  assert.deepEqual([broken?.state, broken?.brokenBy], ["broken", "them"]);
}));

test("shut in my small home, the give and the walk of the wait after it each dig the doorway open first", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.notes.push(smallHomeNote());
  const fillDoorway = shutInSmallHome(runtime);
  const { agent, chat } = agentFor(t, runtime);
  chat.reply(ACCEPT);
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
  assert.deepEqual(moves(runtime).slice(0, 2), ["raw_action", "raw_action"], "both doorway cells before the walk to Theo");
  await clockUntil(clock, () => savedRelations(runtime)[0]?.trades[0]?.state === "i_gave");
  const sent = moves(runtime).length;
  fillDoorway();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 40, y: 64, z: 0 } }] };
  await clockUntil(clock, () => moves(runtime).slice(sent).includes("navigate"));
  assert.deepEqual(moves(runtime).slice(sent, sent + 3), ["raw_action", "raw_action", "navigate"]);
}));

/**
 * Shut in my small home of dirt, each doorway cell I dig giving its dirt back into the bag; the answer fills the doorway again.
 * A stopgap: it waits for a contract check of when a raw dig's drop reaches the bag.
 */
function shutInKeepingDirt(runtime: FakeRuntime): () => void {
  const fill = shutInSmallHome(runtime);
  const clear = runtime.succeedEffects.raw_action!;
  runtime.succeedEffects.raw_action = (input) => { clear(input); if (input.operation === "dig") runtime.addItem("dirt", 1); };
  return fill;
}

/** Theo owes 5 dirt, which my doorway is made of; `first` says who pays first. */
const owesDirt = (first: "me" | "them") => ({ ...ACCEPT, trade: { ...ACCEPT.trade, get: [{ item: "dirt", count: 5 }], first } });
const received = (runtime: FakeRuntime) => savedRelations(runtime)[0]?.trades[0]?.received ?? [];

test("shut in my small home, the dirt the wait's walk to Theo digs out of my doorway is not counted as their payment", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.notes.push(smallHomeNote());
  const fillDoorway = shutInKeepingDirt(runtime);
  // Theo within hand-off distance of where I am shut in, so that what I pick up may be theirs.
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 1, y: 64, z: 5 } }] };
  const { agent, chat } = agentFor(t, runtime);
  chat.reply(owesDirt("me"));
  await agent.handle(say("Theo", "Ayla, 5 dirt for your 5 bread?"));
  await clockUntil(clock, () => savedRelations(runtime)[0]?.trades[0]?.state === "i_gave");
  await clock.advance(1_000);
  const sent = moves(runtime).length;
  fillDoorway();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 40, y: 64, z: 0 } }] };
  await clockUntil(clock, () => moves(runtime).slice(sent).includes("navigate"));
  await clock.advance(3_000);
  assert.deepEqual(moves(runtime).slice(sent, sent + 2), ["raw_action", "raw_action"]);
  assert.deepEqual(received(runtime), []);
}));

test("shut in my small home, the dirt a step digs out of my doorway is not counted as Theo's payment", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.notes.push(smallHomeNote());
  shutInKeepingDirt(runtime);
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 1, y: 64, z: 5 } }] };
  const { agent, chat, action } = agentFor(t, runtime);
  chat.reply(owesDirt("them"));
  await agent.handle(say("Theo", "Ayla, 5 dirt for your 5 bread?"));
  await clockUntil(clock, () => savedRelations(runtime)[0]?.trades[0]?.state === "agreed");
  await clock.advance(1_000);
  chat.reply({ say: "Sure.", route: "act", request: "walk to 20 64 0" }, { say: "Done." });
  action.reply({ step: { skill: "go_to", x: 20, y: 64, z: 0 } }, { done: "there" });
  void agent.handle(say("Steve", "Ayla, walk to 20 64 0"));
  await clockUntil(clock, () => moves(runtime).includes("navigate"));
  await clock.advance(3_000);
  assert.deepEqual(moves(runtime).slice(0, 2), ["raw_action", "raw_action"]);
  assert.deepEqual(received(runtime), []);
}));

test("shut in my small home, the dirt an ask's walk digs out of my doorway is not counted as Bruno's payment", onClock(async (clock, t) => {
  let fillDoorway = () => {};
  const bruno = { username: "Bruno", position: { x: 1, y: 64, z: 5 } };
  const bot = await failedIronObjective(t, { localizedChat: { range: 48 }, journal: (event) => { if (event.kind === "objective" && event.event === "finished") fillDoorway(); } }, 24, [bruno]);
  // Bruno broke a trade and may still pay it late: what reaches my bag near them may be that.
  const agreed = agreeTrade(null, { self: "Ayla", partner: "Bruno", give: [{ item: "bread", count: 5 }], get: [{ item: "dirt", count: 8 }], first: "them", now: Date.now() });
  const broken = { ...agreed, state: "broken" as const, brokenBy: "them" as const, endedAt: Date.now() };
  bot.runtime.notes.push(smallHomeNote(), ...acquaintanceNotes("Theo"), memoryNote({ kind: "relation", relation: withTrade({ ...newRelation("Bruno", Date.now(), 0), talkedAt: Date.now() }, broken) }));
  fillDoorway = shutInKeepingDirt(bot.runtime);
  bot.planner.reply({ objective: "ask Theo for iron", for: "trading" });
  bot.chat.reply(OPENING);
  await clockUntil(clock, () => moves(bot.runtime).includes("navigate"), 60_000);
  await clock.advance(5_000);
  assert.deepEqual(savedRelations(bot.runtime).find((relation) => relation.partner === "Bruno")?.trades[0]?.received, []);
}));

test("shut in my small home, an ask digs the doorway open before it walks to the partner", onClock(async (clock, t) => {
  let fillDoorway = () => {};
  // With a chat that carries 48 blocks words to Theo are not heard from afar; he stands within earshot and farther than
  // the opening distance: the ask walks up to him.
  const bot = await failedIronObjective(t, { localizedChat: { range: 48 }, journal: (event) => { if (event.kind === "objective" && event.event === "finished") fillDoorway(); } }, 24);
  bot.runtime.notes.push(smallHomeNote(), ...acquaintanceNotes("Theo"));
  fillDoorway = shutInSmallHome(bot.runtime);
  bot.planner.reply({ objective: "ask Theo for iron", for: "trading" });
  bot.chat.reply(OPENING);
  await clockUntil(clock, () => moves(bot.runtime).includes("navigate"), 60_000);
  // The first objective's step dug the doorway once; it is filled again when that objective ends.
  assert.deepEqual(moves(bot.runtime), ["raw_action", "raw_action", "raw_action", "raw_action", "navigate"]);
}));

test("a player's give_item request outside a trade is unchanged, and keeps no relation", onClock(async (clock, t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3)] };
  const { agent, chat, action } = agentFor(t, runtime);
  chat.reply({ say: "Sure.", route: "act", request: "give Steve 2 dirt" }, { say: "Here you go!" });
  action.reply({ step: { skill: "give_item", player: "Steve", item: "dirt", count: 2 } }, { done: "Steve has 2 dirt" });
  await agent.handle(say("Steve", "could you give me 2 dirt"));
  await clockUntil(clock, () => runtime.said.length === 2);
  assert.deepEqual(bodyCalls(runtime), ["navigate", "drop_item"]);
  assert.deepEqual(savedRelations(runtime), []);
}));

test("a trade the checks refuse goes back to the chat tier once with the reason and is then not made", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  const { agent, chat } = agentFor(t, runtime);
  const unaffordable = { ...ACCEPT, say: "Deal, all my iron!", trade: { ...ACCEPT.trade, give: [{ item: "iron_ingot", count: 5 }], get: [{ item: "bread", count: 1 }] } };
  chat.reply(unaffordable, { ...ACCEPT, say: "Sorry, I have none.", trade: undefined });
  await agent.handle(say("Theo", "Ayla, bread for iron?"));
  await clockUntil(clock, () => runtime.said.length === 1);
  assert.equal(chat.requests.length, 2);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /Your relations:\nHow you feel about someone shows[^\n]*\nYou have not dealt with Theo before;/u);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /you carry 0 iron_ingot, not 5/u);
  assert.deepEqual(runtime.said, ["Sorry, I have none."]);
  assert.deepEqual(savedRelations(runtime), []);
}));

test("relations off: no relation block, no trade paragraph, no trade", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  const persona = testPersona();
  const { agent, chat } = agentFor(t, runtime, { settings: { ...persona.settings, relations: { ...persona.settings.relations, enabled: false } } });
  chat.reply(ACCEPT);
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await clockUntil(clock, () => runtime.said.length === 1);
  assert.doesNotMatch(chat.requests[0]?.[0]?.content ?? "", /"trade"/u);
  assert.doesNotMatch(chat.requests[0]?.[1]?.content ?? "", /Your relations/u);
  await clock.advance(100);
  assert.deepEqual(bodyCalls(runtime), []);
  assert.deepEqual(savedRelations(runtime), []);
}));

const TRADE_AND_ORDER = { ...ACCEPT, route: "act", request: "give Theo 5 bread" };

test("a trade line routed act takes no order", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  const events: BrainEvent[] = [];
  const { agent, chat } = agentFor(t, runtime, {}, { journal: (event) => events.push(event) });
  chat.reply(TRADE_AND_ORDER);
  await agent.handle(say("Theo", "Ayla, give me 5 bread, I pay 5 iron_ingot right after"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
  // I paid first: the agent now waits for their side, which ends when Theo pays.
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "iron_ingot", count: 5 }] };
  await clockUntil(clock, () => agent.activity === "idle");
  assert.deepEqual(takenObjectives(events), ["own: hand over 5 bread to Theo (trade)", "own: wait for Theo to give their side (trade)"], "the give, then the wait for Theo");
}));

// Plan 2026-11-07-gift-asked-for Task A (s3q 2026-11-07): a player asks for a gift and the model answers with a gift proposal.
const GIFT_ASKED = { say: "Of course!", route: "act" as const, request: "give me one bread", trade: { action: "propose" as const, give: [{ item: "bread", count: 1 }], get: [], first: "me" as const } };
const GIVE_ONE_BREAD = ["own: hand over 1 bread to Theo (trade)"];

test("A8: a player's ask for a gift, answered with a gift proposal routed act, is handed over (s3q case)", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  const events: BrainEvent[] = [];
  const logs: string[] = [];
  const { agent, chat } = agentFor(t, runtime, {}, { journal: (event) => events.push(event), log: (line) => logs.push(line) });
  chat.reply(GIFT_ASKED);
  await agent.handle(say("Theo", "Ayla, could you give me one bread?"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
  assert.deepEqual(takenObjectives(events), GIVE_ONE_BREAD);
  assert.ok(!logs.some((line) => line.startsWith("not taken:")), logs.join("\n"));
}));

test("A8b: the same gift answered with a later route (another player's order runs) is agreed: its give waits below the order", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const events: BrainEvent[] = [];
  const { agent, chat, action } = agentFor(t, runtime, {}, { journal: (event) => events.push(event) });
  // "later" is a route only while the character works for someone else (llm-mind.ts: canWait), so an order runs first.
  chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  await agent.handle(say("Steve", "Ayla, collect 16 oak_log"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply({ ...GIFT_ASKED, route: "later" });
  await agent.handle(say("Theo", "Ayla, could you give me one bread?"));
  await clockUntil(clock, () => events.some((event) => event.kind === "objective" && event.event === "queued" && event.text === "hand over 1 bread to Theo (trade)"));
  // A hand-off exists only for an agreed trade: the queued give is the proof that the gift was agreed on this line.
  assert.deepEqual(takenObjectives(events), ["Steve: collect 16 oak_log"]);
  assert.equal(runtime.cancelled.length, 0, "the order's step runs on");
}));

test("A8c: the same gift offered unasked (route talk) stays a proposal and gives nothing", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  const events: BrainEvent[] = [];
  const { agent, chat } = agentFor(t, runtime, {}, { journal: (event) => events.push(event) });
  chat.reply({ ...GIFT_ASKED, route: "talk", request: "" });
  await agent.handle(say("Theo", "Ayla, I am hungry"));
  await clockUntil(clock, () => events.some((event) => event.kind === "chat") && savedRelations(runtime)[0]?.trades[0]?.state === "proposed");
  assert.ok(!runtime.submitted.some((call) => call.tool === "drop_item"));
}));

test("A8d: a stop carrying a request with an asked gift keeps the gift's give, idle or busy (spec D4)", onClock(async (clock, t) => {
  for (const busy of [false, true]) {
    const runtime = tradingRuntime();
    // 100 waits (each wait is 1 ms of clock): 1 500 waits did not end within 30 s of clock under the fake clock, so the order is shortened, not lengthened.
    runtime.durations.collect_block = 100;
    const events: BrainEvent[] = [];
    const { agent, chat, action } = agentFor(t, runtime, {}, { journal: (event) => events.push(event) });
    if (busy) {
      chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" });
      action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
      await agent.handle(say("Steve", "Ayla, collect 16 oak_log"));
      await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "collect_block"));
    }
    chat.reply({ ...GIFT_ASKED, say: "Sure.", route: "stop" });
    await agent.handle(say("Theo", "Ayla, stop, and give me one bread"));
    // Busy: Steve's order is not Theo's to stop, so the give waits below it and runs when it ends (100 waits).
    await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
    if (!busy) assert.deepEqual(takenObjectives(events), GIVE_ONE_BREAD);
  }
}));

test("a later route with a trade takes no order", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const events: BrainEvent[] = [];
  const { agent, chat, action } = agentFor(t, runtime, {}, { journal: (event) => events.push(event) });
  // "later" is a route only while the character works for someone else.
  chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  await agent.handle(say("Steve", "Ayla, collect 16 oak_log"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply({ ...TRADE_AND_ORDER, route: "later" });
  await agent.handle(say("Theo", "Ayla, give me 5 bread, I pay 5 iron_ingot right after"));
  // Q1 (2026-10-24): the give waits below the player's order instead of interrupting it.
  await clockUntil(clock, () => events.some((event) => event.kind === "objective" && event.event === "queued" && event.text === "hand over 5 bread to Theo (trade)"));
  assert.deepEqual(takenObjectives(events), ["Steve: collect 16 oak_log"]);
  assert.equal(runtime.cancelled.length, 0, "the order's step runs on");
}));

test("a decline with act takes no order: the line carried a trade and none came of it", onClock(async (_clock, t) => {
  const runtime = tradingRuntime();
  const events: BrainEvent[] = [];
  const { agent, chat } = agentFor(t, runtime, {}, { journal: (event) => events.push(event) });
  chat.reply({ ...TRADE_AND_ORDER, trade: { action: "decline", give: [], get: [], first: "me" } });
  await agent.handle(say("Theo", "Ayla, never mind the trade, just give me 5 bread"));
  assert.deepEqual(takenObjectives(events), []);
  assert.ok(!runtime.submitted.some((call) => call.tool === "drop_item"));
}));

test("a stop with a trade still stops", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const events: BrainEvent[] = [];
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "build yourself a base" }, { journal: (event) => events.push(event) });
  planner.reply({ objective: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply({ ...ACCEPT, route: "stop", request: "" });
  await agent.handle(say("Theo", "Ayla, stop that, 5 iron_ingot for your 5 bread?"));
  await clockUntil(clock, () => runtime.cancelled.length >= 1);
  assert.ok(!takenObjectives(events).some((line) => line.startsWith("Theo:")), "a stop takes no order");
}));

// Stock that leaves costs the partner of a gift (spec 2026-12-23-relation-score-range section 9, plan a3 Task 14): the hand-off of a
// gift journals stock_given by its share of the stock, once; a trade with something back costs nothing.
const stockGivenRows = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "relation" && event.scoreKind === "stock_given" ? [event] : []));

/** The next drop of bread hands over `count` of it, all taken by the recipient. */
function breadTaken(runtime: FakeRuntime, count: number): void {
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: count }], recipient: { collected: true, collectedCount: count }, effect: () => runtime.addItem("bread", -count) });
}

/** Ayla's persona with an empty trusted list: testPersona trusts everybody, and a trusted partner is never charged. */
const NOBODY_TRUSTED = { settings: { ...testPersona().settings, safety: { trusted: [], untrustedWindowMinutes: 30 } } };

test("a gift of 16 of the 16 bread held journals stock_given -4 for Theo once", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 16 }] };
  breadTaken(runtime, 16);
  const events: BrainEvent[] = [];
  const { agent, chat } = agentFor(t, runtime, NOBODY_TRUSTED, { journal: (event) => events.push(event) });
  chat.reply({ ...GIFT_ASKED, request: "give me 16 bread", trade: { ...GIFT_ASKED.trade, give: [{ item: "bread", count: 16 }] } });
  await agent.handle(say("Theo", "Ayla, could you give me 16 bread?"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
  await clockUntil(clock, () => agent.activity === "idle");
  assert.deepEqual(stockGivenRows(events).map((event) => [event.partner, event.delta, event.why]), [["Theo", -4, "you gave 16 bread"]]);
}));

test("a gift taken out of the bot's own chest costs as one out of the bag: the chest is its stock too", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  runtime.containers = [{ x: 5, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "bread", count: 16 }], placedBy: "Ayla" }];
  runtime.succeedEffects.use_container = () => runtime.addItem("bread", 16);
  breadTaken(runtime, 16);
  const events: BrainEvent[] = [];
  const { agent, chat } = agentFor(t, runtime, NOBODY_TRUSTED, { journal: (event) => events.push(event) });
  chat.reply(GIFT_OF_16);
  await agent.handle(say("Theo", "Ayla, could you give me 16 bread?"));
  await clockUntil(clock, () => gaveEvents(events).length === 1);
  await clockUntil(clock, () => agent.activity === "idle");
  assert.deepEqual(stockGivenRows(events).map((event) => [event.partner, event.delta, event.why]), [["Theo", -4, "you gave 16 bread"]]);
}));

test("a hand-off of a trade with something back journals no stock_given", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  breadTaken(runtime, 5);
  const events: BrainEvent[] = [];
  const { agent, chat } = agentFor(t, runtime, NOBODY_TRUSTED, { journal: (event) => events.push(event) });
  chat.reply(ACCEPT);
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
  await clockUntil(clock, () => events.some((event) => event.kind === "trade" && event.event === "gave"));
  // I gave first: the agent waits for Theo's iron, which ends the trade (as in "work resumes after a trade hand-off").
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "iron_ingot", count: 5 }] };
  await clockUntil(clock, () => agent.activity === "idle");
  assert.deepEqual(stockGivenRows(events), []);
}));

/** Theo asks for a gift of 16 bread and Ayla agrees. */
const GIFT_OF_16 = { ...GIFT_ASKED, request: "give me 16 bread", trade: { ...GIFT_ASKED.trade, give: [{ item: "bread", count: 16 }] } };

const drops = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "drop_item").length;
const tossedCounts = (runtime: FakeRuntime) => runtime.submitted.flatMap((call) => (call.tool === "drop_item" ? (call.input.items as { count: number }[]).map((item) => item.count) : []));

/**
 * The next drop tosses `count` bread and `left` of them stay on the ground for the pick-back (with `simulateInventory`).
 * The runtime names a toss not all taken `collected: false`, and a part of a stack picked up sends the giver no packet (0).
 */
function breadLeft(runtime: FakeRuntime, count: number, left: number): void {
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: count }], recipient: { collected: false, collectedCount: 0 }, effect: () => { runtime.addItem("bread", -count); runtime.groundItems = [{ item: "bread", count: left }]; } });
}
const gaveEvents = (events: BrainEvent[]) => events.filter((event) => event.kind === "trade" && event.event === "gave");

test("a gift taken in part and taken up again journals its cost once, by the share of the first toss", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 16 }] };
  // Theo takes 10 of the 16; the 6 left on the ground are picked back, so the trade stays due.
  breadLeft(runtime, 16, 6);
  breadTaken(runtime, 6);
  const events: BrainEvent[] = [];
  const { agent, chat } = agentFor(t, runtime, NOBODY_TRUSTED, { journal: (event) => events.push(event) });
  chat.reply(GIFT_OF_16);
  await agent.handle(say("Theo", "Ayla, could you give me 16 bread?"));
  // The retake comes after RETAKE_AFTER_MS, with Theo near.
  await clockUntil(clock, () => drops(runtime) === 2, 45_000);
  await clockUntil(clock, () => gaveEvents(events).length === 1);
  assert.deepEqual(tossedCounts(runtime), [16, 6], "the retake gives only what is left");
  assert.deepEqual(stockGivenRows(events).map((event) => [event.partner, event.delta, event.why]), [["Theo", -3, "you gave 10 bread"]]);
}));

test("a gift covered half by the hand-off and half by an order's give_item journals its cost once", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 32 }] };
  // Theo takes 8 of the 16; before the retake his order asks for the other 8.
  breadLeft(runtime, 16, 8);
  breadTaken(runtime, 8);
  const events: BrainEvent[] = [];
  // Theo is at the top of the scale: his order may take up to half of the stock.
  const { relations } = testPersona().settings;
  const top = { ...NOBODY_TRUSTED.settings, relations: { ...relations, temperament: { ...relations.temperament, defaultOpinion: 100 } } };
  const { agent, chat, action } = agentFor(t, runtime, { settings: top, preferences: PREFS }, { journal: (event) => events.push(event) });
  // During a trade, only an order read as an activity other than trading is taken (preferences keep the reading).
  chat.reply(GIFT_OF_16, { say: "Sure.", route: "act", request: "give me 8 bread", work: "building" });
  action.reply({ step: { skill: "give_item", player: "Theo", item: "bread", count: 8 } }, { done: "Theo has them" });
  await agent.handle(say("Theo", "Ayla, could you give me 16 bread?"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "pick_up_items"));
  await agent.handle(say("Theo", "Ayla, give me 8 bread"));
  await clockUntil(clock, () => gaveEvents(events).length === 1);
  await clockUntil(clock, () => agent.activity === "idle");
  assert.equal(drops(runtime), 2, "the order's give, no retake");
  assert.deepEqual(stockGivenRows(events).map((event) => [event.partner, event.delta, event.why]), [["Theo", -2, "you gave 8 bread"]]);
}));

test("a gift whose bag read fails before the hand-off is still given, and costs nothing", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 16 }] };
  breadTaken(runtime, 16);
  const events: BrainEvent[] = [];
  const { agent, chat } = agentFor(t, runtime, NOBODY_TRUSTED, { journal: (event) => events.push(event) });
  // Only the read before the gift fails: it is the first the hand-off makes. The read just before it in the work loop is
  // unguarded, so a status that fails for all of them only delays the hand-off (the step is tried again).
  const relations = (agent as unknown as { relations: AgentRelations }).relations;
  const handoff = relations.runHandoff.bind(relations);
  let failed = 0;
  relations.runHandoff = (h, context) => {
    const status = runtime.status;
    runtime.status = async () => {
      runtime.status = status;
      failed += 1;
      throw new Error("status unavailable");
    };
    return handoff(h, context);
  };
  chat.reply(GIFT_OF_16);
  await agent.handle(say("Theo", "Ayla, could you give me 16 bread?"));
  await clockUntil(clock, () => gaveEvents(events).length === 1);
  await clockUntil(clock, () => agent.activity === "idle");
  assert.deepEqual([failed, drops(runtime), stockGivenRows(events)], [1, 1, []]);
}));

test("an own goal's give to a partner an agreed trade still owes runs up to what is owed and costs nothing; more is refused and costs nothing either", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 20 }] };
  // The hand-off's toss of the 5 is not taken (all picked back), so the trade stays owed while Ayla's own work runs.
  breadLeft(runtime, 5, 5);
  breadTaken(runtime, 5);
  const events: BrainEvent[] = [];
  const { agent, chat, action, planner } = agentFor(t, runtime, { ...NOBODY_TRUSTED, goal: "feed Theo" }, { journal: (event) => events.push(event) });
  // The goal tier answers only once the trade stands.
  const release = planner.hold();
  planner.reply({ objective: "give Theo 8 bread" });
  const giveBread = (count: number) => ({ step: { skill: "give_item", player: "Theo", item: "bread", count } });
  action.reply(giveBread(8), giveBread(5), { done: "Theo has his bread" });
  chat.reply(ACCEPT);
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "pick_up_items"));
  release();
  await clockUntil(clock, () => events.some((event) => event.kind === "step" && event.outcome === "done"));
  const gives = events.flatMap((event) => (event.kind === "step" ? [event] : []));
  assert.deepEqual(gives.map((event) => event.outcome), ["failed", "done"]);
  assert.match(gives[0]?.detail ?? "", /^\[GIVE_OUTSIDE_TRADE\] .*which owes 5 bread more/u, "8 is more than the trade owes");
  assert.deepEqual(stockGivenRows(events), [], "the 5 pay what is owed");
}));

// Plan 2026-12-26-l7-trade-talk T2 (K2a, K2b): a bot's order and its trade with me. Theo is a bot of this brain on the trade board.
const WOOD = (purpose: string) => ({ say: "On it.", route: "act", request: "collect 16 oak_log", work: purpose });

/** Ayla with Theo, a bot of this brain whose offer of 5 iron_ingot for 5 bread stands on the board. */
/** Theo, with his offer on the board: a bot (`asBot`, the default) or a player. */
function withBotTheo(t: Parameters<typeof agentFor>[0], asBot = true) {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const board = new TradeBoard();
  answersTo(board, "Theo");
  board.post(THEO_OFFER);
  const built = moodyAgent(t, runtime, 0, 0, { preferences: PREFS }, talkOptions({ tradeBoard: board, ...(asBot ? { otherAgents: others("Theo") } : {}) }));
  return { runtime, ...built };
}

/** Theo's order to collect logs runs (its purpose `purpose`), then Theo's accept of the trade with him, which he pays first. */
async function botOrderThenAgreedTrade(clock: FakeClock, built: ReturnType<typeof withBotTheo>, purpose: string) {
  built.action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "got the logs" });
  let ordered: Promise<unknown> = Promise.resolve();
  if (purpose === "trading") {
    // A trading order of Theo's with no errand is not reachable by a chat line while his offer stands (the line is refused as
    // "trade open", `orderVerdict`; a trading line with no "trade" goes back, `chat-reply-checks.ts`): it is put on the stack as taken.
    const seeded = built.agent as unknown as { stack: Work[]; wake: (() => void) | null };
    seeded.stack.push(newWork({ text: "collect 16 oak_log", requester: "Theo", purpose: "trading" }));
    seeded.wake?.();
  } else {
    built.chat.reply(WOOD(purpose));
    ordered = built.agent.handle(say("Theo", "Ayla, collect 16 oak_log"));
  }
  await clockUntil(clock, () => built.runtime.submitted.some((call) => call.tool === "collect_block"));
  await clock.settle(ordered, 60_000);
  built.chat.reply(ACCEPT_THEO);
  await clock.settle(built.agent.handle(say("Theo", "Ayla, take the deal")), 60_000);
}

const WAIT_FOR_THEO = "own: wait for Theo to give their side (trade)";
const payIn = (built: ReturnType<typeof withBotTheo>) => { built.runtime.snapshot = { ...built.runtime.snapshot, inventory: [...built.runtime.snapshot.inventory, { name: "iron_ingot", count: 5 }] }; };

test("K2a: the wait ends with Theo's side in, the trading order of that bot beneath it is done, and its own step is not asked again", onClock(async (clock, t) => {
  const built = withBotTheo(t);
  await botOrderThenAgreedTrade(clock, built, "trading");
  await clockUntil(clock, () => takenObjectives(built.events).includes(WAIT_FOR_THEO));
  assert.ok(built.runtime.cancelled.length >= 1, "the trading order's running step is set aside for the wait");
  payIn(built);
  await clockUntil(clock, () => built.runtime.submitted.some((call) => call.tool === "drop_item"));
  await clockUntil(clock, () => built.events.some((event) => event.kind === "objective" && event.event === "finished" && event.text === "collect 16 oak_log"));
  const ended = built.events.find((event) => event.kind === "objective" && event.event === "finished" && event.text === "collect 16 oak_log");
  assert.equal(ended?.kind === "objective" ? ended.detail : null, "Theo's side of the trade is in; my give is still to come", "they paid first: the trade is not yet done");
  assert.equal(built.action.requests.length, 1, "the order's own step is not asked again");
}));

test("K2a: the same wait with a woodcutting order beneath: the order runs again after the wait", onClock(async (clock, t) => {
  const built = withBotTheo(t);
  await botOrderThenAgreedTrade(clock, built, "woodcutting");
  await clockUntil(clock, () => takenObjectives(built.events).includes(WAIT_FOR_THEO));
  payIn(built);
  await clockUntil(clock, () => built.action.requests.length >= 2);
  assert.match(built.action.requests.at(-1)?.[1]?.content ?? "", /collect 16 oak_log/u, "the woodcutting order resumes");
}));

test("K2a: an order from that bot while the wait is on top is queued beneath the wait, not taken over it, and runs once the wait ends", onClock(async (clock, t) => {
  const built = withBotTheo(t);
  await botOrderThenAgreedTrade(clock, built, "woodcutting");
  await clockUntil(clock, () => takenObjectives(built.events).includes(WAIT_FOR_THEO));
  built.chat.reply({ say: "Coming.", route: "act", request: "collect 4 sand", work: "woodcutting" });
  await clock.settle(built.agent.handle(say("Theo", "Ayla, and 4 sand too")), 60_000);
  await clockUntil(clock, () => built.events.some((event) => event.kind === "objective" && event.event === "queued" && event.text === "collect 4 sand"));
  assert.deepEqual(takenObjectives(built.events).filter((line) => line.includes("sand")), [], "it is not taken over the wait");
  payIn(built);
  await clockUntil(clock, () => built.action.requests.some((request) => /collect 4 sand/u.test(request[1]?.content ?? "")));
}));

test("K2b: a bot's line restating an agreed trade with me is refused whatever its activity", onClock(async (clock, t) => {
  const built = withBotTheo(t);
  built.chat.reply(ACCEPT_THEO);
  await clock.settle(built.agent.handle(say("Theo", "Ayla, take the deal")), 60_000);
  await clockUntil(clock, () => (built.agent as unknown as { relations: AgentRelations }).relations.book.trades()[0]?.state === "agreed");
  built.chat.reply({ ...ACCEPT_THEO, route: "act", request: "collect 16 oak_log", work: "travelling" });
  await clock.settle(built.agent.handle(say("Theo", "Ayla, collect 16 oak_log, the deal stands")), 60_000);
  await clockUntil(clock, () => built.logs.some((line) => line.startsWith("not taken: the line repeats trade")));
  assert.ok(!takenObjectives(built.events).includes("Theo: collect 16 oak_log"), "the bot's restated trade takes no order");
}));

test("K2a: Theo cancels while I wait: the trading order beneath runs again", onClock(async (clock, t) => {
  const built = withBotTheo(t);
  await botOrderThenAgreedTrade(clock, built, "trading");
  await clockUntil(clock, () => takenObjectives(built.events).includes(WAIT_FOR_THEO));
  built.chat.reply({ ...ACCEPT_THEO, say: "Never mind.", trade: { ...ACCEPT_THEO.trade, action: "cancel" } });
  await clock.settle(built.agent.handle(say("Theo", "Ayla, forget the deal")), 60_000);
  await clockUntil(clock, () => built.action.requests.length >= 2);
  assert.match(built.action.requests.at(-1)?.[1]?.content ?? "", /collect 16 oak_log/u, "the trading order's step is asked again");
}));

test("K2a: a player's running order is not set aside for the wait for that player's side", onClock(async (clock, t) => {
  const built = withBotTheo(t, false);
  await botOrderThenAgreedTrade(clock, built, "woodcutting");
  await clockUntil(clock, () => built.events.some((event) => event.kind === "objective" && event.event === "queued" && event.text === WAIT_FOR_THEO.slice("own: ".length)));
  assert.equal(built.runtime.cancelled.length, 0, "the player's order keeps running: the wait for Theo waits beneath it, as today");
}));

test("K2a: tradingOrderUnderWait ends the order only when the trade is done or they paid first, and not for a failed wait, another requester, another purpose or an errand", () => {
  const awaitTheo = { kind: "await" as const, tradeId: "Theo-Ayla-1", partner: "Theo" };
  const theirOrder = (over: { requester?: string; purpose?: string; errand?: { partner: string } } = {}) => ({ objective: { requester: "Theo", purpose: "trading", errand: undefined, ...over } });
  const ends = (state: string, outcome = "done", order = theirOrder()) => tradingOrderUnderWait(awaitTheo, outcome, { book: { trades: () => [{ id: "Theo-Ayla-1", state }] } }, [order]) !== undefined;
  assert.deepEqual(["agreed", "i_gave", "they_gave", "done", "broken", "cancelled"].map((state) => ends(state)), [false, false, true, true, false, false]);
  assert.deepEqual([ends("done", "failed"), ends("done", "done", theirOrder({ requester: "Steve" })), ends("done", "done", theirOrder({ purpose: "woodcutting" })), ends("done", "done", theirOrder({ errand: { partner: "Vex" } }))], [false, false, false, false]);
});

// K2b, the order verdict's conditions no agent test reaches (a bot on the board; a restated trade that is done, errand, dropped or with someone else).
const restatedLine = (over: Record<string, unknown> = {}) => ({ request: "collect 16 oak_log", tradeRestated: { id: "Theo-Ayla-1", partner: "Theo", state: "agreed" }, ...over }) as unknown as ChatDecision;
const verdictRelations = (bot: boolean) => ({ tradeOpenWith: () => null, trades: { walksTo: () => bot }, obeys: () => null }) as unknown as AgentRelations;
for (const [name, bot, decision, purpose, kind] of [
  ["a bot's restated agreed trade, travelling", true, restatedLine(), "travelling", "refused"],
  ["a player's restated agreed trade, building", false, restatedLine(), "building", "taken"],
  ["a bot's restated trade that was dropped", true, restatedLine({ tradeDropped: true }), "building", "taken"],
  ["a bot's restated done trade", true, restatedLine({ tradeRestated: { id: "Theo-Ayla-1", partner: "Theo", state: "done" } }), "building", "taken"],
  ["a bot's restated trade with an errand", true, restatedLine({ errand: { partner: "Vex" } }), "building", "taken"],
  ["a bot restating a trade with someone else", true, restatedLine({ tradeRestated: { id: "Vex-Ayla-1", partner: "Vex", state: "agreed" } }), "building", "taken"],
] as const) {
  test(`K2b: ${name} is ${kind}`, () => {
    assert.equal(orderVerdict(verdictRelations(bot), decision, "Theo", purpose, "Theo-Ayla-1").kind, kind);
  });
}
