// Tests of the reach of a trade: a speaker 200 blocks away is not gone to, the reach reason goes back to the chat tier
// once; and of the place a trade line to a bot carries, and how long a told one is kept.
import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, AgentOptions } from "../agent.ts";
import type { Inbox } from "../inbox.ts";
import type { ChatLine } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { TradeBoard } from "../relations/board.ts";
import { placeSaid, withPlaceSaid } from "../relations/places.ts";
import { agentFor, clockUntil, noChanceTalkSettings, onClock, others, say, talkOptions, type Scope } from "./agent-fixtures.test.ts";
import type { TradePlaces } from "./talk-setup.ts";
import { ACCEPT, chatFromFarAgent, failedIronObjective, ORDER, PREFS, savedRelations, takenObjectives, THEO_OFFER, tradingRuntime } from "./trade-fixtures.test.ts";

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

const tradePlaces = (agent: Agent): TradePlaces => (agent as unknown as { tradePlaces: TradePlaces }).tradePlaces;
const ownLines = (agent: Agent): string[] => (agent as unknown as { history: ChatLine[] }).history.filter((line) => line.speaker === "Ayla").map((line) => line.text);
/** A place a model copied from a line it read. */
const COPIED = " (I am at 999 1 999)";
const HERE = " (I am at 0 64 0)";
const reply = (spoken: string, action?: "propose" | "accept" | "decline" | "cancel", first: "me" | "them" = "me") => ({
  spoken_to: ["Ayla"], say: spoken, route: "talk", request: "",
  ...(action !== undefined && { trade: action === "propose" || action === "accept" ? { ...ACCEPT.trade, action, first } : { action, give: [], get: [] } }),
});

test("8a: a reply to a bot carries my place only when it proposes or accepts a swap, and never the one the model copied", onClock(async (clock, t) => {
  const here = { x: 0, y: 64, z: 0 };
  for (const [action, sent, mine] of [
    ["propose", `Deal.${HERE}`, here], ["accept", `Deal.${HERE}`, here],
    [undefined, "Deal.", null], ["decline", "Deal.", null], ["cancel", "Deal.", null],
  ] as const) {
    const { agent, chat, runtime } = chatFromFarAgent(t, 100);
    chat.reply(reply(`Deal.${COPIED}`, action));
    await agent.handle(say("Vex", "Ayla, bread for iron?"));
    await clockUntil(clock, () => runtime.said.length === 1);
    assert.deepEqual(runtime.said, [sent], String(action));
    assert.deepEqual(ownLines(agent), ["Deal."], String(action));
    assert.deepEqual(tradePlaces(agent).places.mine("Vex"), mine, String(action));
  }
}));

test("8a: to a player, and to a bot with a localized chat, a swap line is as the model wrote it", onClock(async (clock, t) => {
  const playerRuntime = tradingRuntime();
  const player = agentFor(t, playerRuntime, {}, { otherAgents: others("Vex") });
  const localized = tradingRuntime();
  localized.snapshot = { ...localized.snapshot, players: [{ username: "Vex", position: { x: 10, y: 64, z: 0 } }] };
  const local = agentFor(t, localized, { preferences: PREFS, settings: noChanceTalkSettings() }, talkOptions({ localizedChat: { range: 32 } }));
  for (const [{ agent, chat }, runtime, speaker] of [[player, playerRuntime, "Theo"], [local, localized, "Vex"]] as const) {
    chat.reply(reply(`Deal.${COPIED}`, "accept"));
    await agent.handle(say(speaker, "Ayla, bread for iron?"));
    await clockUntil(clock, () => runtime.said.length === 1);
    assert.deepEqual(runtime.said, [`Deal.${COPIED}`], speaker);
    assert.deepEqual(ownLines(agent), [`Deal.${COPIED}`], speaker);
    assert.equal(tradePlaces(agent).places.mine(speaker), null, speaker);
  }
}));

test("8a: with relations off, a reply to a bot still loses the place the model copied", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  const settings = noChanceTalkSettings();
  const { agent, chat } = agentFor(t, runtime, { settings: { ...settings, relations: { ...settings.relations, enabled: false } } }, talkOptions());
  chat.reply(reply(`Hi.${COPIED}`));
  await agent.handle(say("Vex", "Ayla, hello"));
  await clockUntil(clock, () => runtime.said.length === 1);
  assert.deepEqual(runtime.said, ["Hi."]);
}));

/** Ayla's own objective failed for iron and now she trades with Theo, `x` blocks away, Bruno 4 away; resolves once she spoke. */
async function tradingWith(clock: Parameters<typeof clockUntil>[0], t: Scope, extra: Partial<AgentOptions> = {}, x = 30) {
  const built = await failedIronObjective(t, { otherAgents: others("Theo", "Bruno"), ...extra }, x, [{ username: "Bruno", position: { x: 4, y: 64, z: 0 } }]);
  (built.agent as unknown as { lastHeard: Map<string, number> }).lastHeard.set("theo", monotonicNow());
  built.planner.reply({ objective: "ask Theo for iron", for: "trading" });
  built.chat.reply({ open: true, to: ["Theo"], topic: "iron", length: "short", say: `Theo, want to trade?${COPIED}` });
  await clockUntil(clock, () => built.runtime.said.length === 1);
  return built;
}

