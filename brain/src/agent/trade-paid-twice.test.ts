// Tests that nothing is paid twice or for nothing around a trade: a line that repeats a done trade is no give order, and a give step that wants something back is no gift.
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "../actions.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { Objective } from "../mind.ts";
import { stepGiveRefusal, swapMeant } from "../relations/order-refusal.ts";
import { until } from "../testing.ts";
import { say } from "./agent-fixtures.test.ts";
import { ACCEPT_THEO, GIVE_STEPS, PREFS, moodyAgent, takenObjectives, tradingRuntime, withAgreedTrade } from "./trade-fixtures.test.ts";

const finishedEvents = (events: BrainEvent[]) => events.flatMap((event) => (event.kind === "objective" && event.event === "finished" ? [event] : []));
const giveStep = (over: Record<string, unknown> = {}) => ({ step: { skill: "give_item", player: "Theo", item: "bread", count: 5, ...over } });
const tosses = (runtime: ReturnType<typeof tradingRuntime>) => runtime.submitted.filter((call) => call.tool === "drop_item").length;

// Live t27c (2026-12-22 00:36:52): Ayla had handed over 8 oak_log while her model answered; its line accepted the same trade again and its order gave 8 more.
for (const work of ["none", "trading"]) {
  test(`a line repeating a trade done while the model answered is no order to hand it over again (work: ${work})`, async (t) => {
    const { runtime, agent, chat, action, events, logs, relations, id } = await withAgreedTrade(t);
    const release = chat.hold();
    chat.reply({ ...ACCEPT_THEO, route: "act", request: "trade 5 bread for 5 iron_ingot", work });
    action.reply(...GIVE_STEPS);
    const handling = agent.handle(say("Theo", "I am ready when you are, Ayla."));
    await until(() => chat.requests.length === 2);
    await relations.book.update("Theo", (r) => ({ ...r, trades: r.trades.map((trade) => ({ ...trade, state: "done" as const, endedAt: Date.now() })) }));
    release();
    await handling;
    assert.deepEqual(takenObjectives(events).filter((line) => line.startsWith("Theo:")), []);
    assert.ok(logs.includes(`not taken: the line repeats trade ${id} with Theo, which is done ("trade 5 bread for 5 iron_ingot")`), logs.join("\n"));
    assert.equal(tosses(runtime), 0);
  });
}

/** Ayla on her own goal, whose first step is `step`. */
function onOwnGoal(t: Parameters<typeof moodyAgent>[0], step: object, second: object = { done: "given" }) {
  const runtime = tradingRuntime();
  const built = moodyAgent(t, runtime, 0, 0, { preferences: PREFS, goal: "forge a sword" });
  built.planner.reply({ objective: "get a sword" });
  built.action.reply(step, second);
  return { runtime, ...built };
}

// Live t27d (2026-12-22 08:48:01, 08:56:51): "I'll offer my beef for his iron" was a give step, and 8 cooked_beef went for nothing, twice.
test("a give step of an own goal that wants something back hands nothing over and ends the objective saying what to trade", async (t) => {
  const { runtime, events } = onOwnGoal(t, giveStep({ in_return: "iron_ingot" }));
  await until(() => finishedEvents(events).length > 0);
  const [ended] = finishedEvents(events);
  assert.equal(ended?.outcome, "failed");
  assert.equal(ended?.detail, "you want iron_ingot back for 5 bread, and a give gets nothing back: agree a trade with Theo in talk, or give it for nothing");
  assert.equal(tosses(runtime), 0);
});

for (const [name, over] of [["says nothing is wanted back", { in_return: "Nothing" }], ["leaves the field out", {}], ["sends null", { in_return: null }]] as const) {
  test(`a give step of an own goal that ${name} is a gift and runs`, async (t) => {
    const { runtime } = onOwnGoal(t, giveStep(over));
    await until(() => tosses(runtime) === 1);
  });
}

test("another player's order to give runs whatever the step wants back", async (t) => {
  const runtime = tradingRuntime();
  const { agent, chat, action } = moodyAgent(t, runtime, 0, 0, { preferences: PREFS });
  chat.reply({ say: "On it.", route: "act", request: "give Theo 5 bread", work: "none" });
  action.reply(giveStep({ in_return: "iron_ingot" }), { done: "given" });
  await agent.handle(say("Steve", "Ayla, give Theo 5 bread, he has iron for you"));
  await until(() => tosses(runtime) === 1);
});

const OWN: Objective = { text: "get a sword", requester: null, purpose: null };
const give = (item: string, count: number, wanted?: string): Step => ({ skill: "give_item", player: "Theo", item, count, ...(wanted !== undefined && { in_return: wanted }) });

test("an own goal's give of what the agreed trade still owes runs, though it wants the other side back; more than that does not", async (t) => {
  const { relations, id } = await withAgreedTrade(t);
  assert.deepEqual([stepGiveRefusal(relations, OWN, give("bread", 5)), swapMeant(relations, OWN, give("bread", 5, "iron_ingot"))], [null, null]);
  assert.equal(stepGiveRefusal(relations, OWN, give("bread", 6)), `[GIVE_OUTSIDE_TRADE] not given: Theo and I have trade ${id} open; its hand-off is how items move between us, which owes 5 bread more`);
});

test("a side already handed over is not given again by an own goal while the partner still owes theirs; a gift of something else runs", async (t) => {
  const { relations, id } = await withAgreedTrade(t);
  await relations.book.update("Theo", (r) => ({ ...r, trades: r.trades.map((trade) => ({ ...trade, state: "i_gave" as const, gaveAt: Date.now() })) }));
  assert.equal(stepGiveRefusal(relations, OWN, give("bread", 1)), `[GIVE_OUTSIDE_TRADE] not given: Theo and I have trade ${id} open; its hand-off is how items move between us`);
  assert.equal(stepGiveRefusal(relations, OWN, give("oak_log", 1)), null);
});

test("without relations no trade can be agreed: a give that wants something back runs", () => {
  assert.equal(swapMeant(null, OWN, give("bread", 5, "iron_ingot")), null);
});
