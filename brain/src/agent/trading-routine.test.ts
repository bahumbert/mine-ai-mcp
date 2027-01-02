// Tests of the trading routine: an objective that trades, refusals pausing trading, retaken hand-offs, two bots of one brain, the share of time spent trading.
import assert from "node:assert/strict";
import test from "node:test";
import { Agent } from "../agent.ts";
import type { BrainEvent } from "../brain-log.ts";
import { ConversationBudget, type ConversationController } from "../conversation/controller.ts";
import { memoryNote } from "../memory.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { TradeBoard } from "../relations/board.ts";
import { withoutPlaceSaid } from "../relations/places.ts";
import { newRelation, withSaid } from "../relations/record.ts";
import type { TradeAsks } from "../relations/trading.ts";
import { FakeRuntime } from "../testing.ts";
import { VillageBoard } from "../village/board.ts";
import { agentFor, clockUntil, noChanceTalkSettings, onClock, others, say, talkOptions } from "./agent-fixtures.test.ts";
import { ACCEPT, acquaintanceNotes, failedIronObjective, MIN, savedRelations, tradedFor, tradeFinished, tradingRuntime } from "./trade-fixtures.test.ts";

test("a failed own get_items objective draws trading and shows the trade-needs line to the next goal call", onClock(async (clock, t) => {
  const { runtime, planner } = await failedIronObjective(t);
  runtime.notes.push(...acquaintanceNotes("Theo"));
  planner.reply({ objective: "ask Theo for iron", for: "trading" });
  await clockUntil(clock, () => planner.requests.length >= 2);
  const prompt = JSON.stringify(planner.requests[1]);
  assert.match(prompt, /feel most like [^.]*trading items with someone/u);
  // The house's materials follow, for no place is known for them in this world.
  assert.match(prompt, /trade for 3 iron_ingot \(you could not get it\)[^:]*: ask Theo \(you have no strong feeling about Theo; 30 blocks away, talked 0 min ago; not known whether they have iron_ingot\); you could give 10 bread/u);
}));

test("without anyone to trade with, a failed objective draws no trading", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  const built = agentFor(t, runtime, { goal: "Forge an iron kit." }, { random: () => 0 });
  built.planner.reply({ objective: "get 3 iron_ingot" });
  built.action.reply({ step: { skill: "get_items", items: [{ item: "iron_ingot", count: 3 }] } }, { give_up: "no iron anywhere near" });
  built.planner.reply({ objective: "gather wood" });
  await clockUntil(clock, () => built.planner.requests.length >= 2);
  assert.doesNotMatch(JSON.stringify(built.planner.requests[1]), /trading items with someone|trade for/u);
}));

test("a trading objective runs the routine: no work-tier call, a trade step in the journal, done on an agreed trade", onClock(async (clock, t) => {
  const { runtime, events, agent, chat, action, planner } = await failedIronObjective(t);
  planner.reply({ objective: "trade Theo for 5 iron ingots", for: "trading" });
  chat.reply({ open: true, to: ["Theo"], topic: "iron", length: "short", say: "Theo, I need iron: what do you want for it?" }, ACCEPT, { gist: "Agreed bread for iron." }, { gist: "Agreed bread for iron." });
  await clockUntil(clock, () => agent.conversation?.kind === "social");
  assert.equal(action.requests.length, 2, "the trading objective asked the work tier nothing");
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  // The hand-off sets the routine aside; it resumes with the talk still on and follows until the talk ends.
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
  await clock.advance(100);
  // I paid first: the hand-off is followed by a wait for their side, which ends when Theo pays.
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }], inventory: [...runtime.snapshot.inventory, { name: "iron_ingot", count: 5 }] };
  (agent as unknown as { talks: ConversationController }).talks.end("out_of_range");
  await clockUntil(clock, () => events.some((event) => event.kind === "objective" && event.event === "finished" && event.text.startsWith("trade Theo") && event.outcome === "done"));
  const rows = events.filter((event) => event.kind === "step" && event.objective.startsWith("trade Theo"));
  const row = rows.at(-1);
  assert.equal(rows.length, 1, "F9: set aside for the hand-off, then ended done on resume: no second trade step");
  assert.deepEqual(row?.kind === "step" && row.input, { skill: "trade", partner: "Theo" });
  const finished = events.find((event) => event.kind === "objective" && event.event === "finished" && event.text.startsWith("trade Theo"));
  assert.match(String(finished?.kind === "objective" && finished.detail), /^agreed with Theo: 5 bread for 5 iron_ingot/u);
  assert.equal(action.requests.length, 2);
  assert.ok(runtime.submitted.some((call) => call.tool === "drop_item"), "the hand-off ran");
}));

test("a goal reply \"for\": \"trading iron_ingot\" runs the trade routine, not a work-tier step", onClock(async (clock, t) => {
  const { agent, action, planner, chat } = await failedIronObjective(t);
  planner.reply({ objective: "ask Theo to trade me 3 iron_ingot for some of my bread", for: "trading iron_ingot" });
  chat.reply({ open: true, to: ["Theo"], topic: "iron", length: "short", say: "Theo, I need iron: what do you want for it?" });
  await clockUntil(clock, () => agent.conversation?.kind === "social");
  assert.equal(action.requests.length, 2, "the objective asked the work tier nothing");
}));

