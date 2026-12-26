// A whole trade paid from the agent's own chest (private ticket #27): the chat, the check, the fetch, the hand-over; and the goal draw that offers it.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { newRelation, withSaid } from "../relations/record.ts";
import type { FakeRuntime } from "../testing.ts";
import { until } from "../testing.ts";
import { agentFor, clockUntil, onClock, others, say, talkOptions } from "./agent-fixtures.test.ts";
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
  const calls = runtime.submitted.filter((call) => call.tool === "use_container" || call.tool === "drop_item").map((call) => [call.tool, JSON.stringify(call.input.items)]);
  const items = JSON.stringify([{ item_name: "bread", count: 5 }]);
  assert.deepEqual(calls, [["use_container", items], ["drop_item", items]]);
});

test("what a partner left in her chest is counted as paid, and she walks to the chest and takes it out", async (t) => {
  const { runtime, board, agent, chat } = duringTrade(t);
  runtime.simulateInventory = true;
  runtime.succeedEffects.use_container = () => runtime.addItem("iron_ingot", 5);
  chat.reply(ACCEPT_THEO);
  await agent.handle(say("Theo", "Ayla, take the deal"));
  await until(() => heldTrade(agent)?.state === "agreed");
  board.leftInChest("Theo-Ayla-1", "Theo", "Ayla", { x: 10, y: 64, z: 0 }, [{ item: "iron_ingot", count: 5 }]);
  await until(() => runtime.submitted.some((call) => call.tool === "use_container"));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "use_container")?.input, { operation: "withdraw", x: 10, y: 64, z: 0, items: [{ item_name: "iron_ingot", count: 5 }] });
  assert.deepEqual(heldTrade(agent)?.received, [{ item: "iron_ingot", count: 5 }]);
  assert.ok(runtime.submitted.findIndex((call) => call.tool === "drop_item") < runtime.submitted.findIndex((call) => call.tool === "use_container"), "her own side went first");
  const relations = (agent as unknown as { relations: AgentRelations }).relations;
  await until(() => !relations.trades.busy());
});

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
  const { agent, planner, chat } = agentFor(t, runtime, { goal: "Forge an iron kit." }, talkOptions({ otherAgents: others("Theo"), random: () => 0 }));
  const relations = (agent as unknown as { relations: AgentRelations }).relations;
  relations.book.load([withSaid(newRelation("Theo", Date.now(), 0), [], [{ item: "bread", count: 3 }], Date.now() - MIN)]);
  planner.reply({ objective: "offer Theo some bread", for: "trading" });
  chat.reply({ open: true, to: ["Theo"], topic: "bread", length: "short", say: "Theo, want some bread?" });
  await clockUntil(clock, () => planner.requests.length >= 1);
  assert.match(JSON.stringify(planner.requests[0]), /they need bread; you have 10: you could offer it for something you want/u);
  await clockUntil(clock, () => agent.conversation?.kind === "social");
  assert.match(JSON.stringify(chat.requests[0]), /offer them your bread: they said they need it/u);
}));
