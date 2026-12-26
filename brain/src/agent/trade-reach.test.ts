// Tests of the reach of a trade: a speaker 200 blocks away is not gone to, the reach reason goes back to the chat tier
// once; whom the goal's trade hint names, however far; and of the place a trade line to a bot carries, and how long a
// told one is kept.
import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, AgentOptions } from "../agent.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { Inbox } from "../inbox.ts";
import { memoryNote } from "../memory.ts";
import type { ChatLine } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { TradeBoard } from "../relations/board.ts";
import { placeSaid, withPlaceSaid } from "../relations/places.ts";
import { newRelation, withSaid } from "../relations/record.ts";
import { wild } from "../test-support/drop-fixtures.ts";
import { agentFor, clockUntil, noChanceTalkSettings, onClock, others, say, talkOptions, type Scope } from "./agent-fixtures.test.ts";
import { takeMessage } from "./chat-routing.ts";
import type { TradePlaces } from "./talk-setup.ts";
import { ACCEPT, acquaintanceNotes, chatFromFarAgent, failedIronObjective, goalCall as goalInput, ORDER, PREFS, savedRelations, takenObjectives, smallHomeNote, THEO_OFFER, tradingRuntime } from "./trade-fixtures.test.ts";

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
  seen.chat.reply(ORDER, ORDER); // trading with no terms goes back once
  await seen.agent.handle(say("Vex", "Ayla, come to me and trade iron"));
  await clockUntil(clock, () => takenObjectives(seen.events).length > 0);
  assert.deepEqual(takenObjectives(seen.events), ["Vex: bring 5 iron_ingot to Vex"]);
  const { events, logs, agent, chat, runtime } = chatFromFarAgent(t, 200);
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 200, y: 64, z: 0 } }] };
  chat.reply(ORDER, ORDER);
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
  chat.reply(ORDER, ORDER); // trading with no terms goes back once
  await agent.handle(say("Vex", "Ayla, come to me and trade iron"));
  await clock.advance(50);
  assert.ok(logs.some((line) => line.startsWith('not taken: Vex is too far away to trade with ("bring 5 iron_ingot to Vex")')), logs.join("\n"));
}));

test("F10: the same order from an agent 10 blocks away is taken as today", onClock(async (clock, t) => {
  const { events, agent, chat } = chatFromFarAgent(t, 10);
  chat.reply(ORDER, ORDER); // trading with no terms goes back once
  await agent.handle(say("Vex", "Ayla, come to me and trade iron"));
  await clockUntil(clock, () => takenObjectives(events).length > 0);
  assert.deepEqual(takenObjectives(events), ["Vex: bring 5 iron_ingot to Vex"]);
}));

test("F10: a player 200 blocks away is still obeyed for a trading order, and an agent far away for any other purpose", onClock(async (clock, t) => {
  const player = chatFromFarAgent(t, 200);
  player.chat.reply({ ...ORDER, request: "give Theo 5 bread" }, { ...ORDER, request: "give Theo 5 bread" });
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

// Wild trade Task 10: one trade line at the goal, naming acquaintances, for a failed get or a house material trading is worth it for.
const HATES_WOOD = { loves: [], likes: [], dislikes: [], hates: ["woodcutting" as const] };
const OPENING = { open: true, to: ["Theo"], topic: "trade", length: "short", say: "Theo, want to trade?" };
/**
 * A bot whose small home has no door, that hates cutting wood; Theo is another bot of this brain, `x` blocks away (null:
 * out of view), an acquaintance when `known`.
 */
function doorShort(t: Scope, { x = 30, known = true, extra = {} }: { readonly x?: number | null; readonly known?: boolean; readonly extra?: Partial<AgentOptions> } = {}) {
  const runtime = tradingRuntime();
  runtime.recipes = { oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] }, oak_door: { makes: 3, needs: [{ item: "oak_planks", count: 6 }] } };
  runtime.dropSources = { oak_log: [wild("oak_log")] };
  runtime.notDropped = new Set([...runtime.notDropped, "oak_door"]);
  runtime.blockTags = { oak_log: ["logs"] };
  runtime.itemFamilies = { wooden_door: ["oak_door"] };
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: x === null ? null : { x, y: 64, z: 0 } }] };
  runtime.notes = [...(known ? acquaintanceNotes("Theo") : []), smallHomeNote()];
  const built = agentFor(t, runtime, { goal: "Look after your home.", preferences: HATES_WOOD, settings: noChanceTalkSettings() }, talkOptions({ otherAgents: others("Theo"), random: () => 0, ...extra }));
  return { runtime, ...built };
}