test("a trading objective asks nobody for what an open need of its own asks its village for", onClock(async (clock, t) => {
  const village = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => clock.now(), log: () => {} });
  const { agent, chat, planner } = await failedIronObjective(t, { villageBoard: village });
  village.postNeed({ id: "n1", poster: "Ayla", items: [{ item: "iron_ingot", count: 3 }], activity: "mining", to: ["Theo"], bounds: { answerMs: 30 * MIN, startMs: 30 * MIN, quietMs: 30 * MIN } });
  planner.reply({ objective: "ask Theo for iron", for: "trading" }, { objective: "gather wood" });
  chat.reply({ open: true, to: ["Theo"], topic: "trade", length: "short", say: "Theo, shall we trade?" });

  await clockUntil(clock, () => agent.conversation?.kind === "social" || planner.requests.length >= 3);

  assert.doesNotMatch(JSON.stringify(chat.requests), /iron_ingot/u);
}));

test("a trading objective that ends refused is not asked again: the next goal call is not a trade ask to that partner", onClock(async (clock, t) => {
  const { events, agent, chat, planner } = await failedIronObjective(t);
  planner.reply({ objective: "trade Theo for 3 iron ingots", for: "trading" }, { objective: "gather wood" });
  chat.reply({ open: true, to: ["Theo"], topic: "iron", length: "short", say: "Theo, want to swap for iron?" }, { gist: "He said no." });
  await clockUntil(clock, () => agent.conversation?.kind === "social");
  const { talks } = agent as unknown as { talks: ConversationController };
  talks.heard("Theo", "no, sorry", [], "chat");
  talks.end("out_of_range");
  await clockUntil(clock, () => planner.requests.length >= 3);
  assert.ok(events.some((event) => event.kind === "objective" && event.event === "finished" && event.text.startsWith("trade Theo") && event.outcome === "failed"));
  const situation = planner.requests[2]?.[1]?.content ?? "";
  assert.doesNotMatch(situation, /feel most like.*trading|trade for iron_ingot/u);
}));

/** An agent after a failed iron objective whose talks say a village vote holds Theo's answer while `vote.open`. */
async function underTheosVote(clock: Parameters<Parameters<typeof onClock>[0]>[0], t: Parameters<typeof failedIronObjective>[0], vote: { open: boolean }) {
  const built = await failedIronObjective(t);
  built.runtime.notes.push(...acquaintanceNotes("Theo"));
  const { talks, asks } = built.agent as unknown as { talks: ConversationController; asks: TradeAsks };
  talks.silentByVote = (partner) => (partner === "Theo" && vote.open ? "Theo has not answered yet" : null);
  return { ...built, asks, goalSaid: (call: number) => built.planner.requests[call]?.[1]?.content ?? "" };
}

