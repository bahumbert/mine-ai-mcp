// Tests of a trading objective that names no bot: it asks anyone, waits for a yes, and what stops or replaces that ask.
import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, AgentOptions } from "../agent.ts";
import { memoryNote } from "../memory.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { askLine } from "../relations/ask-all.ts";
import { type BoardPeer, TradeBoard } from "../relations/board.ts";
import { withPlaceSaid } from "../relations/places.ts";
import { newRelation } from "../relations/record.ts";
import type { TradeAsks } from "../relations/trading.ts";
import { wild } from "../test-support/drop-fixtures.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { agentFor, clockUntil, noChanceTalkSettings, onClock, others, say, talkOptions, type Scope } from "./agent-fixtures.test.ts";
import { acquaintanceNotes, failedIronObjective, heldTrade, smallHomeNote, takenObjectives, tradingRuntime } from "./trade-fixtures.test.ts";
import type { TradePlaces } from "./talk-setup.ts";
import { wantFromStep, type Work } from "./work.ts";

const NO_NAME = { objective: "trade for iron ingots", for: "trading" };
const OPENING = { open: true, to: ["Theo"], topic: "iron", length: "short", say: "Theo, want to trade iron?" };
const LINE = askLine(["iron_ingot"], [{ item: "bread", count: 10 }]);

/** Ayla with a failed need for iron, Theo an acquaintance at 30 blocks and a trade board; her next goal is `objective`. */
async function ayla(t: Scope, objective: object = NO_NAME, extra: Partial<AgentOptions> = {}, known = true) {
  const board = new TradeBoard();
  const built = await failedIronObjective(t, { tradeBoard: board, ...extra });
  if (known) built.runtime.notes.push(...acquaintanceNotes("Theo"));
  built.planner.reply(objective);
  const asks = (built.agent as unknown as { asks: TradeAsks }).asks;
  const posted = () => board.askFrom("Ayla");
  const lines = () => built.runtime.said.filter((line) => line.startsWith("Does anyone"));
  const failures = () => built.events.flatMap((event) => (event.kind === "objective" && event.event === "finished" && event.text.startsWith("trade ") ? [`${event.outcome}: ${event.detail}`] : []));
  return { ...built, board, asks, posted, lines, failures };
}

const asked = (clock: FakeClock, bot: Awaited<ReturnType<typeof ayla>>) => clockUntil(clock, () => bot.lines().length > 0, 60_000);
const heldWith = (agent: Agent, name: string) => (agent as unknown as { tradePlaces: TradePlaces }).tradePlaces.live(name);

test("a trading objective naming no bot asks anyone: a public line, a board entry, no talk, no walk, no work-tier call", onClock(async (clock, t) => {
  const bot = await ayla(t);
  assert.equal(heldWith(bot.agent, "bruno"), null, "nothing holds a place before the ask");
  await asked(clock, bot);
  assert.deepEqual(bot.lines(), [withPlaceSaid(LINE, bot.runtime.snapshot.position)]);
  assert.deepEqual([bot.posted()?.want, bot.posted()?.offer], [["iron_ingot"], [{ item: "bread", count: 10 }]]);
  assert.equal(heldWith(bot.agent, "bruno"), "asking", "a place told in answer is held while the ask is open");
  assert.equal(bot.agent.conversation, null);
  assert.deepEqual(bot.runtime.submitted.filter((call) => call.tool === "navigate"), []);
  assert.equal(bot.action.requests.length, 2, "the work tier was asked nothing");
  assert.equal(bot.chat.requests.length, 0, "nor the chat tier");
}));

test("the state published while the ask waits says it is asking, whether a snapshot or a model choice publishes it", onClock(async (clock, t) => {
  const bot = await ayla(t);
  await asked(clock, bot);
  const publish = bot.agent as unknown as { publishCombatStance(): Promise<void>; keepSettings(snapshot: object): Promise<unknown> };
  const steps = () => bot.events.flatMap((event) => (event.kind === "state" ? [event.step] : []));
  for (const run of [() => publish.publishCombatStance(), () => publish.keepSettings(bot.runtime.snapshot)]) {
    const before = steps().length;
    await run();
    assert.deepEqual(steps().slice(before), ["ask anyone to trade"]);
  }
}));

