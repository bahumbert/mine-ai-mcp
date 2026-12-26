// Tests of the guard on a give inside a taken order during a trade, and of hand-off ordering on the stack.
import assert from "node:assert/strict";
import test from "node:test";
import type { BrainEvent } from "../brain-log.ts";
import { memoryNote } from "../memory.ts";
import { obeyChance } from "../relations/obey.ts";
import { newRelation } from "../relations/record.ts";
import { testPersona, untrustingPersona, until } from "../testing.ts";
import { say } from "./agent-fixtures.test.ts";
import { ACCEPT, BUILD_ORDER, GIVE_STEPS, PREFS, THEO_OFFER, duringTrade, moodyAgent, savedRelations, takenObjectives, tradingRuntime, withAgreedTrade, ACCEPT_THEO } from "./trade-fixtures.test.ts";

const GUARDED = /^\[GIVE_OUTSIDE_TRADE\] not given: Theo and I have trade Theo-Ayla-1 open; its hand-off is how items move between us$/u;
const stepEvents = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "step" ? [event] : []));
const finishedEvents = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "objective" && event.event === "finished" ? [event] : []));
// The chance (percent) an order from a speaker rated -8 is taken, from the test persona's `relations.obey`.
const CHANCE_AT_MINUS_8 = Math.round(obeyChance(-8, testPersona().settings.relations.obey) * 100);

// Spec D7: the repeat of a trade done while the model answered, whether the checks accept it (the bag still holds the items: site 3 in `handle`) or refuse it (the items are gone: after the first refusal, `resendRefusedTrade`).
for (const [bag, carried] of [["still held", true], ["gone, so the checks refuse it", false]] as const) {
  test(`a build line re-accepting a trade that ended while the model answered is taken with no mark, its items ${bag}`, async (t) => {
    const { runtime, agent, chat, action, events, logs, relations, id } = await withAgreedTrade(t);
    const release = chat.hold();
    chat.reply({ ...ACCEPT_THEO, ...BUILD_ORDER });
    action.reply(...GIVE_STEPS);
    const handling = agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
    await until(() => chat.requests.length === 2);
    // The hand-off finished while the model thought: the line's accept now repeats a trade that is done.
    await relations.book.update("Theo", (r) => ({ ...r, trades: r.trades.map((trade) => ({ ...trade, state: "done" as const, endedAt: Date.now() })) }));
    if (!carried) runtime.snapshot = { ...runtime.snapshot, inventory: [] };
    release();
    await handling;
    assert.equal(chat.requests.length, 2, "nothing is sent back");
    assert.ok(takenObjectives(events).includes("Theo: build a small shelter right here first"), takenObjectives(events).join("\n"));
    assert.ok(logs.some((line) => line.includes(`restates ${id} (done)`)), logs.join("\n"));
    assert.ok(!logs.some((line) => line.includes("came to nothing") || line.startsWith("not taken:")), logs.join("\n"));
    await until(() => runtime.submitted.some((call) => call.tool === "drop_item"));
  });
}

test("an order whose accept was refused carries the mark: its give to the requester fails with nothing open", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat, action, events } = moodyAgent(t, runtime, 0, 0, { preferences: PREFS });
  // 50 bread are offered, 10 carried: the checks refuse the proposal twice, no trade opens, the building order is taken.
  const unaffordable = { ...BUILD_ORDER, trade: { action: "propose", give: [{ item: "bread", count: 50 }], get: [{ item: "iron_ingot", count: 5 }], first: "me" } };
  chat.reply(unaffordable, unaffordable);
  action.reply(GIVE_STEPS[0], { give_up: "the trade came to nothing" });
  await agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
  await until(() => stepEvents(events).length > 0);
  assert.equal(stepEvents(events)[0]?.detail, "[GIVE_OUTSIDE_TRADE] not given: the trade Theo spoke of with this order came to nothing; a give outside a trade is no part of it");
  assert.ok(!runtime.submitted.some((call) => call.tool === "drop_item"));
});

test("another player's order is not guarded: Steve's give to Theo runs while Theo's offer stands", async (t) => {
  const { agent, chat, action, runtime } = duringTrade(t);
  chat.reply({ say: "On it.", route: "act", request: "give Theo 5 bread", work: "none" });
  action.reply(...GIVE_STEPS);
  await agent.handle(say("Steve", "Ayla, give Theo 5 bread"));
  await until(() => runtime.submitted.some((call) => call.tool === "drop_item"));
});

test("s3p: a walk order during a trade is taken", async (t) => {
  const { agent, chat, action, events, logs } = duringTrade(t);
  chat.reply({ say: "Coming.", route: "act", request: "come to me", work: "travelling" });
  action.reply({ done: "I am there" });
  await agent.handle(say("Theo", "Ayla, come to me"));
  assert.deepEqual(takenObjectives(events), ["Theo: come to me"]);
  assert.ok(logs.some((line) => line.startsWith("taken during trade Theo-Ayla-1 with Theo: its gives to Theo wait for the trade's hand-off")), logs.join("\n"));
});