test("a partner whose answer a village vote holds is offered to no goal call while the vote is open, and is offered again once it is over", onClock(async (clock, t) => {
  const vote = { open: true };
  const { planner, goalSaid } = await underTheosVote(clock, t, vote);
  planner.reply({ objective: "gather wood" }, { objective: "gather stone" });
  await clockUntil(clock, () => planner.requests.length >= 2);
  assert.doesNotMatch(goalSaid(1), /ask Theo|feel most like[^.]*trading/u);

  vote.open = false;
  await clockUntil(clock, () => planner.requests.length >= 3);
  assert.match(goalSaid(2), /ask Theo \(/u);
}));

test("a vote that opens while the goal is picked: the ask fails naming it, Theo is asked nothing, and it counts neither against Theo nor towards a trading pause", onClock(async (clock, t) => {
  const vote = { open: false };
  const { events, chat, planner, asks, goalSaid } = await underTheosVote(clock, t, vote);
  await clockUntil(clock, () => planner.requests.length >= 1);
  const release = planner.hold();
  planner.reply({ objective: "ask Theo for iron", for: "trading" }, { objective: "gather wood" });
  await clockUntil(clock, () => planner.requests.length >= 2);
  assert.match(goalSaid(1), /ask Theo \(/u);
  asks.failedFast(monotonicNow());
  vote.open = true;
  release();

  await clockUntil(clock, () => planner.requests.length >= 3);

  assert.deepEqual(tradeFinished(events), ["failed: no one to trade iron_ingot with: Theo has not answered yet"]);
  assert.equal(chat.requests.length, 0);
  assert.equal(asks.paused(monotonicNow()), false, "one fast failure stood already: this one would have paused trading");
  assert.equal(asks.refused.refusedAnything("Theo", monotonicNow()), false);
}));

test("F7: a trading objective naming only carried items asks Theo for the need instead of failing 'already carry'", onClock(async (clock, t) => {
  const { events, agent, action, planner, chat } = await failedIronObjective(t);
  planner.reply({ objective: "ask Theo to trade me 1 bread for some of my bread", for: "trading" });
  chat.reply({ open: true, to: ["Theo"], topic: "iron", length: "short", say: "Theo, I need iron: what do you want for it?" });
  await clockUntil(clock, () => agent.conversation?.kind === "social");
  assert.equal(action.requests.length, 2, "the routine ran: no work-tier call");
  assert.ok(!events.some((event) => event.kind === "objective" && event.event === "finished" && /already carry/u.test(event.detail ?? "")));
  assert.ok((agent as unknown as { asks: TradeAsks }).asks.needs.current(monotonicNow(), []).includes("iron_ingot"));
}));

test("F7: a second trading objective that fails before any ask pauses trading: the next goal call draws none though a need is set, until a new need", onClock(async (clock, t) => {
  const { events, agent, planner } = await failedIronObjective(t);
  const asks = (agent as unknown as { asks: TradeAsks }).asks;
  await clockUntil(clock, () => planner.requests.length >= 2);
  asks.failedFast(monotonicNow() - 60_000);
  assert.match(JSON.stringify(planner.requests[1]), /trading items with someone/u, "one fast failure: trading is still drawn");
  // The need is gone when the objective is planned (the memory ran out): "already carry bread" fails at once.
  asks.needs.drop("iron_ingot");
  planner.reply({ objective: "ask Theo to trade me bread", for: "trading" });
  await clockUntil(clock, () => events.some((event) => event.kind === "objective" && event.event === "finished" && /already carry bread/u.test(event.detail ?? "")));
  await clockUntil(clock, () => planner.requests.length >= 3);
  assert.equal(asks.paused(monotonicNow()), true);
  asks.needs.set([{ item: "iron_ingot", count: 1 }], monotonicNow());
  planner.reply({ objective: "gather wood" });
  await clockUntil(clock, () => planner.requests.length >= 4);
  assert.doesNotMatch(JSON.stringify(planner.requests[3]), /trading items with someone|trade for/u, "paused: no trading though a need is set");
  asks.failed(new Map([["bucket", 1]]), [], monotonicNow());
  assert.equal(asks.paused(monotonicNow()), false, "a new need ends the pause");
}));

test("an order during a trading objective aborts the routine and runs", onClock(async (clock, t) => {
  const { agent, chat, action, planner } = await failedIronObjective(t);
  planner.reply({ objective: "trade Theo for iron ingots", for: "trading" });
  chat.reply({ open: true, to: ["Theo"], topic: "iron", length: "long", say: "Theo! Walk with me?" }, { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true }, { gist: "An order came." });
  action.reply({ done: "got the dirt" });
  await clockUntil(clock, () => agent.conversation?.kind === "social");
  await agent.handle(say("Steve", "Ayla, collect 5 dirt"));
  await clockUntil(clock, () => action.requests.length >= 3);
  assert.match(action.requests[2]?.[1]?.content ?? "", /Objective \(asked by Steve\): "collect 5 dirt"/u);
}));

test("a deal another bot agreed since the objective began is not this ask's: Theo is still asked", onClock(async (clock, t) => {
  const { events, agent, planner, chat } = await failedIronObjective(t, { otherAgents: others("Theo", "Bruno") });
  // Bruno's deal, made after the trading objective begins.
  const trade = { id: "Ayla-Bruno-1", partner: "Bruno", give: [{ item: "bread", count: 1 }], get: [{ item: "oak_log", count: 1 }], first: "me" as const, state: "done" as const, createdAt: Date.now() + 60_000, agreedAt: Date.now() + 60_000, receivedAt: null, gaveAt: Date.now() + 60_000, received: [], endedAt: Date.now() + 60_000, brokenBy: null, late: false, note: "", handedBack: [], gaveSome: [] };
  (agent as unknown as { relations: AgentRelations }).relations.book.load([{ ...newRelation("Bruno", Date.now(), 0), trades: [trade] }]);
  planner.reply({ objective: "ask Theo for iron", for: "trading" });
  chat.reply(OPENING);
  await clockUntil(clock, () => agent.conversation?.kind === "social" || tradeFinished(events).length > 0);
  assert.deepEqual(tradeFinished(events), [], "not met by Bruno's deal");
  assert.equal(agent.conversation?.members.includes("Theo"), true);
}));

/** Runs `came` while the first status read `step` makes is out: what comes then finds no step of the ask to end. */
function duringStatusRead(runtime: FakeRuntime, step: string, came: () => Promise<void>): void {
  const read = runtime.status.bind(runtime);
  let held = false;
  runtime.status = async () => {
    if (held || !(new Error().stack ?? "").includes(step)) return read();
    held = true;
    const answer = runtime.holdNextStatus();
    const snapshot = read();
    await answer.started;
    await came();
    answer.release();
    return snapshot;
  };
}

test("an order that comes during a trade's or a chat's status read runs first: the routine has not started", onClock(async (clock, t) => {
  for (const [step, objective] of [["tradeStep", { objective: "ask Theo for iron", for: "trading" }], ["socialiseStep", { objective: "chat with Theo", for: "socialising" }]] as const) {
    const logs: string[] = [];
    const { runtime, agent, planner, chat, action } = await failedIronObjective(t, { log: (line) => logs.push(line) });
    duringStatusRead(runtime, step, () => agent.handle(say("Steve", "Ayla, collect 5 dirt")));
    planner.reply(objective);
    chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true }, { gist: "An order came." });
    // The two calls of the failed get, then the order's, held so the objective set aside has not run again.
    action.hold()();
    action.hold()();
    const answer = action.hold();
    action.reply({ done: "got the dirt" });
    await clockUntil(clock, () => action.requests.length >= 3, 30_000);
    assert.match(action.requests[2]?.[1]?.content ?? "", /Objective \(asked by Steve\): "collect 5 dirt"/u, step);
    assert.deepEqual(logs.filter((line) => /^(?:trading|socialising): /u.test(line)), [], `${step}: no routine ran before the order`);
    answer();
  }
}));

// Wild trade Task 6: a bot is asked however far once it is an acquaintance (or while in view), and the answer is waited for.
// A walk and a follow are both `navigate` calls.
const bodySteps = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "navigate");

