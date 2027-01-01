// Tests of an order to go and trade with someone else than its speaker (ticket #27): whose trade it is, what is proposed, what the speaker is told.
import assert from "node:assert/strict";
import test from "node:test";
import type { BrainEvent } from "../brain-log.ts";
import type { ConversationController } from "../conversation/controller.ts";
import type { ChatDecision, ChatInput } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { Persona } from "../persona.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { TradeBoard } from "../relations/board.ts";
import type { TradeAsks } from "../relations/trading.ts";
import { testPersona } from "../testing.ts";
import { agentFor, clockUntil, onClock, others, say, talkOptions } from "./agent-fixtures.test.ts";
import { takeMessage } from "./chat-routing.ts";
import { heldTrade, MIN, PREFS, savedRelations, takenObjectives, tradingRuntime } from "./trade-fixtures.test.ts";

const bread = [{ item: "bread", count: 8 }];
const iron = [{ item: "iron_ingot", count: 2 }];
const WORDS = { spoken_to: ["Ayla"], asks: "", language: "English" };
const swap = (partner: string) => ({ action: "propose", give: bread, get: iron, first: "me", with: partner });
const ORDER = { ...WORDS, say: "On it.", route: "act", request: "offer Theo 8 bread for 2 iron_ingot", starts_now: true, trade: swap("Theo") };
/** The gist of the talk the order came in, asked for when the errand ends that talk. */
const ASKED = { gist: "Steve sent me to Theo." };
const OPENING = { open: true, to: ["Theo"], topic: "a swap", length: "short", say: "Theo, 8 bread for 2 of your iron ingots?" };
const LINE = "Ayla, go and offer Theo 8 bread for 2 iron";
/** Whether the opening's words were said: a trade line to a bot ends with the speaker's place. */
const saidOpening = (runtime: { readonly said: readonly string[] }): boolean => runtime.said.some((line) => line.startsWith(OPENING.say));

/** Ayla (10 bread) with Steve beside her and Theo, another bot, `theoX` blocks away. */
function sentToTheo(t: Parameters<typeof agentFor>[0], theoX = 3, persona: Partial<Persona> = {}) {
  const runtime = tradingRuntime();
  runtime.durations.navigate = 5;
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 1, y: 64, z: 0 } }, { username: "Theo", position: { x: theoX, y: 64, z: 0 } }] };
  const events: BrainEvent[] = [];
  const logs: string[] = [];
  const board = new TradeBoard();
  board.join("Theo", { offerAccepted: async () => undefined, offerDeclined: async () => undefined, partnerEnded: async () => undefined, cannotReach: async () => undefined, waitsAt: async () => undefined, onItsWay: async () => undefined, receivedFor: () => [], askAnswered: async () => undefined, ownChest: async () => null, leftInChest: async () => undefined });
  const built = agentFor(t, runtime, persona, talkOptions({ journal: (event) => events.push(event), log: (line) => logs.push(line), otherAgents: others("Theo"), tradeBoard: board, random: () => 1 }));
  const ended = () => events.find((event) => event.kind === "objective" && event.event === "finished" && event.requester === "Steve");
  const talks = (built.agent as unknown as { talks: ConversationController }).talks;
  return { runtime, events, logs, board, ended, talks, ...built };
}

test("an order to offer Theo a swap makes no trade with its speaker: it is taken, and the terms are proposed to Theo", onClock(async (clock, t) => {
  const { agent, chat, action, events, board, runtime, logs } = sentToTheo(t);
  chat.reply(ORDER, ASKED, OPENING);
  await agent.handle(say("Steve", LINE));
  assert.deepEqual(takenObjectives(events), ["Steve: offer Theo 8 bread for 2 iron_ingot"]);
  await clockUntil(clock, () => heldTrade(agent) !== undefined);
  assert.ok(logs.includes("trading: talk with Theo to trade"), logs.join("\n"));
  const trade = heldTrade(agent)!;
  assert.deepEqual([trade.partner, trade.state, trade.give, trade.get], ["Theo", "proposed", bread, iron]);
  await clockUntil(clock, () => board.offerFrom("Ayla", "Theo")?.id === trade.id);
  assert.ok(saidOpening(runtime), runtime.said.join("\n"));
  assert.match(JSON.stringify(chat.requests[2]), /propose a swap to them, as you were asked to: you give 8 bread, you get 2 iron_ingot/u);
  assert.equal(action.requests.length, 0, "no work-tier call");
}));