test("a small home with no door and a hated trade of its own: the goal is told to trade with an acquaintance, and trading is drawn", onClock(async (clock, t) => {
  const { planner } = doorShort(t);
  planner.reply({ objective: "gather stone" });
  const prompt = await goalInput(clock, planner);
  assert.match(prompt, /trade for 1 oak_door \(you hate cutting wood\): ask Theo \(you have no strong feeling about Theo; 30 blocks away, talked 0 min ago; not known whether they have oak_door\); you could give 10 bread/u);
  assert.match(prompt, /feel most like [^.]*trading items with someone/u);
}));

test("with no acquaintance, or with the chat mod, a small home with no door gives no trade line", onClock(async (clock, t) => {
  for (const [name, over] of [["a bot in view never talked with", { known: false }], ["the chat mod", { extra: { localizedChat: { range: 64 } } }]] as const) {
    const { planner } = doorShort(t, over);
    planner.reply({ objective: "gather stone" });
    assert.doesNotMatch(await goalInput(clock, planner), /trade for/u, name);
  }
}));

test("an objective drawn from the line asks the far acquaintance for the door the home lacks, from where it stands", onClock(async (clock, t) => {
  const { planner, chat, agent, runtime } = doorShort(t, { x: null });
  planner.reply({ objective: "ask Theo to help with my house", for: "trading" });
  chat.reply(OPENING);
  assert.match(await goalInput(clock, planner), /ask Theo \(you have no strong feeling about Theo; out of sight, talked 0 min ago; not known whether they have oak_door\)/u);
  await clockUntil(clock, () => agent.conversation?.kind === "social", 90_000);
  assert.match(JSON.stringify(chat.requests[0]), /ask for oak_door/u);
  assert.ok(!runtime.submitted.some((call) => call.tool === "navigate"), "said from where it stands");
}));

