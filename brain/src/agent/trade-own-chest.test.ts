// A whole trade paid from the agent's own chest (private ticket #27): the chat, the check, the fetch, the hand-over; and the goal draw that offers it.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { newRelation, withSaid } from "../relations/record.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { transfersOf } from "../testing-containers.ts";
import type { FakeRuntime } from "../testing.ts";
import { until } from "../testing.ts";
import { agentFor, clockUntil, noChanceTalkSettings, onClock, others, say, talkOptions } from "./agent-fixtures.test.ts";
import { ACCEPT, ACCEPT_THEO, duringTrade, heldTrade, MIN, moodyAgent, PREFS, savedRelations, tradingRuntime } from "./trade-fixtures.test.ts";

/** Theo in sight, an empty bag, and 10 bread in a chest 10 blocks away that Ayla placed (or `placedBy` did). */
function breadInChest(placedBy = "Ayla"): FakeRuntime {
  const runtime = tradingRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  runtime.containers = [{ x: 10, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "bread", count: 10 }], placedBy }];
  runtime.succeedEffects.use_container = (input) => {
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, count);
  };
  return runtime;
}

test("a deal on bread that lies in her own chest is agreed, fetched and handed over", async (t) => {
  const runtime = breadInChest();
  const { agent, chat } = moodyAgent(t, runtime, 0, 0, { preferences: PREFS });
  chat.reply(ACCEPT);
  await agent.handle(say("Theo", "Ayla, 5 iron for 5 bread?"));
  assert.match(JSON.stringify(chat.requests[0]), /Your own chests within 64 blocks hold, as you last saw them: 10 bread/u);
  assert.equal(chat.requests.length, 1, "the check sent nothing back");
  await until(() => runtime.submitted.some((call) => call.tool === "drop_item"));
  const calls = runtime.submitted.filter((call) => call.tool === "use_container" || call.tool === "drop_item").map((call) => [call.tool, call.input.operation, JSON.stringify(call.input.items)]);
  const items = JSON.stringify([{ item_name: "bread", count: 5 }]);
  assert.deepEqual(calls, [["use_container", "inspect", undefined], ["use_container", "withdraw", items], ["drop_item", undefined, items]]);
});

test("what a partner left in her chest is counted as paid, and she walks to the chest and takes it out", async (t) => {
  const { runtime, board, agent, chat } = duringTrade(t);
  runtime.simulateInventory = true;
  runtime.succeedEffects.use_container = () => runtime.addItem("iron_ingot", 5);
  chat.reply(ACCEPT_THEO);
  await agent.handle(say("Theo", "Ayla, take the deal"));
  await until(() => heldTrade(agent)?.state === "agreed");
  board.leftInChest("Theo-Ayla-1", "Theo", "Ayla", { x: 10, y: 64, z: 0 }, [{ item: "iron_ingot", count: 5 }]);
  await until(() => runtime.submitted.some((call) => call.input.operation === "withdraw"));
  assert.deepEqual(runtime.submitted.find((call) => call.input.operation === "withdraw")?.input, { operation: "withdraw", x: 10, y: 64, z: 0, items: [{ item_name: "iron_ingot", count: 5 }] });
  assert.deepEqual(heldTrade(agent)?.received, [{ item: "iron_ingot", count: 5 }]);
  assert.ok(runtime.submitted.findIndex((call) => call.tool === "drop_item") < runtime.submitted.findIndex((call) => call.tool === "use_container"), "her own side went first");
  const relations = (agent as unknown as { relations: AgentRelations }).relations;
  await until(() => !relations.trades.busy());
});

test("a side left only in part is counted once: what she takes out of her chest pays nothing again", onClock(async (clock, t) => {
  const { runtime, board, agent, chat } = duringTrade(t);
  runtime.simulateInventory = true;
  runtime.succeedEffects.use_container = () => runtime.addItem("iron_ingot", 3);
  chat.reply(ACCEPT_THEO);
  await agent.handle(say("Theo", "Ayla, take the deal"));
  await clockUntil(clock, () => heldTrade(agent)?.state === "agreed");
  board.leftInChest("Theo-Ayla-1", "Theo", "Ayla", { x: 10, y: 64, z: 0 }, [{ item: "iron_ingot", count: 3 }]);
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "use_container"), 6 * MIN);
  await clock.advance(10_000); // the ticks that see the bag after the fetch
  assert.deepEqual([heldTrade(agent)?.state, heldTrade(agent)?.received], ["agreed", [{ item: "iron_ingot", count: 3 }]]);
}));