test("a bot is asked for a trade when it is an acquaintance out of view or in view at 100, never walked to; an unknown one out of view is not", onClock(async (clock, t) => {
  for (const [name, position, known, asked] of [["acquaintance out of view", null, true, true], ["stranger out of view", null, false, false], ["stranger in view", { x: 100, y: 64, z: 0 }, false, true]] as const) {
    const { runtime, agent, planner, chat } = await failedIronObjective(t);
    runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position }] };
    if (known) (agent as unknown as { relations: AgentRelations }).relations.book.load([{ ...newRelation("Theo", Date.now(), 0), talkedAt: Date.now() }]);
    planner.reply({ objective: "ask Theo for iron", for: "trading" });
    chat.reply(OPENING);
    await clockUntil(clock, () => planner.requests.length >= 2);
    const prompt = JSON.stringify(planner.requests[1]);
    // Only an acquaintance is named by the goal's hint; a stranger in view can still be asked.
    if (known) assert.match(prompt, /trade for 3 iron_ingot \(you could not get it\)[^:]*: ask Theo \(/u, name);
    else assert.doesNotMatch(prompt, /trade for/u, name);
    if (!asked) continue;
    await clockUntil(clock, () => agent.conversation?.kind === "social");
    assert.deepEqual(bodySteps(runtime), [], `${name}: said from where it stands`);
  }
}));

test("an ask nobody answers fails as no answer, a miss; the second is a refusal, and another bot is asked next", onClock(async (clock, t) => {
  const bruno = { username: "Bruno", position: { x: 60, y: 64, z: 0 } };
  const { agent, events, planner, chat } = await failedIronObjective(t, { otherAgents: others("Theo", "Bruno") }, 30, [bruno]);
  const { asks } = agent as unknown as { asks: TradeAsks };
  planner.reply({ objective: "ask Theo for iron", for: "trading" }, { objective: "ask Theo for iron again", for: "trading" }, { objective: "ask Bruno for iron", for: "trading" });
  chat.reply(OPENING, OPENING, { ...OPENING, to: ["Bruno"], say: "Bruno, want to trade?" });
  await clockUntil(clock, () => tradeFinished(events).length >= 1, 90_000);
  assert.deepEqual(tradeFinished(events), ["failed: Theo did not answer"]);
  assert.equal(asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), false, "one silence is a miss");
  await clockUntil(clock, () => tradeFinished(events).length >= 2, 90_000);
  assert.equal(asks.refused.isRefused("Theo", ["iron_ingot"], monotonicNow()), true, "the second is a refusal");
  await clockUntil(clock, () => agent.conversation?.members.includes("Bruno") === true, 90_000);
}));

test("an order while an answer is waited for records no refusal: the trade resumes and asks again", onClock(async (clock, t) => {
  const { runtime, agent, events, planner, chat, action } = await failedIronObjective(t);
  const { asks } = agent as unknown as { asks: TradeAsks };
  planner.reply({ objective: "ask Theo for iron", for: "trading" });
  // Steve's order joins the talk, so it has a gist; then the dirt is reported; then the ask is made again.
  chat.reply(OPENING, { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true }, { gist: "An order came." }, { say: "Got it." }, OPENING);
  action.reply({ done: "got the dirt" });
  await clockUntil(clock, () => agent.conversation?.kind === "social");
  await agent.handle(say("Steve", "Ayla, collect 5 dirt"));
  assert.equal(agent.conversation, null);
  // The ask ends with where she stands, which the work between the two asks may have moved.
  await clockUntil(clock, () => runtime.said.filter((line) => withoutPlaceSaid(line) === OPENING.say).length >= 2, 30_000);
  assert.equal(asks.refused.refusedAnything("Theo", monotonicNow()), false);
  assert.deepEqual(tradeFinished(events), [], "the trade is still on");
}));

test("every partner refused lately: the next goal call draws no trading, though a need is set", onClock(async (clock, t) => {
  const { agent, planner } = await failedIronObjective(t);
  (agent as unknown as { asks: TradeAsks }).asks.refused.add("Theo", ["bread"], monotonicNow() - 60_000);
  planner.reply({ objective: "gather wood" });
  await clockUntil(clock, () => planner.requests.length >= 2);
  assert.doesNotMatch(JSON.stringify(planner.requests[1]), /trading items with someone|trade for/u);
}));

test("one partner of two refused lately: trading is still drawn for the other", onClock(async (clock, t) => {
  const { agent, planner } = await failedIronObjective(t, { otherAgents: others("Theo", "Bruno") }, 30, [{ username: "Bruno", position: { x: 20, y: 64, z: 0 } }]);
  (agent as unknown as { asks: TradeAsks }).asks.refused.add("Theo", ["bread"], monotonicNow() - 60_000);
  planner.reply({ objective: "ask Bruno for iron", for: "trading" });
  await clockUntil(clock, () => planner.requests.length >= 2);
  assert.match(JSON.stringify(planner.requests[1]), /trading items with someone/u);
}));

test("a refusal older than 10 minutes, or a miss that is not yet a refusal, leaves trading drawn", onClock(async (clock, t) => {
  const old = await failedIronObjective(t);
  (old.agent as unknown as { asks: TradeAsks }).asks.refused.add("Theo", ["bread"], monotonicNow() - 10 * 60_000 - 1);
  old.planner.reply({ objective: "ask Theo for iron", for: "trading" });
  await clockUntil(clock, () => old.planner.requests.length >= 2);
  assert.match(JSON.stringify(old.planner.requests[1]), /trading items with someone/u);
  const missed = await failedIronObjective(t);
  (missed.agent as unknown as { asks: TradeAsks }).asks.refused.missed("Theo", ["bread"], monotonicNow());
  missed.planner.reply({ objective: "ask Theo for iron", for: "trading" });
  await clockUntil(clock, () => missed.planner.requests.length >= 2);
  assert.match(JSON.stringify(missed.planner.requests[1]), /trading items with someone/u);
}));