test("the goal line names only the acquaintances while nothing was asked in vain; nobody answers for 90 s: it fails so, and a second such objective asks Theo", onClock(async (clock, t) => {
  const bot = await ayla(t);
  await asked(clock, bot);
  assert.match(JSON.stringify(bot.planner.requests[1]), /trade for 3 iron_ingot \(you could not get it\)[^:]*: ask Theo \([^)]*\); you could give 10 bread/u);
  bot.planner.reply({ ...NO_NAME, objective: "trade for iron ingots again" });
  bot.chat.reply(OPENING);
  await clockUntil(clock, () => bot.planner.requests.length >= 3, 200_000);
  assert.deepEqual(bot.failures(), ["failed: nobody wants to trade iron_ingot now; get the items yourself, or ask again later"]);
  assert.deepEqual([bot.posted(), bot.asks.refused.refusedAnything("Theo", monotonicNow())], [undefined, false]);
  assert.equal(heldWith(bot.agent, "bruno"), null);
  const next = JSON.stringify(bot.planner.requests[2]);
  assert.match(next, /nobody wants to trade iron_ingot now/u);
  assert.match(next, /trade for 3 iron_ingot[^:]*: ask Theo \([^)]*\); you could give 10 bread/u);
  assert.doesNotMatch(next, /or ask anyone/u);
  // The next action: it takes a talk slot of its own and opens to Theo, as before the ask to anyone.
  await clockUntil(clock, () => bot.agent.conversation?.kind === "social", 60_000);
  assert.equal(bot.lines().length, 1);
}));

test("after a silent ask the goal line offers to ask anyone only for the wants not asked yet", onClock(async (clock, t) => {
  const bot = await ayla(t, { objective: "gather wood" });
  bot.action.hold()();
  bot.action.hold()();
  const answer = bot.action.hold();
  bot.action.reply({ give_up: "no wood" });
  await clockUntil(clock, () => bot.action.requests.length >= 3, 60_000);
  // The ask for iron got no yes; a bucket is wanted now too.
  bot.asks.toAnyone.add(["iron_ingot"], monotonicNow());
  bot.asks.needs.set([{ item: "iron_ingot", count: 3 }, { item: "bucket", count: 1 }], monotonicNow());
  answer();
  await clockUntil(clock, () => bot.planner.requests.length >= 3, 60_000);
  assert.match(JSON.stringify(bot.planner.requests[2]), /ask Theo \([^)]*\) or ask anyone for bucket; you could give/u);
}));

test("an order during the wait takes the ask off the board and records nothing: it asks anyone again after it", onClock(async (clock, t) => {
  const bot = await ayla(t);
  await asked(clock, bot);
  bot.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true }, { gist: "An order came." }, { say: "Got it." });
  bot.action.reply({ done: "got the dirt" });
  await bot.agent.handle(say("Steve", "Ayla, collect 5 dirt"));
  await clockUntil(clock, () => bot.posted() === undefined, 1_000);
  assert.equal(bot.asks.toAnyone.has(["iron_ingot"], monotonicNow()), false);
  assert.deepEqual(bot.failures(), []);
  await clockUntil(clock, () => bot.lines().length === 2, 60_000);
  assert.notEqual(bot.posted(), undefined);
}));

test("a night during the wait ends the ask at once, and the night's question is told what was running", onClock(async (clock, t) => {
  const bot = await ayla(t);
  // A step stops only where the body rests.
  bot.runtime.snapshot = { ...bot.runtime.snapshot, footing: { onGround: true, inWater: false, inLava: false }, vehicle: null };
  await asked(clock, bot);
  bot.action.reply({ step: { skill: "go_to", x: 5, z: 5 } });
  const situations = (bot.agent as unknown as { situations: { raise(info: object, snapshot: object): void } }).situations;
  situations.raise({ raisedAt: 0, kind: "night", cause: "Night has just fallen" }, bot.runtime.snapshot);
  await clockUntil(clock, () => bot.posted() === undefined, 20_000);
  const raised = bot.events.find((event) => event.kind === "situation" && event.event === "raised");
  assert.equal(raised?.kind === "situation" && raised.running, "ask anyone to trade");
  assert.equal(bot.asks.toAnyone.has(["iron_ingot"], monotonicNow()), false);
}));

/** A bot of the board that only hears what it is told. */
const LISTENING: BoardPeer = { offerAccepted: async () => {}, offerDeclined: async () => {}, partnerEnded: async () => {}, receivedFor: () => null, cannotReach: async () => {}, waitsAt: async () => {}, onItsWay: async () => {}, ownChest: async () => null, leftInChest: async () => {}, askAnswered: async () => {} };