test("an errand to a bot out of view that told its place walks to nobody first: the offer is made where she stands", onClock(async (clock, t) => {
  const { agent, chat, events, runtime, ended } = sentToTheo(t);
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 1, y: 64, z: 0 } }, { username: "Theo", position: null }] };
  takeMessage((agent as unknown as { chatHost: Parameters<typeof takeMessage>[0] }).chatHost, say("Theo", "Wood time. (I am at 150 64 0)", false));
  chat.reply(ORDER, ASKED, OPENING);
  await agent.handle(say("Steve", LINE));
  await clockUntil(clock, () => heldTrade(agent) !== undefined || ended() !== undefined);
  assert.deepEqual([heldTrade(agent)?.partner, heldTrade(agent)?.state], ["Theo", "proposed"], JSON.stringify(ended()));
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "navigate"), []);
  assert.deepEqual(takenObjectives(events), ["Steve: offer Theo 8 bread for 2 iron_ingot"]);
}));

test("an order read as trading but with no terms goes back once for them, then is the errand", onClock(async (clock, t) => {
  const { agent, chat, events } = sentToTheo(t, 3, { preferences: PREFS });
  const { trade: _none, ...bare } = ORDER;
  chat.reply({ ...bare, work: "trading" }, { ...ORDER, work: "trading" }, ASKED, OPENING);
  await agent.handle(say("Steve", LINE));
  assert.match(JSON.stringify(chat.requests[1]), /you take on a swap .* but give no .*trade/u);
  assert.deepEqual(takenObjectives(events), ["Steve: offer Theo 8 bread for 2 iron_ingot"]);
  await clockUntil(clock, () => heldTrade(agent)?.partner === "Theo");
}));

test("an order naming another player and two kinds of item goes back once for its terms, whatever its work is read as (live t28a)", onClock(async (clock, t) => {
  const { agent, chat, events } = sentToTheo(t, 3, { preferences: PREFS });
  const { trade: _none, ...bare } = ORDER;
  chat.reply({ ...bare, work: "none" }, { ...ORDER, work: "trading" }, ASKED, OPENING);
  await agent.handle(say("Steve", LINE));
  assert.match(JSON.stringify(chat.requests[1]), /names Theo with bread and iron_ingot/u);
  assert.deepEqual(takenObjectives(events), ["Steve: offer Theo 8 bread for 2 iron_ingot"]);
  await clockUntil(clock, () => heldTrade(agent)?.partner === "Theo");
}));

test("a swap with a name nobody here has goes back once, and is never the speaker's trade", onClock(async (_clock, t) => {
  const { agent, chat, events, runtime } = sentToTheo(t);
  const misspelt = { ...ORDER, trade: swap("Thoe") };
  chat.reply(misspelt, misspelt);
  await agent.handle(say("Steve", LINE));
  assert.match(JSON.stringify(chat.requests[1]), /no player of that name is here/u);
  assert.deepEqual(takenObjectives(events), ["Steve: offer Theo 8 bread for 2 iron_ingot"], "a plain order, not a trade");
  assert.deepEqual(savedRelations(runtime).filter((r) => r.trades.length > 0), []);
}));