test("a hand-off the partner did not take is retaken and done once the partner takes it (s1d, bug A)", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.simulateInventory = true;
  runtime.groundItems = [{ item: "bread", count: 5 }];
  runtime.dropOutcomes.push(
    { status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: false, collectedCount: 0 } },
    { status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: true, collectedCount: 5 } },
  );
  const { agent, chat } = agentFor(t, runtime);
  chat.reply(ACCEPT);
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "pick_up_items"));
  await clock.advance(200);
  assert.equal(savedRelations(runtime)[0]?.trades[0]?.state, "agreed", "not taken: the trade is still due, no gave row");
  await clock.advance(31_000);
  await clockUntil(clock, () => savedRelations(runtime)[0]?.trades[0]?.state === "i_gave");
  assert.equal(runtime.submitted.filter((call) => call.tool === "drop_item").length, 2);
}));

test("a partly taken hand-off credits the taken part: the retake gives only what is left", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.simulateInventory = true;
  runtime.groundItems = [{ item: "bread", count: 3 }];
  runtime.dropOutcomes.push(
    { status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: false, collectedCount: 2 } },
    { status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 3 }], recipient: { collected: true, collectedCount: 3 } },
  );
  const { agent, chat } = agentFor(t, runtime);
  chat.reply(ACCEPT);
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "pick_up_items"));
  await clock.advance(200);
  await clock.advance(31_000);
  await clockUntil(clock, () => savedRelations(runtime)[0]?.trades[0]?.state === "i_gave");
  const counts = runtime.submitted.filter((call) => call.tool === "drop_item").map((call) => (call.input.items as { count: number }[])[0]?.count);
  assert.deepEqual(counts, [5, 3]);
}));

test("an outside give_item the partner did not pick up is not counted toward the trade (s1d, bug A)", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: false, collectedCount: 0 } });
  const { agent, chat, action } = agentFor(t, runtime);
  chat.reply({ ...ACCEPT, trade: { ...ACCEPT.trade, first: "them" } }, { say: "Sure.", route: "act", request: "give Theo 5 bread" });
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread, you after me?"));
  const inside = agent as unknown as { relations: AgentRelations };
  await clockUntil(clock, () => inside.relations.book.trades().some((trade) => trade.state === "agreed"));
  action.reply({ step: { skill: "give_item", player: "Theo", item: "bread", count: 5 } }, { done: "left it" });
  await agent.handle(say("Steve", "Ayla, give Theo 5 bread"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
  await clock.advance(300);
  assert.equal(inside.relations.book.trades()[0]?.gaveAt, null, "left at the feet, never taken: not a give");
  assert.deepEqual(inside.relations.trades.leftToGive(inside.relations.book.trades()[0]!.id), [{ item: "bread", count: 5 }]);
}));

const sideOf = (item: string, count: number) => [{ item, count }];

/** Moves what one runtime drops to a named player into the other's inventory, and relays each line one says to the other. */
function linkAgents(a: { name: string; runtime: FakeRuntime; agent: Agent }, b: { name: string; runtime: FakeRuntime; agent: Agent }, t: { after(fn: () => Promise<void>): void }): void {
  const seen = new Map<FakeRuntime, number>();
  const move = (from: typeof a, to: typeof b): void => {
    const calls = from.runtime.submitted;
    for (let i = seen.get(from.runtime) ?? 0; i < calls.length; i++) {
      const call = calls[i]!;
      if (call.tool === "send_message") void to.agent.handle(say(from.name, String(call.input.message)));
      if (call.tool !== "drop_item") continue;
      for (const { item_name: item, count } of call.input.items as { item_name: string; count: number }[]) {
        const give = (inventory: readonly { name: string; count: number }[], by: number) => [...inventory.filter((s) => s.name !== item), { name: item, count: (inventory.find((s) => s.name === item)?.count ?? 0) + by }];
        from.runtime.snapshot = { ...from.runtime.snapshot, inventory: give(from.runtime.snapshot.inventory, -count) };
        to.runtime.snapshot = { ...to.runtime.snapshot, inventory: give(to.runtime.snapshot.inventory, count) };
      }
    }
    seen.set(from.runtime, calls.length);
  };
  const timer = setInterval(() => { move(a, b); move(b, a); }, 10);
  t.after(async () => clearInterval(timer));
}