test("8a: the opening that asks a bot, and each later line to it while the ask is carried, carry my place; a line to another bot does not", onClock(async (clock, t) => {
  const { agent, chat, runtime } = await tradingWith(clock, t);
  const here = () => withPlaceSaid("", runtime.snapshot.position);
  assert.deepEqual(runtime.said, [`Theo, want to trade?${here()}`]);
  assert.deepEqual(tradePlaces(agent).places.mine("Theo"), placeSaid(here()), "kept as told to Theo");
  assert.equal(tradePlaces(agent).live("theo"), "asking", "the ask is carried");
  chat.reply(reply("Some iron, if you can."), reply(`Not now.${COPIED}`));
  await agent.handle(say("Theo", "Ayla, what do you need?"));
  await clockUntil(clock, () => runtime.said.length === 2);
  assert.equal(runtime.said[1], `Some iron, if you can.${here()}`);
  await agent.handle(say("Bruno", "Ayla, what are you doing?"));
  await clockUntil(clock, () => runtime.said.length === 3);
  assert.equal(runtime.said[2], "Not now.");
  assert.deepEqual(ownLines(agent), ["Theo, want to trade?", "Some iron, if you can.", "Not now."]);
}));

test("8a: an opening that asks a player, or a bot with a localized chat, is as the model wrote it", onClock(async (clock, t) => {
  const player = await tradingWith(clock, t, { otherAgents: others() }, 10);
  const local = await tradingWith(clock, t, { localizedChat: { range: 32 } }, 10);
  for (const built of [player, local]) {
    assert.deepEqual(built.runtime.said, [`Theo, want to trade?${COPIED}`]);
    assert.equal(tradePlaces(built.agent).places.mine("Theo"), null);
  }
}));

/** Ayla, polling every half second, with Vex (a bot) 100 blocks away. */
function placesAgent(t: Scope, extra: Partial<AgentOptions> = {}) {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Vex", position: { x: 100, y: 64, z: 0 } }] };
  return { runtime, ...agentFor(t, runtime, { preferences: PREFS, settings: noChanceTalkSettings() }, talkOptions({ pollMs: 500, ...extra })) };
}

test("8a: a place is live while the talk with its bot is on, a trade or an offer is open with it, or a line of it waits", onClock(async (clock, t) => {
  const board = new TradeBoard();
  const { agent, chat } = placesAgent(t, { tradeBoard: board });
  const { live } = tradePlaces(agent);
  assert.equal(live("vex"), null);
  const release = (agent as unknown as { inbox: Inbox }).inbox.hold("Vex");
  assert.equal(live("vex"), "asking", "its line is being answered");
  release();
  assert.equal(live("vex"), null);
  board.post({ ...THEO_OFFER, proposer: "Vex", id: "Vex-Ayla-1" });
  assert.equal(live("vex"), "open", "its offer is open");
  board.withdraw("Vex-Ayla-1");
  chat.reply(reply("Hi."), { gist: "Said hello." });
  await agent.handle(say("Vex", "Ayla, hello"));
  assert.equal(live("vex"), "talk", "the talk with it is on");
  await clockUntil(clock, () => agent.conversation === null, 200_000);
  assert.equal(live("vex"), null);
}));

test("8a: the places stay while the wait for a bot's payment runs, are gone 5 s after the trade closes, and a later talk brings none back", onClock(async (clock, t) => {
  const { agent, chat, runtime } = placesAgent(t);
  const { places } = tradePlaces(agent);
  chat.reply(reply("Deal, you first.", "accept", "them"), { gist: "Agreed." });
  await agent.handle(say("Vex", "Ayla, bread for iron?"));
  await clockUntil(clock, () => runtime.said.length === 1);
  places.told("Vex", { x: 100, y: 64, z: 0 });
  // Past the talk's silence and the time its bot's next line is not taken up: only the trade holds the places now.
  await clockUntil(clock, () => agent.conversation === null, 200_000);
  await clock.advance(61_000);
  assert.deepEqual([places.of("Vex"), places.mine("Vex")], [{ x: 100, y: 64, z: 0 }, { x: 0, y: 64, z: 0 }]);
  chat.reply(reply("Never mind then.", "cancel"), { gist: "Dropped it." });
  await agent.handle(say("Vex", "Ayla, forget it"));
  await clockUntil(clock, () => savedRelations(runtime)[0]?.trades[0]?.state === "cancelled");
  // The talk that dropped the trade is still on: the places go all the same.
  await clock.advance(6_000);
  assert.notEqual(agent.conversation, null);
  assert.deepEqual([places.of("Vex"), places.mine("Vex")], [null, null]);
  const said = runtime.said.length;
  chat.reply(reply("Hi again."));
  await agent.handle(say("Vex", "Ayla, hello"));
  await clockUntil(clock, () => runtime.said.length > said);
  assert.equal(runtime.said.at(-1), "Hi again.");
  assert.deepEqual([places.of("Vex"), places.mine("Vex")], [null, null]);
}));