test("after two asks an acquaintance never answered, it is not named for those items and no trading is drawn", onClock(async (clock, t) => {
  const { planner, chat } = doorShort(t);
  planner.reply({ objective: "ask Theo for a door", for: "trading" }, { objective: "ask Theo for a door again", for: "trading" }, { objective: "gather stone" });
  chat.reply(OPENING, OPENING);
  // Each silent talk has its own wait: the second goal input follows the first miss, the third the refusal.
  assert.match(await goalInput(clock, planner, 2), /ask Theo \(/u, "one silence is a miss: still named");
  assert.doesNotMatch(await goalInput(clock, planner, 3), /trade for|feel most like [^.]*trading/u);
}));

test("a player is offered what they said they need, and asked for what the objective names, never for the house's materials, which stay in the offer", onClock(async (clock, t) => {
  for (const [objective, intent] of [
    ["trade my bread with Steve", /You came to offer them your bread: they said they need it/u],
    ["trade with Steve", /You came to offer them your bread: they said they need it/u],
    ["trade Steve for iron ingots", /You came to trade: ask for iron_ingot, offer some of 10 bread, 5 oak_planks/u],
  ] as const) {
    const { planner, chat, agent, runtime } = doorShort(t);
    runtime.snapshot = { ...runtime.snapshot, players: [...runtime.snapshot.players, { username: "Steve", position: { x: 5, y: 64, z: 0 } }], inventory: [{ name: "bread", count: 10 }, { name: "oak_planks", count: 5 }] };
    runtime.notes.push(memoryNote({ kind: "relation", relation: withSaid(newRelation("Steve", Date.now(), 0), [], [{ item: "bread", count: 3 }], Date.now()) }));
    (agent as unknown as { lastHeard: Map<string, number> }).lastHeard.set("steve", monotonicNow());
    planner.reply({ objective, for: "trading" });
    chat.reply({ ...OPENING, to: ["Steve"] });
    await clockUntil(clock, () => chat.requests.length >= 1, 90_000);
    assert.match(JSON.stringify(chat.requests[0]), intent, objective);
  }
}));

test("a player in reach keeps today's line beside the one naming an acquaintance", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 30, y: 64, z: 0 } }, { username: "Steve", position: { x: 5, y: 64, z: 0 } }] };
  // No block or recipe for any house material: nothing of the house is worth a trade here, so only the failed get is wanted.
  runtime.dropSources = {};
  runtime.notDropped = new Set([...runtime.notDropped, "spruce_stairs", "spruce_slab", "oak_planks", "oak_log", "oak_door", "cobblestone"]);
  runtime.notes = acquaintanceNotes("Theo");
  const { agent, planner, action } = agentFor(t, runtime, { goal: "Forge an iron kit.", settings: noChanceTalkSettings() }, talkOptions({ otherAgents: others("Theo"), random: () => 0 }));
  (agent as unknown as { lastHeard: Map<string, number> }).lastHeard.set("steve", monotonicNow());
  planner.reply({ objective: "get 3 iron_ingot" }, { objective: "gather wood" });
  action.reply({ step: { skill: "get_items", items: [{ item: "iron_ingot", count: 3 }] } }, { give_up: "no iron anywhere near" });
  const prompt = await goalInput(clock, planner, 2);
  assert.match(prompt, /trade for iron_ingot you could not get: ask Steve what they would want for it \(you have 10 bread\)/u);
  assert.match(prompt, /trade for 3 iron_ingot \(you could not get it\): ask Theo \(you have no strong feeling about Theo; 30 blocks away, talked 0 min ago; not known whether they have iron_ingot\); you could give 10 bread/u);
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

/** The place a bot's line ends with, as the bot writes it when it says where it is. */
const VEX_HERE = " (I am at 100 64 0)";

test("8a2: a bot's line that ends with its place tells it: an unseen bot's request says where it said it is, a player's line tells none", onClock(async (clock, t) => {
  const bot = chatFromFarAgent(t, 100);
  bot.runtime.snapshot = { ...bot.runtime.snapshot, players: [] };
  bot.chat.reply({ ...ORDER, request: "build a hut", work: "building", place: "speaker" });
  await bot.agent.handle(say("Vex", `Ayla, build a hut${VEX_HERE}`));
  await clockUntil(clock, () => takenObjectives(bot.events).length > 0);
  assert.deepEqual(takenObjectives(bot.events), ["Vex: build a hut (at 100 64 0, where Vex said they are)"]);
  const player = chatFromFarAgent(t, 100);
  player.runtime.snapshot = { ...player.runtime.snapshot, players: [] };
  player.chat.reply({ ...ORDER, request: "build a hut", work: "building", place: "speaker" });
  await player.agent.handle(say("Theo", `Ayla, build a hut${VEX_HERE}`));
  await clockUntil(clock, () => takenObjectives(player.events).length > 0);
  assert.deepEqual(takenObjectives(player.events), ["Theo: build a hut (where Theo is; you cannot see them from here)"]);
}));

test("8a2: a line read from the chat tells its place before it joins the inbox (the production path, not handle)", onClock(async (_clock, t) => {
  const { agent } = placesAgent(t);
  takeMessage((agent as unknown as { chatHost: Parameters<typeof takeMessage>[0] }).chatHost, say("Vex", "Ayla, hello (I am at 40 64 9)"));
  assert.deepEqual(tradePlaces(agent).places.of("Vex"), { x: 40, y: 64, z: 9 });
}));