test("two bots of one brain: the trading routine waits for its turn, opens, and both records hold the proposer's terms and reach done", onClock(async (clock, t) => {
  const budget = new ConversationBudget(1);
  budget.tryTake();
  const board = new TradeBoard();
  const aylaLog: string[] = [];
  const ayla = await failedIronObjective(t, { tradeBoard: board, conversations: { budget, modelFree: () => true }, random: () => 1, log: (line) => aylaLog.push(line) });
  ayla.runtime.snapshot = { ...ayla.runtime.snapshot, players: [{ username: "Theo", position: { x: 3, y: 64, z: 0 } }] };
  const theoRuntime = new FakeRuntime();
  theoRuntime.snapshot = { ...theoRuntime.snapshot, inventory: [{ name: "iron_ingot", count: 10 }], players: [{ username: "Ayla", position: { x: 3, y: 64, z: 0 } }] };
  const theo = agentFor(t, theoRuntime, { id: "theo", username: "Theo" }, talkOptions({ tradeBoard: board, conversations: { budget, modelFree: () => true }, otherAgents: others("Ayla"), random: () => 1 }));
  linkAgents({ name: "Ayla", runtime: ayla.runtime, agent: ayla.agent }, { name: "Theo", runtime: theoRuntime, agent: theo.agent }, t);
  const words = { spoken_to: ["Ayla"], asks: "", language: "English", route: "talk", request: "" };
  ayla.planner.reply({ objective: "trade Theo for 4 iron ingots", for: "trading" });
  ayla.chat.reply(
    { open: true, to: ["Theo"], topic: "iron", length: "short", say: "Theo, I need iron: what do you want for it?" },
    { ...words, spoken_to: ["Theo"], say: "Theo, 4 iron_ingot for 4 bread?", trade: { action: "propose", give: sideOf("bread", 4), get: sideOf("iron_ingot", 4), first: "me" } },
    { gist: "Agreed bread for iron." }, { gist: "Agreed bread for iron." },
  );
  theo.chat.reply(
    { ...words, say: "What would you give?" },
    { ...words, say: "Deal.", trade: { action: "accept", give: sideOf("iron_ingot", 1), get: sideOf("bread", 1), first: "them" } },
    { gist: "Agreed iron for bread." }, { gist: "Agreed iron for bread." },
  );
  // The toss Theo takes, as a runtime that names its recipient answers (a toss that names none is unconfirmed for a partner of this brain).
  ayla.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 4 }], recipient: { collected: true, collectedCount: 4, settled: true } });
  theoRuntime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "iron_ingot", dropped: 4 }], recipient: { collected: true, collectedCount: 4, settled: true } });
  await clockUntil(clock, () => aylaLog.some((line) => line === "trading: talk with Theo to trade"));
  await clock.advance(150);
  assert.equal(ayla.agent.conversation, null, "the cap is full: the routine waits, no talk yet");
  assert.ok(!ayla.events.some((event) => event.kind === "objective" && event.event === "finished" && event.text.startsWith("trade Theo")), "the trade objective is still waiting for its turn, not failed");
  budget.give();
  const trades = (runtime: FakeRuntime, partner: string) => savedRelations(runtime).find((r) => r.partner === partner)?.trades[0];
  await clockUntil(clock, () => trades(theoRuntime, "Ayla")?.state === "done" && trades(ayla.runtime, "Theo")?.state === "done");
  const [mine, theirs] = [trades(ayla.runtime, "Theo")!, trades(theoRuntime, "Ayla")!];
  assert.equal(mine.id, theirs.id, "one trade, one id");
  assert.deepEqual([mine.give, mine.get, theirs.give, theirs.get], [sideOf("bread", 4), sideOf("iron_ingot", 4), sideOf("iron_ingot", 4), sideOf("bread", 4)], "Ayla's terms on both sides");
}));

const ownDrawn = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "objective" && event.event === "own" ? [event.drawn ?? []] : []));

test("F9: 16 min of trading in the 30 min since the start: the next goal call draws no trading though a need is set; time passing without trading brings it back", onClock(async (clock, t) => {
  const { events, agent, planner } = await failedIronObjective(t);
  tradedFor(agent, 30, 16);
  planner.reply({ objective: "gather wood" });
  await clockUntil(clock, () => planner.requests.length >= 2);
  assert.doesNotMatch(String(planner.requests[1]?.[1]?.content), /feel most like[^.]*trading|trade for/u);
  assert.ok(ownDrawn(events).every((drawn) => !drawn.includes("trading")), "the journal's drawn has no trading");
  // Edge 4: the wall clock moves, no step runs; the trading minutes fall out of the hour.
  clock.stepWallClock(61 * MIN);
  (agent as unknown as { asks: TradeAsks }).asks.needs.set([{ item: "iron_ingot", count: 1 }], monotonicNow());
  planner.reply({ objective: "gather wood again" });
  await clockUntil(clock, () => planner.requests.length >= 3);
  assert.match(String(planner.requests[2]?.[1]?.content), /feel most like[^.]*trading/u, "trading capped, then drawn again");
}));

test("F9: 3 min after the start, all of it trading: no ceiling yet, trading is forced as today", onClock(async (clock, t) => {
  const { agent, planner } = await failedIronObjective(t);
  tradedFor(agent, 3, 3);
  planner.reply({ objective: "ask Theo for iron", for: "trading" });
  await clockUntil(clock, () => planner.requests.length >= 2);
  assert.match(JSON.stringify(planner.requests[1]), /trading items with someone/u);
}));

test("F9: while trading is capped a partner's proposal in chat is still answered, agreed and handed off", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  const { agent, chat } = agentFor(t, runtime, {}, { random: () => 0 });
  tradedFor(agent, 30, 16);
  chat.reply(ACCEPT);
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"));
  assert.equal((agent as unknown as { relations: AgentRelations }).relations.book.trades().length, 1, "the trade was made");
}));

/**
 * Ayla (`carried` oak logs, Theo 30 blocks away) whose own objective opens with a get_items for 25 oak_log and ends
 * failed: the goal tier is asked again. `after` steps run between that get and the give-up; `extra` options go to the agent.
 */
