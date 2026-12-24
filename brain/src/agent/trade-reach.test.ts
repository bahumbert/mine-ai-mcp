// Tests of the reach of a trade: a speaker 200 blocks away is not gone to, the reach reason goes back to the chat tier once.
import assert from "node:assert/strict";
import test from "node:test";
import { monotonicNow } from "../monotonic-clock.ts";
import { agentFor, clockUntil, noChanceTalkSettings, onClock, others, say, talkOptions } from "./agent-fixtures.test.ts";
import { ACCEPT, chatFromFarAgent, failedIronObjective, ORDER, PREFS, savedRelations, takenObjectives, tradingRuntime } from "./trade-fixtures.test.ts";

/** `failedIronObjective` with Theo a player heard lately (no bot of this brain), `x` blocks away. */
async function failedIronWithPlayer(t: Parameters<typeof failedIronObjective>[0], x: number) {
  const built = await failedIronObjective(t, { otherAgents: others() }, x);
  (built.agent as unknown as { lastHeard: Map<string, number> }).lastHeard.set("theo", monotonicNow());
  return built;
}

test("F10: with a player 200 blocks away a failed objective draws no trading and shows no trade-needs line; at 10 blocks it does", onClock(async (clock, t) => {
  const far = await failedIronWithPlayer(t, 200);
  far.planner.reply({ objective: "gather wood" });
  await clockUntil(clock, () => far.planner.requests.length >= 2);
  assert.doesNotMatch(JSON.stringify(far.planner.requests[1]), /trading items with someone|trade for/u);
  assert.ok(!far.runtime.submitted.some((call) => call.tool === "navigate"), "no walk toward the far partner");
  const near = await failedIronWithPlayer(t, 10);
  near.planner.reply({ objective: "gather wood" });
  await clockUntil(clock, () => near.planner.requests.length >= 2);
  assert.match(JSON.stringify(near.planner.requests[1]), /trade for iron_ingot you could not get: ask Theo/u);
}));

test("3b: an order to trade from an agent 200 blocks away in view is taken (the trade is made at its place); unseen it is not, and the log says why", onClock(async (clock, t) => {
  const seen = chatFromFarAgent(t, 200);
  seen.chat.reply(ORDER);
  await seen.agent.handle(say("Vex", "Ayla, come to me and trade iron"));
  await clockUntil(clock, () => takenObjectives(seen.events).length > 0);
  assert.deepEqual(takenObjectives(seen.events), ["Vex: bring 5 iron_ingot to Vex"]);
  const { events, logs, agent, chat, runtime } = chatFromFarAgent(t, 200);
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 200, y: 64, z: 0 } }] };
  chat.reply(ORDER);
  await agent.handle(say("Vex", "Ayla, come to me and trade iron"));
  await clock.advance(50);
  assert.deepEqual(takenObjectives(events), []);
  assert.ok(logs.some((line) => line.startsWith('not taken: Vex is too far away to trade with ("bring 5 iron_ingot to Vex")')), logs.join("\n"));
}));

test("3b: an agreement an agent of the other-agents list offers from 100 blocks in view is made, not sent back", onClock(async (clock, t) => {
  const { logs, agent, chat } = chatFromFarAgent(t, 100);
  chat.reply(ACCEPT);
  await agent.handle(say("Vex", "Ayla, bread for iron?"));
  await clock.advance(50);
  assert.equal(chat.requests.length, 1, logs.join("\n"));
  assert.ok(!logs.some((line) => line.includes("trade refused")), logs.join("\n"));
}));

test("3b: with a localized chat an order from an agent 200 blocks away in view is not taken, as before", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Vex", position: { x: 200, y: 64, z: 0 } }] };
  const logs: string[] = [];
  const { agent, chat } = agentFor(t, runtime, { preferences: PREFS, settings: noChanceTalkSettings() }, talkOptions({ log: (line) => logs.push(line), localizedChat: { range: 32 } }));
  chat.reply(ORDER);
  await agent.handle(say("Vex", "Ayla, come to me and trade iron"));
  await clock.advance(50);
  assert.ok(logs.some((line) => line.startsWith('not taken: Vex is too far away to trade with ("bring 5 iron_ingot to Vex")')), logs.join("\n"));
}));

test("F10: the same order from an agent 10 blocks away is taken as today", onClock(async (clock, t) => {
  const { events, agent, chat } = chatFromFarAgent(t, 10);
  chat.reply(ORDER);
  await agent.handle(say("Vex", "Ayla, come to me and trade iron"));
  await clockUntil(clock, () => takenObjectives(events).length > 0);
  assert.deepEqual(takenObjectives(events), ["Vex: bring 5 iron_ingot to Vex"]);
}));