// One body for both spellings of the requester in the step: the guard refuses each the same way.
const GUARD_CASES = [
  { player: "Theo", name: "a give inside a taken build order is refused at its step, nothing is tossed" },
  { player: "theo", name: "the step names the requester in another case: the guard still refuses" },
] as const;
for (const { player, name } of GUARD_CASES) {
  test(name, async (t) => {
    const { agent, chat, action, runtime, events } = duringTrade(t);
    chat.reply(BUILD_ORDER);
    action.reply({ step: { skill: "give_item", player, item: "bread", count: 5 } }, { give_up: "the trade goes first" });
    await agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
    await until(() => stepEvents(events).length > 0);
    const [step] = stepEvents(events);
    assert.equal(step?.outcome, "failed");
    assert.match(step?.detail ?? "", GUARDED);
    assert.ok(!runtime.submitted.some((call) => call.tool === "drop_item"), "nothing tossed");
    assert.ok(!events.some((event) => event.kind === "state" && (event.step ?? "").includes("give 5 bread to Theo")), "the refused give is never shown as running");
  });
}

/** Ayla trusting nobody but the console, so the consent check runs on every give of an order. */
const UNTRUSTING = { ...untrustingPersona({ authority: ["Server"] }), preferences: PREFS };
const stockRows = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "relation" && event.scoreKind === "stock_given" ? [event] : []));

test("a give the agreed trade owes runs inside a taken order of an untrusted partner, and costs no stock", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat, action, events } = moodyAgent(t, runtime, 0, 0, UNTRUSTING);
  // Theo pays first: the trade is agreed with my 5 bread still owed, and my hand-off only waits for his side.
  chat.reply(ACCEPT_THEO, BUILD_ORDER);
  action.reply(GIVE_STEPS[0], { done: "built and given" });
  await agent.handle(say("Theo", "Ayla, take the deal"));
  await until(() => savedRelations(runtime)[0]?.trades[0]?.state === "agreed");
  await agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
  await until(() => stepEvents(events).length > 0);
  assert.equal(stepEvents(events)[0]?.outcome, "done", stepEvents(events)[0]?.detail);
  await until(() => finishedEvents(events).length === 1);
  assert.deepEqual(stockRows(events), []);
});

// A payment held for an ended trade is owed back to its payer (`trades.owedTo`): their order may take it, and no more.
for (const player of ["Theo", "theo"]) {
  test(`a held payment given back on an untrusted order runs, up to what is held, and costs no stock (the step names ${player})`, async (t) => {
    const runtime = tradingRuntime();
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_ingot", count: 8 }] };
    const now = Date.now();
    const trade = { id: "Ayla-Theo-1", partner: "Theo", give: [{ item: "bread", count: 5 }], get: [{ item: "iron_ingot", count: 5 }], first: "them" as const, state: "cancelled" as const, createdAt: now, agreedAt: now, receivedAt: now, gaveAt: null, received: [{ item: "iron_ingot", count: 5 }], endedAt: now, brokenBy: null, late: false, note: "", handedBack: [], gaveSome: [] };
    runtime.notes = [memoryNote({ kind: "relation", relation: { ...newRelation("Theo", now, 0), trades: [trade] } })];
    const { agent, chat, action, events } = moodyAgent(t, runtime, 0, 0, UNTRUSTING);
    const give = (count: number, to = player) => ({ step: { skill: "give_item", player: to, item: "iron_ingot", count } });
    chat.reply({ say: "On it.", route: "act", request: "give me back my iron", work: "building" }, { say: "There." });
    action.reply(give(6), give(5, "Steve"), give(5), { done: "given back" });
    await agent.handle(say("Theo", "Ayla, give me back my iron"));
    await until(() => finishedEvents(events).length === 1);
    assert.deepEqual(stepEvents(events).map((step) => step.outcome), ["failed", "failed", "done"], stepEvents(events).map((step) => step.detail).join("\n"));
    assert.match(stepEvents(events)[0]?.detail ?? "", /^\[NOT_TRUSTED\] Theo .*at most 5 more iron_ingot/u);
    assert.match(stepEvents(events)[1]?.detail ?? "", /^\[NOT_TRUSTED\]/u, "a third player is owed nothing");
    assert.deepEqual(stockRows(events), []);
  });
}