test("8a2: a bot's line keeps its place in the chat call's own message, but not in the next input's history or the talk's lines", onClock(async (clock, t) => {
  const { agent, chat, runtime } = placesAgent(t);
  chat.reply(reply("Hi."), reply("Yes, go on."), { gist: "Said hello." });
  await agent.handle(say("Vex", "Ayla, hello (I am at 40 64 9)"));
  await clockUntil(clock, () => runtime.said.length === 1);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /I am at 40 64 9/u, "the chat call's message keeps the place");
  await agent.handle(say("Vex", "Ayla, what are you doing?"));
  await clockUntil(clock, () => runtime.said.length === 2);
  assert.doesNotMatch(chat.requests[1]?.[1]?.content ?? "", /I am at 40 64 9/u, "the next input's history holds none of it");
  await clockUntil(clock, () => agent.conversation === null, 200_000);
  assert.equal(chat.requests.length, 3, "two replies and the gist call of the talk's end, all made");
  assert.ok(chat.requests.slice(1).every((request) => !/I am at 40 64 9/u.test(request[1]?.content ?? "")), "no later call holds the place");
}));

/** A bot or player out of sight of Ayla, its agent with the journal and the log kept; Vex is the speaker the tests use. */
function outOfSight(t: Scope, tradeBoard?: TradeBoard) {
  const events: BrainEvent[] = [];
  const logs: string[] = [];
  const built = placesAgent(t, { journal: (event) => events.push(event), log: (line) => logs.push(line), ...(tradeBoard !== undefined && { tradeBoard }) });
  built.runtime.snapshot = { ...built.runtime.snapshot, players: [] };
  return { ...built, events, logs };
}

test("8a2 next action: 5 s after the trade closes the told place is gone, and an unseen bot's line without one says it cannot be seen", onClock(async (clock, t) => {
  const { agent, chat, runtime, events } = outOfSight(t);
  const { places } = tradePlaces(agent);
  chat.reply(reply("Deal, you first.", "accept", "them"), { gist: "Agreed." });
  await agent.handle(say("Vex", "Ayla, bread for iron? (I am at 300 64 0)"));
  await clockUntil(clock, () => runtime.said.length === 1);
  await clockUntil(clock, () => agent.conversation === null, 200_000);
  await clock.advance(61_000);
  assert.deepEqual(places.of("Vex"), { x: 300, y: 64, z: 0 }, "held while the wait for its payment runs");
  chat.reply(reply("Never mind then.", "cancel"), { gist: "Dropped it." });
  await agent.handle(say("Vex", "Ayla, forget it"));
  await clockUntil(clock, () => savedRelations(runtime)[0]?.trades[0]?.state === "cancelled");
  await clock.advance(6_000);
  assert.equal(places.of("Vex"), null);
  // The words are today's again: a request from the unseen bot with no place says so.
  chat.reply({ ...ORDER, request: "build a hut", work: "building", place: "speaker" });
  await agent.handle(say("Vex", "Ayla, build a hut"));
  await clockUntil(clock, () => takenObjectives(events).some((line) => line.startsWith("Vex:")));
  assert.deepEqual(takenObjectives(events).filter((line) => line.startsWith("Vex:")), ["Vex: build a hut (where Vex is; you cannot see them from here)"]);
}));

test("8b: a bot out of sight 300 blocks away whose line tells its place has its proposal accepted, and the trade row carries the place; with no place it is refused", onClock(async (clock, t) => {
  const told = outOfSight(t);
  told.chat.reply(ACCEPT);
  await told.agent.handle(say("Vex", "Ayla, bread for iron? (I am at 300 64 0)"));
  await clockUntil(clock, () => savedRelations(told.runtime)[0]?.trades.length === 1);
  assert.ok(!told.logs.some((line) => line.includes("trade refused")), told.logs.join("\n"));
  const rows = told.events.flatMap((event) => (event.kind === "trade" ? [event] : []));
  assert.ok(rows.length > 0, "a trade row is journalled");
  assert.ok(rows.every((row) => row.place?.x === 300 && row.place.z === 0), JSON.stringify(rows));
  const unplaced = outOfSight(t);
  unplaced.chat.reply(ACCEPT);
  await unplaced.agent.handle(say("Vex", "Ayla, bread for iron?"));
  await clock.advance(50);
  assert.equal(savedRelations(unplaced.runtime)[0]?.trades.length ?? 0, 0, unplaced.logs.join("\n"));
  assert.ok(unplaced.logs.some((line) => line.includes("trade refused")), unplaced.logs.join("\n"));
}));