for (const [when, handsRest] of [
  ["while she empties her chest", (rest: () => void) => rest()],
  ["the moment she has emptied it", (rest: () => void, clock: FakeClock) => void clock.sleep(20).then(rest)],
] as const) {
  test(`the rest of a side handed over ${when} is counted beside what she takes out`, onClock(async (clock, t) => {
    const { runtime, board, agent, chat } = duringTrade(t);
    runtime.simulateInventory = true;
    runtime.succeedEffects.use_container = () => {
      runtime.addItem("iron_ingot", 3);
      handsRest(() => runtime.addItem("iron_ingot", 2), clock);
    };
    chat.reply(ACCEPT_THEO);
    await agent.handle(say("Theo", "Ayla, take the deal"));
    await clockUntil(clock, () => heldTrade(agent)?.state === "agreed");
    board.leftInChest("Theo-Ayla-1", "Theo", "Ayla", { x: 10, y: 64, z: 0 }, [{ item: "iron_ingot", count: 3 }]);
    await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "use_container"), 6 * MIN);
    await clock.advance(10_000);
    assert.deepEqual(heldTrade(agent)?.received, [{ item: "iron_ingot", count: 5 }]);
  }));
}

/** Ayla owes Theo 8 bread, which lies in her own chest, and Bruno, beside her, owes her 5: both agreed, and she sets out for the chest. */
async function owedByBruno(clock: FakeClock, t: Parameters<typeof agentFor>[0], prepare?: (runtime: FakeRuntime) => void) {
  const runtime = breadInChest();
  prepare?.(runtime);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "apple", count: 2 }], players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }, { username: "Bruno", position: { x: 1, y: 64, z: 0 } }] };
  const { agent } = agentFor(t, runtime, { settings: noChanceTalkSettings() }, talkOptions({ otherAgents: others("Vex"), random: () => 0 }));
  await clock.advance(1_000);
  const { relations } = agent as unknown as { relations: AgentRelations };
  await relations.ownStock(runtime.snapshot);
  const agree = (partner: string, trade: object) => relations.decided({ say: "", route: "talk", request: "", trade } as Parameters<AgentRelations["decided"]>[0], partner, runtime.snapshot, { heardAt: Date.now() });
  await agree("Bruno", { action: "accept", give: [{ item: "apple", count: 2 }], get: [{ item: "bread", count: 5 }], first: "them" });
  await agree("Theo", { action: "accept", give: [{ item: "bread", count: 8 }], get: [{ item: "iron_ingot", count: 4 }], first: "me" });
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "use_container"), MIN);
  return { runtime, bruno: () => relations.book.trades().find((trade) => trade.partner === "Bruno") };
}

test("bread she takes from her own chest for Theo pays nothing of the bread Bruno, beside her, owes her", onClock(async (clock, t) => {
  const { bruno } = await owedByBruno(clock, t);
  await clock.advance(5_000);
  assert.deepEqual([bruno()?.state, bruno()?.received], ["agreed", []]);
}));

/** A call of 3 s on the fake clock, in polls (one per step of 50 ms): ticks read the bag while it runs. */
const THREE_SECONDS = 3_000 / 50;
const FIVE_BREAD = [{ item: "bread", count: 5 }];

for (const [how, ends] of [
  ["goes well", undefined],
  ["is cut by the reflex", { error: "preempted by the combat reflex", status: "cancelled" }],
  ["finds no way", { error: "[CONTAINER_UNREACHABLE] Pathfinder could not reach the container: no path." }],
] as const) {
  test(`Bruno's 5 bread, handed over on her way to her chest for Theo's, are his payment at once, also when the way ${how}`, onClock(async (clock, t) => {
    const { runtime, bruno } = await owedByBruno(clock, t, (fake) => {
      fake.durations.use_container = THREE_SECONDS;
      if (ends !== undefined) fake.failNext.use_container = ends;
    });
    runtime.addItem("bread", 5);
    await clock.advance(1_500);
    const onTheWay = bruno()?.received;
    await clock.advance(15_000);
    assert.deepEqual([onTheWay, bruno()?.received], [FIVE_BREAD, FIVE_BREAD]);
  }));
}