test("an order taken after a cancel carries no mark: its later give step runs", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat, action, events, logs } = moodyAgent(t, runtime, 0, 0, { preferences: PREFS });
  chat.reply(ACCEPT_THEO, { ...ACCEPT_THEO, ...BUILD_ORDER, trade: { ...ACCEPT_THEO.trade, action: "cancel" } });
  action.reply(GIVE_STEPS[0], { done: "built and given" });
  await agent.handle(say("Theo", "Ayla, take the deal"));
  await until(() => savedRelations(runtime)[0]?.trades[0]?.state === "agreed");
  await agent.handle(say("Theo", "Ayla, forget the trade and build a small shelter right here first"));
  await until(() => runtime.submitted.some((call) => call.tool === "drop_item"));
  assert.ok(takenObjectives(events).includes("Theo: build a small shelter right here first"));
  assert.ok(!logs.some((line) => line.includes("came to nothing")), logs.join("\n"));
});

test("an order taken during a trade ends after its refused give", async (t) => {
  const { agent, chat, action, events } = duringTrade(t);
  chat.reply(BUILD_ORDER);
  action.reply(GIVE_STEPS[0], GIVE_STEPS[0], GIVE_STEPS[0]);
  await agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
  await until(() => finishedEvents(events).length === 1);
  const [ended] = finishedEvents(events);
  assert.equal(ended?.outcome, "failed");
  assert.match(ended?.detail ?? "", /failed the same way 3 times/u);
});

test("a refused give is not remembered as an earlier failure: the next order's same give runs on the first try", async (t) => {
  const { agent, chat, action, runtime, board, events } = duringTrade(t);
  // The second reply reads her line for an answer to his waiting offer, the third tells the requester how the first order ended.
  chat.reply(BUILD_ORDER, { answer: "none" }, { say: "I could not give it." }, { ...BUILD_ORDER, request: "build a hut" });
  action.reply(GIVE_STEPS[0], GIVE_STEPS[0], GIVE_STEPS[0]);
  await agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
  await until(() => finishedEvents(events).length === 1);
  board.withdraw("Theo-Ayla-1");
  action.reply(...GIVE_STEPS);
  const before = action.requests.length;
  await agent.handle(say("Theo", "Ayla, build a hut"));
  await until(() => runtime.submitted.some((call) => call.tool === "drop_item"));
  assert.doesNotMatch(action.requests[before]?.map((turn) => turn.content).join("\n") ?? "", /failed lately/u);
});

test("a guarded give keeps the rule-2 refusals of another step", async (t) => {
  const { agent, chat, action, runtime, events } = duringTrade(t);
  runtime.failures.craft_item = "[ITEMS_NOT_CRAFTABLE] Minecraft has no crafting recipe for: cooked_beef.";
  const CRAFT = { step: { skill: "craft_item", item: "cooked_beef", count: 3 } };
  chat.reply({ say: "Okay!", route: "act", request: "cook 3 beef" }, { say: "No recipe." }, BUILD_ORDER);
  // Steve's order fails the craft twice and ends refused; Theo's build is refused twice, a guarded give comes between, the third refusal ends it.
  action.reply(CRAFT, CRAFT, CRAFT, CRAFT, CRAFT);
  await agent.handle(say("Steve", "cook me 3 beef"));
  await until(() => finishedEvents(events).length === 1);
  action.reply(CRAFT, GIVE_STEPS[0], CRAFT, CRAFT);
  await agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
  await until(() => finishedEvents(events).length === 2);
  assert.match(finishedEvents(events)[1]?.detail ?? "", /was refused 3 times/u, "the guarded give did not restart the count");
  assert.ok(stepEvents(events).some((step) => GUARDED.test(step.detail)));
});

test("a later order queued behind another is guarded at its step", async (t) => {
  const { agent, chat, action, runtime, board, events } = duringTrade(t, { offer: false });
  runtime.durations.collect_block = 100_000;
  chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, GIVE_STEPS[0], { give_up: "the trade goes first" });
  await agent.handle(say("Steve", "Ayla, collect 16 oak_log"));
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply({ ...BUILD_ORDER, route: "later" }, { say: "Stopping.", route: "stop", request: "" });
  await agent.handle(say("Theo", "Ayla, build a small shelter right here first when you can"));
  await until(() => events.some((event) => event.kind === "objective" && event.event === "queued"));
  board.post(THEO_OFFER);
  await agent.handle(say("Steve", "Ayla, stop"));
  await until(() => stepEvents(events).some((step) => GUARDED.test(step.detail)));
  assert.ok(!runtime.submitted.some((call) => call.tool === "drop_item"));
});