test("a yes picked after the 90 s ends the objective as agreed, and the agreed trade starts its hand-off", onClock(async (clock, t) => {
  const bot = await ayla(t);
  bot.board.join("Theo", LISTENING);
  await asked(clock, bot);
  bot.board.post({ id: "Theo-Ayla-1", proposer: "Theo", partner: "Ayla", give: [{ item: "iron_ingot", count: 3 }], get: [{ item: "bread", count: 10 }], first: "me", postedAt: Date.now(), place: { x: 30, y: 64, z: 0 } });
  bot.chat.reply({ pick: "Theo" });
  await clockUntil(clock, () => bot.failures().length > 0, 120_000);
  assert.deepEqual(bot.failures(), ["done: agreed with Theo: 10 bread for 3 iron_ingot"]);
  assert.equal(heldTrade(bot.agent)?.state, "agreed");
  // Theo gives first: her wait for his side is taken.
  await clockUntil(clock, () => takenObjectives(bot.events).some((text) => text.startsWith("own: ") && text.includes("Theo")), 20_000);
}));

test("a bot in a talk that an acquaintance asks everyone says its yes aloud, and its talk goes on as it was", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 2, y: 64, z: 0 } }, { username: "Bruno", position: { x: 30, y: 64, z: 0 } }] };
  runtime.notes.push(...acquaintanceNotes("Bruno"));
  const board = new TradeBoard();
  board.join("Bruno", {} as BoardPeer);
  const bot = agentFor(t, runtime, { settings: noChanceTalkSettings() }, talkOptions({ tradeBoard: board, otherAgents: others("Bruno") }));
  bot.chat.reply({ spoken_to: ["Ayla"], say: "Hi Steve, how are you?", route: "talk" });
  await bot.agent.handle(say("Steve", "Ayla, hi"));
  await clockUntil(clock, () => bot.agent.conversation !== null, 10_000);
  const talk = JSON.stringify(bot.agent.conversation);
  bot.chat.reply({ yes: true, give: [{ item: "bread", count: 5 }], get: [{ item: "coal", count: 2 }] });
  board.postAsk({ from: "Bruno", want: ["bread"], offer: [{ item: "coal", count: 2 }], place: { x: 30, y: 64, z: 0 } });
  await clockUntil(clock, () => runtime.said.some((line) => line.startsWith("I can:")), 10_000);
  assert.ok(runtime.said.includes(withPlaceSaid("I can: 5 bread for 2 coal.", runtime.snapshot.position)), runtime.said.join("\n"));
  assert.equal(board.offerFrom("Ayla", "Bruno")?.place?.x, runtime.snapshot.position.x);
  assert.equal(JSON.stringify(bot.agent.conversation), talk);
  assert.equal(heldWith(bot.agent, "bruno"), "open");
}));

test("an ask to anyone offers nothing that an agreed trade is owed", onClock(async (clock, t) => {
  const board = new TradeBoard();
  const peer = { offerAccepted: async () => {}, offerDeclined: async () => {}, partnerEnded: async () => {}, receivedFor: () => null, cannotReach: async () => {}, waitsAt: async () => {}, onItsWay: async () => {}, ownChest: async () => null, leftInChest: async () => {}, askAnswered: async () => {} } satisfies BoardPeer;
  for (const name of ["Theo", "Bruno"]) board.join(name, peer);
  const bot = await failedIronObjective(t, { tradeBoard: board, otherAgents: others("Theo", "Bruno") }, 30, [{ username: "Bruno", position: { x: 40, y: 64, z: 0 } }]);
  bot.runtime.notes.push(...acquaintanceNotes("Theo", "Bruno"));
  bot.planner.reply({ objective: "ask anyone for iron", for: "trading" });
  // All 10 bread are owed to Bruno, who gives first.
  board.post({ id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "coal", count: 3 }], get: [{ item: "bread", count: 10 }], first: "me", postedAt: Date.now() });
  const relations = (bot.agent as unknown as { relations: AgentRelations }).relations;
  await relations.trades.onDecision({ action: "accept", give: [], get: [], first: "them" }, "Bruno", bot.runtime.snapshot, { heardAt: Date.now(), seenOfferId: "Bruno-Ayla-1" });
  await clockUntil(clock, () => board.askFrom("Ayla") !== undefined, 400_000);
  assert.deepEqual(relations.trades.owed().map((o) => [o.partner, o.item, o.count]), [["Bruno", "bread", 10]]);
  assert.deepEqual(board.askFrom("Ayla")!.offer, []);
}));