test("F10: a player 200 blocks away is still obeyed for a trading order, and an agent far away for any other purpose", onClock(async (clock, t) => {
  const player = chatFromFarAgent(t, 200);
  player.chat.reply({ ...ORDER, request: "give Theo 5 bread" });
  await player.agent.handle(say("Theo", "Ayla, give me 5 bread"));
  await clockUntil(clock, () => takenObjectives(player.events).length > 0);
  assert.deepEqual(takenObjectives(player.events), ["Theo: give Theo 5 bread"]);
  const building = chatFromFarAgent(t, 200);
  building.chat.reply({ ...ORDER, request: "build a hut", work: "building" });
  await building.agent.handle(say("Vex", "Ayla, build a hut"));
  await clockUntil(clock, () => takenObjectives(building.events).length > 0);
  assert.deepEqual(takenObjectives(building.events), ["Vex: build a hut"]);
}));

test("3b: the chat input tells the model an agent speaker out of view cannot be gone to, and a localized chat's agent out of reach too; not an agent in view, not a player", onClock(async (_clock, t) => {
  const far = chatFromFarAgent(t, 200);
  far.chat.reply({ ...ORDER, route: "talk" });
  await far.agent.handle(say("Vex", "Ayla, trade iron?"));
  assert.doesNotMatch(far.chat.requests[0]?.[1]?.content ?? "", /too far away to trade/u, "an agent in view is not refused for its distance");
  const localized = tradingRuntime();
  localized.snapshot = { ...localized.snapshot, players: [{ username: "Vex", position: { x: 200, y: 64, z: 0 } }] };
  const local = agentFor(t, localized, { preferences: PREFS, settings: noChanceTalkSettings() }, talkOptions({ localizedChat: { range: 32 } }));
  local.chat.reply({ ...ORDER, route: "talk" });
  await local.agent.handle(say("Vex", "Ayla, trade iron?"));
  assert.match(local.chat.requests[0]?.[1]?.content ?? "", /Vex is too far away to trade with \(200 blocks away\): do not offer to go to them; they can come to you\./u);
  const near = chatFromFarAgent(t, 10);
  near.chat.reply({ ...ORDER, route: "talk" });
  await near.agent.handle(say("Vex", "Ayla, trade iron?"));
  assert.doesNotMatch(near.chat.requests[0]?.[1]?.content ?? "", /too far away to trade/u);
  const player = chatFromFarAgent(t, 10);
  player.chat.reply({ ...ORDER, route: "talk" });
  await player.agent.handle(say("Theo", "Ayla, trade iron?"));
  assert.doesNotMatch(player.chat.requests[0]?.[1]?.content ?? "", /too far away to trade/u);
  const unseen = chatFromFarAgent(t, 10);
  unseen.runtime.snapshot = { ...unseen.runtime.snapshot, players: [] };
  unseen.chat.reply({ ...ORDER, route: "talk" });
  await unseen.agent.handle(say("Vex", "Ayla, trade iron?"));
  assert.match(unseen.chat.requests[0]?.[1]?.content ?? "", /Vex is too far away to trade with \(out of sight\)/u);
}));

test("F10: a trade with a speaker 200 blocks away goes back to the chat tier once with the reach reason and is then not made", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 200, y: 64, z: 0 } }] };
  const { agent, chat } = agentFor(t, runtime);
  chat.reply(ACCEPT, { ...ACCEPT, say: "Come to me, then.", trade: undefined });
  await agent.handle(say("Theo", "Ayla, bread for iron?"));
  await clockUntil(clock, () => runtime.said.length === 1);
  assert.equal(chat.requests.length, 2);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /Theo is too far away to trade with \(200 blocks away\): no trade from here; say they can come to you/u);
  assert.deepEqual(runtime.said, ["Come to me, then."]);
  assert.deepEqual(savedRelations(runtime), []);
}));

test("F10: a second reach refusal records no trade", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [] };
  const { agent, chat } = agentFor(t, runtime);
  chat.reply(ACCEPT, { ...ACCEPT, say: "Deal anyway." });
  await agent.handle(say("Theo", "Ayla, bread for iron?"));
  await clockUntil(clock, () => runtime.said.length === 1);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /Theo is too far away to trade with \(out of sight\)/u);
  assert.deepEqual(savedRelations(runtime), []);
}));