test("a stop carrying a build request during a trade stops and takes the request", async (t) => {
  const { agent, chat, action, planner, runtime, events } = duringTrade(t, { goal: "build yourself a base" });
  runtime.durations.collect_block = 100_000;
  planner.reply({ objective: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { give_up: "stopped" });
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply({ say: "Stopping.", route: "stop", request: "build a small shelter", work: "building" });
  await agent.handle(say("Theo", "Ayla, stop and build a small shelter"));
  await until(() => runtime.cancelled.length >= 1);
  assert.ok(takenObjectives(events).includes("Theo: build a small shelter"), takenObjectives(events).join("\n"));
});

test("an open trade and a roll that says no refuse an activity order with the roll's line", async (t) => {
  const { agent, chat, events, logs } = duringTrade(t, { rated: -8, roll: 0.99 });
  chat.reply(BUILD_ORDER, BUILD_ORDER); // a yes under the roll's refusal goes back once; the second stands
  await agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
  assert.deepEqual(takenObjectives(events), []);
  assert.ok(logs.includes(`not taken: Theo rated -8, chance ${CHANCE_AT_MINUS_8} %, rolled no (${JSON.stringify(BUILD_ORDER.request)})`), logs.join("\n"));
});

// Plan 2026-11-08-trading-p2-fixes Task 1.3 (spec D3, D3b): the partner's give hand-off comes before the order it let through.
const COLLECT_LOGS = { step: { skill: "collect_block", block: "oak_log", count: 16 } };
const HANDOFF_GIVE = "hand over 5 bread to Theo (trade)";
const queuedEvents = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "objective" && event.event === "queued" ? [event.text] : []));

test("a build order taken while the trade's give hand-off runs waits below it", async (t) => {
  const runtime = tradingRuntime();
  // The give runs until the test lets it end, whatever the machine's load: a real 800 ms was over before the second
  // line was handled on a busy machine, and the order was then taken on top.
  runtime.durations.drop_item = 1;
  let giveId: string | undefined;
  let endGive = (): void => {};
  const giveMayEnd = new Promise<void>((resolve) => { endGive = resolve; });
  t.after(async () => endGive()); // a failed assert above leaves no wait behind
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    const state = await submit(tool, input);
    if (tool === "drop_item" && state.state !== "refused") giveId = state.actionId;
    return state;
  };
  const wait = runtime.wait.bind(runtime);
  runtime.wait = async (actionId) => {
    if (actionId === giveId) await giveMayEnd;
    return wait(actionId);
  };
  const { agent, chat, action, events } = moodyAgent(t, runtime, 0, 0, { preferences: PREFS });
  chat.reply(ACCEPT, BUILD_ORDER);
  action.reply({ done: "built" });
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await until(() => runtime.submitted.some((call) => call.tool === "drop_item"));
  await agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
  assert.deepEqual(queuedEvents(events), [BUILD_ORDER.request], "queued below the give");
  assert.ok(!takenObjectives(events).includes(`Theo: ${BUILD_ORDER.request}`), "not on top");
  endGive();
  await until(() => finishedEvents(events).some((event) => event.text === BUILD_ORDER.request));
  assert.equal(runtime.cancelled.length, 0, "the give was never aborted");
});

test("a hand-off due while the partner's build order runs goes on top and the build resumes", async (t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action, events } = moodyAgent(t, runtime, 0, 0, { preferences: PREFS });
  const propose = { ...ACCEPT, trade: { ...ACCEPT.trade, action: "propose" } };
  chat.reply(propose, BUILD_ORDER, ACCEPT);
  action.reply(COLLECT_LOGS, { done: "built" });
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await until(() => savedRelations(runtime)[0]?.trades[0]?.state === "proposed");
  await agent.handle(say("Theo", "Ayla, can you build a small shelter right here first?"));
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  await agent.handle(say("Theo", "Ayla, deal"));
  await until(() => runtime.submitted.some((call) => call.tool === "drop_item"));
  assert.ok(runtime.cancelled.length >= 1, "the build's step was set aside for the give");
  const taken = takenObjectives(events);
  assert.ok(taken.indexOf(`own: ${HANDOFF_GIVE}`) > taken.indexOf(`Theo: ${BUILD_ORDER.request}`), taken.join("\n"));
  // Theo pays: the trade ends done, and the build, resumed, answers done.
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "iron_ingot", count: 5 }] };
  await until(() => savedRelations(runtime)[0]?.trades[0]?.state === "done", 4_000);
  await until(() => finishedEvents(events).some((event) => event.text === BUILD_ORDER.request && event.outcome === "done"), 4_000);
});

test("another player's running order still keeps a hand-off below it", async (t) => {
  const runtime = tradingRuntime();
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action, events } = moodyAgent(t, runtime, 0, 0, { preferences: PREFS });
  chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log" }, ACCEPT);
  action.reply(COLLECT_LOGS);
  await agent.handle(say("Steve", "Ayla, collect 16 oak_log"));
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  await agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?"));
  await until(() => queuedEvents(events).includes(HANDOFF_GIVE));
  assert.equal(runtime.cancelled.length, 0, "Steve's step runs on");
});