for (const { how, takes, ends, read = true } of [
  { how: "that gives all 8", takes: 8 },
  { how: "that gives 3 of 8", takes: 3, ends: { error: "[CONTAINER_BATCH_INCOMPLETE] bread 3/8", status: "partial", result: transfersOf([{ item: "bread", requested: 8, transferred: 3 }]) } },
  { how: "the reflex cuts after 3 of 8", takes: 3, ends: { error: "preempted by the combat reflex", status: "cancelled" } },
  { how: "the reflex cuts before it took any", takes: 0, ends: { error: "preempted by the combat reflex", status: "cancelled" } },
  { how: "the reflex cuts, with the chest's record not read", takes: 0, ends: { error: "preempted by the combat reflex", status: "cancelled" }, read: false },
] as const) {
  test(`2 of Bruno's 5 bread handed over beside a withdrawal ${how} are his payment, the chest's are not`, onClock(async (clock, t) => {
    let withdrawals = 0;
    const { bruno } = await owedByBruno(clock, t, (runtime) => {
      const submit = runtime.submit.bind(runtime);
      const fromChest = () => {
        runtime.addItem("bread", takes);
        runtime.containers = [{ ...runtime.containers[0]!, items: [{ item: "bread", count: 10 - takes }] }];
        if (!read) runtime.knownContainers = async () => { throw new Error("busy"); };
      };
      runtime.submit = async (tool, input) => {
        if (tool === "use_container" && input.operation === "withdraw" && withdrawals++ === 0) {
          runtime.durations.use_container = THREE_SECONDS;
          runtime.addItem("bread", 2);
          if (ends !== undefined) runtime.failNext.use_container = { ...ends, effect: fromChest };
        }
        return submit(tool, input);
      };
    });
    await clock.advance(10_000);
    assert.deepEqual([withdrawals > 0, bruno()?.received], [true, [{ item: "bread", count: 2 }]]);
  }));
}

test("a deal on bread in another bot's chest is sent back and never agreed", async (t) => {
  const runtime = breadInChest("Theo");
  const { agent, chat } = moodyAgent(t, runtime, 0, 0, { preferences: PREFS });
  chat.reply(ACCEPT, { ...ACCEPT, say: "I have none.", trade: undefined });
  await agent.handle(say("Theo", "Ayla, 5 iron for 5 bread?"));
  assert.doesNotMatch(JSON.stringify(chat.requests[0]), /Your own chests/u);
  assert.match(JSON.stringify(chat.requests[1]), /you carry 0 bread, not 5/u);
  assert.deepEqual(savedRelations(runtime)[0]?.trades ?? [], []);
});

test("a need Theo said is offered from her chest: in the goal draw, then in the talk", onClock(async (clock, t) => {
  const runtime = breadInChest();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 30, y: 64, z: 0 } }] };
  runtime.durations.navigate = 5;
  // No chance opening: words reach a bot in view at any distance, and one would take Theo before her routine does.
  const { agent, planner, chat } = agentFor(t, runtime, { goal: "Forge an iron kit.", settings: noChanceTalkSettings() }, talkOptions({ otherAgents: others("Theo"), random: () => 0 }));
  const relations = (agent as unknown as { relations: AgentRelations }).relations;
  relations.book.load([withSaid(newRelation("Theo", Date.now(), 0), [], [{ item: "bread", count: 3 }], Date.now() - MIN)]);
  planner.reply({ objective: "offer Theo some bread", for: "trading" });
  chat.reply({ open: true, to: ["Theo"], topic: "bread", length: "short", say: "Theo, want some bread?" });
  await clockUntil(clock, () => planner.requests.length >= 1);
  assert.match(JSON.stringify(planner.requests[0]), /they need bread; you have 10: you could offer it for something you want/u);
  await clockUntil(clock, () => agent.conversation?.kind === "social");
  assert.match(JSON.stringify(chat.requests[0]), /offer them your bread: they said they need it/u);
}));