test("a yes that gives what the running objective is short of is dropped, though some of it is carried", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_ingot", count: 3 }], players: [{ username: "Bruno", position: { x: 30, y: 64, z: 0 } }] };
  runtime.notes.push(...acquaintanceNotes("Bruno"));
  const board = new TradeBoard();
  board.join("Bruno", {} as BoardPeer);
  const logs: string[] = [];
  const bot = agentFor(t, runtime, { goal: "Forge an iron kit.", settings: noChanceTalkSettings() }, talkOptions({ tradeBoard: board, otherAgents: others("Bruno"), log: (line) => logs.push(line) }));
  bot.planner.reply({ objective: "get 5 iron_ingot" });
  bot.action.reply({ step: { skill: "go_to", x: 50, z: 50 } });
  runtime.durations.navigate = 600_000;
  const running = () => (bot.agent as unknown as { stack: Work[] }).stack.find((work) => work.step !== null);
  await clockUntil(clock, () => running() !== undefined, 30_000);
  // As a get_items for 2 more records it, with 3 carried.
  wantFromStep(running()!, { skill: "get_items", items: [{ item: "iron_ingot", count: 2 }] }, runtime.snapshot.inventory);
  bot.chat.reply({ yes: true, give: [{ item: "iron_ingot", count: 3 }], get: [{ item: "coal", count: 2 }] });
  board.postAsk({ from: "Bruno", want: ["iron_ingot"], offer: [{ item: "coal", count: 2 }], place: { x: 30, y: 64, z: 0 } });
  await clockUntil(clock, () => logs.some((line) => line.startsWith("trade: yes to Bruno")), 10_000);
  assert.ok(logs.includes("trade: yes to Bruno dropped: my objective lacks iron_ingot"), logs.filter((line) => line.startsWith("trade:")).join("\n"));
  assert.deepEqual([board.offerFrom("Ayla", "Bruno"), runtime.said.filter((line) => line.startsWith("I can:")), heldWith(bot.agent, "bruno")], [undefined, [], null]);
}));

test("with a house material to ask for, an offer of what Theo said it needs still asks Theo, not anyone", onClock(async (clock, t) => {
  const runtime = tradingRuntime();
  // The door of her small home is hung from wood she would have to cut: a material she may ask for.
  runtime.recipes = { oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] }, oak_door: { makes: 3, needs: [{ item: "oak_planks", count: 6 }] } };
  runtime.dropSources = { oak_log: [wild("oak_log")] };
  runtime.notDropped = new Set([...runtime.notDropped, "oak_door"]);
  runtime.blockTags = { oak_log: ["logs"], oak_door: ["doors"] };
  runtime.itemFamilies = { wooden_door: ["oak_door"] };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 10 }], players: [{ username: "Theo", position: { x: 30, y: 64, z: 0 } }] };
  const theo = { ...newRelation("Theo", Date.now(), 0), talkedAt: Date.now(), saidNeeds: [{ item: "bread", count: 5, at: Date.now() }] };
  runtime.notes.push(memoryNote({ kind: "relation", relation: theo }), smallHomeNote());
  const logs: string[] = [];
  const board = new TradeBoard();
  const built = agentFor(t, runtime, { goal: "Look after your home.", settings: noChanceTalkSettings() }, talkOptions({ tradeBoard: board, otherAgents: others("Theo"), random: () => 0, log: (line) => logs.push(line) }));
  built.planner.reply({ objective: "trade my bread", for: "trading" });
  built.chat.reply(OPENING);
  const started = () => logs.filter((line) => line.startsWith("trading: ") || line.startsWith("trade: ask anyone"));
  await clockUntil(clock, () => started().length > 0, 60_000);
  assert.deepEqual([started()[0], board.askFrom("Ayla")], ["trading: talk with Theo to trade", undefined]);
}));

test("no acquaintance, a named bot, a named player or the chat mod: one partner is asked, as before", onClock(async (clock, t) => {
  const cases = [
    ["no acquaintance", NO_NAME, {}, false],
    ["a named bot", { objective: "ask Theo for iron", for: "trading" }, {}, true],
    ["a named player", { objective: "ask Steve for iron", for: "trading" }, {}, true],
    ["the chat mod", NO_NAME, { localizedChat: { range: 64 } }, true],
  ] as const;
  for (const [name, objective, extra, known] of cases) {
    const logs: string[] = [];
    const bot = await ayla(t, objective, { ...extra, log: (line) => logs.push(line) }, known);
    const partner = name === "a named player" ? "Steve" : "Theo";
    if (name === "a named player") {
      bot.runtime.snapshot = { ...bot.runtime.snapshot, players: [...bot.runtime.snapshot.players, { username: "Steve", position: { x: 3, y: 64, z: 0 } }] };
      (bot.agent as unknown as { lastHeard: Map<string, number> }).lastHeard.set("steve", monotonicNow());
    }
    bot.chat.reply({ ...OPENING, to: [partner] });
    const started = () => logs.filter((line) => line.startsWith("trading: "));
    await clockUntil(clock, () => started().length > 0, 60_000);
    assert.deepEqual([started()[0], bot.lines(), bot.posted()], [`trading: talk with ${partner} to trade`, [], undefined], name);
  }
}));