function failedLogObjective(t: Parameters<typeof agentFor>[0], carried: number, extra: Parameters<typeof talkOptions>[0] = {}, after: readonly object[] = []) {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: carried === 0 ? [] : [{ name: "oak_log", count: carried }], players: [{ username: "Theo", position: { x: 30, y: 64, z: 0 } }] };
  runtime.durations.navigate = 5;
  const built = agentFor(t, runtime, { goal: "Build a small house." }, talkOptions({ otherAgents: others("Theo"), random: () => 0, ...extra }));
  built.planner.reply({ objective: "get 25 oak_log" });
  built.action.reply({ step: { skill: "get_items", items: [{ item: "oak_log", count: 25 }] } }, ...after, { give_up: "no logs anywhere near" });
  return { runtime, ...built };
}

const logsAsked = (built: { agent: unknown }, carried: number): string[] => (built.agent as unknown as { asks: TradeAsks }).asks.needs.current(monotonicNow(), [{ name: "oak_log", count: carried }]);

// Task 17, the real path: a fetching step asks so many more than it starts with, so a second get needs what is carried then plus its count.
test("after 15 of 25 logs, a failed get_items for 10 more needs 25: asked for with 15 and 24 carried, not with 25", onClock(async (clock, t) => {
  const built = failedLogObjective(t, 0, {}, [{ step: { skill: "get_items", items: [{ item: "oak_log", count: 10 }] } }]);
  built.action.hold()();
  const answer = built.action.hold();
  await clockUntil(clock, () => built.action.requests.length >= 2);
  // The bag changes while the model answers: the step starts from 15, not from the none the model saw.
  built.runtime.snapshot = { ...built.runtime.snapshot, inventory: [{ name: "oak_log", count: 15 }] };
  answer();
  await clockUntil(clock, () => built.planner.requests.length >= 2);
  assert.deepEqual([15, 24, 25].map((carried) => logsAsked(built, carried)), [["oak_log"], ["oak_log"], []]);
}));

test("a get_items step told done (25 logs carried already) releases its count: the failed objective leaves no ask", onClock(async (clock, t) => {
  const built = failedLogObjective(t, 25);
  await clockUntil(clock, () => built.planner.requests.length >= 2);
  assert.deepEqual(logsAsked(built, 25), []);
}));

test("a hunt done only in part keeps its count: 2 of 5 leather still asks for leather", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 30, y: 64, z: 0 } }] };
  runtime.durations.navigate = 5;
  runtime.failNext.collect_mob_drop = { status: "partial", error: "collect_mob_drop partial", effect: () => runtime.addItem("leather", 2) };
  const built = agentFor(t, runtime, { goal: "Make leather boots." }, talkOptions({ otherAgents: others("Theo"), random: () => 0 }));
  built.planner.reply({ objective: "get 5 leather" });
  built.action.reply({ step: { skill: "hunt", mob: "cow", drop: "leather", count: 5 } }, { give_up: "no more cows" });
  await clockUntil(clock, () => built.planner.requests.length >= 2);
  assert.deepEqual((built.agent as unknown as { asks: TradeAsks }).asks.needs.current(monotonicNow(), [{ name: "leather", count: 2 }]), ["leather"]);
}));

test("a collect_block for logs after the failed get does not lower the count: 3 carried still asks for logs", onClock(async (clock, t) => {
  const built = failedLogObjective(t, 3, {}, [{ step: { skill: "collect_block", block: "oak_log", count: 1 } }]);
  await clockUntil(clock, () => built.planner.requests.length >= 2);
  assert.deepEqual(logsAsked(built, 3), ["oak_log"], "the mined logs are wanted one each, not the 28");
}));

test("with localized chat, a 25-log get that fails with 3 carried leaves no ask: carried at all meets the need, as today", onClock(async (clock, t) => {
  const built = failedLogObjective(t, 3, { localizedChat: { range: 16 } });
  await clockUntil(clock, () => built.planner.requests.length >= 2);
  assert.deepEqual(logsAsked(built, 3), [], "today's rule: carried at all drops the need");
}));

test("the need met by the hand-over is gone from the next goal input", onClock(async (clock, t) => {
  const { runtime, planner, action } = await failedIronObjective(t);
  runtime.notes.push(...acquaintanceNotes("Theo"));
  planner.reply({ objective: "gather wood" }, { objective: "gather stone" });
  action.reply({ give_up: "no trees" });
  action.hold()();
  action.hold()();
  const answer = action.hold();
  await clockUntil(clock, () => action.requests.length >= 3);
  assert.match(JSON.stringify(planner.requests[1]), /trade for 3 iron_ingot \(you could not get it\)/u, "needed before the hand-over");
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "iron_ingot", count: 3 }] };
  answer();
  await clockUntil(clock, () => planner.requests.length >= 3);
  assert.doesNotMatch(JSON.stringify(planner.requests[2]), /trade for \d+ iron_ingot/u);
}));

/** Ayla with a house under construction whose bill keeps cobblestone, 10 bread and 64 cobblestone carried plus `also`, Theo 30 blocks away. */
function builderWithCobblestone(t: Parameters<typeof agentFor>[0], also: { name: string; count: number }[] = [], extra: Parameters<typeof talkOptions>[0] = {}) {
  const house = { kind: "small japanese house", template: "japanese-small", site: { door: { x: 5, y: 64, z: 5 }, facing: "north" as const }, part: 2, prepared: true, stage: 1, stages: 4, stageName: "walls" };
  const runtime = tradingRuntime();
  runtime.notes = [memoryNote({ kind: "unfinished_house", house })];
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 10 }, { name: "cobblestone", count: 64 }, ...also], players: [{ username: "Theo", position: { x: 30, y: 64, z: 0 } }] };
  runtime.durations.navigate = 5;
  // Theo stands in view: a chance opening would take the scripted line before the routine does.
  return { runtime, ...agentFor(t, runtime, { goal: "Forge an iron kit.", settings: noChanceTalkSettings() }, talkOptions({ otherAgents: others("Theo"), random: () => 0, ...extra })) };
}