test("8b: an offer from a bot 40 blocks away, its place told, says where it is after the offer's last sentence", onClock(async (clock, t) => {
  const board = new TradeBoard();
  const { agent, chat } = outOfSight(t, board);
  board.post({ ...THEO_OFFER, proposer: "Vex", id: "Vex-Ayla-1" });
  tradePlaces(agent).places.told("Vex", { x: 40, y: 64, z: 0 });
  chat.reply(reply("Let me see."), { gist: "Read an offer." });
  await agent.handle(say("Vex", "Ayla, my offer stands"));
  await clockUntil(clock, () => chat.requests.length > 0);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /Vex is 40 blocks away \(at 40 64 0\)\. They give first, so they would walk to you: about 9 seconds\.$/mu);
}));

test("8b: an offer from a bot 600 blocks away, which I give first to, says I walk there and weigh it, after the offer's last sentence", onClock(async (clock, t) => {
  const board = new TradeBoard();
  const { agent, chat, runtime } = outOfSight(t, board);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 100, y: 64, z: -42 } };
  board.post({ ...THEO_OFFER, first: "them", proposer: "Vex", id: "Vex-Ayla-1" });
  tradePlaces(agent).places.told("Vex", { x: 700, y: 64, z: -42 });
  chat.reply(reply("Let me see."), { gist: "Read an offer." });
  await agent.handle(say("Vex", "Ayla, my offer stands"));
  await clockUntil(clock, () => chat.requests.length > 0);
  assert.match(
    chat.requests[0]?.[1]?.content ?? "",
    /Vex is 600 blocks away \(at 700 64 -42\)\. You give first, so you would walk there: about 2\.3 minutes each way\. Weigh that walk against what you get\.$/mu,
  );
}));

test("8b: an offer from a bot in view says the distance from where it stands, not from its told place", onClock(async (clock, t) => {
  const board = new TradeBoard();
  const { agent, chat } = placesAgent(t, { tradeBoard: board });
  board.post({ ...THEO_OFFER, first: "them", proposer: "Vex", id: "Vex-Ayla-1" });
  tradePlaces(agent).places.told("Vex", { x: 40, y: 64, z: 0 });
  chat.reply(reply("Let me see."), { gist: "Read an offer." });
  await agent.handle(say("Vex", "Ayla, my offer stands"));
  await clockUntil(clock, () => chat.requests.length > 0);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /Vex is 100 blocks away \(at 100 64 0\)\. You give first, so you would walk there: about 23 seconds each way\. Weigh that walk against what you get\.$/mu);
}));

test("8b: the distance is said in whole blocks from a position between blocks", onClock(async (clock, t) => {
  const board = new TradeBoard();
  const { agent, chat, runtime } = outOfSight(t, board);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.3, y: 64, z: 0.7 } };
  board.post({ ...THEO_OFFER, proposer: "Vex", id: "Vex-Ayla-1" });
  tradePlaces(agent).places.told("Vex", { x: 40, y: 64, z: 0 });
  chat.reply(reply("Let me see."), { gist: "Read an offer." });
  await agent.handle(say("Vex", "Ayla, my offer stands"));
  await clockUntil(clock, () => chat.requests.length > 0);
  // 39.7 and 0.7 blocks apart: 40 straight, rounded, as the players list prints it.
  assert.match(chat.requests[0]?.[1]?.content ?? "", /Vex is 40 blocks away \(at 40 64 0\)\./u);
}));

test("8b: a trading order from a bot out of sight is taken when it told its place, and refused without one", onClock(async (clock, t) => {
  const told = outOfSight(t);
  told.chat.reply(ORDER, ORDER); // trading with no terms goes back once
  await told.agent.handle(say("Vex", `Ayla, come to me and trade iron${VEX_HERE}`));
  await clockUntil(clock, () => takenObjectives(told.events).length > 0);
  assert.deepEqual(takenObjectives(told.events), ["Vex: bring 5 iron_ingot to Vex"]);
  const unplaced = outOfSight(t);
  unplaced.chat.reply(ORDER, ORDER);
  await unplaced.agent.handle(say("Vex", "Ayla, come to me and trade iron"));
  await clock.advance(50);
  assert.deepEqual(takenObjectives(unplaced.events), []);
  assert.ok(unplaced.logs.some((line) => line.startsWith('not taken: Vex is too far away to trade with ("bring 5 iron_ingot to Vex")')), unplaced.logs.join("\n"));
}));