test("an ordered swap the character judges bad for itself goes back once, and its no leaves no order", onClock(async (_clock, t) => {
  const { agent, chat, events, runtime } = sentToTheo(t);
  chat.reply(ORDER, { hand_over: "all my food", receive: "two bars", verdict: "bad" }, { ...WORDS, say: "Eight breads for that? No.", route: "talk", request: "" });
  await agent.handle(say("Steve", LINE));
  assert.match(JSON.stringify(chat.requests[2]), /Steve's order to propose this swap to Theo/u);
  assert.deepEqual([takenObjectives(events), runtime.said], [[], ["Eight breads for that? No."]]);
}));

/** The judging of an ordered swap alone: the reply that takes it on, a verdict of "bad", then what is answered. */
async function judgedErrand(t: Parameters<typeof agentFor>[0], more: Partial<NonNullable<ChatInput["relations"]>>, open: Partial<ChatInput> = {}) {
  const { agent, chat, runtime } = sentToTheo(t);
  chat.reply({ hand_over: "all my food", receive: "two bars", verdict: "bad" }, { ...WORDS, say: "Eight breads for that? No.", route: "talk", request: "" }).giftReply({ gift: [{ item: "bread", count: 3 }] });
  const { relations } = agent as unknown as { relations: AgentRelations };
  const first: ChatDecision = { say: "On it.", route: "act", request: ORDER.request, errand: { partner: "Theo", give: bread, get: iron, first: "me" } };
  const input: ChatInput = { persona: testPersona(), message: say("Steve", LINE), history: [], snapshot: runtime.snapshot, activity: "idle", places: [], areas: [], relations: { block: "", tradeOn: true, ...more }, ...open };
  return { first, chat, decision: await relations.withErrandJudged(first, input, new AbortController().signal) };
}

test("an ordered swap answered again draws no gift question: what was spoken of is its payment", async (t) => {
  const { chat, decision } = await judgedErrand(t, {});
  assert.deepEqual([chat.requests.length, chat.giftAsks.length, decision.trade], [2, 0, undefined]);
});

test("an ordered swap of a speaker whose orders are turned down is not judged: the order is refused as it is", async (t) => {
  const { first, chat, decision } = await judgedErrand(t, { refuses: true });
  assert.deepEqual([chat.requests.length, decision], [0, first]);
});

test("an ordered swap she already took on is not judged again when the line repeats the order", async (t) => {
  const { first, chat, decision } = await judgedErrand(t, {}, { speakerOrders: { open: 1, max: 3, texts: [ORDER.request] } });
  assert.deepEqual([chat.requests.length, decision], [0, first]);
});

test("Theo's yes to the ordered terms, already on offer before the order, ends the order done", onClock(async (clock, t) => {
  const { agent, chat, board, ended, runtime } = sentToTheo(t);
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 8 }], recipient: { collected: true, collectedCount: 8, settled: true } });
  const { relations } = agent as unknown as { relations: AgentRelations };
  await relations.decided({ say: "", route: "talk", request: "", trade: { action: "propose", give: bread, get: iron, first: "me" } }, "Theo", runtime.snapshot);
  await clock.advance(5_000);
  chat.reply(ORDER, ASKED, OPENING, { gist: "Agreed." });
  await agent.handle(say("Steve", LINE));
  await clockUntil(clock, () => saidOpening(runtime));
  board.accept(heldTrade(agent)!.id, "Theo");
  await clockUntil(clock, () => ended() !== undefined);
  const event = ended();
  assert.equal(event?.kind === "objective" && event.outcome, "done");
  assert.equal(runtime.submitted.filter((call) => call.tool === "drop_item").length, 1);
}));

test("two gifts for Theo, said again unchanged after the send-back, stay a plain order", onClock(async (_clock, t) => {
  const { agent, chat, action, events } = sentToTheo(t, 3, { preferences: PREFS });
  const { trade: _none, ...bare } = ORDER;
  const gifts = { ...bare, work: "none", request: "give Theo 2 bread and 1 apple" };
  chat.reply(gifts, gifts);
  action.reply({ done: "gave them" });
  await agent.handle(say("Steve", "Ayla, give Theo 2 bread and 1 apple"));
  assert.match(JSON.stringify(chat.requests[1]), /send the same reply again/u);
  assert.deepEqual(takenObjectives(events), ["Steve: give Theo 2 bread and 1 apple"]);
}));

test("Theo's yes ends the order done, with the terms", onClock(async (clock, t) => {
  const { agent, chat, board, ended, talks, runtime } = sentToTheo(t);
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 8 }], recipient: { collected: true, collectedCount: 8, settled: true } });
  chat.reply(ORDER, ASKED, OPENING, { gist: "Agreed." });
  await agent.handle(say("Steve", LINE));
  await clockUntil(clock, () => board.offerFrom("Ayla", "Theo") !== undefined && talks.current !== null);
  board.accept(heldTrade(agent)!.id, "Theo");
  // The hand-over goes on top of the order: it does not wait for the talk to end.
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
  await clockUntil(clock, () => ended() !== undefined);
  const event = ended();
  assert.equal(event?.kind === "objective" && event.outcome, "done");
  assert.match(String(event?.kind === "objective" && event.detail), /^agreed with Theo: 8 bread for 2 iron_ingot/u);
}));