const OPENING = { open: true, to: ["Theo"], topic: "trade", length: "short", say: "Theo, want to trade?" };

test("a house's bill is not offered: the cobblestone its unfinished house needs stays out of the trade-needs line", onClock(async (clock, t) => {
  const built = builderWithCobblestone(t);
  built.runtime.notes.push(...acquaintanceNotes("Theo"));
  built.planner.reply({ objective: "get 3 iron_ingot" });
  built.action.reply({ step: { skill: "get_items", items: [{ item: "iron_ingot", count: 3 }] } }, { give_up: "no iron anywhere near" });
  built.planner.reply({ objective: "ask Theo for iron", for: "trading" });
  await clockUntil(clock, () => built.planner.requests.length >= 2);
  assert.match(JSON.stringify(built.planner.requests[1]), /talked 0 min ago; not known whether they have iron_ingot\); you could give 10 bread\\n/u, "the bill's cobblestone is kept for the house");
}));

test("a need a partner said for an item of the house's bill is not put forward as an offer; another is", onClock(async (clock, t) => {
  const built = builderWithCobblestone(t);
  built.runtime.notes.push(memoryNote({ kind: "relation", relation: withSaid(newRelation("Theo", Date.now(), 0), [], [{ item: "cobblestone", count: 8 }, { item: "bread", count: 3 }], Date.now() - MIN) }));
  built.planner.reply({ objective: "gather wood" });
  await clockUntil(clock, () => built.planner.requests.length >= 1);
  const prompt = JSON.stringify(built.planner.requests[0]);
  assert.match(prompt, /they need bread; you have 10: you could offer it/u);
  // The relation line keeps what Theo said; only the hint that would offer it is left out.
  assert.doesNotMatch(prompt, /they need cobblestone; you have/u);
}));

test("with localized chat the house's bill is offered, as today", onClock(async (clock, t) => {
  const built = builderWithCobblestone(t, [], { localizedChat: { range: 64 } });
  built.planner.reply({ objective: "get 3 iron_ingot" });
  built.action.reply({ step: { skill: "get_items", items: [{ item: "iron_ingot", count: 3 }] } }, { give_up: "no iron anywhere near" });
  built.planner.reply({ objective: "ask Theo for iron", for: "trading" });
  await clockUntil(clock, () => built.planner.requests.length >= 2);
  assert.match(JSON.stringify(built.planner.requests[1]), /\(you have 64 cobblestone, 10 bread\)/u);
}));

test("the trading routine's opening offers neither the house's bill nor a need it does not ask for", onClock(async (clock, t) => {
  const built = builderWithCobblestone(t, [{ name: "iron_ingot", count: 2 }]);
  built.planner.reply({ objective: "get 3 iron_ingot" });
  built.action.reply({ step: { skill: "get_items", items: [{ item: "iron_ingot", count: 3 }] } }, { give_up: "no iron anywhere near" });
  // It asks for an apple only: the part-carried iron it needs is still no offer.
  built.planner.reply({ objective: "ask Theo for an apple", for: "trading" });
  built.chat.reply(OPENING);
  await clockUntil(clock, () => built.agent.conversation?.kind === "social");
  const opening = JSON.stringify(built.chat.requests[0]);
  assert.match(opening, /ask for apple, offer some of 10 bread/u);
  assert.doesNotMatch(opening, /offer some of[^.]*(?:cobblestone|iron_ingot)/u);
}));

test("a player partner is asked for the missing count too, and offered neither the house's bill nor the need", onClock(async (clock, t) => {
  const built = builderWithCobblestone(t, [{ name: "iron_ingot", count: 2 }], { otherAgents: others() });
  // Theo is no bot of this brain: a player who spoke lately.
  (built.agent as unknown as { lastHeard: Map<string, number> }).lastHeard.set("theo", monotonicNow());
  built.planner.reply({ objective: "get 3 iron_ingot" });
  built.action.reply({ step: { skill: "get_items", items: [{ item: "iron_ingot", count: 3 }] } }, { give_up: "no iron anywhere near" });
  built.planner.reply({ objective: "ask Theo for iron", for: "trading" });
  built.chat.reply(OPENING);
  await clockUntil(clock, () => built.agent.conversation?.kind === "social");
  assert.match(JSON.stringify(built.chat.requests[0]), /ask for iron_ingot, offer some of 10 bread;/u);
}));

test("a heard need for the house's cobblestone is passed over: the bread Theo asked for before is offered", onClock(async (clock, t) => {
  const built = builderWithCobblestone(t);
  const relations = (built.agent as unknown as { relations: AgentRelations }).relations;
  const bread = withSaid(newRelation("Theo", Date.now(), 0), [], [{ item: "bread", count: 3 }], Date.now() - 2 * MIN);
  relations.book.load([withSaid(bread, [], [{ item: "cobblestone", count: 8 }], Date.now() - MIN)]);
  built.planner.reply({ objective: "see what Theo wants", for: "trading" });
  built.chat.reply(OPENING);
  await clockUntil(clock, () => built.agent.conversation?.kind === "social");
  assert.match(JSON.stringify(built.chat.requests[0]), /offer them your bread: they said they need it/u);
}));