test("8b: a bot out of sight and unlisted is offered as a trade partner for a failed objective when it told its place, and not without", onClock(async (clock, t) => {
  const askedFor = async (told: boolean) => {
    const built = await failedIronObjective(t, { otherAgents: others("Theo") }, 200);
    built.runtime.snapshot = { ...built.runtime.snapshot, players: [] };
    (built.agent as unknown as { lastHeard: Map<string, number> }).lastHeard.set("theo", monotonicNow());
    if (told) tradePlaces(built.agent).places.told("Theo", { x: 200, y: 64, z: 0 });
    built.planner.reply({ objective: "gather wood" });
    await clockUntil(clock, () => built.planner.requests.length >= 2);
    return JSON.stringify(built.planner.requests[1]);
  };
  // The goal line names acquaintances only (wild trade): a told place shows in trading being open to the draw.
  assert.match(await askedFor(true), /feel most like [^.]*trading items with someone/u);
  assert.doesNotMatch(await askedFor(false), /feel most like [^.]*trading/u);
}));

test("8b: an agreed trade with a far bot whose place is told says how far it is in the block, once it is agreed", onClock(async (clock, t) => {
  const { agent, chat, runtime } = outOfSight(t);
  chat.reply(ACCEPT);
  await agent.handle(say("Vex", "Ayla, bread for iron? (I am at 300 64 0)"));
  await clockUntil(clock, () => savedRelations(runtime)[0]?.trades.length === 1);
  chat.reply(reply("Soon."), { gist: "Waiting." });
  await agent.handle(say("Vex", "Ayla, still on?"));
  await clockUntil(clock, () => chat.requests.length >= 2);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /Vex is 300 blocks away \(at 300 64 0\)\. You give first, so you would walk there: about 1\.2 minutes each way\.$/mu, "the reader gives first in ACCEPT: no weighing line");
}));

test("8b next action: a decline of a far bot's offer takes the offer away with no score event", onClock(async (clock, t) => {
  const board = new TradeBoard();
  const { agent, chat, events } = outOfSight(t, board);
  board.post({ ...THEO_OFFER, proposer: "Vex", id: "Vex-Ayla-1" });
  tradePlaces(agent).places.told("Vex", { x: 300, y: 64, z: 0 });
  chat.reply(reply("No thanks.", "decline"), { gist: "Declined." });
  await agent.handle(say("Vex", "Ayla, my offer stands"));
  await clockUntil(clock, () => board.offerFrom("Vex", "Ayla") === undefined);
  assert.equal(events.filter((event) => event.kind === "relation").length, 0);
}));

test("8b next action: a cancel of a far bot's agreed trade with nothing given ends her book cancelled, with no score event and no give or hand-off after it (Vex's book is not read)", onClock(async (clock, t) => {
  const { agent, chat, runtime, events, logs } = outOfSight(t);
  const gives = () => logs.filter((line) => /hand over|the give for/u.test(line));
  chat.reply(ACCEPT);
  await agent.handle(say("Vex", "Ayla, bread for iron? (I am at 300 64 0)"));
  await clockUntil(clock, () => savedRelations(runtime)[0]?.trades.length === 1);
  await clockUntil(clock, () => gives().length > 0, 30_000);
  assert.ok(gives().length > 0, "the give was attempted before the cancel (it is due, Vex is out of sight)");
  chat.reply(reply("Forget it, then.", "cancel"), { gist: "Dropped it." });
  await agent.handle(say("Vex", "Ayla, forget it"));
  await clockUntil(clock, () => savedRelations(runtime)[0]?.trades[0]?.state === "cancelled");
  const atCancel = gives().length;
  await clock.advance(6_000);
  assert.equal(events.filter((event) => event.kind === "relation").length, 0);
  assert.equal(gives().length, atCancel, logs.join("\n"));
}));