for (const when of ["during her walk to him", "while the talk goes on"] as const) {
  test(`an ordered trade Theo agrees and then cancels ${when} ends the order with his reason, and is offered once`, onClock(async (clock, t) => {
    const { agent, chat, board, ended, talks, runtime } = sentToTheo(t, 5);
    chat.reply(ORDER, ASKED, OPENING, { gist: "Agreed." }, OPENING, OPENING);
    await agent.handle(say("Steve", LINE));
    await clockUntil(clock, () => board.offerFrom("Ayla", "Theo") !== undefined && talks.current !== null);
    const { id } = heldTrade(agent)!;
    runtime.durations.navigate = 100_000;
    board.accept(id, "Theo");
    if (when === "during her walk to him") await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "navigate"), 60_000);
    board.tradeEnded(id, "Theo", "Ayla", "cancelled");
    await clockUntil(clock, () => ended() !== undefined, 5 * MIN);
    await clock.advance(60_000);
    const event = ended();
    assert.deepEqual([event?.kind === "objective" && event.outcome, event?.kind === "objective" && event.detail], ["failed", "agreed with Theo: 8 bread for 2 iron_ingot. Theo cancelled. The trade is over (cancelled): nothing more to do for it."]);
    assert.equal(runtime.said.filter((line) => line.startsWith(OPENING.say)).length, 1);
    assert.equal(runtime.submitted.filter((call) => call.tool === "drop_item").length, 0);
  }));
}

test("Theo's yes to an ordered swap she can no longer pay ends the order with that reason, not with his silence", onClock(async (clock, t) => {
  const { agent, chat, board, ended, talks, runtime } = sentToTheo(t);
  chat.reply(ORDER, ASKED, OPENING, { gist: "He agreed." }, { gist: "He agreed." });
  await agent.handle(say("Steve", LINE));
  await clockUntil(clock, () => board.offerFrom("Ayla", "Theo") !== undefined && talks.current !== null);
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  await clock.advance(2_000);
  board.accept(heldTrade(agent)!.id, "Theo");
  await clock.advance(1_000);
  talks.end("silence");
  await clockUntil(clock, () => ended() !== undefined, 5 * MIN);
  const event = ended();
  assert.deepEqual([event?.kind === "objective" && event.outcome, event?.kind === "objective" && event.detail], ["failed", "agreed with Theo: 8 bread for 2 iron_ingot. you carry 0 bread, not 8. The trade is over (cancelled): nothing more to do for it."]);
}));

test("Theo out of the opening distance is walked to first", onClock(async (clock, t) => {
  const { agent, chat, runtime } = sentToTheo(t, 40);
  const navigate = runtime.submit.bind(runtime);
  runtime.submit = async (...args: Parameters<typeof navigate>) => {
    const run = await navigate(...args);
    if (args[0] === "navigate") runtime.snapshot = { ...runtime.snapshot, position: { x: 38, y: 64, z: 0 } };
    return run;
  };
  chat.reply(ORDER, ASKED, OPENING);
  await agent.handle(say("Steve", LINE));
  await clockUntil(clock, () => heldTrade(agent)?.partner === "Theo");
  assert.ok(runtime.submitted.some((call) => call.tool === "navigate"));
}));

test("a swap she cannot pay ends the order failed with the reason, and Theo is asked nothing", onClock(async (clock, t) => {
  const { agent, chat, ended, runtime } = sentToTheo(t);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 3 }] };
  chat.reply(ORDER);
  await agent.handle(say("Steve", LINE));
  await clockUntil(clock, () => ended() !== undefined);
  const event = ended();
  assert.equal(event?.kind === "objective" && event.outcome, "failed");
  assert.match(String(event?.kind === "objective" && event.detail), /bread/u);
  assert.equal(heldTrade(agent), undefined);
}));

test("a yes that comes after the talk ended still ends the order done", onClock(async (clock, t) => {
  const { agent, chat, board, ended, talks, runtime } = sentToTheo(t);
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 8 }], recipient: { collected: true, collectedCount: 8, settled: true } });
  chat.reply(ORDER, ASKED, OPENING, { gist: "He will think." });
  await agent.handle(say("Steve", LINE));
  await clockUntil(clock, () => board.offerFrom("Ayla", "Theo") !== undefined && talks.current !== null);
  talks.end("goodbye");
  await clock.advance(30_000);
  assert.equal(ended(), undefined, "the offer is still open: not failed yet");
  board.accept(heldTrade(agent)!.id, "Theo");
  await clockUntil(clock, () => ended() !== undefined);
  const event = ended();
  assert.equal(event?.kind === "objective" && event.outcome, "done");
}));

test("Theo leaving the talk without a yes ends the order failed, a minute later", onClock(async (clock, t) => {
  const { agent, chat, ended, talks } = sentToTheo(t);
  chat.reply(ORDER, ASKED, OPENING, { gist: "He said nothing." }, { gist: "He said nothing." });
  await agent.handle(say("Steve", LINE));
  await clockUntil(clock, () => heldTrade(agent) !== undefined && talks.current !== null);
  talks.end("silence");
  await clock.advance(60_000);
  await clockUntil(clock, () => ended() !== undefined);
  const event = ended();
  assert.equal(event?.kind === "objective" && event.outcome, "failed");
  assert.match(String(event?.kind === "objective" && event.detail), /Theo did not answer/u);
}));

const HELD = "Theo has not answered yet";

test("an ordered swap a village vote leaves unanswered ends the order failed with that fact, never done, and nothing is noted against Theo", onClock(async (clock, t) => {
  const { agent, chat, ended, talks } = sentToTheo(t);
  talks.silentByVote = (partner) => (partner === "Theo" ? HELD : null);
  chat.reply(ORDER, ASKED, OPENING, { gist: "He said nothing." });
  await agent.handle(say("Steve", LINE));
  await clockUntil(clock, () => ended() !== undefined, 10 * MIN);
  const event = ended();
  assert.deepEqual(event?.kind === "objective" && [event.outcome, event.detail], ["failed", HELD]);
  const { asks } = agent as unknown as { asks: TradeAsks };
  // A miss kept by this order would make this one a refusal.
  asks.refused.missed("Theo", ["iron_ingot"], monotonicNow());
  assert.equal(asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false);
}));

/** Theo's own offer, on the board before the order: 1 iron_ingot for 2 bread. */
const OLDER = { id: "Theo-Ayla-1", proposer: "Theo", partner: "Ayla", give: [{ item: "iron_ingot", count: 1 }], get: [{ item: "bread", count: 2 }], first: "me" as const, postedAt: 0 };

test("the ordered terms answer an older offer of Theo's as a counter-offer (live t27z: they were dropped)", onClock(async (clock, t) => {
  const { agent, chat, board } = sentToTheo(t);
  board.post(OLDER);
  chat.reply(ORDER, ASKED, OPENING);
  await agent.handle(say("Steve", LINE));
  await clockUntil(clock, () => board.offerFrom("Ayla", "Theo") !== undefined);
  assert.deepEqual([board.offerFrom("Ayla", "Theo")?.give, board.offerFrom("Ayla", "Theo")?.get], [bread, iron]);
  assert.equal(board.offerFrom("Theo", "Ayla"), undefined, "his offer is answered");
}));

test("another trade agreed with Theo before the terms were proposed does not end the order: it goes on and proposes them", onClock(async (clock, t) => {
  const { agent, chat, board, ended, runtime } = sentToTheo(t);
  board.post({ ...OLDER, first: "them" });
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 2 }], recipient: { collected: true, collectedCount: 2, settled: true } });
  chat.reply(ORDER, ASKED, OPENING, OPENING);
  const { relations } = agent as unknown as { relations: AgentRelations };
  await agent.handle(say("Steve", LINE));
  await relations.decided({ say: "", route: "talk", request: "", trade: { action: "accept", give: OLDER.get, get: OLDER.give, first: "me" } }, "Theo", runtime.snapshot);
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 8 }, { name: "iron_ingot", count: 1 }] };
  await clockUntil(clock, () => ended() !== undefined || board.offerFrom("Ayla", "Theo") !== undefined);
  assert.equal(ended(), undefined, "the older swap is not the one ordered");
  assert.deepEqual(board.offerFrom("Ayla", "Theo")?.give, bread);
}));

test("a stop during the errand ends it: the next order runs", onClock(async (clock, t) => {
  const { agent, chat, action, talks } = sentToTheo(t);
  chat.reply(ORDER, ASKED, OPENING, { ...WORDS, say: "Stopping.", route: "stop", request: "" }, { gist: "Stopped." }, { ...WORDS, say: "Sure.", route: "act", request: "collect 5 dirt", starts_now: true });
  await agent.handle(say("Steve", LINE));
  await clockUntil(clock, () => talks.current !== null);
  await agent.handle(say("Steve", "Ayla, stop"));
  await clockUntil(clock, () => talks.current === null);
  await clock.advance(100);
  action.reply({ done: "got the dirt" });
  await agent.handle(say("Steve", "Ayla, collect 5 dirt"));
  await clockUntil(clock, () => action.requests.length >= 1);
  assert.match(JSON.stringify(action.requests[0]), /collect 5 dirt/u);
}));

test("a swap with the speaker stays a trade with the speaker, named or not", async (t) => {
  const { agent, chat, runtime } = sentToTheo(t);
  chat.reply({ ...WORDS, say: "8 bread for 2 iron?", route: "talk", request: "", trade: swap("steve") });
  await agent.handle(say("Steve", "Ayla, what would you give me for 2 iron?"));
  assert.deepEqual(savedRelations(runtime).filter((r) => r.trades.length > 0).map((r) => r.partner), ["Steve"]);
});
