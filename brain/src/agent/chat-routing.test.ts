// Tests of how the agent reads chat: routes, queued requests, superseded lines, whispers and stop.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { Agent } from "../agent.ts";
import { INSTANT_TYPING } from "../body.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { ChatDecision, ChatInput, HomeRecord } from "../mind.ts";
import { barredOnly, lendOnly } from "../relations/chest-asks.ts";
import { answerOnly } from "../village/answer-line.ts";
import { helpOnly } from "../village/help.ts";
import { voteOnly } from "../village/voter.ts";
import type { KnownPen, PenCensus } from "../memory.ts";
import type { AnimalsRead, PlayerMessage } from "../runtime-client.ts";
import { cowsRead, FENCED, fencedRuntime, holdQueue, penMemory, PenReadRuntime, standAt, twoPens } from "./pen-census-fixtures.test.ts";
import { chatPenLine, decideChat, decideHeard } from "./chat-routing.ts";
import type { AgentOptions } from "../agent.ts";
import type { Activity } from "../activities.ts";
import { ConversationBudget } from "../conversation/controller.ts";
import { TradeBoard } from "../relations/board.ts";
import { VillageBoard } from "../village/board.ts";
import type { NeedJournalEvent } from "../village/notes.ts";
import { newWork, type Work } from "./work.ts";
import { refreshPen } from "./pen-census.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { FakeRuntime, scriptedMind, testPersona, until, untrustingPersona } from "../testing.ts";
import { runStep } from "../skills.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { claimWorld, granted, IN_HOUSE } from "../skills/claim-chest-fixtures.test.ts";
import { say, agentFor, others, spokenTo, steveAt, journaledAgent, onClock, clockUntil, heardOnce, talkOptions } from "./agent-fixtures.test.ts";
import { ChestAsks } from "../relations/chest-asks.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import { requestLines } from "../relations/requests.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { callOffFightOnStop } from "./chat-routing.ts";
import { newRelation } from "../relations/record.ts";
import { voteOf } from "../village/vote-fixtures.test.ts";
import { AYLA_DOOR, DIRK_DOOR, friends, homeAt, plotRow, proposed, talk as villageTalk, villager, World } from "../village/village-fixtures.test.ts";

/** The objective rows that put an order on top (taken), typed so their text and requester read as fields. */
const takenOrders = (events: readonly BrainEvent[]) =>
  events.filter((event): event is Extract<BrainEvent, { kind: "objective" }> => event.kind === "objective" && event.event === "taken");

// The stop word's call-off of a fight: each exit (answered, refused, silent) logs what it should and leaves no timer (T6, T10).
test("a stop word's call-off logs only a failure or a silence of 5 s, and leaves no timer on any exit", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const answered = new FakeRuntime();
  await clock.settle(callOffFightOnStop(answered, log, "Zed"), 100);
  assert.deepEqual([answered.callOffs, lines, clock.pendingGlobalTimers()], [["Zed"], [], 0], "an answer ends the 5 s timer");
  const refused = new FakeRuntime();
  refused.callOffFails = "the body is down";
  await clock.settle(callOffFightOnStop(refused, log, "Zed"), 100);
  assert.deepEqual([lines, clock.pendingGlobalTimers()], [["stop word: call-off of the fight with Zed failed: the body is down"], 0], "a failure is one line and ends the timer");
  lines.length = 0;
  const silent = new FakeRuntime();
  silent.callOffHangs = true;
  const running = callOffFightOnStop(silent, log, "Zed");
  await clock.advance(4_999);
  assert.deepEqual(lines, [], "not given up before 5 s");
  await clock.settle(running, 10);
  assert.deepEqual([lines, clock.pendingGlobalTimers()], [["stop word: call-off of the fight with Zed failed: no answer in 5 s"], 0], "given up at 5 s, once");
});

test("a stop word while the fight step walks up to its target calls that fight off once and sends no second fight (plan pvp-by-relationship-w2-a3 T1)", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3), { username: "Tom", position: { x: 14.8, y: 64, z: 0 } }] };
  runtime.failNext.fight_player = { error: "[FIGHT_TARGET_FAR] Tom is 14.8 blocks away: go to them first (go_to_player)." };
  runtime.durations.navigate = 100_000;
  const { chat, action } = agentFor(scope, runtime, {}, { stopWords: ["stop"] });
  chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "fight Tom" }, { spoken_to: ["Ayla"], say: "", route: "ignore", request: "" });
  action.reply({ step: { skill: "fight_player", player: "Tom" } });
  runtime.inbox.push({ username: "Steve", channel: "whisper", message: "fight Tom", addressed: false });
  await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "navigate"));
  runtime.inbox.push({ username: "Steve", channel: "whisper", message: "stop", addressed: false });
  await clockUntil(clock, () => runtime.cancelled.length === 1 && runtime.callOffs.length === 1);
  await clock.advance(500);
  assert.deepEqual(runtime.callOffs, ["Tom"], "one call-off, for the fight's target");
  assert.equal(runtime.submitted.filter((call) => call.tool === "fight_player").length, 1);
}));

test("chat reads the chosen stance without keeping it, and a host without a keeper still chats", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, policy: { revision: "r1", digStraightDown: false,
    combatDefaults: { engagement: "respond_to_threats", critical_health: 8, engage_min_health: 12, recover_to_health: 18 }, combatSet: {} } };
  const seen: ChatInput[] = [];
  const mind = scriptedMind().mind;
  mind.chat = async (input) => { seen.push(input); return { route: "ignore", say: "", request: "" }; };
  const persona = testPersona({ settings: { ...testPersona().settings, combatStance: "defend_and_run" } });
  const agent = new Agent({ persona, runtime, mind, otherAgents: others(), log: () => {} });
  await agent.handle(say("Steve", "hello"));
  assert.equal(seen[0]?.combatStance?.name, "defend_and_run");
  assert.equal(seen[0]?.combatStance?.inForce, false);
  assert.deepEqual(runtime.combatEdits, [], "chat reads must never reapply a stance");
  const { combatStanceView: _keeper, ...host } = agent["chatHost"];
  await decideChat(host, say("Steve", "hello again"), undefined, 0, undefined);
  assert.equal(seen[1]?.combatStance, undefined);
});

test("the chat tier names the village members of her own rows, sorted, so a peer's copy of the same row does not hide a member and a human with a house is not named (plan 2026-12-26-collab-share-and-lend Task 3b)", async () => {
  const bobRow = plotRow(52, "home", { x: 42, y: 64, z: 0 }, "Bob", { village: true });
  const dirkRow = plotRow(53, "home", { x: 44, y: 64, z: 0 }, "Dirk", { village: true });
  const daveRow = plotRow(54, "home", { x: 60, y: 64, z: 0 }, "Dave", { village: true });
  const peerCopy = { regionId: -1, holder: "Bob", label: bobRow.label, owner: bobRow.owner, min: bobRow.min, max: bobRow.max };
  const cases: { rows: (typeof bobRow)[]; peers: (typeof peerCopy)[]; bots: string[]; told: string[] | undefined }[] = [
    { rows: [], peers: [], bots: ["Bob"], told: undefined },
    { rows: [bobRow], peers: [], bots: ["Bob"], told: ["Bob"] },
    { rows: [bobRow], peers: [peerCopy], bots: ["Bob"], told: ["Bob"] },
    { rows: [dirkRow, bobRow], peers: [], bots: ["Dirk", "Bob"], told: ["Bob", "Dirk"] },
    { rows: [daveRow], peers: [], bots: ["Bob"], told: undefined },
  ];
  for (const { rows, peers, bots, told } of cases) {
    const runtime = new FakeRuntime();
    runtime.areas.push(...rows);
    runtime.peers = [...peers];
    const seen: ChatInput[] = [];
    const mind = scriptedMind().mind;
    mind.chat = async (input) => { seen.push(input); return { route: "ignore", say: "", request: "" }; };
    const agent = new Agent({ persona: testPersona(), runtime, mind, otherAgents: others(...bots), log: () => {} });
    agent["memory"].areas.push(...rows);
    await agent.handle(say("Steve", "hello"));
    assert.equal(seen.length, 1, `the chat model is asked once (own rows ${rows.length}, peer copies ${peers.length})`);
    assert.deepEqual(seen[0]?.villagers, told, `own rows ${rows.length}, peer copies ${peers.length}, bots ${bots.join(" ")}`);
  }
});

test("chatting while working is answered at once and the work goes on", async (t) => {
  const runtime = new FakeRuntime();
  runtime.durations.collect_block = 200;
  const { agent, chat, action } = agentFor(t, runtime);
  chat.reply({ say: "On it.", route: "act", request: "collect 10 oak_log" }, { say: "Chopping away!", route: "talk", request: "" }, { say: "Done!" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 10 } }, { done: "collected 10 oak_log" });
  await agent.handle(say("Steve", "get me 10 logs"));
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  await agent.handle(say("Steve", "how is it going?"));
  await until(() => runtime.said.length === 2);
  assert.equal(agent.activity, "\"collect 10 oak_log\" (for Steve)");
  assert.deepEqual(runtime.cancelled, []);
  await until(() => runtime.said.length === 3, 5_000);
  assert.deepEqual(runtime.said, ["On it.", "Chopping away!", "Done!"]);
});

test("an order sets the character's own goal aside; it resumes afterwards, knowing it was interrupted", async (t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3)] };
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "build yourself a base" });
  planner.reply({ objective: "collect 16 oak_log for my base" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  assert.match(agent.activity, /"collect 16 oak_log for my base" \(your own goal\)/u);

  chat.reply({ say: "Coming!", route: "act", request: "come to Steve" }, { say: "Here I am." });
  action.reply({ step: { skill: "go_to_player", player: "Steve" } }, { done: "I am next to Steve" }, { done: "enough wood for now" });
  await agent.handle(say("Steve", "come here please"));
  await until(() => runtime.said.length === 2);
  assert.equal(runtime.cancelled.length, 1, "the collection was set aside");
  assert.match(action.requests[1]?.[1]?.content ?? "", /Set aside until this one ends: "collect 16 oak_log for my base"/u);
  await until(() => action.requests.length === 4);
  const resumed = action.requests[3]?.[1]?.content ?? "";
  assert.match(resumed, /Objective \(your own goal\): "collect 16 oak_log for my base"/u);
  assert.match(resumed, /1\. collect 16 oak_log -> interrupted/u);
});

test("a request taken on for later waits until the work for another player ends", async (t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3), { username: "Bob", position: { x: 5, y: 64, z: 0 } }] };
  runtime.durations.collect_block = 300;
  const { agent, chat, action } = agentFor(t, runtime);
  chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log for Steve" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  await agent.handle(say("Steve", "get me 16 logs"));
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));

  chat.reply({ say: "Right after Steve's logs!", route: "later", request: "come to Bob" }, { say: "Done, Steve!" }, { say: "Here I am, Bob." });
  action.reply({ done: "collected 16 oak_log" }, { step: { skill: "go_to_player", player: "Bob" } }, { done: "I am next to Bob" });
  await agent.handle(say("Bob", "come here when you can"));
  assert.deepEqual(runtime.cancelled, [], "the collection goes on");
  assert.match(agent.activity, /"collect 16 oak_log for Steve" \(for Steve\); set aside: "come to Bob"/u);
  await until(() => action.requests.length >= 3, 5_000);
  assert.match(action.requests[2]?.[1]?.content ?? "", /Objective \(asked by Bob\): "come to Bob"/u);
});

test("whom she read a line as spoken to stays with it in the chat history, and her answer as spoken to the speaker", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat } = agentFor(t, runtime);
  chat.reply({ spoken_to: ["Opus"], say: "", route: "ignore", request: "" }, { spoken_to: ["Ayla"], say: "Hello Steve!", route: "talk", request: "" }, { say: "Hi.", route: "talk", request: "" });
  await agent.handle(say("Steve", "Opus, teleport me"));
  await agent.handle(say("Steve", "hi Ayla"));
  await agent.handle(say("Steve", "how are you"));
  assert.match(chat.requests[2]?.[1]?.content ?? "", /Steve to Opus: "Opus, teleport me"\nSteve to [^:]+: "hi Ayla"\n[^\n]+ to Steve: "Hello Steve!"/u);
});

test("the brain's known names reach the chat tier, which tells her who a line calls", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat } = agentFor(t, runtime, { id: "vex", username: "Vex", displayName: "Vex" }, { knownNames: ["Opus"] });
  chat.reply({ spoken_to: ["Opus"], say: "", route: "ignore", request: "" });
  await agent.handle(say("Steve", "Opus, Vex is going through the Ocean without boat, you said you fixed that"));
  assert.match(chat.requests[0]?.[1]?.content ?? "", /This message calls Opus by name \(a name followed by a comma or colon\); it names you without calling you\./u);
});

test("a request she is already working on is not taken or queued again", async (t) => {
  // Live 2026-10-04: "thanks, no rush" while she fetched for Opus's house came back as "later" with the same request.
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3)] };
  runtime.durations.collect_block = 300;
  const { agent, chat, action } = agentFor(t, runtime);
  chat.reply({ say: "On it.", route: "act", request: "collect 16 oak_log for Steve" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  await agent.handle(say("Steve", "get me 16 logs"));
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply({ say: "No rush, Steve!", route: "later", request: "Collect 16 oak_log for Steve." }, { say: "Sure!", route: "act", request: "collect 16 oak_log for Steve" });
  await agent.handle(say("Steve", "thanks, no rush"));
  await agent.handle(say("Steve", "you got it?"));
  assert.deepEqual(runtime.cancelled, [], "the collection goes on");
  assert.doesNotMatch(agent.activity, /set aside/u);
});

test("a player's request never waits behind the character's own goal: a \"later\" reply is sent back to be corrected", async (t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3)] };
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "build yourself a base" });
  planner.reply({ objective: "collect 16 oak_log for my base" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));

  chat.reply({ say: "Right after these logs!", route: "later", request: "come to Steve" }, { say: "Coming!", route: "act", request: "come to Steve" });
  action.reply({ step: { skill: "go_to_player", player: "Steve" } });
  await agent.handle(say("Steve", "come here please"));
  await until(() => runtime.cancelled.length === 1 && action.requests.length >= 2);
  const next = action.requests[1]?.[1]?.content ?? "";
  assert.match(next, /Objective \(asked by Steve\): "come to Steve"/u);
  assert.match(next, /Set aside until this one ends: "collect 16 oak_log for my base"/u);
  assert.equal(runtime.said[0], "Coming!");
});

test("stop ends everything, its own goal included, and it rests before going back to that goal", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "build yourself a base", settings: { ...testPersona().settings, restAfterStopSeconds: 60 } });
  planner.reply({ objective: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  await clock.settle(until(() => runtime.submitted.some((call) => call.tool === "collect_block")), 10_000);
  chat.reply({ say: "Okay, I'll take a break.", route: "stop", request: "" });
  await clock.settle(agent.handle(say("Steve", "stop, take a break")), 10_000);
  await clock.settle(until(() => runtime.cancelled.length === 1), 10_000);
  assert.equal(agent.activity, "idle");
  await clock.advance(59_000);
  assert.equal(planner.requests.length, 1, "no new own objective while resting");
});

test("other agents are not heard, and the chat tier may decide a message is not for us", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat } = agentFor(t, runtime);
  await agent.handle(say("Vex", "Ayla come here"));
  assert.equal(chat.requests.length, 0);
  chat.reply({ say: "", route: "ignore", request: "" }, { say: "Hello Steve.", route: "talk", request: "" });
  await agent.handle(say("Alex", "anyone want to trade"));
  await agent.handle(say("Steve", "hi there"));
  await until(() => runtime.said.length === 1);
  assert.deepEqual(runtime.said, ["Hello Steve."]);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /Alex: "anyone want to trade"/u);
});

test("a name added to the live list of other agents after construction is not answered (a bot started from chat while this one runs)", async (t) => {
  const runtime = new FakeRuntime();
  const names: string[] = ["Vex"];
  const { agent, chat } = agentFor(t, runtime, {}, { otherAgents: { names: () => names } });
  chat.reply({ say: "Hello Brea.", route: "talk", request: "" });
  await agent.handle(say("Brea", "Ayla come here"));
  await until(() => runtime.said.length === 1);
  assert.equal(chat.requests.length, 1, "before the list names her, Brea is a player");
  names.push("Brea");
  await agent.handle(say("Brea", "Ayla come here again"));
  assert.equal(chat.requests.length, 1, "no model call for a name the provider now lists");
  assert.deepEqual(runtime.said, ["Hello Brea."]);
});

test("under an order, what it starts doing and why is given to the chat tier, which says it; its own goals stay silent", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat, action, planner, events } = journaledAgent(t, runtime, { goal: "gather dirt", settings: { ...testPersona().settings, narrateEverySeconds: 0 } });
  chat.reply({ say: "Sure.", route: "act", request: "get 2 dirt" }, { say: "Digging a bit of dirt for you." }, { say: "Got it!" });
  action.reply({ step: { skill: "get_items", items: [{ item: "dirt", count: 2 }] } }, { done: "carrying 2 dirt" });
  await agent.handle(say("Steve", "get me 2 dirt"));
  await until(() => runtime.said.length === 3);
  assert.deepEqual(runtime.said, ["Sure.", "Digging a bit of dirt for you.", "Got it!"]);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /working on what you were asked \("get 2 dirt"\)\. Now you start "gathering 2 dirt for getting 2 dirt"\./u);

  // Its own goal: the same work, no line.
  planner.reply({ objective: "get 2 dirt" });
  action.reply({ step: { skill: "get_items", items: [{ item: "dirt", count: 2 }] } }, { done: "carrying 4 dirt" });
  await until(() => action.requests.length === 4);
  await until(() => events.filter((event) => event.kind === "objective" && event.event === "finished").length === 2);
  assert.equal(chat.requests.length, 3, "no narration for its own goal");
});

test("no progress line is asked for within the budget after the reply that took the order on", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat, action } = agentFor(t, runtime, { settings: { ...testPersona().settings, narrateEverySeconds: 30 } });
  chat.reply({ say: "Sure.", route: "act", request: "get 2 dirt" }, { say: "Done!" });
  action.reply({ step: { skill: "get_items", items: [{ item: "dirt", count: 2 }] } }, { done: "carrying 2 dirt" });
  await agent.handle(say("Steve", "get me 2 dirt"));
  await until(() => runtime.said.length === 2);
  assert.deepEqual(runtime.said, ["Sure.", "Done!"], "within 30 s of the reply that took the order, nothing more is said");
});

test("on its own goal, the chat tier is not offered \"later\"; working for someone, it is", async (t) => {
  const runtime = new FakeRuntime();
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "gather logs" });
  planner.reply({ objective: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  chat.reply({ say: "Hi!", route: "talk", request: "" });
  await agent.handle(say("Steve", "hi"));
  assert.doesNotMatch(chat.requests[0]?.[0]?.content ?? "", /"later" =/u);
});

// Plan 2026-12-25-vg1-talk T5: one printed measure. The server sends no distance here, so the brain says it itself.
test("the heard line and the players list give the same number of blocks; a distance the server sends is kept", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, players: [{ username: "Steve", position: { x: 7, y: 64, z: 10 } }] };
  const { agent, chat } = agentFor(scope, runtime);
  chat.reply({ spoken_to: ["Ayla"], say: "Hi.", route: "talk", request: "" }, { spoken_to: ["Ayla"], say: "Yes?", route: "talk", request: "" });
  await agent.handle(say("Steve", "Ayla, hello"));
  await clockUntil(clock, () => chat.requests.length > 0);
  const prompt = chat.requests[0]?.[1]?.content ?? "";
  // 7 and 10 blocks apart: 12.2 straight (the players list), 17 block by block (the talk range's measure).
  assert.match(prompt, /from 12 blocks away: "Ayla, hello"/u);
  assert.match(prompt, /Steve \(12 blocks, at 7 64 10\)/u);
  await agent.handle({ ...say("Steve", "Ayla, again"), distance: 30 });
  await clockUntil(clock, () => chat.requests.length > 1);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /from 30 blocks away: "Ayla, again"/u);
}));

// A chat mod's talk range counts block by block: 40 east and 40 south are 80 blocks for it and 57 straight.
test("on a chat mod, a shout within the talk range says the straight distance; past it, the range's measure and that it is beyond", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  const shouter = (x: number, z: number) => { runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, players: [{ username: "Steve", position: { x, y: 64, z } }] }; };
  shouter(20, 20);
  const tiers = scriptedMind({ range: 64 });
  const { agent } = agentFor(scope, runtime, {}, { mind: tiers.mind, localizedChat: { range: 64 } });
  tiers.chat.reply({ spoken_to: ["Ayla"], say: "Hi.", route: "talk", request: "" }, { spoken_to: ["Ayla"], say: "Yes?", route: "talk", request: "" });
  await agent.handle(say("Steve", "Ayla, over here"));
  await clockUntil(clock, () => tiers.chat.requests.length > 0);
  assert.match(tiers.chat.requests[0]?.[1]?.content ?? "", /from 28 blocks away: "Ayla, over here"/u);
  shouter(40, 40);
  await agent.handle(say("Steve", "Ayla, come here"));
  await clockUntil(clock, () => tiers.chat.requests.length > 1);
  assert.match(tiers.chat.requests[1]?.[1]?.content ?? "", /from 80 blocks away \(beyond your talk range\): "Ayla, come here"/u);
}));

test("three quick lines from one player are read together and answered once", async (t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3)] };
  const { chat, events } = journaledAgent(t, runtime, { settings: { ...testPersona().settings, chatBurstMs: 60 } });
  chat.reply({ spoken_to: ["Ayla"], say: "I'm here!", route: "talk", request: "" });
  runtime.inbox.push(say("Steve", "Ayla"), say("Steve", "are you there?"), say("Steve", "I need help"));
  await until(() => runtime.said.length === 1);
  assert.equal(chat.requests.length, 1);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /Steve says in chat, naming you from 3 blocks away: "Ayla are you there\? I need help"/u);
  assert.deepEqual(events.filter((event) => event.kind === "chat").map((event) => [event.lines, event.superseded]), [[3, false]]);
});

test("a line after the burst window is a message of its own", async (t) => {
  const runtime = new FakeRuntime();
  const { chat } = journaledAgent(t, runtime, { settings: { ...testPersona().settings, chatBurstMs: 30 } });
  chat.reply({ spoken_to: ["Ayla"], say: "One.", route: "talk", request: "" }, { spoken_to: ["Ayla"], say: "Two.", route: "talk", request: "" });
  runtime.inbox.push(say("Steve", "Ayla, first"));
  await until(() => runtime.said.length === 1);
  runtime.inbox.push(say("Steve", "Ayla, second"));
  await until(() => runtime.said.length === 2);
  assert.equal(chat.requests.length, 2);
});

test("the yes to an order whose speaker said something since is dropped unspoken; the order is read again with the newest line", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat, events } = journaledAgent(t, runtime);
  const release = chat.hold();
  chat.reply(
    { spoken_to: ["Ayla"], say: "On it!", route: "act", request: "build Steve a house" },
    { spoken_to: ["Ayla"], say: "Stopping.", route: "stop", request: "" },
  );
  runtime.inbox.push(say("Steve", "Ayla build a house"));
  await until(() => chat.requests.length === 1);
  runtime.inbox.push(say("Steve", "Ayla no wait, stop"));
  await until(() => runtime.inbox.length === 0);
  release();
  await until(() => runtime.said.length === 1);
  // One answer, to the latest state: the stale "On it!" was never spoken and nothing was taken on.
  assert.deepEqual(runtime.said, ["Stopping."]);
  assert.equal(chat.requests.length, 2);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /naming you from far away: "Ayla build a house Ayla no wait, stop"/u);
  assert.equal(agent.activity, "idle");
  assert.deepEqual(events.filter((event) => event.kind === "objective"), []);
  assert.deepEqual(events.filter((event) => event.kind === "chat").map((event) => [event.text, event.superseded]), [["Ayla build a house", true], ["Ayla build a house Ayla no wait, stop", false]]);
});

test("a nameless line right after a line to Ayla supersedes her pending reply", async (t) => {
  const runtime = new FakeRuntime();
  const { chat, events } = journaledAgent(t, runtime, {}, { otherAgents: others("Tom") });
  const release = chat.hold();
  chat.reply(
    { spoken_to: ["Ayla"], say: "On it!", route: "act", request: "breed the cows in your pen" },
    { spoken_to: ["Ayla"], say: "Yes.", route: "talk", request: "" },
  );
  runtime.inbox.push(say("Steve", "Ayla, breed the cows in your pen"));
  await until(() => chat.requests.length === 1);
  runtime.inbox.push(say("Steve", "and feed them", false));
  await until(() => runtime.inbox.length === 0);
  release();
  await until(() => runtime.said.length === 1);
  assert.deepEqual(runtime.said, ["Yes."]);
  assert.equal(chat.requests.length, 2);
  assert.deepEqual(events.filter((event) => event.kind === "chat").map((event) => [event.text, event.superseded]), [["Ayla, breed the cows in your pen", true], ["Ayla, breed the cows in your pen and feed them", false]]);
});

test("a nameless line with no naming line in 60 s supersedes her pending reply", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { chat, events } = journaledAgent(t, runtime, {}, { otherAgents: others("Tom") });
  chat.reply(
    { spoken_to: ["Tom"], say: "", route: "ignore", request: "" },
    { spoken_to: ["Ayla"], say: "On it!", route: "act", request: "breed the cows in your pen" },
    { spoken_to: ["Ayla"], say: "Yes.", route: "talk", request: "" },
  );
  // A line to Tom, then 61 s of nothing: the next nameless line follows no line to another character.
  runtime.inbox.push(say("Steve", "Tom, how are you", false));
  await clock.settle(until(() => chat.requests.length === 1), 10_000);
  await clock.settle(until(() => runtime.inbox.length === 0), 10_000);
  await clock.advance(61_000);
  const release = chat.hold();
  runtime.inbox.push(say("Steve", "Ayla, breed the cows in your pen"));
  await clock.settle(until(() => chat.requests.length === 2), 10_000);
  runtime.inbox.push(say("Steve", "and feed them", false));
  await clock.settle(until(() => runtime.inbox.length === 0), 10_000);
  release();
  await clock.settle(until(() => runtime.said.length === 1), 10_000);
  assert.deepEqual(runtime.said, ["Yes."]);
  assert.equal(chat.requests.length, 3);
  assert.deepEqual(events.filter((event) => event.kind === "chat").slice(1).map((event) => [event.text, event.superseded]), [["Ayla, breed the cows in your pen", true], ["Ayla, breed the cows in your pen and feed them", false]]);
});

test("a line naming Tom and Ayla together supersedes her pending reply", async (t) => {
  const runtime = new FakeRuntime();
  const { chat, events } = journaledAgent(t, runtime, {}, { otherAgents: others("Tom") });
  const release = chat.hold();
  chat.reply(
    { spoken_to: ["Ayla"], say: "On it!", route: "act", request: "breed the cows in your pen" },
    { spoken_to: ["Ayla"], say: "Stopping.", route: "stop", request: "" },
  );
  runtime.inbox.push(say("Steve", "Ayla, breed the cows in your pen"));
  await until(() => chat.requests.length === 1);
  runtime.inbox.push(say("Steve", "Tom and Ayla, stop"));
  await until(() => runtime.inbox.length === 0);
  release();
  await until(() => runtime.said.length === 1);
  assert.deepEqual(runtime.said, ["Stopping."]);
  assert.equal(chat.requests.length, 2);
  assert.deepEqual(events.filter((event) => event.kind === "chat").map((event) => [event.text, event.superseded]), [["Ayla, breed the cows in your pen", true], ["Ayla, breed the cows in your pen Tom and Ayla, stop", false]]);
});

test("a whisper from Steve naming Tom supersedes Ayla's pending reply", async (t) => {
  const runtime = new FakeRuntime();
  const { chat, events } = journaledAgent(t, runtime, {}, { otherAgents: others("Tom") });
  const release = chat.hold();
  chat.reply(
    { spoken_to: ["Ayla"], say: "On it!", route: "act", request: "breed the cows in your pen" },
    { spoken_to: ["Ayla"], say: "Yes.", route: "talk", request: "" },
  );
  runtime.inbox.push(say("Steve", "Ayla, breed the cows in your pen"));
  await until(() => chat.requests.length === 1);
  runtime.inbox.push({ username: "Steve", channel: "whisper", message: "Tom, breed the cows in your pen", addressed: false });
  await until(() => runtime.inbox.length === 0);
  release();
  await until(() => runtime.said.length === 1);
  assert.deepEqual(runtime.said, ["Yes."]);
  assert.equal(chat.requests.length, 2);
  assert.deepEqual(events.filter((event) => event.kind === "chat").map((event) => [event.text, event.superseded]), [["Ayla, breed the cows in your pen", true], ["Ayla, breed the cows in your pen Tom, breed the cows in your pen", false]]);
});

test("a follow-up after a line to Tom, within 60 s, is read as Tom's and does not supersede Ayla's order", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { chat, events } = journaledAgent(t, runtime, {}, { otherAgents: others("Tom") });
  const release = chat.hold();
  chat.reply(
    { spoken_to: ["Ayla"], say: "On it!", route: "act", request: "breed the cows in your pen" },
    // One answer for the two lines after Ayla's: main's inbox joins every line a speaker says while the chat tier is busy
    // into one message (level 6's inbox gave the follow-up its own call, so two answers stood here).
    { spoken_to: ["Tom"], say: "", route: "ignore", request: "" },
    // Answer 3 is consumed by the chat call after the breed order's failed step (agent.ts "could not work out what to do next after this"); it says nothing.
    { spoken_to: [], say: "", route: "ignore", request: "" },
    { spoken_to: ["Ayla"], say: "Yes, come here.", route: "act", request: "come to Steve" },
  );
  runtime.inbox.push(say("Steve", "Ayla, breed the cows in your pen"));
  await clock.settle(until(() => chat.requests.length === 1), 10_000);
  runtime.inbox.push(say("Steve", "Tom, breed the cows in your pen", false));
  await clock.settle(until(() => runtime.inbox.length === 0), 10_000);
  // The plan's third line comes 1 s after the line to Tom: it joins that line's waiting message.
  await clock.advance(1_000);
  runtime.inbox.push(say("Steve", "and feed them first", false));
  await clock.settle(until(() => runtime.inbox.length === 0), 10_000);
  release();
  await clock.settle(until(() => runtime.said.length === 1), 10_000);
  await clock.settle(until(() => takenOrders(events).length === 1), 10_000);
  assert.deepEqual(runtime.said, ["On it!"]);
  assert.deepEqual(takenOrders(events).map((event) => [event.text, event.requester]), [["breed the cows in your pen", "Steve"]]);
  assert.equal(events.filter((event) => event.kind === "chat" && event.superseded).length, 0);
  assert.deepEqual(events.filter((event) => event.kind === "chat").map((event) => [event.text, event.route]), [["Ayla, breed the cows in your pen", "act"], ["Tom, breed the cows in your pen and feed them first", "ignore"]], "the follow-up is read with the line to Tom");
  // Ayla's own next order is still handled: the newest line to her is taken on.
  runtime.inbox.push(say("Steve", "Ayla, and then come here"));
  await clock.settle(until(() => takenOrders(events).length === 2), 10_000);
  assert.deepEqual(runtime.said, ["On it!", "Yes, come here."]);
});

test("a superseded stop still stops; only its line is dropped", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.durations.collect_block = 100_000;
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "build yourself a base", settings: { ...testPersona().settings, restAfterStopSeconds: 60 } });
  planner.reply({ objective: "collect 16 oak_log" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  await clock.settle(until(() => runtime.submitted.some((call) => call.tool === "collect_block")), 10_000);
  const release = chat.hold();
  chat.reply(
    { spoken_to: ["Ayla"], say: "Okay, stopping.", route: "stop", request: "" },
    { spoken_to: ["Ayla"], say: "Right.", route: "talk", request: "" },
  );
  runtime.inbox.push(say("Steve", "Ayla, stop"));
  await clock.settle(until(() => chat.requests.length === 1), 10_000);
  runtime.inbox.push(say("Steve", "Ayla, please"));
  await clock.settle(until(() => runtime.inbox.length === 0), 10_000);
  release();
  await clock.settle(until(() => runtime.said.length === 1), 10_000);
  await clock.settle(until(() => runtime.cancelled.length === 1), 10_000);
  assert.deepEqual(runtime.said, ["Right."]);
  assert.equal(agent.activity, "idle");
  await clock.advance(59_000);
  assert.equal(planner.requests.length, 1, "no new own objective while resting");
});

// A line spoken to her is not lost to another bot's chatter (plan 2026-12-23-relation-score-range-a7 Task 29).
const AT_AYLA = { spoken_to: ["Ayla"], say: "On it!", route: "act", request: "collect 16 oak_log" };

/**
 * Ayla in a talk with the bots Vex and Bruno and the player Steve: `line`'s chat call is held in the model until `meanwhile`
 * is in the inbox, then answered with `reply`. Returns once the line is handled.
 */
async function heardWhileAnotherSpoke(t: Parameters<typeof agentFor>[0], line: ReturnType<typeof say> | PlayerMessage, reply: object, meanwhile: ReturnType<typeof say>) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3), { username: "Vex", position: { x: 2, y: 64, z: 0 } }, { username: "Bruno", position: { x: 4, y: 64, z: 0 } }] };
  const events: BrainEvent[] = [];
  const logs: string[] = [];
  const built = agentFor(t, runtime, {}, talkOptions({ journal: (event) => events.push(event), log: (entry) => logs.push(entry) }));
  const inbox = (built.agent as unknown as { inbox: { push(message: PlayerMessage): void } }).inbox;
  for (const speaker of ["Vex", "Bruno", "Steve"]) {
    built.chat.reply({ spoken_to: ["Ayla"], say: "Hi.", route: "talk", request: "" });
    await built.agent.handle(say(speaker, "Ayla, hello"));
  }
  const release = built.chat.hold();
  built.chat.reply(reply);
  const handling = built.agent.handle(line, heardOnce(line));
  await until(() => built.chat.requests.length === 4);
  inbox.push(meanwhile);
  release();
  await handling;
  const row = events.flatMap((event) => (event.kind === "chat" ? [event] : [])).at(-1)!;
  return { ...built, runtime, events, logs, row, orders: takenOrders(events).map((event) => event.text) };
}

const SURVIVES_ANOTHER_BOT = [
  { name: "a player's order naming her survives a bot's line meanwhile", line: say("Steve", "Ayla, get me 16 logs") },
  { name: "a player's order holding her name in the words survives it too, unflagged by the server", line: say("Steve", "ayla get me 16 logs", false) },
  { name: "a player's whisper survives it", line: { ...say("Steve", "get me 16 logs", false), channel: "whisper" as const } },
  { name: "a bot's addressed request survives another bot's line", line: say("Vex", "Ayla, get me 16 logs") },
] as const;
for (const { name, line } of SURVIVES_ANOTHER_BOT) {
  test(name, async (t) => {
    const { row, orders } = await heardWhileAnotherSpoke(t, line, AT_AYLA, say("Bruno", "nice weather", false));
    assert.deepEqual([row.superseded, orders], [false, ["collect 16 oak_log"]]);
  });
}

test("a player's order is dropped by the player's own newer line, a stop included", async (t) => {
  const { row, orders } = await heardWhileAnotherSpoke(t, say("Steve", "Ayla, get me 16 logs"), AT_AYLA, say("Steve", "Ayla, stop"));
  assert.deepEqual([row.superseded, orders], [true, []]);
});

test("a bot's small talk spoken to her by name is answered though another spoke meanwhile", async (t) => {
  const { row, runtime } = await heardWhileAnotherSpoke(t, say("Vex", "Ayla, how are you?"), { spoken_to: ["Ayla"], say: "Fine!", route: "talk", request: "" }, say("Bruno", "nice weather", false));
  await until(() => runtime.said.includes("Fine!"));
  assert.equal(row.superseded, false);
});

test("a line naming nobody, read as to her by the model alone, is dropped when another member spoke meanwhile", async (t) => {
  const { row, orders, logs } = await heardWhileAnotherSpoke(t, say("Steve", "get me 16 logs", false), AT_AYLA, say("Vex", "sure", false));
  assert.deepEqual([row.superseded, orders], [true, []]);
  assert.ok(logs.includes("  superseded: something was said since, the reply is dropped"), logs.join("\n"));
});

test("a line naming nobody, read as to her by the model alone, is hers to take when no member spoke meanwhile", async (t) => {
  const { row, orders } = await heardWhileAnotherSpoke(t, say("Steve", "get me 16 logs", false), AT_AYLA, say("Tom", "sure", false));
  assert.deepEqual([row.superseded, orders], [false, ["collect 16 oak_log"]]);
});

test("a bot's request turned down in words survives another bot's line, and is said", async (t) => {
  const no = { spoken_to: ["Ayla"], say: "No way.", route: "talk", request: "", type: "request" };
  const { row, runtime } = await heardWhileAnotherSpoke(t, say("Vex", "Ayla, get me 16 logs"), no, say("Bruno", "nice weather", false));
  await until(() => runtime.said.includes("No way."));
  assert.equal(row.superseded, false);
});

test("another player's line does not supersede a reply", async (t) => {
  const runtime = new FakeRuntime();
  const { chat } = journaledAgent(t, runtime);
  const release = chat.hold();
  chat.reply({ spoken_to: ["Ayla"], say: "Hi Steve!", route: "talk", request: "" }, { spoken_to: ["Ayla"], say: "Hi Bob!", route: "talk", request: "" });
  runtime.inbox.push(say("Steve", "hi Ayla"));
  await until(() => chat.requests.length === 1);
  runtime.inbox.push(say("Bob", "hi Ayla"));
  await until(() => runtime.inbox.length === 0);
  release();
  await until(() => runtime.said.length === 2);
  assert.deepEqual(runtime.said, ["Hi Steve!", "Hi Bob!"]);
});

test("an order is stored with its speaker as requester; a stray \"for\" in the reply is ignored", async (t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3), { username: "Bob", position: { x: 5, y: 64, z: 0 } }] };
  const { agent, chat, action } = agentFor(t, runtime);
  chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 2 dirt", for: "Bob" }, { say: "Done!" });
  action.reply({ step: { skill: "collect_block", block: "dirt", count: 2 } }, { done: "collected 2 dirt" });
  await agent.handle(say("Steve", "Ayla, get 2 dirt for Bob"));
  await until(() => action.requests.length >= 1);
  assert.match(action.requests[0]?.[1]?.content ?? "", /Objective \(asked by Steve\): "collect 2 dirt"/u);
});

test("a whisper is answered by whisper, a public line in public chat", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat } = agentFor(t, runtime);
  chat.reply({ spoken_to: ["Ayla"], say: "Between us.", route: "talk", request: "" }, { spoken_to: ["Ayla"], say: "For everyone.", route: "talk", request: "" });
  await agent.handle({ username: "Steve", channel: "whisper", message: "psst", addressed: false });
  await agent.handle(say("Steve", "Ayla, hello"));
  await until(() => runtime.said.length === 2);
  assert.deepEqual(runtime.said, ["Between us.", "For everyone."]);
  assert.deepEqual(spokenTo(runtime), ["Steve", undefined]);
});

test("an order given by whisper is narrated by whisper to the one who gave it; one given in public stays public", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat, action } = agentFor(t, runtime);
  chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 2 dirt" }, { say: "Got it!" });
  action.reply({ step: { skill: "collect_block", block: "dirt", count: 2 } }, { done: "collected 2 dirt" });
  await agent.handle({ username: "Steve", channel: "whisper", message: "get me 2 dirt", addressed: false });
  await until(() => runtime.said.length === 2);
  assert.deepEqual(runtime.said, ["On it.", "Got it!"]);
  assert.deepEqual(spokenTo(runtime), ["Steve", "Steve"]);
  chat.reply({ spoken_to: ["Ayla"], say: "Sure.", route: "act", request: "collect 3 dirt" }, { say: "Done." });
  action.reply({ step: { skill: "collect_block", block: "dirt", count: 3 } }, { done: "collected 3 dirt" });
  await agent.handle(say("Steve", "Ayla, get 3 dirt"));
  await until(() => runtime.said.length === 4);
  assert.deepEqual(spokenTo(runtime), ["Steve", "Steve", undefined, undefined]);
});

test("a line naming nobody, right after its speaker named another character, carries that as a fact for the others only (live 2026-10-11: 'thanks, no rush' answered by Ayla and Vex)", async (t) => {
  const asked: (string | undefined)[] = [];
  const seen = async (character: string, otherNames: string[]) => {
    const runtime = new FakeRuntime();
    const tiers = scriptedMind();
    const mind = { ...tiers.mind, chat: (input: Parameters<typeof tiers.mind.chat>[0], signal: AbortSignal) => { asked.push(input.talkedTo === undefined ? undefined : `${input.talkedTo.name}@${input.talkedTo.secondsAgo}`); return tiers.mind.chat(input, signal); } } as typeof tiers.mind;
    const agent = new Agent({ persona: testPersona({ username: character, displayName: character }), runtime, mind, otherAgents: others(...otherNames), log: () => undefined, typing: INSTANT_TYPING, pollMs: 5, obeyRandom: () => 0 });
    const controller = new AbortController();
    const running = agent.run(controller.signal);
    t.after(async () => { controller.abort(); await running; });
    tiers.chat.reply({ route: "ignore", say: "", spoken_to: ["unclear"] }, { route: "ignore", say: "", spoken_to: ["unclear"] });
    await agent.handle(say("Tester", "Vex, mine some stone", false));
    await agent.handle(say("Tester", "thanks, no rush", false));
  };
  await seen("Ayla", ["Vex"]);
  assert.match(asked.at(-1) ?? "", /^Vex@\d+$/u);
  asked.length = 0;
  await seen("Vex", ["Ayla"]);
  assert.equal(asked.at(-1), undefined, "for Vex the line naming him is the conversation with him, not a fact");
});

test("a \"stop\" with a request while nothing runs is an order (live 2026-10-11, L7: \"release that area\" routed stop while idle); while busy it stops the work, then takes the request", async (t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3)] };
  const { agent, chat, action } = agentFor(t, runtime);
  chat.reply({ say: "Releasing it.", route: "stop", request: "release that area" });
  action.reply({ done: "released" });
  await agent.handle(say("Steve", "release that area"));
  await until(() => action.requests.length >= 1);
  assert.match(action.requests[0]?.[1]?.content ?? "", /Objective \(asked by Steve\): "release that area"/u);
  assert.deepEqual(runtime.cancelled, []);
  await until(() => agent.activity === "idle");

  const busy = new FakeRuntime();
  busy.durations.collect_block = 100_000;
  const second = agentFor(t, busy);
  second.chat.reply({ say: "Okay.", route: "act", request: "collect 16 oak_log" }, { say: "Stopped.", route: "stop", request: "release that area" });
  second.action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "released" });
  await second.agent.handle(say("Steve", "collect logs"));
  await until(() => busy.submitted.some((call) => call.tool === "collect_block"));
  await second.agent.handle(say("Steve", "release that area"));
  await until(() => busy.cancelled.length === 1);
  await until(() => second.action.requests.some((request) => /Objective \(asked by Steve\): "release that area"/u.test(request[1]?.content ?? "")));
  assert.equal(busy.cancelled.length, 1, "busy: the current work is stopped, then the request is the order (live 2026-10-11, L7)");
});

test("a chat poll that fails (the runtime restarting) is logged and retried at the next poll, the agent keeps listening (review B5)", async (t) => {
  const runtime = new FakeRuntime();
  const read = runtime.readEvents.bind(runtime);
  let calls = 0;
  runtime.readEvents = async () => {
    calls += 1;
    if (calls === 2) throw new Error("runtime restarting");
    return read();
  };
  const logs: string[] = [];
  const { agent, chat } = agentFor(t, runtime, {}, { log: (line) => logs.push(line) });
  chat.reply({ say: "Hello!", route: "talk", request: "" });
  await until(() => calls >= 3);
  runtime.inbox.push(say("Steve", "hello"));
  await until(() => spokenTo(runtime).length > 0);
  assert.ok(logs.some((line) => /runtime restarting/u.test(line)));
  assert.equal(agent.activity, "idle");
});

test("a chat poll that keeps failing is logged once, and again only after a read worked (review R17)", async (t) => {
  const runtime = new FakeRuntime();
  const read = runtime.readEvents.bind(runtime);
  let calls = 0;
  runtime.readEvents = async () => {
    calls += 1;
    if ((calls >= 2 && calls <= 6) || (calls >= 9 && calls <= 12)) throw new Error("runtime down");
    return read();
  };
  const logs: string[] = [];
  agentFor(t, runtime, {}, { log: (line) => logs.push(line) });
  await until(() => calls >= 14);
  assert.equal(logs.filter((line) => /chat unreadable/u.test(line)).length, 2, "one line per outage, not one per poll");
});

test("a stop with a request ends the speaker's orders and the character's own goals, the other players' queued orders stay (review R18)", async (t) => {
  const runtime = new FakeRuntime();
  runtime.durations.collect_block = 100_000;
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3)] };
  const events: BrainEvent[] = [];
  const { agent, chat, action } = agentFor(t, runtime, {}, { journal: (event) => events.push(event) });
  chat.reply(
    { say: "Okay.", route: "act", request: "collect 16 oak_log" },
    { say: "Later.", route: "later", request: "mine stone" },
    { say: "Stopped.", route: "stop", request: "release that area" },
  );
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "released" });
  await agent.handle(say("Steve", "collect logs"));
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  await agent.handle(say("Alex", "mine stone"));
  await agent.handle(say("Steve", "release that area"));
  await until(() => action.requests.some((request) => /Objective \(asked by Steve\): "release that area"/u.test(request[1]?.content ?? "")));
  const stacks = events.flatMap((event) => event.kind === "state" ? [event.stack.map((work) => work.text)] : []);
  assert.deepEqual(stacks.filter((stack) => stack.length > 0 && !stack.includes("collect 16 oak_log")).at(0), ["mine stone"], "Steve's logs ended, Alex's queued order stayed");
  assert.ok(stacks.some((stack) => stack.join("|") === "mine stone|release that area"), "and the new request went on top of it");
  assert.equal(runtime.cancelled.length, 1);
});

test("a line naming nobody within 60 s of its speaker naming another character is ignored, unless the model says it speaks to her or everyone (A5, live 2026-10-11, L6)", async () => {
  const outcome = async (to: string[], afterMs: number) => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = new FakeRuntime();
    const tiers = scriptedMind();
    const mind = { ...tiers.mind, chat: async (input: { message: { message: string } }) => input.message.message === "thanks" ? { to, say: "You're welcome!", route: "talk" as const, request: "" } : { to: ["Vex"], say: "", route: "ignore" as const, request: "" } } as unknown as typeof tiers.mind;
    const agent = new Agent({ persona: testPersona({ username: "Ayla", displayName: "Ayla" }), runtime, mind, otherAgents: others("Vex"), log: () => undefined, typing: INSTANT_TYPING, pollMs: 5, obeyRandom: () => 0 });
    const controller = new AbortController();
    const running = agent.run(controller.signal);
    try {
      await clock.settle(agent.handle(say("Tester", "Vex, mine some stone", false)), 10_000);
      runtime.said.length = 0;
      await clock.advance(afterMs, 1_000);
      await clock.settle(agent.handle(say("Tester", "thanks", false)), 10_000);
      return runtime.said.length;
    } finally {
      controller.abort();
      await clock.settle(running, 10_000);
    }
  };
  assert.equal(await outcome(["Tester"], 20_000), 0, "the model read it as for the speaker only: ignored");
  assert.equal(await outcome(["unclear"], 20_000), 0);
  assert.equal(await outcome(["unclear"], 70_000), 1, "70 s later: routed as before");
  assert.equal(await outcome(["Ayla"], 20_000), 1, "it names her");
  assert.equal(await outcome(["everyone"], 20_000), 1, "it names everyone");
});

test("a plain stop from one player ends her work and the character's own goals, not another player's queued order (SF4)", async (t) => {
  const runtime = new FakeRuntime();
  runtime.durations.collect_block = 100_000;
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3)] };
  const events: BrainEvent[] = [];
  const { agent, chat, action } = agentFor(t, runtime, {}, { journal: (event) => events.push(event) });
  chat.reply(
    { say: "Okay.", route: "act", request: "collect 16 oak_log" },
    { say: "Later.", route: "later", request: "mine stone" },
    { say: "Stopped.", route: "stop", request: "" },
  );
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { done: "x" });
  await agent.handle(say("Steve", "collect logs"));
  await until(() => runtime.submitted.some((call) => call.tool === "collect_block"));
  await agent.handle(say("Alex", "mine stone"));
  await agent.handle(say("Steve", "stop"));
  await until(() => runtime.cancelled.length === 1);
  const stacks = events.flatMap((event) => event.kind === "state" ? [event.stack.map((work) => work.text)] : []);
  assert.deepEqual(stacks.filter((stack) => stack.length > 0 && !stack.includes("collect 16 oak_log")).at(0), ["mine stone"], "Steve's logs ended, Alex's queued order stayed");
});

/** A pen note with a census of `cows` adult cows seen `seenMsAgo` ms ago (plan 2026-12-20-ranching-r1-fixes R6); a read is made only for a census seen 30 s ago or more (B3). */
function penNoteWithCows(cows: number, seenMsAgo = 0): KnownPen {
  const stamp = new Date(Date.now() - seenMsAgo).toISOString();
  const census = { seenAt: stamp, changedAt: stamp, animals: [{ name: "cow", adults: cows, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 };
  return { ...FENCED, census };
}

/** An agent whose chat tier records each input it is given (the pen line it is passed, not its rendering: llm-mind.test.ts owns that). */
function recordingAgent(runtime: FakeRuntime): { agent: Agent; seen: ChatInput[] } {
  const seen: ChatInput[] = [];
  const mind = scriptedMind().mind;
  mind.chat = async (input) => { seen.push(input); return { route: "talk", say: "Two.", request: "" }; };
  return { agent: new Agent({ persona: testPersona(), runtime, mind, otherAgents: others(), log: () => {} }), seen };
}

test("a question about the pen reaches the chat tier with her pen's census as its pen line", async () => {
  const runtime = new FakeRuntime();
  const { agent, seen } = recordingAgent(runtime);
  agent["memory"].pens = [penNoteWithCows(2)];
  await agent.handle(say("Steve", "Ayla, how many cows in your pen?"));
  await until(() => seen.length === 1);
  assert.match(seen[0]?.pen ?? "", /^your pen \d+ blocks away: 2 cow/u);
});

test("the chat tier gets the speaker's home record, and null without one", async () => {
  const home: HomeRecord = {
    name: "the house", door: { x: 10, y: 64, z: -5 }, facing: "south", dimension: "overworld",
    min: { x: 6, y: 63, z: -13 }, max: { x: 14, y: 70, z: -5 },
    house: { size: "small", style: "medieval", door: { x: 10, y: 64, z: -5 }, facing: "south", materials: { wall: "dirt" } },
  };
  const withHome = new FakeRuntime();
  const first = recordingAgent(withHome);
  first.agent["memory"].setHome(home);
  await first.agent.handle(say("Steve", "Ayla, protect the area around your house"));
  await until(() => first.seen.length === 1);
  assert.deepEqual(first.seen[0]?.home, home);
  const without = recordingAgent(new FakeRuntime());
  await without.agent.handle(say("Steve", "Ayla, protect the area around your house"));
  await until(() => without.seen.length === 1);
  assert.equal(without.seen[0]?.home, null);
});

test("with no pen note the chat tier gets no pen line", async () => {
  const runtime = new FakeRuntime();
  const { agent, seen } = recordingAgent(runtime);
  await agent.handle(say("Steve", "Ayla, how many cows in your pen?"));
  await until(() => seen.length === 1);
  assert.equal(seen[0]?.pen, undefined);
});

test("a pen read that succeeds saves her census on the pen note, and its line is that census", async () => {
  const runtime = fencedRuntime(false);
  runtime.animalsRead = cowsRead(2);
  standAt(runtime, 0, 0);
  const { agent } = recordingAgent(runtime);
  agent["memory"].pens = [FENCED];
  const line = await chatPenLine(agent["memory"], { runtime, log: () => {} }, runtime.snapshot, new AbortController().signal);
  assert.match(line ?? "", /^your pen 1 blocks away: 2 cow; \d+ min ago$/u);
  assert.equal(agent["memory"].pens[0]?.census?.animals[0]?.adults, 2, "the read's census is saved on the note");
});

test("a pen note whose line cannot be made is left out, the chat line is answered, and no timer is left", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { agent } = recordingAgent(runtime);
  agent["memory"].pens = [{ ...FENCED, census: { ...penNoteWithCows(2).census, animals: undefined } as unknown as PenCensus } satisfies KnownPen];
  const line = await chatPenLine(agent["memory"], { runtime, log: () => {} }, runtime.snapshot, new AbortController().signal);
  assert.equal(line, undefined, "the line cannot be made: no pen line, the chat line is still answered");
  assert.equal(clock.pendingGlobalTimers(), 0, "the 2 000 ms bound is released once the read has answered");
});

test("a pen read that wins the race releases the 2 000 ms bound", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { agent } = recordingAgent(runtime);
  agent["memory"].pens = [penNoteWithCows(2)];
  const line = await chatPenLine(agent["memory"], { runtime, log: () => {} }, runtime.snapshot, new AbortController().signal);
  assert.match(line ?? "", /2 cow/u);
  assert.equal(clock.pendingGlobalTimers(), 0, "no bound timer is left behind by a read that answered first");
});

test("a stop during the pen wait ends it at once, and the chat line goes on", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new PenReadRuntime();
  runtime.viewAnimals = () => new Promise<AnimalsRead>(() => undefined);
  const { agent } = recordingAgent(runtime);
  agent["memory"].pens = [penNoteWithCows(2, 45_000)];
  const stop = new AbortController();
  const pending = chatPenLine(agent["memory"], { runtime, log: () => {} }, runtime.snapshot, stop.signal);
  stop.abort();
  const line = await clock.settle(pending, 100);
  assert.match(line ?? "", /2 cow/u, "the note's line as it stands, with no wait past the stop");
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a pen line that throws is left out: the line is still answered", async () => {
  const runtime = new FakeRuntime();
  const seen: ChatInput[] = [];
  const mind = scriptedMind().mind;
  mind.chat = async (input) => { seen.push(input); return { route: "talk", say: "Hi.", request: "" }; };
  const agent = new Agent({ persona: testPersona(), runtime, mind, otherAgents: others(), log: () => {} });
  const host = { ...agent["chatHost"], penLine: async () => { throw new Error("pen broke"); } };
  const decision = await decideChat(host, say("Steve", "Ayla, how many cows in your pen?"), undefined, 0, undefined);
  assert.equal(decision?.decision.say, "Hi.");
  assert.equal(seen[0]?.pen, undefined);
});

test("a pen read that never answers is waited for 2 000 ms, then the chat request goes with the note's line", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new PenReadRuntime();
  runtime.viewAnimals = () => new Promise<AnimalsRead>(() => undefined);
  const seen: ChatInput[] = [];
  const mind = scriptedMind().mind;
  mind.chat = async (input) => { seen.push(input); return { route: "talk", say: "Two.", request: "" }; };
  const agent = new Agent({ persona: testPersona(), runtime, mind, otherAgents: others(), log: () => {} });
  agent["memory"].pens = [penNoteWithCows(2, 45_000)];
  const pending = decideChat(agent["chatHost"], say("Steve", "Ayla, how many cows in your pen?"), undefined, 0, undefined);
  await clock.advance(1_999);
  assert.equal(seen.length, 0, "the chat request waits for the pen read's bound");
  await clock.advance(1_000);
  await pending;
  assert.equal(seen.length, 1);
  assert.match(seen[0]?.pen ?? "", /2 cow/u);
});

test("a chat line's pen read whose save would queue behind a running action still wins the 2 000 ms race: the line says the new census (plan 2026-12-21-ranching-r4-prep Task 3, row b, C4)", async () => {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const { memory, body, logs } = penMemory(runtime);
  await memory.savePen(FENCED);
  const release = await holdQueue(runtime, body);
  let line: string | undefined;
  try {
    line = await chatPenLine(memory, { runtime, log: (text) => logs.push(text) }, runtime.snapshot, new AbortController().signal);
  } finally {
    await release();
  }
  assert.match(line ?? "", /2 cow/u, "the census read at once, not the empty pen");
  assert.equal(logs.some((text) => text.startsWith("chat pen read: census ")), true, "the read won the race, not the 2 000 ms bound");
});

test("a chat line with two pens read within 2 s answers one line whose head sums both pens (plan 2026-12-21-several-pens Task 2, row k)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, memory, logs } = await twoPens(4, 2);
  const line = await chatPenLine(memory, { runtime, log: (text) => logs.push(text) }, runtime.snapshot, new AbortController().signal);
  assert.match(line ?? "", /^your 2 pens hold 6 cow: pen 1 blocks away: 4 cow; 0 min ago \| pen 10 blocks away: 2 cow; 0 min ago$/u);
  assert.equal(clock.pendingGlobalTimers(), 0, "the 2 000 ms bound is released once both reads answered");
  assert.equal(logs.filter((text) => text.startsWith("chat pen read: ")).length, 1, "one line of the log per chat read");
});

/** An agent standing `x` blocks east of its pen, with the lines its pen reads log collected (plan 2026-12-20-ranching-r1-fixes-a2 B3). */
function penChatSetup(x: number, census: PenCensus | undefined): { runtime: PenReadRuntime; memory: AgentMemory; logs: string[]; snapshot: ReturnType<typeof standAt> } {
  const runtime = fencedRuntime();
  const { agent } = recordingAgent(runtime);
  agent["memory"].pens = [{ ...FENCED, ...(census !== undefined && { census }) }];
  return { runtime, memory: agent["memory"], logs: [], snapshot: standAt(runtime, x, -1) };
}

/** A census of no animals, seen `minutesAgo` minutes before the fake clock's now. */
function emptyCensusSeen(minutesAgo: number): PenCensus {
  const seen = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return { seenAt: seen, changedAt: seen, animals: [], gateOpen: false, gateMissing: 0, gone: 0 };
}

test("an earlier goal-tier attempt that loaded nothing does not hide the chat tier's read: a bot 5 blocks from its pen says 2 cows now, not 'empty, 13 min ago' (plan 2026-12-20-ranching-r1-fixes-a2 B3, cause A)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, memory, logs, snapshot } = penChatSetup(5, emptyCensusSeen(13));
  runtime.animalsRead = { loaded: false, groups: [] };
  await refreshPen(memory, runtime, snapshot, () => {});
  await clock.advance(10_000);
  runtime.animalsRead = cowsRead(2);
  const line = await chatPenLine(memory, { runtime, log: (text) => logs.push(text) }, snapshot, new AbortController().signal);
  assert.equal(line, "your pen 5 blocks away: 2 cow; 0 min ago");
  assert.deepEqual(logs, ["chat pen read: census 0"]);
});

test("each way the chat tier's read ends is logged with its milliseconds: census, not_loaded, skipped (plan 2026-12-20-ranching-r1-fixes-a2 B3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, memory, logs, snapshot } = penChatSetup(5, undefined);
  const log = (text: string): void => { logs.push(text); };
  const stop = new AbortController().signal;
  runtime.animalsRead = { loaded: false, groups: [] };
  await chatPenLine(memory, { runtime, log }, snapshot, stop);
  runtime.animalsRead = cowsRead(1);
  const answerAfter120 = runtime.viewAnimals.bind(runtime);
  runtime.viewAnimals = async (min, max, margin) => { await clock.advance(120); return answerAfter120(min, max, margin); };
  await chatPenLine(memory, { runtime, log }, snapshot, stop);
  await chatPenLine(memory, { runtime, log }, snapshot, stop);
  assert.deepEqual(logs, ["chat pen read: not_loaded 0", "chat pen read: census 120", "chat pen read: skipped 0"]);
});

test("a chat tier with no pen note reads nothing and logs nothing (plan 2026-12-20-ranching-r1-fixes-a2 B3)", async () => {
  const runtime = new FakeRuntime();
  const { agent } = recordingAgent(runtime);
  const logs: string[] = [];
  assert.equal(await chatPenLine(agent["memory"], { runtime, log: (text) => logs.push(text) }, runtime.snapshot, new AbortController().signal), undefined);
  assert.deepEqual(logs, []);
});

test("a read that loses the 2 000 ms race is logged 'late': the chat goes on at 2 001 ms and not at 1 999 (plan 2026-12-20-ranching-r1-fixes-a2 B3, cause B)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, memory, logs, snapshot } = penChatSetup(5, emptyCensusSeen(13));
  runtime.viewAnimals = () => new Promise<AnimalsRead>(() => undefined);
  let line: string | undefined;
  let settled = false;
  void chatPenLine(memory, { runtime, log: (text) => logs.push(text) }, snapshot, new AbortController().signal).then((value) => { line = value; settled = true; });
  await clock.advance(1_999);
  assert.equal(settled, false, "1 999 ms: still waiting for the read");
  assert.deepEqual(logs, []);
  await clock.advance(2);
  assert.equal(settled, true, "2 001 ms: the chat goes on with the note's line");
  assert.equal(line, "your pen 5 blocks away: empty, 13 min ago");
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? "", /^chat pen read: late 200[0-2]$/u);
  assert.equal(clock.pendingGlobalTimers(), 0, "the lost race leaves no bound timer");
});

test("a read that ends 'failed' (the pen note changed while its animals were read) is logged by the chat tier, and its reason once per streak (plan 2026-12-20-ranching-r1-fixes-a2 B3, cause C)", async () => {
  const { runtime, memory, logs, snapshot } = penChatSetup(5, emptyCensusSeen(13));
  let regionId = 8;
  runtime.viewAnimals = async () => {
    memory.pens = [{ ...FENCED, regionId: regionId++, census: emptyCensusSeen(13) }];
    return cowsRead(2);
  };
  const options = { runtime, log: (text: string) => logs.push(text) };
  const line = await chatPenLine(memory, options, snapshot, new AbortController().signal);
  await chatPenLine(memory, options, snapshot, new AbortController().signal);
  assert.equal(line, "your pen 5 blocks away: empty, 13 min ago");
  assert.equal(logs.filter((text) => text.startsWith("chat pen read: failed ")).length, 2, "each chat read says it failed (the reader's once-per-streak reason: pen-census.test.ts)");
});

test("a stop during the pen wait is no lost race: nothing is logged (plan 2026-12-20-ranching-r1-fixes-a2 B3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, memory, logs, snapshot } = penChatSetup(5, emptyCensusSeen(1));
  runtime.viewAnimals = () => new Promise<AnimalsRead>(() => undefined);
  const stop = new AbortController();
  const pending = chatPenLine(memory, { runtime, log: (text) => logs.push(text) }, snapshot, stop.signal);
  stop.abort();
  await clock.settle(pending, 100);
  assert.deepEqual(logs, []);
  assert.equal(clock.pendingGlobalTimers(), 0, "the stop leaves no bound timer");
});

// Chest asks (spec 2026-12-23-collab-s2a-chests D4): a bot's whisper with a pending ask, through takeMessage and decideHeard.
const chestAt = (x: number, item: string, count: number) => ({ x, y: 64, z: 1, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item, count }] });
/** A chest of mine as a yes names it, with the bread it held when it was counted. */
const breadPlace = (x: number, count: number) => ({ x, y: 64, z: 1, blockName: "chest", items: [{ item: "bread", count }] });
const askWhisper = { username: "Theo", channel: "whisper" as const, message: "could you help me out?", addressed: false };
const lendReply = (lend: "yes" | "no" | "stop" | Record<string, unknown>, extra: object = {}) => ({ spoken_to: ["Ayla"], say: "All right.", route: "talk", request: "", lend, ...extra });

/** Ayla with 10 bread and 5 dirt in two chests of hers, Theo and Vex beside her; `ask`: Theo has asked her for 3 bread. */
function chestOwner(scope: Parameters<typeof agentFor>[0], ask = true, persona: Parameters<typeof journaledAgent>[2] = {}, options: Partial<AgentOptions> = {}) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 3, y: 64, z: 0 } }, { username: "Vex", position: { x: 4, y: 64, z: 0 } }], inventory: [{ name: "oak_log", count: 10 }] };
  runtime.containers = [chestAt(1, "bread", 10), chestAt(2, "dirt", 5)];
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  chestBoard.join("Ayla");
  chestBoard.join("Theo");
  if (ask) chestBoard.post({ owner: "Ayla", asker: "Theo", items: [{ item: "bread", count: 3 }], say: "Could I have 3 bread?", postedAt: monotonicNow(), dimension: "overworld" });
  const lines: string[] = [];
  // random 0.999: no conversation is ever opened by chance, which would spend a scripted reply.
  const made = journaledAgent(scope, runtime, persona, talkOptions({ otherAgents: others("Theo", "Vex"), chestBoard, log: (line) => lines.push(line), random: () => 0.999, ...options }));
  return { ...made, runtime, chestBoard, lines };
}

test("a whisper naming nobody from a bot with a pending ask is heard, and a yes answers with the chests that hold the item", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, agent } = chestOwner(scope);
  chat.reply(lendReply("yes"));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "lent");
  assert.deepEqual(chestBoard.ask("Ayla", "Theo")?.answer, { lend: "yes", places: [breadPlace(1, 10)], held: [{ item: "bread", count: 10 }] });
  assert.match(chat.requests[0]?.[1]?.content ?? "", /"Theo" asks you for 3 bread; your chests hold 10 bread\./u);
  assert.equal(agent["talks"]?.isMember("Theo"), false, "the whisper joins no conversation");
  await clockUntil(clock, () => runtime.said.length === 1);
  assert.deepEqual(spokenTo(runtime), ["Theo"]);
}));

test("a bot the village rows name is lent all it asks for; one they do not name is a stranger, lent nothing (plan 2026-12-26-collab-share-and-lend Task 5a)", onClock(async (clock, scope) => {
  const theos = plotRow(52, "home", { x: 42, y: 64, z: 0 }, "Theo", { village: true });
  for (const { rows, state, lent } of [{ rows: [theos], state: "lent", lent: [{ item: "bread", count: 3 }] }, { rows: [], state: "refused", lent: undefined }]) {
    const { runtime, chestBoard, chat } = chestOwner(scope, true, { settings: untrustingPersona().settings });
    runtime.areas.push(...rows);
    chat.reply(lendReply("yes"));
    runtime.inbox.push(askWhisper);
    await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === state);
    assert.deepEqual(chestBoard.loansTo("Theo")[0]?.items, lent);
  }
}));

test("an owner in a talk with a third bot still hears the ask, and the talk stays as it was", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, agent } = chestOwner(scope);
  // The answer to Theo says goodbye: it must not end the talk with Vex, of which it is no line.
  chat.reply({ spoken_to: ["Ayla"], say: "Hi Vex.", route: "talk", request: "" }, lendReply("no", { close: true }));
  runtime.inbox.push({ username: "Vex", channel: "chat", message: "Ayla, hello", addressed: true, distance: 3 });
  await clockUntil(clock, () => runtime.said.length === 1);
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "refused" && runtime.said.length === 2);
  assert.equal(agent["talks"]?.isMember("Vex"), true);
  assert.equal(agent["talks"]?.isMember("Theo"), false);
}));

test("a whisper naming nobody from a bot with no pending ask, and its public line, are not heard", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat } = chestOwner(scope, false);
  runtime.inbox.push(askWhisper);
  await clock.advance(5_000);
  assert.equal(chat.requests.length, 0);
  chestBoard.post({ owner: "Ayla", asker: "Theo", items: [{ item: "bread", count: 3 }], say: "Bread?", postedAt: monotonicNow(), dimension: "overworld" });
  runtime.inbox.push({ ...askWhisper, channel: "chat", distance: 3 });
  await clock.advance(5_000);
  assert.equal(chat.requests.length, 0, "a public line naming nobody is not the ask's whisper");
  assert.equal(chestBoard.state("Ayla", "Theo", monotonicNow()), "waiting");
}));

test("a reply with lend drops a give order and a trade of the same line, and says so in the log", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, action, lines, events, agent } = chestOwner(scope);
  const trade = { action: "propose", give: [{ item: "oak_log", count: 5 }], get: [{ item: "bread", count: 3 }], first: "me" };
  chat.reply(lendReply("yes", { route: "act", request: "give Theo 3 bread", trade }));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "lent" && runtime.said.length === 1);
  await clock.advance(5_000);
  assert.deepEqual(takenOrders(events), []);
  assert.equal(action.requests.length, 0, "no work call, so nothing is given");
  assert.deepEqual(agent["relations"]?.book.get("Theo")?.trades ?? [], []);
  assert.equal(lines.filter((line) => line.includes("answers Theo's chest ask (lend yes)")).length, 1);
}));

test("a reply sent again after a refused trade loses its order to its lend like a first one", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, events, lines } = chestOwner(scope);
  // Refused (I hold 10 oak_log, not 50), so the line is asked again; the second reply lends and orders.
  const tooMuch = { action: "propose", give: [{ item: "oak_log", count: 50 }], get: [{ item: "bread", count: 3 }], first: "me" };
  chat.reply({ spoken_to: ["Ayla"], say: "A trade?", route: "talk", request: "", trade: tooMuch }, lendReply("yes", { route: "act", request: "give Theo 3 bread" }));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "lent" && runtime.said.length === 1);
  await clock.advance(5_000);
  assert.deepEqual(takenOrders(events), []);
  assert.equal(lines.filter((line) => line.includes("answers Theo's chest ask (lend yes)")).length, 1);
}));

test("a yes beside a trade the checks would refuse is not asked again, so it is not lost", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat } = chestOwner(scope);
  const tooMuch = { action: "propose", give: [{ item: "oak_log", count: 50 }], get: [{ item: "bread", count: 3 }], first: "me" };
  // The second reply is what a send-back would get: it says nothing of lending.
  chat.reply(lendReply("yes", { trade: tooMuch }), { spoken_to: ["Ayla"], say: "Then no trade.", route: "talk", request: "" });
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => runtime.said.length === 1);
  assert.equal(chestBoard.state("Ayla", "Theo", monotonicNow()), "lent");
  assert.equal(chat.requests.length, 1, "the trade is dropped before the checks, so nothing is sent back");
}));

test("a whisper of the asker that names me joins a conversation", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, agent } = chestOwner(scope);
  chat.reply(lendReply("no"));
  runtime.inbox.push({ ...askWhisper, message: "Ayla, could you help me out?", addressed: true });
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "refused" && runtime.said.length === 1);
  assert.equal(agent["talks"]?.isMember("Theo"), true);
}));

test("the answer to an asker already in the talk is a line of it", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, agent } = chestOwner(scope);
  chat.reply({ spoken_to: ["Ayla"], say: "Hi Theo.", route: "talk", request: "" }, lendReply("no", { close: true }));
  runtime.inbox.push({ username: "Theo", channel: "chat", message: "Ayla, hello", addressed: true, distance: 3 });
  await clockUntil(clock, () => runtime.said.length === 1);
  assert.equal(agent["talks"]?.isMember("Theo"), true);
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "refused" && runtime.said.length === 2);
  assert.equal(agent["talks"]?.isMember("Theo"), false, "its goodbye ends the talk");
}));

// A player lends in chat (spec 2026-12-23-collab-s2a-chests D10): Ayla has asked the player Theo, and only Theo's own line answers.
const playerReply = (lent?: "yes" | "no" | "stop" | Record<string, unknown>, extra: object = {}) => ({ spoken_to: ["Ayla"], say: "Thanks.", route: "talk", request: "", ...(lent !== undefined && { lent }), ...extra });
const playerSays = (message: string, username = "Theo") => ({ username, channel: "chat" as const, message, addressed: false, distance: 3 });
const playerWhispers = (message: string, username = "Theo") => ({ username, channel: "whisper" as const, message, addressed: false });
const breadGrant = { operation: "grant", owner: "Theo", items: [{ item: "bread", count: 3 }], minutes: 10 };

/** Ayla, whose brain's other bot is Vex, beside the players Theo and Steve; `ask`: she has asked Theo for 3 bread (`op` "put": to keep 3 in his chest). */
function askingPlayer(scope: Parameters<typeof agentFor>[0], { ask = true, op }: { ask?: boolean; op?: "put" } = {}, options: Partial<AgentOptions> = {}) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 3, y: 64, z: 0 } }, { username: "Steve", position: { x: 4, y: 64, z: 0 } }] };
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  chestBoard.join("Ayla");
  const post = () => chestBoard.post({ owner: "Theo", asker: "Ayla", player: true, ...(op !== undefined && { op }), items: [{ item: "bread", count: 3 }], say: "Could I have 3 bread?", postedAt: monotonicNow(), dimension: "overworld" });
  if (ask) post();
  const lines: string[] = [];
  const made = journaledAgent(scope, runtime, {}, talkOptions({ otherAgents: others("Vex"), chestBoard, log: (line) => lines.push(line), random: () => 0.999, ...options }));
  const scored = (kind: string) => made.agent["relations"]?.book.get("Theo")?.ledger.filter((entry) => entry.kind === kind).length ?? 0;
  return { ...made, runtime, chestBoard, lines, post, scored };
}

test("a player's line naming nobody is heard while my ask waits, though others just talked, and their yes writes one grant of the asked counts", onClock(async (clock, scope) => {
  const { runtime, chat } = askingPlayer(scope);
  chat.reply({ spoken_to: ["unclear"], say: "", route: "ignore", request: "" }, playerReply("yes"));
  runtime.inbox.push(playerSays("anyone seen my dog?", "Steve"));
  await clockUntil(clock, () => chat.requests.length === 1);
  runtime.inbox.push(playerSays("sure, go ahead"));
  await clockUntil(clock, () => runtime.chestAccesses.length === 1 && runtime.said.length === 1);
  await clock.advance(30_000);
  assert.deepEqual(runtime.chestAccesses, [breadGrant]);
  const [system, user] = chat.requests[1] ?? [];
  assert.match(user?.content ?? "", /You asked "Theo" for 3 bread from their chests\./u);
  assert.match(system?.content ?? "", /"lent": null/u);
  assert.equal(chat.requests.length, 2, "no gift is asked about");
}));

test("a third player's yes lends nothing, and a line of the owner's that is no answer changes nothing: their yes after it counts", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat } = askingPlayer(scope);
  chat.reply(playerReply("yes"), playerReply(), playerReply("yes"));
  runtime.inbox.push(playerWhispers("yes, take it", "Steve"));
  await clockUntil(clock, () => runtime.said.length === 1);
  runtime.inbox.push(playerWhispers("what do you want it for?"));
  await clockUntil(clock, () => runtime.said.length === 2);
  await clock.advance(5_000);
  assert.doesNotMatch(chat.requests[0]?.[1]?.content ?? "", /You asked/u);
  assert.deepEqual([runtime.chestAccesses, chestBoard.state("Theo", "Ayla", monotonicNow())], [[], "waiting"]);
  runtime.inbox.push(playerWhispers("fine, take it"));
  await clockUntil(clock, () => runtime.chestAccesses.length === 1);
  assert.deepEqual(runtime.chestAccesses, [breadGrant]);
}));

test("after requestAnswerMinutes a player's yes lends nothing, their silence is not scored, and my line says they did not answer", onClock(async (clock, scope) => {
  const { runtime, chat, agent, scored } = askingPlayer(scope);
  chat.reply(playerReply("yes"));
  await clock.advance(2 * 60_000 + 1_000);
  runtime.inbox.push(playerWhispers("yes, take it"));
  await clockUntil(clock, () => runtime.said.length === 1);
  await clock.advance(30_000);
  assert.deepEqual(runtime.chestAccesses, []);
  assert.equal(scored("request_ignored"), 0);
  assert.deepEqual((await agent["relations"]?.chests?.lines(undefined))?.states, ['"Theo" did not answer your ask for 3 bread']);
}));

for (const [why, ask] of [["posted during the call, which was not shown it", false], ["replaced by a newer one during the call", true]] as const) {
  test(`a player's yes does not lend for an ask ${why}`, onClock(async (clock, scope) => {
    const { runtime, chestBoard, chat, post } = askingPlayer(scope, { ask });
    chat.reply(playerReply("yes"));
    const release = chat.hold();
    runtime.inbox.push(playerWhispers("yes, take it"));
    await clockUntil(clock, () => chat.requests.length === 1);
    post();
    release();
    await clockUntil(clock, () => runtime.said.length === 1);
    await clock.advance(5_000);
    assert.deepEqual([runtime.chestAccesses, chestBoard.state("Theo", "Ayla", monotonicNow())], [[], "waiting"]);
  }));
}

test("a player's no refuses my ask and is scored once", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, agent, scored } = askingPlayer(scope);
  chat.reply(playerReply("no"));
  runtime.inbox.push(playerWhispers("no, sorry"));
  await clockUntil(clock, () => scored("request_refused") === 1);
  await clock.advance(30_000);
  assert.deepEqual([chestBoard.state("Theo", "Ayla", monotonicNow()), scored("request_refused"), runtime.chestAccesses], ["refused", 1, []]);
  assert.deepEqual((await agent["relations"]?.chests?.lines(undefined))?.states, ['"Theo" refused to lend you 3 bread']);
}));

test("a player's stop takes back what they lent: the grant is revoked", onClock(async (clock, scope) => {
  const { runtime, chat } = askingPlayer(scope);
  chat.reply(playerReply("yes"), playerReply("stop"));
  runtime.inbox.push(playerWhispers("yes, take it"));
  await clockUntil(clock, () => runtime.chestAccesses.length === 1);
  runtime.inbox.push(playerWhispers("no wait, leave my things"));
  await clockUntil(clock, () => runtime.chestAccesses.length === 2);
  await clock.advance(30_000);
  assert.deepEqual(runtime.chestAccesses, [breadGrant, { operation: "revoke", kind: "take", owner: "Theo" }]);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /"Theo" lends you 3 bread from their chests\. "lent": "stop"/u);
}));

test("\"just two\" grants two, and their next line changes what the grant allows", onClock(async (clock, scope) => {
  const { runtime, chat } = askingPlayer(scope);
  chat.reply(playerReply({ bread: 2 }), playerReply({ bread: 1 }));
  runtime.inbox.push(playerWhispers("yes, but just two"));
  await clockUntil(clock, () => runtime.chestAccesses.length === 1);
  runtime.inbox.push(playerWhispers("actually, only one"));
  await clockUntil(clock, () => runtime.chestAccesses.length === 2);
  await clock.advance(30_000);
  assert.deepEqual(runtime.chestAccesses, [2, 1].map((count) => ({ ...breadGrant, items: [{ item: "bread", count }] })));
  assert.match(chat.requests[0]?.[1]?.content ?? "", /\{"bread": n\}/u);
}));

test("a count no one can read is sent back to be asked in words; read so twice, it gives no leave at all", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat } = askingPlayer(scope);
  chat.reply(playerReply({ bread: "a few" }), playerReply(undefined, { say: "How many may I take?" }), playerReply({ bread: "some" }), playerReply({ bread: "some" }));
  runtime.inbox.push(playerWhispers("take a few"));
  await clockUntil(clock, () => runtime.said.length === 1);
  assert.equal(runtime.said[0], "How many may I take?");
  assert.match(chat.requests[1]?.at(-1)?.content ?? "", /"lent" gives no whole number of bread/u);
  runtime.inbox.push(playerWhispers("some of them"));
  await clockUntil(clock, () => runtime.said.length === 2);
  await clock.advance(5_000);
  assert.deepEqual([chat.requests.length, runtime.chestAccesses, chestBoard.state("Theo", "Ayla", monotonicNow())], [4, [], "waiting"]);
}));

test("a bot's yes with a count lends that many of its own chest", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat } = chestOwner(scope);
  chat.reply(lendReply({ bread: 2 }));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "lent");
  assert.deepEqual(chestBoard.loansTo("Theo")[0]?.items, [{ item: "bread", count: 2 }]);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /"lend": \{"bread": n\}/u);
}));

test("a player's yes to an ask to put writes a put grant of the asked counts", onClock(async (clock, scope) => {
  const { runtime, chat } = askingPlayer(scope, { op: "put" });
  chat.reply(playerReply("yes"));
  runtime.inbox.push(playerWhispers("sure, put it in"));
  await clockUntil(clock, () => runtime.chestAccesses.length === 1);
  assert.deepEqual(runtime.chestAccesses, [{ ...breadGrant, kind: "put" }]);
}));

// What a player says to someone else gives no leave (plan 2026-12-23-collab-s2a-chests-a3 Task 35). Theo is talking with
// Ayla, so a later line of theirs naming another player still reaches her chat call. Bob is out of the talk: a line naming
// a member of a group talk is recorded without a chat call at all.
const hello = { ...playerSays("Ayla, hello"), addressed: true };
const toBob = { spoken_to: ["Bob"], say: "", route: "ignore", request: "" };
const withBob = (runtime: FakeRuntime): void => {
  runtime.snapshot = { ...runtime.snapshot, players: [...runtime.snapshot.players, { username: "Bob", position: { x: 200, y: 64, z: 0 } }] };
};

/** What Ayla's get_items of bread then withdraws from Theo's chest, the grants she wrote being its rows. */
async function breadTaken(written: FakeRuntime, chestBoard: ChestBoard): Promise<number[]> {
  const world = claimWorld([{ at: IN_HOUSE, holds: { bread: 6 } }]);
  for (const access of written.chestAccesses) {
    if (access.operation === "grant") granted(world.runtime, Object.fromEntries(access.items.map(({ item, count }) => [item, count])));
    else world.runtime.chestGrantRows = [];
  }
  await runStep({ skill: "get_items", items: [{ item: "bread", count: 8 }] }, contextFor(world.runtime, { self: "Ayla", chestBoard }));
  return world.runtime.submitted.filter(({ tool, input }) => tool === "use_container" && input.operation === "withdraw")
    .map(({ input }) => (input.items as { count: number }[])[0]!.count);
}

const toHer = { spoken_to: ["Ayla"], say: "Thanks.", route: "talk", request: "" };
const ordering = { ...toHer, route: "act", type: "request", starts_now: true };

for (const { reading, reply } of [
  { reading: "read as to Bob, \"lent\" yes on a talk route", reply: { ...toBob, route: "talk", lent: "yes" } },
  { reading: "read as to her, \"lent\" no", reply: { ...toHer, lent: "no" } },
  { reading: "read as to her, \"lent\" of 2", reply: { ...toHer, lent: { bread: 2 } } },
  { reading: "read as to her with an order", reply: { ...ordering, request: "take two bread from Theo's chest", lent: { bread: 2 } } },
]) {
  test(`a player's line to someone else, ${reading}, leaves my ask open: nothing is taken, no order either, and their answer after it counts`, onClock(async (clock, scope) => {
    const { runtime, chestBoard, chat, action, events } = askingPlayer(scope);
    withBob(runtime);
    chat.reply(playerReply(), reply, playerReply("yes"));
    runtime.inbox.push(hello);
    await clockUntil(clock, () => runtime.said.length === 1);
    const giftsAsked = chat.giftAsks.length;
    runtime.inbox.push(playerSays("Bob, I'll give you two"));
    await clockUntil(clock, () => chat.requests.length === 2);
    await clock.advance(5_000);
    // One call: no send-back for the reading, and no gift question about words said to Bob.
    assert.deepEqual([chat.requests.length, chat.giftAsks.length - giftsAsked, takenOrders(events), action.requests.length], [2, 0, [], 0]);
    assert.deepEqual([runtime.chestAccesses, chestBoard.state("Theo", "Ayla", monotonicNow())], [[], "waiting"]);
    assert.deepEqual(await breadTaken(runtime, chestBoard), []);
    runtime.inbox.push(playerWhispers("fine, take it"));
    await clockUntil(clock, () => runtime.chestAccesses.length === 1);
    assert.deepEqual(runtime.chestAccesses, [breadGrant]);
    assert.deepEqual(await breadTaken(runtime, chestBoard), [3]);
  }));
}

/** Theo, talking with Ayla, has lent her the 3 bread she asked for; `later`: the replies to the lines that follow. */
async function lentInTalk(clock: FakeClock, scope: Parameters<typeof agentFor>[0], ...later: object[]) {
  const made = askingPlayer(scope);
  withBob(made.runtime);
  made.chat.reply(playerReply(), playerReply("yes"), ...later);
  made.runtime.inbox.push(hello);
  await clockUntil(clock, () => made.runtime.said.length === 1);
  made.runtime.inbox.push(playerWhispers("yes, take it"));
  await clockUntil(clock, () => made.runtime.chestAccesses.length === 1);
  return made;
}

test("a count said to someone else leaves a player's leave as it was: all of it is still taken", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat } = await lentInTalk(clock, scope, { ...toBob, lent: { bread: 1 } });
  runtime.inbox.push(playerSays("Bob, you can have one"));
  await clockUntil(clock, () => chat.requests.length === 3);
  await clock.advance(30_000);
  assert.deepEqual(runtime.chestAccesses, [breadGrant]);
  assert.deepEqual(await breadTaken(runtime, chestBoard), [3]);
}));

test("a player's stop said to someone else still takes their leave back", onClock(async (clock, scope) => {
  const { runtime, chestBoard } = await lentInTalk(clock, scope, { ...toBob, lent: "stop" });
  runtime.inbox.push(playerSays("Bob, nobody touches my chests"));
  await clockUntil(clock, () => runtime.chestAccesses.length === 2);
  assert.deepEqual(runtime.chestAccesses.at(-1), { operation: "revoke", kind: "take", owner: "Theo" });
  assert.deepEqual(await breadTaken(runtime, chestBoard), []);
}));

test("\"just two\", read as unclear, is taken as said to her", onClock(async (clock, scope) => {
  const { runtime, chat } = askingPlayer(scope);
  chat.reply(playerReply(), playerReply({ bread: 2 }, { spoken_to: ["unclear"] }));
  runtime.inbox.push(hello);
  await clockUntil(clock, () => runtime.said.length === 1);
  runtime.inbox.push(playerSays("just two"));
  await clockUntil(clock, () => runtime.chestAccesses.length === 1);
  assert.deepEqual(runtime.chestAccesses, [{ ...breadGrant, items: [{ item: "bread", count: 2 }] }]);
}));

// The bot's own answer to an ask the code already holds with its terms counts, though the asker's line names a third one.
test("a bot's ask that names a third one is lent on my yes: the asker writes its grant", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat } = chestOwner(scope);
  withBob(runtime);
  chat.reply(toHer, { ...toHer, lend: "yes" });
  runtime.inbox.push(hello);
  await clockUntil(clock, () => runtime.said.length === 1);
  runtime.inbox.push(playerSays("may I have 3 bread? Bob ate mine"));
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "lent");
  const theos = new FakeRuntime();
  await new ChestAsks({ self: "Theo", board: chestBoard, runtime: theos, grantMinutes: 10, now: monotonicNow, isOnline: () => true, score: async () => {}, log: () => {} }).settle();
  assert.deepEqual(theos.chestAccesses, [{ ...breadGrant, owner: "Ayla" }]);
}));

test("an ask step whispers a player who claims a house, and their yes in chat writes the grant", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, action } = askingPlayer(scope, { ask: false });
  runtime.claims = [{ owner: "Theo", kind: "area", pending: false, dimension: "overworld", min: { x: 0, y: 60, z: 0 }, max: { x: 10, y: 70, z: 10 }, sign: { x: 0, y: 64, z: 0 }, lines: ["Theo's shop"] }];
  chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "ask Theo for 3 bread", type: "request" }, { spoken_to: ["Ayla"], say: "Waiting on Theo.", route: "talk", request: "" }, playerReply("yes"));
  action.reply({ step: { skill: "ask_chest", owner: "Theo", op: "take", items: [{ item: "bread", count: 3 }], say: "Could I have 3 bread, Theo?" } }, { done: "asked Theo" });
  runtime.inbox.push(playerWhispers("ask Theo for 3 bread", "Steve"));
  await clockUntil(clock, () => chestBoard.ask("Theo", "Ayla")?.player === true, 60_000);
  runtime.inbox.push(playerWhispers("yes, take it"));
  await clockUntil(clock, () => runtime.chestAccesses.length === 1, 60_000);
  assert.deepEqual(runtime.chestAccesses, [breadGrant]);
}));

test("in a group, the yes of the player I asked is read though another member spoke meanwhile", onClock(async (clock, scope) => {
  const { runtime, chat, agent } = askingPlayer(scope);
  chat.reply(playerReply(undefined, { say: "Hi Vex." }), playerReply(undefined, { say: "Hi Theo." }), playerReply("yes"), playerReply("yes"));
  for (const username of ["Vex", "Theo"]) await clock.settle(agent.handle({ ...playerSays("Ayla, hello", username), addressed: true }), 60_000);
  assert.deepEqual(agent.conversation?.members, ["Ayla", "Vex", "Theo"]);
  // Vex spoke after the message Ayla is about to read.
  agent["inbox"].push(playerSays("anyone hungry?", "Vex"));
  const answer = playerSays("sure, go ahead");
  await clock.settle(agent.handle(answer, heardOnce(answer)), 60_000);
  await clockUntil(clock, () => runtime.chestAccesses.length === 1);
  assert.deepEqual(runtime.chestAccesses, [breadGrant]);
}));

test("a player's yes is no order: with the roll against them it lends all the same, is said, and takes on no order", onClock(async (clock, scope) => {
  const { runtime, chat, action, events, lines } = askingPlayer(scope, {}, ROLLED_NO);
  // An "act" of a remark is sent back, and a turned-down order's line is not said: neither touches an answer to my ask.
  chat.reply(playerReply("yes", { type: "remark", route: "act", request: "take 3 bread from Theo's chest", starts_now: true }));
  runtime.inbox.push(playerWhispers("yes, take it"));
  await clockUntil(clock, () => runtime.chestAccesses.length === 1 && runtime.said.length === 1);
  await clock.advance(5_000);
  assert.deepEqual([chat.requests.length, takenOrders(events), action.requests.length], [1, [], 0]);
  assert.equal(lines.filter((line) => line.includes("answers my chest ask to Theo (lent yes)")).length, 1);
}));

test("what left the bag while the yes was being made is counted: bread I promised a player is then not lent from the chest", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, agent, lines } = chestOwner(scope);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 10 }], players: [...runtime.snapshot.players, { username: "Steve", position: { x: 2, y: 64, z: 0 } }] };
  // The bag covers what Ayla promises Steve, so the chest's 10 bread are free when Theo's ask is shown.
  await agent["relations"]!.trades.onDecision({ action: "accept", give: [{ item: "bread", count: 10 }], get: [{ item: "coal", count: 1 }], first: "them" }, "Steve", runtime.snapshot);
  assert.equal(agent["relations"]!.book.trades().at(-1)?.state, "agreed");
  chat.reply(lendReply("yes"));
  const release = chat.hold();
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chat.requests.length === 1);
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  release();
  await clockUntil(clock, () => lines.some((line) => line.startsWith("answered Theo's chest ask")));
  assert.equal(chestBoard.ask("Ayla", "Theo")?.answer?.lend, "no");
}));

test("a yes with no look around to count it on is not taken: the ask stays open and the log says why", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, lines } = chestOwner(scope);
  chat.reply(lendReply("yes"));
  const release = chat.hold();
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chat.requests.length === 1);
  const status = runtime.status.bind(runtime);
  runtime.status = async () => { throw new Error("[BODY_RESTARTED] gone"); };
  release();
  await clockUntil(clock, () => lines.some((line) => line.startsWith("could not look around before lending, so my yes to Theo's chest ask is not taken")));
  runtime.status = status;
  assert.equal(chestBoard.state("Ayla", "Theo", monotonicNow()), "waiting");
}));

test("an ask replaced while the reply is being made is not answered by it", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, lines } = chestOwner(scope);
  chat.reply(lendReply("yes"));
  const release = chat.hold();
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chat.requests.length === 1);
  chestBoard.post({ owner: "Ayla", asker: "Theo", items: [{ item: "dirt", count: 1 }], say: "Or some dirt?", postedAt: monotonicNow(), dimension: "overworld" });
  release();
  await clockUntil(clock, () => lines.some((line) => line.includes("chest ask is gone")));
  assert.equal(chestBoard.state("Ayla", "Theo", monotonicNow()), "waiting");
  assert.deepEqual(chestBoard.loansTo("Theo"), []);
}));

test("the chests counted and lent are those of the asker's dimension", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat } = chestOwner(scope, false);
  runtime.containers = [chestAt(1, "bread", 10), { ...chestAt(3, "bread", 4), dimension: "the_nether" }];
  chestBoard.post({ owner: "Ayla", asker: "Theo", items: [{ item: "bread", count: 3 }], say: "Bread?", postedAt: monotonicNow(), dimension: "the_nether" });
  chat.reply(lendReply("yes"));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "lent");
  assert.deepEqual(chestBoard.ask("Ayla", "Theo")?.answer, { lend: "yes", places: [breadPlace(3, 4)], held: [{ item: "bread", count: 4 }] });
  assert.match(chat.requests[0]?.[1]?.content ?? "", /your chests hold 4 bread\./u);
}));

test("a line whose chests cannot be read while the body is away waits for it", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, lines } = chestOwner(scope);
  await clockUntil(clock, () => lines.some((line) => line.startsWith("listening as")));
  const read = runtime.knownContainers.bind(runtime);
  let away = true;
  runtime.knownContainers = async (...args) => {
    if (away) { away = false; throw new Error("[BODY_RESTARTED] the body was restarted"); }
    return read(...args);
  };
  chat.reply(lendReply("yes"));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "lent", 60_000);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /your chests hold 10 bread\./u);
}));

test("while the grant is open the owner's prompt names it, and a stop takes it back", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat } = chestOwner(scope);
  chat.reply(lendReply("yes"), lendReply("stop"));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "lent" && runtime.said.length === 1);
  runtime.inbox.push({ ...askWhisper, message: "thanks Ayla", addressed: true });
  await clockUntil(clock, () => chestBoard.loansTo("Theo")[0]?.stopped === true);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /You lent "Theo" 3 bread/u);
  assert.equal(chestBoard.loan("Ayla", "Theo", monotonicNow(), 600_000), undefined);
}));

test("a chest ask is no request of mine: two open requests to the asker are untouched by its answer", onClock(async (clock, scope) => {
  const { runtime, chat, chestBoard, agent, lines } = chestOwner(scope);
  const relations = agent["relations"]!;
  // Only once it listens: the startup recall replaces the book's records.
  await clockUntil(clock, () => lines.some((line) => line.startsWith("listening as")));
  relations.asked(["Theo"], "oak logs", null, runtime.snapshot);
  relations.asked(["Theo"], "a torch", null, runtime.snapshot);
  await clockUntil(clock, () => relations.book.get("Theo")?.requests.length === 2);
  chat.reply(lendReply("no"));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "refused" && runtime.said.length === 1);
  assert.deepEqual(relations.book.get("Theo")?.requests.map((q) => q.what), ["oak logs", "a torch"]);
  assert.doesNotMatch(requestLines(relations.book.get("Theo")!, "Theo", Date.now()).join("\n"), /bread/u);
}));

test("a yes names the chests of the read that counted them, though the body is away by the time the reply lands", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, lines } = chestOwner(scope);
  await clockUntil(clock, () => lines.some((line) => line.startsWith("listening as")));
  const read = runtime.knownContainers.bind(runtime);
  let reads = 0;
  runtime.knownContainers = async (...args) => {
    if (++reads > 1) throw new Error("[BODY_RESTARTED] the body was restarted");
    return read(...args);
  };
  chat.reply(lendReply("yes"));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.loansTo("Theo").length === 1);
  assert.deepEqual(chestBoard.loansTo("Theo")[0]?.ask.answer, { lend: "yes", places: [breadPlace(1, 10)], held: [{ item: "bread", count: 10 }] });
  assert.ok(lines.includes("answered Theo's chest ask: yes"), "a yes that names its chests says no more");
}));

test("a yes when no chest of mine that I know holds the items stays a yes, names none, and says so", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, lines } = chestOwner(scope);
  runtime.containers = [chestAt(2, "dirt", 5)];
  chat.reply(lendReply("yes"));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "lent");
  assert.deepEqual(chestBoard.ask("Ayla", "Theo")?.answer, { lend: "yes", places: [], held: [{ item: "bread", count: 0 }] });
  assert.ok(lines.includes("answered Theo's chest ask: yes (no chest of mine that I know holds 3 bread)"));
}));

for (const [lend, state] of [["yes", "lent"], ["no", "refused"]] as const) {
  test(`a chest ask answered ${lend === "yes" ? "yes" : "no"} leaves no open request on my record of the asker and no request_ignored after the answer time (collaboration Task 2)`, onClock(async (clock, scope) => {
    const { runtime, chestBoard, chat, agent, events, lines } = chestOwner(scope);
    await clockUntil(clock, () => lines.some((line) => line.startsWith("listening as")));
    chat.reply(lendReply(lend));
    runtime.inbox.push(askWhisper);
    await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === state && runtime.said.length === 1);
    assert.deepEqual(agent["relations"]?.book.get("Theo")?.requests ?? [], []);
    await clock.advance(2 * 60_000 + 1);
    assert.deepEqual(agent["relations"]?.book.get("Theo")?.requests ?? [], []);
    assert.deepEqual(events.flatMap((event) => (event.kind === "relation" && event.scoreKind === "request_ignored" ? [event.scoreKind] : [])), []);
    const theo = await theoLooksLate(chestBoard);
    assert.deepEqual(theo.scores.filter((score) => score.startsWith("request_ignored")), []);
    assert.deepEqual(theo.logs, []);
  }));
}

/** Theo's side of the board once the answer time is over: two looks, with what they scored and logged. */
async function theoLooksLate(chestBoard: ChestBoard) {
  const scores: string[] = [];
  const logs: string[] = [];
  const theo = new ChestAsks({ self: "Theo", board: chestBoard, runtime: new FakeRuntime(), grantMinutes: 10, strangerMinutes: 30, now: () => monotonicNow() + 2 * 60_000, isOnline: () => true, score: async (partner, kind) => { scores.push(`${kind} ${partner}`); }, log: (line) => logs.push(line) });
  await theo.settle();
  await theo.settle();
  return { scores, logs };
}

const UNREAD = "Ayla had not read my ask for 3 bread in time: no answer is not held against them";
const noAnswer = { spoken_to: ["Ayla"], say: "Hm.", route: "talk", request: "" };

test("an ask my chat call showed and I did not answer is held against me", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat } = chestOwner(scope);
  chat.reply(noAnswer);
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => runtime.said.length === 1);
  const theo = await theoLooksLate(chestBoard);
  assert.deepEqual(theo, { scores: ["request_ignored Ayla"], logs: [] });
}));

test("an ask left out of my chat call because my chests could not be read is not held against me", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, lines } = chestOwner(scope);
  await clockUntil(clock, () => lines.some((line) => line.startsWith("listening as")));
  runtime.knownContainers = async () => { throw new Error("disk I/O error"); };
  chat.reply(noAnswer);
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => runtime.said.length === 1);
  assert.doesNotMatch(chat.requests[0]?.[1]?.content ?? "", /asks you for/u);
  assert.deepEqual(await theoLooksLate(chestBoard), { scores: [], logs: [UNREAD] });
}));

test("an ask whose line the chat call failed on is not held against me", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, lines } = chestOwner(scope);
  // No scripted reply: the model call throws an error that is no model outage, so the line is dropped.
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => lines.some((line) => line.startsWith("chat tier failed on")));
  assert.equal(chat.requests.length, 1);
  assert.deepEqual(await theoLooksLate(chestBoard), { scores: [], logs: [UNREAD] });
}));

test("an ask of a line left alone with no model call is not held against me", onClock(async (clock, scope) => {
  const { runtime, chestBoard, mind, lines } = chestOwner(scope);
  let calls = 0;
  mind.chat = async () => { calls += 1; return { route: "ignore", say: "", request: "", asked: false }; };
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => calls === 1 && lines.some((line) => line.startsWith('Theo: "could you help me out?" -> ignore')));
  assert.deepEqual(await theoLooksLate(chestBoard), { scores: [], logs: [UNREAD] });
}));

// Main's rule for a line its speaker has spoken past (ticket 27): the reply is not said, the line is read again with what
// they added, and the answer counts at that reading.
test("a yes whose line its speaker has spoken past is not said; the line is read again and that reading lends", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, lines } = chestOwner(scope);
  chat.reply(lendReply("yes"), lendReply("yes"));
  const release = chat.hold();
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chat.requests.length === 1);
  runtime.inbox.push({ ...askWhisper, message: "or never mind" });
  // The poll empties the runtime's inbox as it takes the newer line.
  await clockUntil(clock, () => runtime.inbox.length === 0);
  release();
  await clockUntil(clock, () => lines.some((line) => line.includes("superseded")) && chestBoard.loansTo("Theo").length === 1);
  assert.equal(chestBoard.state("Ayla", "Theo", monotonicNow()), "lent");
  await clock.advance(5_000);
  assert.equal(chestBoard.loansTo("Theo").length, 1);
  assert.equal(chat.requests.length, 2);
  assert.equal(runtime.said.length, 1, "only the second reading's line");
}));

test("with relations off an ask step asks nobody: no bot could be answered", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3), { username: "Theo", position: { x: 3, y: 64, z: 0 } }] };
  runtime.claims = [{ owner: "Theo", kind: "area", pending: false, dimension: "overworld", min: { x: 0, y: 60, z: 0 }, max: { x: 10, y: 70, z: 10 }, sign: { x: 0, y: 64, z: 0 }, lines: ["Theo's shop"] }];
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  chestBoard.join("Ayla");
  chestBoard.join("Theo");
  const persona = testPersona();
  const settings = { ...persona.settings, relations: { ...persona.settings.relations, enabled: false } };
  const { chat, action } = journaledAgent(scope, runtime, { settings }, { otherAgents: others("Theo"), chestBoard });
  chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "ask Theo for 3 bread" });
  action.reply({ step: { skill: "ask_chest", owner: "Theo", op: "take", items: [{ item: "bread", count: 3 }], say: "Could I have 3 bread, Theo?" } }, { done: "could not ask" });
  runtime.inbox.push({ username: "Steve", channel: "whisper", message: "ask Theo for 3 bread", addressed: false });
  await clockUntil(clock, () => action.requests.length === 2, 60_000);
  assert.match(action.requests[1]?.[1]?.content ?? "", /is not a bot you can ask/u);
  assert.equal(chestBoard.ask("Theo", "Ayla"), undefined);
}));

test("an ask step whispers the owner, keeps the line in the asker's own history, and writes the grant after the owner's yes", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3), { username: "Theo", position: { x: 3, y: 64, z: 0 } }] };
  runtime.claims = [{ owner: "Theo", kind: "area", pending: false, dimension: "overworld", min: { x: 0, y: 60, z: 0 }, max: { x: 10, y: 70, z: 10 }, sign: { x: 0, y: 64, z: 0 }, lines: ["Theo's shop"] }];
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  chestBoard.join("Ayla");
  chestBoard.join("Theo");
  const { chat, action } = journaledAgent(scope, runtime, {}, { otherAgents: others("Theo"), chestBoard });
  chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "ask Theo for 3 bread" }, { spoken_to: ["Ayla"], say: "Waiting on Theo.", route: "talk", request: "" });
  action.reply({ step: { skill: "ask_chest", owner: "Theo", op: "take", items: [{ item: "bread", count: 3 }], say: "Could I have 3 bread, Theo?" } }, { done: "asked Theo" });
  runtime.inbox.push({ username: "Steve", channel: "whisper", message: "ask Theo for 3 bread", addressed: false });
  await clockUntil(clock, () => chestBoard.state("Theo", "Ayla", monotonicNow()) === "waiting", 60_000);
  chestBoard.answer("Theo", "Ayla", { lend: "yes", places: [] }, monotonicNow());
  await clockUntil(clock, () => runtime.chestAccesses.length === 1);
  assert.deepEqual(runtime.chestAccesses[0], { operation: "grant", owner: "Theo", items: [{ item: "bread", count: 3 }], minutes: 10 });
  runtime.inbox.push({ username: "Steve", channel: "whisper", message: "how is it going?", addressed: false });
  await clockUntil(clock, () => chat.requests.length === 2, 60_000);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /Could I have 3 bread, Theo\?/u);
}));

// A member's need (collaboration S2b, spec D5): its whisper is heard, the chat call reads it, its "help" answer is
// applied before any return, and a yes is an errand on the stack. The board is real; Theo asks, Ayla loves cutting wood.
const spruce = [{ item: "spruce_log", count: 64 }];

function needBoard() {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const journal: NeedJournalEvent[] = [];
  board.join("Theo", { needJournal: (event) => journal.push(event) });
  return { board, journal };
}

/** Theo's need asked of `to`, whispered unless `whispered` is false. */
function post(board: VillageBoard, id: string, to: readonly string[] = ["Ayla"], extra: { activity?: Activity; items?: typeof spruce; whispered?: boolean } = {}) {
  board.postNeed({ id, poster: "Theo", items: extra.items ?? spruce, activity: extra.activity ?? "woodcutting", to, bounds: { answerMs: 120_000, startMs: 600_000, quietMs: 900_000 } });
  if (extra.whispered !== false) board.whispered(id, to);
}

const lovesWood = (name: string) => ({ id: name, username: name, displayName: name, preferences: { loves: ["woodcutting" as const], likes: [], dislikes: [], hates: [] } });
const needTalk = () => ({ budget: new ConversationBudget(2), modelFree: () => false });

/** A helper on the board that is not run: its stack moves only by what it is handed. */
function helperAgent(board: VillageBoard, name = "Ayla", extra: Partial<AgentOptions> = {}) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3), { username: "Theo", position: { x: 4, y: 64, z: 0 } }] };
  const events: BrainEvent[] = [];
  const logs: string[] = [];
  const tiers = scriptedMind();
  const agent = new Agent({ persona: testPersona(lovesWood(name)), runtime, mind: tiers.mind, otherAgents: others("Theo", "Vex"), log: (line) => logs.push(line), journal: (event) => events.push(event), typing: INSTANT_TYPING, obeyRandom: () => 0, villageBoard: board, conversations: needTalk(), ...extra });
  return { agent, runtime, events, logs, stack: agent["stack"], ...tiers };
}

const theoWhisper = (message = "could you fetch me some spruce logs?") => ({ username: "Theo", channel: "whisper" as const, message, addressed: false });
const helpReply = (help: "yes" | "no", extra: object = {}) => ({ spoken_to: ["Ayla"], say: "Alright.", route: "talk", request: "", help, ...extra });
/** The stack, bottom first: an errand by the id of its need, any other work by its text. */
const onStack = (stack: readonly Work[]) => stack.map((work) => work.objective.needErrand?.needId ?? work.objective.text);
const promptOf = (chat: { readonly requests: readonly (readonly { readonly content: string }[])[] }, call: number) => chat.requests[call]?.[1]?.content ?? "";
const heardAlone = (clock: FakeClock, bot: ReturnType<typeof helperAgent>, message: Parameters<typeof decideHeard>[1]) => clock.settle(decideHeard(bot.agent["chatHost"], message, undefined, 0, undefined, []), 10_000);
const handled = (clock: FakeClock, bot: ReturnType<typeof helperAgent>, message: Parameters<Agent["handle"]>[0]) => clock.settle(bot.agent.handle(message), 10_000);

test("a need's whisper naming nobody is heard when idle, before the need is whispered to all, and not without a need", onClock(async (clock) => {
  const { board } = needBoard();
  const bot = helperAgent(board);
  assert.equal(await heardAlone(clock, bot, theoWhisper()), null, "an agent's line is not heard outside a conversation");
  assert.equal(bot.chat.requests.length, 0);
  post(board, "n1", ["Ayla"], { whispered: false });
  board.tell("Theo", "Ayla", { owner: "Theo", dimension: bot.runtime.snapshot.dimension, door: { x: 10, y: 64, z: 0 }, temporary: false, houses: [], plots: [], tastes: { loves: [], likes: [], dislikes: [], hates: ["woodcutting"] } });
  bot.chat.reply(helpReply("no", { say: "" }));
  assert.notEqual(await heardAlone(clock, bot, theoWhisper()), null);
  assert.match(promptOf(bot.chat, 0), /"Theo" asks you for 64 spruce_log \(woodcutting: they hate it, you love it\)\. You hold 0 such requests\. Say in "help": "yes" or "no"\./u);
}));

test("a need's whisper is heard in a talk with a third bot: its answer is applied, its speaker joins nothing and the talk takes no line for it", onClock(async (clock) => {
  const { board } = needBoard();
  const bot = helperAgent(board);
  bot.chat.reply({ spoken_to: ["Ayla"], say: "Fine, Vex.", route: "talk", request: "" }, helpReply("no"));
  await handled(clock, bot, say("Vex", "Ayla, how are you?"));
  const talks = bot.agent["talks"]!;
  const lines = talks.current?.lines;
  post(board, "n1");
  await handled(clock, bot, theoWhisper());
  assert.equal(board.openNeed("Theo", "woodcutting"), null, "declined");
  assert.deepEqual([talks.isMember("Vex"), talks.isMember("Theo"), talks.current?.lines], [true, false, lines]);
}));

for (const route of ["ignore", "talk", "later", "act"] as const) {
  test(`a yes on a ${route} line takes the need: an errand with no requester, journalled to the poster`, onClock(async (clock) => {
    const { board, journal } = needBoard();
    const bot = helperAgent(board);
    post(board, "n1");
    bot.chat.reply(helpReply("yes", route === "ignore" ? { spoken_to: ["Vex"], say: "", route } : { route, request: route === "talk" ? "" : "fetch wood" }));
    await handled(clock, bot, theoWhisper());
    assert.deepEqual(onStack(bot.stack), ["n1"]);
    const [work] = bot.stack;
    assert.deepEqual([work?.objective.requester, work?.objective.purpose, work?.objective.needErrand], [null, "woodcutting", { needId: "n1", poster: "Theo", items: spruce }]);
    assert.deepEqual(journal.filter((line) => line.event === "need_taken").map((line) => [line.id, line.by]), [["n1", "Ayla"]]);
    assert.equal(bot.chat.requests.length, 1, "taken once, with no send-back");
    assert.equal(bot.runtime.said.length, route === "ignore" ? 0 : 1);
  }));
}

test("a no declines the need, and a reply with no help leaves it open", onClock(async (clock) => {
  const { board, journal } = needBoard();
  const bot = helperAgent(board);
  post(board, "n1");
  bot.chat.reply({ spoken_to: ["Ayla"], say: "Let me think.", route: "talk", request: "" }, helpReply("no"));
  await handled(clock, bot, theoWhisper());
  assert.equal(board.openNeed("Theo", "woodcutting")?.taker, null, "no field is no answer");
  await handled(clock, bot, theoWhisper("well?"));
  assert.equal(board.openNeed("Theo", "woodcutting"), null);
  assert.equal(journal.filter((line) => line.event === "need_declined").length, 1);
  assert.deepEqual(bot.stack, []);
}));

test("a reply with help and an order, a give and a trade takes none of the three: only the errand", onClock(async (clock) => {
  const { board } = needBoard();
  const bot = helperAgent(board, "Ayla", { tradeBoard: new TradeBoard() });
  post(board, "n1");
  bot.chat.reply(helpReply("yes", { route: "act", request: "give_item 3 bread to Theo", starts_now: true, trade: { action: "propose", give: [{ item: "bread", count: 1 }], get: [{ item: "iron_ingot", count: 3 }], first: "me" } }));
  await handled(clock, bot, theoWhisper());
  assert.deepEqual(onStack(bot.stack), ["n1"]);
  assert.equal(bot.chat.requests.length, 1);
  assert.equal(bot.events.some((event) => event.kind === "trade"), false, "no trade was made");
  assert.ok(bot.logs.includes(`the line answers Theo's need (help yes): its request and trade are not taken ("give_item 3 bread to Theo")`), bot.logs.join("\n"));
}));

test("two bots say yes to one need: one errand", onClock(async (clock) => {
  const { board } = needBoard();
  const ayla = helperAgent(board, "Ayla");
  const bruno = helperAgent(board, "Bruno");
  post(board, "n1", ["Ayla", "Bruno"]);
  const releaseAyla = ayla.chat.hold();
  const releaseBruno = bruno.chat.hold();
  ayla.chat.reply(helpReply("yes"));
  bruno.chat.reply(helpReply("yes", { spoken_to: ["Bruno"] }));
  const first = ayla.agent.handle(theoWhisper());
  const second = bruno.agent.handle(theoWhisper());
  await clockUntil(clock, () => ayla.chat.requests.length === 1 && bruno.chat.requests.length === 1);
  releaseAyla();
  await clock.settle(first, 10_000);
  releaseBruno();
  await clock.settle(second, 10_000);
  assert.deepEqual([onStack(ayla.stack), onStack(bruno.stack)], [["n1"], []]);
  assert.ok(bruno.logs.includes("village: the need of Theo (64 spruce_log) is over or taken: the yes is not applied"), bruno.logs.join("\n"));
}));

test("a need ended before the answer takes nothing", onClock(async (clock) => {
  const { board } = needBoard();
  const bot = helperAgent(board);
  post(board, "n1");
  const release = bot.chat.hold();
  bot.chat.reply(helpReply("yes"));
  const answered = bot.agent.handle(theoWhisper());
  await clockUntil(clock, () => bot.chat.requests.length === 1);
  board.endNeed("n1", "cancelled");
  release();
  await clock.settle(answered, 10_000);
  assert.deepEqual(bot.stack, []);
}));

test("with two needs of one poster the call shows the newest, and a yes takes it though a third is posted before the answer", onClock(async (clock) => {
  const { board } = needBoard();
  const bot = helperAgent(board);
  post(board, "wood");
  post(board, "ore", ["Ayla"], { activity: "mining", items: [{ item: "coal", count: 8 }] });
  const release = bot.chat.hold();
  bot.chat.reply(helpReply("yes"));
  const answered = bot.agent.handle(theoWhisper());
  await clockUntil(clock, () => bot.chat.requests.length === 1);
  post(board, "wheat", ["Ayla"], { activity: "farming", items: [{ item: "wheat", count: 8 }] });
  release();
  await clock.settle(answered, 10_000);
  assert.match(promptOf(bot.chat, 0), /asks you for 8 coal/u);
  assert.deepEqual(onStack(bot.stack), ["ore"]);
  assert.deepEqual([board.openNeed("Theo", "woodcutting")?.taker, board.openNeed("Theo", "farming")?.taker], [null, null]);
}));

const oldErrand = (): Work => newWork({ text: "an older errand", requester: null, purpose: "mining", needErrand: { needId: "old", poster: "Theo", items: [{ item: "coal", count: 8 }] } });
const ownGoal = () => newWork({ text: "own goal", requester: null, purpose: "building" });
const shelter = () => newWork({ text: "dig a shelter", requester: null, purpose: null }, null, { info: { kind: "night", cause: "night", raisedAt: 0 }, order: null, told: false });
/** The work with a step running, as the work loop leaves it while its skill runs. */
function running(work: Work, skill: "collect_block" | "dig_shelter" = "collect_block"): Work {
  const controller = new AbortController();
  work.step = controller;
  work.running = { step: skill === "dig_shelter" ? { skill } : { skill, block: "oak_log", count: 1 }, controller };
  return work;
}
const handOff = () => newWork({ text: "hand over bread", requester: null, purpose: null, handoff: { tradeId: "t1", partner: "Vex", give: [{ item: "bread", count: 1 }], first: true } as never });

const ERRAND_PLACES: readonly (readonly [string, () => Work[], readonly string[]])[] = [
  ["over its own goal", () => [running(ownGoal())], ["own goal", "n1"]],
  ["under a player's order", () => [running(newWork({ text: "come here", requester: "Steve", purpose: null }))], ["n1", "come here"]],
  ["under a trade hand-off, above its own goal", () => [ownGoal(), running(handOff())], ["own goal", "n1", "hand over bread"]],
  ["under an earlier errand, above its own goal", () => [ownGoal(), running(oldErrand())], ["own goal", "n1", "old"]],
  ["under a shelter being dug over its own goal", () => [ownGoal(), running(shelter(), "dig_shelter")], ["own goal", "n1", "dig a shelter"]],
  ["under a shelter with nothing else on the stack", () => [running(shelter(), "dig_shelter")], ["n1", "dig a shelter"]],
  ["under a queued order and the shelter above it", () => [newWork({ text: "later order", requester: "Steve", purpose: null }), running(shelter(), "dig_shelter")], ["n1", "later order", "dig a shelter"]],
];
for (const [name, before, after] of ERRAND_PLACES) {
  test(`an errand goes ${name}`, onClock(async (clock) => {
    const { board } = needBoard();
    const bot = helperAgent(board);
    const works = before();
    bot.stack.push(...works);
    post(board, "n1");
    bot.chat.reply(helpReply("yes"));
    await handled(clock, bot, theoWhisper());
    assert.deepEqual(onStack(bot.stack), after);
    assert.equal(works.at(-1)?.step?.signal.aborted, after.at(-1) === "n1", "only the own goal's step is set aside");
  }));
}

test("a player's later order pauses the errand", onClock(async (clock) => {
  const { board } = needBoard();
  const bot = helperAgent(board);
  post(board, "n1");
  bot.chat.reply(helpReply("yes"), { spoken_to: ["Ayla"], say: "Coming!", route: "act", request: "come here", starts_now: true });
  await handled(clock, bot, theoWhisper());
  const errand = running(bot.stack[0]!);
  await handled(clock, bot, say("Steve", "Ayla, come here"));
  assert.deepEqual(onStack(bot.stack), ["n1", "come here"]);
  assert.equal(errand.step?.signal.aborted, true);
}));

// What the code does now, no spec decides it: an errand has no requester, so a hand-off that arrives treats it as the
// bot's own work, not as a player's running order (under which it would wait).
test("a trade hand-off that arrives while an errand runs goes on top of it, and the errand's step is stopped (the join of main's hand-off on top and the collaboration track's errand)", onClock(async (clock) => {
  const { board } = needBoard();
  const bot = helperAgent(board);
  post(board, "n1");
  bot.chat.reply(helpReply("yes"));
  await handled(clock, bot, theoWhisper());
  const errand = running(bot.stack[0]!);
  bot.agent["takeHandoff"]({ kind: "give", tradeId: "t1", partner: "Vex", items: [{ item: "bread", count: 5 }] });
  assert.deepEqual(bot.stack.map((work) => work.objective.needErrand?.needId ?? work.objective.handoff?.tradeId), ["n1", "t1"]);
  assert.equal(errand.step?.signal.aborted, true);
}));

test("a need's whisper read by the chat poll is taken even when a newer line supersedes it", onClock(async (clock, scope) => {
  const { board, journal } = needBoard();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { agent, events, chat, action } = journaledAgent(scope, runtime, lovesWood("Ayla"), { villageBoard: board, conversations: needTalk(), otherAgents: others("Theo"), log: (line) => logs.push(line) });
  await clockUntil(clock, () => logs.some((line) => line.startsWith("listening as")));
  const releaseWork = action.hold();
  const release = chat.hold();
  // The newer line has the first one read again (ticket 27): the need is taken at that reading.
  chat.reply(helpReply("yes"), helpReply("yes"));
  post(board, "n1");
  try {
    runtime.inbox.push(theoWhisper());
    await clockUntil(clock, () => chat.requests.length === 1);
    runtime.inbox.push(theoWhisper("please"));
    await clockUntil(clock, () => runtime.inbox.length === 0);
    release();
    await clockUntil(clock, () => events.some((event) => event.kind === "chat" && event.superseded) && action.requests.length === 1);
    assert.deepEqual(onStack(agent["stack"]), ["n1"]);
    assert.equal(journal.filter((line) => line.event === "need_taken").length, 1);
    assert.match(action.requests[0]?.[1]?.content ?? "", /Objective \(asked by Theo\): .*asked you for 64 spruce_log and you said yes/u, "the work loop takes the errand up, not as its own goal");
    assert.match(agent.activity, /\(for Theo\)/u);
  } finally {
    releaseWork(); // a work call still held would keep the agent from stopping, and hide a failed assertion behind a timeout
  }
}));

test("a player's stop ends the errand, and a new need can be taken after it", onClock(async (clock) => {
  const { board } = needBoard();
  const bot = helperAgent(board);
  post(board, "n1");
  // The stop ends the talk with Theo, and its summary is asked at once.
  bot.chat.reply(helpReply("yes"), { spoken_to: ["Ayla"], say: "Stopping.", route: "stop", request: "" }, { gist: "Theo asked for logs." }, helpReply("yes"));
  await handled(clock, bot, theoWhisper());
  await handled(clock, bot, say("Steve", "Ayla, stop"));
  assert.deepEqual(bot.stack, []);
  post(board, "ore", ["Ayla"], { activity: "mining", items: [{ item: "coal", count: 8 }] });
  await handled(clock, bot, theoWhisper("and some coal?"));
  assert.deepEqual(onStack(bot.stack), ["ore"], bot.logs.join("\n"));
}));

// A village vote (collaboration S4, spec D3): its asker's whisper is heard, the chat call shows the vote, and the
// model's "vote" is the only answer counted; a reply that answers it sends no words and takes nothing else on. The board
// is real; Theo asks to live on the land of Hana, whose members are Ayla and Finn.
// The board and the controllers on it read one clock, `monotonicNow()`: the test's mocked clock moves both.
function votingBoard() {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const counted: string[] = [];
  board.join("Theo", { voteAnswered: (_vote, by, yes) => { counted.push(`${by} ${yes ? "yes" : "no"}`); } });
  board.join("Hana", { members: () => ["Hana", "Ayla", "Finn"] });
  board.join("Finn", {});
  /** Theo's vote on `host`'s land, whispered to its voters; the bots it asks must be on the board by then. */
  const ask = (host = "Hana") => {
    const vote = voteOf(board.votes.openVote({ kind: "join", asker: "Theo", candidate: "Theo", host, door: null }, monotonicNow()));
    board.votes.whisperedVote(vote.id, vote.asked, monotonicNow());
    return vote;
  };
  return { board, counted, ask };
}

const voteReply = (vote: "yes" | "no", extra: object = {}) => ({ spoken_to: ["Ayla"], say: "Alright.", route: "talk", request: "", vote, ...extra });
const theoAsks = () => theoWhisper("Could I live beside you all?");
const dislikes = (bot: ReturnType<typeof helperAgent>, name: string) => bot.agent["relations"]!.load({ relations: [newRelation(name, Date.now(), -40)], skipped: 0 });
const VOTE_LINE = /Vote: "Theo" asks to live on your village's land \(3 members, you are one\)\. The most yes wins, a tie refuses\. Say in "vote": "yes" or "no"\./u;
const NOT_OBEYING = /You don't feel like doing what Theo asks right now/u;

for (const said of ["yes", "no"] as const) {
  test(`a voter that dislikes the candidate has its model asked with the hint, and its ${said} is counted as ${said}`, onClock(async (clock) => {
    const vb = votingBoard();
    const bot = helperAgent(vb.board);
    dislikes(bot, "Theo");
    vb.ask();
    bot.chat.reply(voteReply(said));
    await handled(clock, bot, theoAsks());
    assert.equal(bot.chat.requests.length, 1);
    assert.match(promptOf(bot.chat, 0), new RegExp(`${VOTE_LINE.source}\\nYou do not feel like accepting: you dislike Theo\\.`, "u"));
    assert.deepEqual(vb.counted, [`Ayla ${said}`]);
  }));
}

// Invitations and claims are asked by a member, about another bot or a house: the line states what the speaker is not.
for (const [kind, candidate, door, members, line] of [
  ["invite", "Zed", null, ["Theo", "Ayla", "Finn"], `Vote: "Theo" wants to invite "Zed" to live on your village's land (3 members). You count "Zed": dislike (-40). Say in "vote": "yes" or "no".\nYou do not feel like accepting: you dislike Zed.`],
  ["claim", "Theo", { x: 7, y: 64, z: 9 }, ["Theo", "Ayla", "Finn", "Mo"], `Vote: "Theo" asks to take the free house at 7 64 9 as theirs (3 members). Say in "vote": "yes" or "no".`],
] as const) {
  test(`the chat call shows the ${kind} vote with its candidate's feeling or its house`, onClock(async (clock) => {
    const vb = votingBoard();
    vb.board.join("Theo", { members: () => [...members] });
    vb.board.join("Mo", {});
    const bot = helperAgent(vb.board);
    dislikes(bot, "Zed");
    voteOf(vb.board.votes.openVote({ kind, asker: "Theo", candidate, host: null, door }, monotonicNow()));
    bot.chat.reply(voteReply("yes"));
    await handled(clock, bot, theoAsks());
    assert.ok(promptOf(bot.chat, 0).includes(line), promptOf(bot.chat, 0));
    assert.equal(vb.board.votes.openVoteOf("Theo")?.answers.get("Ayla"), true);
  }));
}

/**
 * Ayla running, in a talk with the bot Theo, who then says `message` in public: it names Bob, far off, and not her. Her
 * chat call answers the hello with a plain line and `message` with `answer`.
 */
async function theoNamesBob(clock: FakeClock, scope: Parameters<typeof agentFor>[0], villageBoard: VillageBoard, message: string, answer: object, asked: () => void = () => {}): Promise<void> {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 4, y: 64, z: 0 } }] };
  withBob(runtime);
  const { chat } = journaledAgent(scope, runtime, lovesWood("Ayla"), talkOptions({ otherAgents: others("Theo", "Vex"), villageBoard, random: () => 0.999, obeyRandom: () => 0 }));
  chat.reply(toHer, answer);
  // A vote asks the bots on the board when it opens: she is on it only once she is made.
  asked();
  runtime.inbox.push(hello);
  await clockUntil(clock, () => runtime.said.length === 1);
  runtime.inbox.push(playerSays(message));
  // The talk's end asks the chat model again (its summary): at least two calls.
  await clockUntil(clock, () => chat.requests.length >= 2);
  await clock.advance(5_000);
}

test("a need asked in a line that names a third one is taken on the bot's yes: its errand is taken on", onClock(async (clock, scope) => {
  const { board, journal } = needBoard();
  post(board, "n1");
  await theoNamesBob(clock, scope, board, "could you fetch me spruce logs? Bob broke my axe", helpReply("yes"));
  assert.deepEqual(journal.filter((line) => line.event === "need_taken").map((line) => [line.id, line.by]), [["n1", "Ayla"]]);
}));

test("a vote asked in a line that names a third one is counted", onClock(async (clock, scope) => {
  const vb = votingBoard();
  await theoNamesBob(clock, scope, vb.board, "could I live beside you all? Bob said I might", voteReply("yes"), () => vb.ask());
  assert.deepEqual(vb.counted, ["Ayla yes"]);
}));

test("no order roll's line about the asker while its vote is shown; once answered the vote is shown no more", onClock(async (clock) => {
  const vb = votingBoard();
  const bot = helperAgent(vb.board, "Ayla", { obeyRandom: () => 1 });
  dislikes(bot, "Theo");
  vb.ask();
  bot.chat.reply(voteReply("no"), { spoken_to: ["Ayla"], say: "", route: "talk", request: "" });
  await handled(clock, bot, theoAsks());
  assert.doesNotMatch(promptOf(bot.chat, 0), NOT_OBEYING);
  await handled(clock, bot, say("Theo", "Ayla, well?"));
  assert.doesNotMatch(promptOf(bot.chat, 1), /Vote:/u);
  assert.match(promptOf(bot.chat, 1), NOT_OBEYING, "the roll is as before once no vote is shown");
}));

test("a vote's whisper naming nobody is heard when idle, and not without a vote", onClock(async (clock) => {
  const vb = votingBoard();
  const bot = helperAgent(vb.board);
  assert.equal(await heardAlone(clock, bot, theoAsks()), null, "an agent's line is not heard outside a conversation");
  assert.equal(bot.chat.requests.length, 0);
  const vote = vb.ask();
  bot.chat.reply(voteReply("yes"));
  const chat = await heardAlone(clock, bot, theoAsks());
  assert.equal(chat?.seenVoteId, vote.id);
}));

test("a vote's whisper is heard in a talk with a third bot: its answer is counted, its speaker joins nothing and the talk takes no line for it", onClock(async (clock) => {
  const vb = votingBoard();
  const bot = helperAgent(vb.board);
  bot.chat.reply({ spoken_to: ["Ayla"], say: "Fine, Vex.", route: "talk", request: "" }, voteReply("yes"));
  await handled(clock, bot, say("Vex", "Ayla, how are you?"));
  const talks = bot.agent["talks"]!;
  const lines = talks.current?.lines;
  vb.ask();
  await handled(clock, bot, theoAsks());
  assert.deepEqual(vb.counted, ["Ayla yes"]);
  assert.deepEqual([talks.isMember("Vex"), talks.isMember("Theo"), talks.current?.lines], [true, false, lines]);
}));

test("a reply with no vote leaves it open: sent as any line, and the running talk takes none for an asker outside it", onClock(async (clock) => {
  const vb = votingBoard();
  const bot = helperAgent(vb.board);
  bot.chat.reply({ spoken_to: ["Ayla"], say: "Fine, Vex.", route: "talk", request: "" }, { spoken_to: ["Ayla"], say: "Let me think.", route: "talk", request: "" });
  await handled(clock, bot, say("Vex", "Ayla, how are you?"));
  const talks = bot.agent["talks"]!;
  const lines = talks.current?.lines;
  const vote = vb.ask();
  await handled(clock, bot, theoAsks());
  assert.equal(bot.runtime.said.length, 2);
  assert.deepEqual([vb.board.votes.voteAsking("Ayla", "Theo")?.id, vb.counted], [vote.id, []]);
  assert.deepEqual([talks.isMember("Theo"), talks.current?.lines], [false, lines]);
}));

for (const route of ["ignore", "talk", "later", "act"] as const) {
  test(`a vote on a ${route} line is counted once: its words are not sent and no order is taken`, onClock(async (clock) => {
    const vb = votingBoard();
    const bot = helperAgent(vb.board);
    vb.ask();
    bot.chat.reply(voteReply("yes", route === "ignore" ? { spoken_to: ["Vex"], say: "", route } : { route }));
    await handled(clock, bot, theoAsks());
    assert.deepEqual(vb.counted, ["Ayla yes"]);
    assert.equal(bot.chat.requests.length, 1, "taken once, with no send-back");
    assert.deepEqual([bot.runtime.said, onStack(bot.stack)], [[], []]);
  }));
}

test("a reply with a vote and an order, a give and a trade sends no words and takes none of the three", onClock(async (clock) => {
  const vb = votingBoard();
  const bot = helperAgent(vb.board, "Ayla", { tradeBoard: new TradeBoard() });
  vb.ask();
  bot.chat.reply(voteReply("yes", { route: "act", request: "give_item 3 bread to Theo", starts_now: true, trade: { action: "propose", give: [{ item: "bread", count: 1 }], get: [{ item: "iron_ingot", count: 3 }], first: "me" }, asks_of: ["Theo"], asks_what: "iron" }));
  await handled(clock, bot, theoAsks());
  assert.deepEqual([vb.counted, bot.runtime.said, onStack(bot.stack)], [["Ayla yes"], [], []]);
  assert.equal(bot.events.some((event) => event.kind === "trade"), false, "no trade was made");
  assert.ok(bot.logs.includes(`the line answers Theo's vote (yes): its words, order and trade are not sent or taken (say "Alright.", request "give_item 3 bread to Theo")`), bot.logs.join("\n"));
}));

test("one reply that answers a need and a vote: both are applied", onClock(async (clock) => {
  const vb = votingBoard();
  const bot = helperAgent(vb.board);
  post(vb.board, "n1");
  vb.ask();
  bot.chat.reply(voteReply("yes", { help: "yes" }));
  await handled(clock, bot, theoAsks());
  assert.match(promptOf(bot.chat, 0), VOTE_LINE);
  assert.match(promptOf(bot.chat, 0), /"Theo" asks you for 64 spruce_log/u);
  assert.deepEqual([vb.counted, onStack(bot.stack), bot.runtime.said], [["Ayla yes"], ["n1"], []]);
}));

test("a vote's answer on a superseded line is counted at the line's second reading, once", onClock(async (clock, scope) => {
  const vb = votingBoard();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { events, chat } = journaledAgent(scope, runtime, lovesWood("Ayla"), { villageBoard: vb.board, conversations: needTalk(), otherAgents: others("Theo"), log: (line) => logs.push(line) });
  await clockUntil(clock, () => logs.some((line) => line.startsWith("listening as")));
  const release = chat.hold();
  chat.reply(voteReply("yes"), voteReply("yes"));
  vb.ask();
  runtime.inbox.push(theoAsks());
  await clockUntil(clock, () => chat.requests.length === 1);
  runtime.inbox.push(theoWhisper("please"));
  await clockUntil(clock, () => runtime.inbox.length === 0);
  release();
  await clockUntil(clock, () => events.some((event) => event.kind === "chat" && event.superseded) && vb.counted.length === 1);
  await clock.advance(5_000);
  assert.deepEqual(vb.counted, ["Ayla yes"]);
  assert.equal(chat.requests.length, 2);
}));

test("a vote closed and a second opened during the chat call: the answer changes nothing", onClock(async (clock) => {
  const vb = votingBoard();
  const bot = helperAgent(vb.board);
  const first = vb.ask();
  const release = bot.chat.hold();
  bot.chat.reply(voteReply("yes"));
  const answered = bot.agent.handle(theoAsks());
  await clockUntil(clock, () => bot.chat.requests.length === 1);
  vb.board.votes.cancelVote(first.id);
  const second = vb.ask();
  release();
  await clock.settle(answered, 10_000);
  assert.equal(vb.board.votes.openVoteOf("Theo")?.id, second.id);
  assert.deepEqual([...vb.board.votes.openVoteOf("Theo")!.answers, ...vb.counted], []);
  assert.ok(bot.logs.includes("village: the vote Theo asked is over: the yes is not counted"), bot.logs.join("\n"));
  assert.deepEqual(bot.runtime.said, []);
}));

test("an answer that comes after the deadline is dropped and logged", onClock(async (clock) => {
  const vb = votingBoard();
  const bot = helperAgent(vb.board);
  vb.ask();
  const release = bot.chat.hold();
  bot.chat.reply(voteReply("no"));
  const answered = bot.agent.handle(theoAsks());
  await clockUntil(clock, () => bot.chat.requests.length === 1);
  await clock.advance(3 * 60_000 + 1);
  release();
  await clock.settle(answered, 10_000);
  assert.deepEqual(vb.counted, []);
  assert.ok(bot.logs.includes("village: the vote Theo asked is over: the no is not counted"), bot.logs.join("\n"));
}));

const underWay: readonly (readonly [string, () => Work])[] = [
  ["an order", () => newWork({ text: "come here", requester: "Theo", purpose: null })],
  ["a shelter being dug", shelter],
  ["its own goal", ownGoal],
];
for (const [name, work] of underWay) {
  test(`a vote on a stop line aborts nothing under ${name}`, onClock(async (clock) => {
    const vb = votingBoard();
    const bot = helperAgent(vb.board);
    const under = running(work());
    bot.stack.push(under);
    vb.ask();
    bot.chat.reply(voteReply("yes", { route: "stop" }));
    await handled(clock, bot, theoAsks());
    assert.deepEqual(vb.counted, ["Ayla yes"]);
    assert.deepEqual([bot.stack, under.step?.signal.aborted], [[under], false]);
  }));
}

// The host of a join sees the vote line in place of S1's accept-or-refuse line; its village accept or refuse is its vote.
const MOVER = { signedHome: true, members: 0, pending: false, member: false, partnerIsBest: true, plots: 0, home: "real" } as const;

/** Ayla hosts: her land holds Finn and Hana, and Theo's proposal to live beside her is posted on the board. */
function hosting() {
  const vb = votingBoard();
  const bot = helperAgent(vb.board);
  const rows = [plotRow(900, "home", { x: 121, y: 64, z: 0 }, "Finn", { village: true }), plotRow(901, "home", { x: 142, y: 64, z: 0 }, "Hana", { village: true })];
  bot.runtime.areas.push(...rows);
  bot.agent["memory"].areas.push(...rows);
  bot.agent["memory"].home = homeAt(AYLA_DOOR);
  vb.board.propose({ id: "o1", proposer: "Theo", partner: "Ayla", mover: "proposer", postedAt: monotonicNow(), proposerFacts: MOVER });
  return { ...vb, bot };
}
const hostReply = (extra: object) => ({ spoken_to: ["Ayla"], say: "No, sorry.", route: "talk", request: "", ...extra });

for (const [given, extra, counted] of [
  ["village refuse and no vote", { village: { action: "refuse" } }, "Ayla no"],
  ["village accept and no vote", { village: { action: "accept" } }, "Ayla yes"],
  ["a vote of no beside a village accept", { vote: "no", village: { action: "accept" } }, "Ayla no"],
] as const) {
  test(`a host's ${given} is its vote: the offer stands and its words reach nobody`, onClock(async (clock) => {
    const host = hosting();
    host.ask("Ayla");
    host.bot.chat.reply(hostReply(extra));
    await handled(clock, host.bot, theoAsks());
    const prompt = promptOf(host.bot.chat, 0);
    assert.match(prompt, /Vote: "Theo" asks to live on your village's land \(3 members/u);
    assert.doesNotMatch(prompt, /Theo proposed living together/u);
    assert.deepEqual(host.counted, [counted]);
    assert.notEqual(host.board.offerBetween("Ayla", "Theo"), null);
    assert.deepEqual(host.bot.runtime.said, []);
  }));
}

test("a host's accept that opens a late vote, and a refuse said again while it is open: neither reaches the candidate", onClock(async (clock) => {
  const host = hosting();
  host.bot.chat.reply(hostReply({ village: { action: "accept" } }), hostReply({ village: { action: "refuse" } }));
  await handled(clock, host.bot, theoAsks());
  assert.deepEqual(host.counted, ["Ayla yes"]);
  await handled(clock, host.bot, theoWhisper("well?"));
  assert.equal(host.bot.chat.requests.length, 2);
  assert.deepEqual(host.counted, ["Ayla yes"], "the first answer stands");
  assert.deepEqual(host.bot.runtime.said, []);
  assert.notEqual(host.board.offerBetween("Ayla", "Theo"), null);
}));

test("a village of three bots where all answer yes: the newcomer notes its pending move", onClock(async (clock) => {
  const world = new World(["Ayla", "Hana", "Finn", "Mo"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Hana: 70 } });
  const [hana, finn, mo] = ["Hana", "Finn", "Mo"].map((name) => {
    const bot = helperAgent(world.board, name, { otherAgents: others("Ayla") });
    bot.runtime.snapshot = { ...bot.runtime.snapshot, players: world.names.filter((other) => other !== name).map((username) => ({ username, position: { x: 3, y: 64, z: 3 } })) };
    return bot;
  }) as [ReturnType<typeof helperAgent>, ReturnType<typeof helperAgent>, ReturnType<typeof helperAgent>];
  const rows = [plotRow(900, "home", { x: 121, y: 64, z: 0 }, "Finn", { village: true }), plotRow(901, "home", { x: 142, y: 64, z: 0 }, "Mo", { village: true })];
  hana.runtime.areas.push(...rows);
  hana.agent["memory"].areas.push(...rows);
  hana.agent["memory"].home = homeAt(DIRK_DOOR);
  const line = ayla.controller.talk.speaking(villageTalk({ action: "propose" }), "Hana", undefined, ayla.snapshot());
  await line.asking;
  for (const [name, bot] of [["Hana", hana], ["Finn", finn], ["Mo", mo]] as const) {
    bot.chat.reply(voteReply("yes", { spoken_to: [name] }));
    await handled(clock, bot, { username: "Ayla", channel: "whisper", message: line.say, addressed: false });
  }
  assert.deepEqual([ayla.note().pending?.role, ayla.note().pending?.partner], ["mover", "Hana"]);
  assert.deepEqual(ayla.votes.map((event) => event.event), ["vote_opened", "vote_answered", "vote_answered", "vote_closed"]);
  assert.deepEqual([hana, finn, mo].map((bot) => bot.runtime.said), [[], [], []]);
}));

// Collaboration move-in, Task 5g (plan 2026-12-23-collab-s1-move-in): a whisper that proposes a move and names the bot is
// heard by an idle bot, so its proposer joins a talk with it. Dirk is the bot; Ayla proposed a move to Dirk.
function proposingDirk(t: { after(fn: () => Promise<void>): void }, others_: string[]) {
  const { world, ayla, dirk } = friends();
  proposed(world, ayla, dirk);
  const runtime = new FakeRuntime();
  return { ...journaledAgent(t, runtime, lovesWood("Dirk"), { villageBoard: world.board, conversations: needTalk(), otherAgents: others(...others_) }), runtime };
}

test("an idle bot hears a whisper that proposes a move and names it: the proposer joins a talk with it, and the chat call reads the line", async (t) => {
  const { agent, chat, runtime } = proposingDirk(t, ["Ayla"]);
  chat.reply({ spoken_to: ["Ayla"], say: "Yes, let us do that.", route: "talk", request: "" });
  runtime.inbox.push({ username: "Ayla", channel: "whisper", message: "Dirk, let us live together", addressed: false });
  await until(() => runtime.said.length === 1);
  assert.equal(agent["talks"]?.isMember("Ayla"), true, "the proposer joins the talk");
  assert.match(chat.requests[0]?.[1]?.content ?? "", /let us live together/u);
});

test("after that, a whisper of the proposer that names nobody is heard in their talk: its line and the reply go into it", async (t) => {
  const { agent, chat, runtime } = proposingDirk(t, ["Ayla"]);
  chat.reply({ spoken_to: ["Ayla"], say: "Yes, let us do that.", route: "talk", request: "" }, { spoken_to: ["Ayla"], say: "Good.", route: "talk", request: "" });
  runtime.inbox.push({ username: "Ayla", channel: "whisper", message: "Dirk, let us live together", addressed: false });
  await until(() => runtime.said.length === 1);
  const before = agent["talks"]?.current?.lines;
  runtime.inbox.push({ username: "Ayla", channel: "whisper", message: "that is fine", addressed: false });
  await until(() => runtime.said.length === 2);
  assert.deepEqual(runtime.said, ["Yes, let us do that.", "Good."]);
  assert.equal(agent["talks"]?.current?.lines, (before ?? 0) + 2, "the proposer's line and the reply both count in their talk");
});

test("a proposing whisper that names nobody is answered, and joins no talk", async (t) => {
  const { agent, chat, runtime } = proposingDirk(t, ["Ayla"]);
  chat.reply({ spoken_to: ["Ayla"], say: "Yes.", route: "talk", request: "" });
  runtime.inbox.push({ username: "Ayla", channel: "whisper", message: "let us live together", addressed: false });
  await until(() => runtime.said.length === 1);
  assert.equal(agent["talks"]?.current, null, "a line that names nobody opens no talk");
});

test("a proposing whisper that names the bot does not join its talk with a third bot", async (t) => {
  const { agent, chat, runtime } = proposingDirk(t, ["Ayla", "Theo"]);
  chat.reply({ spoken_to: ["Theo"], say: "Hi Theo.", route: "talk", request: "" }, { spoken_to: ["Ayla"], say: "Yes.", route: "talk", request: "" });
  runtime.inbox.push(say("Theo", "Dirk, hello there"));
  await until(() => runtime.said.length === 1);
  assert.equal(agent["talks"]?.isMember("Theo"), true, "the talk is with Theo");
  runtime.inbox.push({ username: "Ayla", channel: "whisper", message: "Dirk, let us live together", addressed: false });
  await until(() => runtime.said.length === 2);
  assert.equal(agent["talks"]?.isMember("Ayla"), false, "the proposer does not join a talk with a third bot");
});

// A goodbye's last word (main) opens no talk; a line that carries a village question to her is no last word: it is heard
// and answered, within `silenceSeconds` of her goodbye too (plan 2026-12-25-collab-after-trust Task 1b). A plain line
// after her goodbye stays unanswered (controller.test.ts).
type Helper = ReturnType<typeof helperAgent>;
const GOODBYE = { spoken_to: ["Ayla"], say: "Bye Theo.", route: "talk", request: "", close: true };
const goodbyeLine = { username: "Theo", channel: "chat" as const, message: "Ayla, see you", addressed: true, distance: 3 };
/** An ended talk's summary is asked at once, so it takes the next scripted reply. */
const GOODBYE_GIST = { gist: "Said goodbye." };
/** The chat calls made, the talks' summaries left out. */
const chatCalls = ({ chat }: Helper) => chat.requests.filter((turns) => turns[1]?.content.startsWith("You talked with ") !== true).length;

/** A helper to whom one kind of village question can be put, what Theo whispers with it, her answer and what that answer does. */
interface Question {
  readonly question: string;
  readonly line: string;
  readonly reply: object;
  readonly arrange: () => { readonly bot: Helper; readonly ask: () => void; readonly answered: () => void };
}

const QUESTIONS: readonly Question[] = [
  {
    question: "a need",
    line: "Ayla, could you fetch me some spruce logs?",
    reply: helpReply("yes"),
    arrange: () => {
      const { board } = needBoard();
      const bot = helperAgent(board);
      return { bot, ask: () => post(board, "wood"), answered: () => assert.deepEqual(onStack(bot.stack), ["wood"]) };
    },
  },
  {
    question: "a vote",
    line: "Ayla, could I live beside you all?",
    reply: voteReply("yes"),
    arrange: () => {
      const vb = votingBoard();
      return { bot: helperAgent(vb.board), ask: () => void vb.ask(), answered: () => assert.deepEqual(vb.counted, ["Ayla yes"]) };
    },
  },
  {
    question: "a move proposal",
    line: "Ayla, shall we live side by side?",
    reply: hostReply({ village: { action: "refuse" } }),
    arrange: () => {
      const vb = votingBoard();
      const bot = helperAgent(vb.board);
      bot.agent["memory"].home = homeAt(AYLA_DOOR);
      const ask = () => void vb.board.propose({ id: "o1", proposer: "Theo", partner: "Ayla", mover: "proposer", postedAt: monotonicNow(), proposerFacts: MOVER });
      return { bot, ask, answered: () => assert.equal(vb.board.offerBetween("Ayla", "Theo"), null) };
    },
  },
  {
    question: "a chest ask",
    line: "Ayla, could I have 3 bread?",
    reply: lendReply("no"),
    arrange: () => {
      const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
      chestBoard.join("Ayla");
      chestBoard.join("Theo");
      const bot = helperAgent(new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined }), "Ayla", { chestBoard });
      bot.runtime.containers = [chestAt(1, "bread", 10)];
      const ask = () => void chestBoard.post({ owner: "Ayla", asker: "Theo", items: [{ item: "bread", count: 3 }], say: "Could I have 3 bread?", postedAt: monotonicNow(), dimension: "overworld" });
      return { bot, ask, answered: () => assert.equal(chestBoard.state("Ayla", "Theo", monotonicNow()), "refused") };
    },
  },
];

// An order to make a swap with someone else (main's `errand`) is an order too: a line that answers a village question takes
// none of it, so it is neither judged nor taken on.
test("a line that answers a village question drops the swap it was sent to make", () => {
  const errand = { partner: "Vex", give: [{ item: "oak_log", count: 8 }], get: [{ item: "iron_ingot", count: 2 }], first: "them" } as const;
  const reply: ChatDecision = { say: "Yes.", route: "act", request: "trade with Vex", errand };
  const offered = { offered: true, seenOfferId: "o1" } as NonNullable<ChatInput["village"]>;
  const vote = { seenVoteId: "v1", kind: "join" } as unknown as NonNullable<ChatInput["vote"]>;
  const log = () => undefined;
  const stripped = [
    answerOnly({ ...reply, village: { action: "refuse" } }, offered, log),
    helpOnly({ ...reply, help: "yes" }, "Theo", log),
    lendOnly({ ...reply, lend: "no" }, "Theo", log),
    voteOnly({ ...reply, vote: "yes" }, { vote }, "Theo", log),
  ];
  for (const answer of stripped) assert.equal("errand" in answer, false, JSON.stringify(answer));
  assert.equal(helpOnly(reply, "Theo", log).errand, errand, "a reply that answers nothing keeps it");
});

for (const { question, line, reply, arrange } of QUESTIONS) {
  test(`${question} whispered right after her goodbye is no last word: it is heard and answered`, onClock(async (clock) => {
    const { bot, ask, answered } = arrange();
    bot.chat.reply(GOODBYE, GOODBYE_GIST, reply);
    await handled(clock, bot, goodbyeLine);
    assert.equal(bot.agent["talks"]?.isMember("Theo"), false, "her goodbye ends the talk");
    await clock.advance(5_000);
    ask();
    await handled(clock, bot, theoWhisper(line));
    assert.equal(chatCalls(bot), 2, bot.logs.join("\n"));
    answered();
  }));
}

// What the code does now, no spec decides it: each village question clears the closed-talk entry before its line is heard, so none of them is a last word, however many follow.
test("a second need whispered right after the goodbye that closed the first need's talk is heard and answered too: a third chat call, a third talk opened, its errand taken (the join of main's one line per closed talk and the collaboration track's village questions)", onClock(async (clock) => {
  const { board } = needBoard();
  const bot = helperAgent(board);
  bot.chat.reply(GOODBYE, GOODBYE_GIST, helpReply("no", { close: true }), GOODBYE_GIST, helpReply("yes"));
  await handled(clock, bot, goodbyeLine);
  await clock.advance(5_000);
  post(board, "wood");
  await handled(clock, bot, theoWhisper("Ayla, could you fetch me some spruce logs?"));
  await clock.advance(5_000);
  assert.deepEqual([bot.runtime.said, bot.agent["talks"]?.isMember("Theo")], [["Bye Theo.", "Alright."], false], "her no, a goodbye again, ends the talk the first need opened");
  post(board, "ore", ["Ayla"], { activity: "mining", items: [{ item: "coal", count: 8 }] });
  await handled(clock, bot, theoWhisper("Ayla, and some coal?"));
  assert.equal(chatCalls(bot), 3, bot.logs.join("\n"));
  assert.equal(bot.events.filter((event) => event.kind === "conversation" && event.event === "opened").length, 3);
  assert.deepEqual(onStack(bot.stack), ["ore"]);
}));

// The roll also decides a "lend" and a "help" answer (plan 2026-12-26-collab-share-and-lend Task 4). A roll of 0.999 turns
// Theo's requests down: at a score of 0 the chance to take them is 0.7.
const ROLLED_NO = { obeyRandom: () => 0.999 };
const declines = (journal: readonly NeedJournalEvent[]) => journal.filter((line) => line.event === "need_declined").map((line) => line.id);

test("rolled no: a help yes sent twice declines the need, with no errand and nothing said, and another helper can take it", onClock(async (clock) => {
  const { board, journal } = needBoard();
  const bot = helperAgent(board, "Ayla", ROLLED_NO);
  post(board, "n1", ["Ayla", "Vex"]);
  bot.chat.reply(helpReply("yes"), helpReply("yes"));
  await handled(clock, bot, theoWhisper());
  assert.equal(bot.chat.requests.length, 2);
  assert.deepEqual([bot.stack, bot.runtime.said, declines(journal)], [[], [], ["n1"]]);
  assert.equal(board.takeNeed("n1", "Vex"), true, "the other helper may still take it");
}));

test("rolled no: a help yes on a line held as for someone else is applied as a no", onClock(async (clock) => {
  const { board, journal } = needBoard();
  const bot = helperAgent(board, "Ayla", ROLLED_NO);
  post(board, "n1");
  bot.chat.reply(helpReply("yes", { spoken_to: ["Vex"], route: "act", request: "fetch wood", starts_now: true }));
  await handled(clock, bot, theoWhisper());
  assert.equal(bot.chat.requests.length, 1, "held as it reads, never sent back");
  assert.deepEqual([bot.stack, bot.runtime.said, declines(journal)], [[], [], ["n1"]]);
  assert.deepEqual(refusals(bot.events), [{ kind: "ask_refused", speaker: "Theo", ask: "help", why: "rolled", by: "code" }]);
}));

test("rolled no: a help yes sent twice is journaled as a rolled no by code", onClock(async (clock) => {
  const { board } = needBoard();
  const bot = helperAgent(board, "Ayla", ROLLED_NO);
  post(board, "n1", ["Ayla", "Vex"]);
  bot.chat.reply(helpReply("yes"), helpReply("yes"));
  await handled(clock, bot, theoWhisper());
  assert.deepEqual(refusals(bot.events), [{ kind: "ask_refused", speaker: "Theo", ask: "help", why: "rolled", by: "code" }]);
}));

test("rolled no: a help no the roll turns Theo down for is journaled as a rolled no by the model", onClock(async (clock) => {
  const { board } = needBoard();
  const bot = helperAgent(board, "Ayla", ROLLED_NO);
  post(board, "n1", ["Ayla", "Vex"]);
  bot.chat.reply(helpReply("no"));
  await handled(clock, bot, theoWhisper());
  assert.deepEqual(refusals(bot.events), [{ kind: "ask_refused", speaker: "Theo", ask: "help", why: "rolled", by: "model" }]);
}));

for (const [route, extra] of [["talk", {}], ["act", { route: "act", request: "give Theo 3 bread", starts_now: true }]] as const) {
  test(`rolled no: a lend yes sent twice on a ${route} reply refuses the ask, lends nothing and says nothing`, onClock(async (clock, scope) => {
    const { runtime, chestBoard, chat, lines } = chestOwner(scope, true, {}, ROLLED_NO);
    chat.reply(lendReply("yes", extra), lendReply("yes", extra));
    runtime.inbox.push(askWhisper);
    await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "refused");
    await clock.advance(5_000);
    assert.equal(chat.requests.length, 2);
    assert.deepEqual([chestBoard.loansTo("Theo"), runtime.said], [[], []]);
    assert.ok(lines.includes("answered Theo's chest ask: no"), lines.join("\n"));
    // What the asker does next: with no loan its get_items ends.
    const result = await clock.settle(runStep({ skill: "get_items", items: [{ item: "bread", count: 3 }] }, contextFor(new FakeRuntime(), { self: "Theo", chestBoard })), 60_000);
    assert.ok(result.status === "done" || result.status === "failed", JSON.stringify(result));
  }));
}

test("rolled no: a lend yes on a line held as for someone else is applied as a no", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, lines } = chestOwner(scope, true, {}, ROLLED_NO);
  chat.reply(lendReply("yes", { spoken_to: ["Vex"], say: "Sure." }));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "refused");
  assert.equal(chat.requests.length, 1);
  assert.deepEqual([chestBoard.loansTo("Theo"), runtime.said], [[], []]);
  assert.ok(lines.includes("answered Theo's chest ask: no"), lines.join("\n"));
}));

for (const [answer, ends] of [["yes", "lent"], ["no", "refused"]] as const) {
  test(`rolled no: an owner's "${answer}" to giving an asker's own goods back stands, and no refusal of the roll is journaled`, onClock(async (clock, scope) => {
    const { runtime, chestBoard, chat, events } = chestOwner(scope, false, {}, ROLLED_NO);
    chestBoard.left.put({ owner: "Ayla", asker: "Theo", dimension: "overworld" }, breadPlace(1, 3), [{ item: "bread", count: 3 }], new Date().toISOString());
    chestBoard.post({ owner: "Ayla", asker: "Theo", items: [{ item: "bread", count: 3 }], say: "My bread?", postedAt: monotonicNow(), dimension: "overworld" });
    chat.reply(lendReply(answer));
    runtime.inbox.push(askWhisper);
    await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === ends);
    await clock.advance(5_000);
    assert.equal(chat.requests.length, 1);
    assert.deepEqual(events.filter((event) => event.kind === "ask_refused"), []);
  }));
}

// The journal's row of each ask that ends no for a reason of code, or of the model's no under the roll (plan 2026-12-26-collab-share-and-lend Task 7).
const refusals = (events: readonly BrainEvent[]) => events.filter((event) => event.kind === "ask_refused");

/** Ayla has lent Vex all 10 bread of her chests, none of it taken yet. */
function allLentToVex(board: ChestBoard): void {
  board.join("Vex");
  const items = [{ item: "bread", count: 10 }];
  board.post({ owner: "Ayla", asker: "Vex", items, say: "All your bread?", postedAt: monotonicNow(), dimension: "overworld" });
  assert.equal(board.answer("Ayla", "Vex", { lend: "yes", places: [breadPlace(1, 10)], held: items }, monotonicNow()), true);
}

/**
 * One row per cause a lend ask ends no for. `score` undefined: Ayla's default rating, with the roll (ROLLED_NO) on; else her
 * rating is `score` and the no is the bar's. `held`: the bread in her chests (0: none, so the bar says "none-known").
 * `lentOut`: all of it is lent to Vex. `reply`: what the chat call says for a roll; the bar's no needs no reply, the chat
 * call is given two no's.
 */
const CAUSE_ROWS = [
  { why: "stranger", by: "code", score: 0, held: 10, lentOut: false, reply: "no" },
  { why: "limit", by: "code", score: 60, held: 3, lentOut: false, reply: "no" },
  { why: "none-known", by: "code", score: 60, held: 0, lentOut: false, reply: "no" },
  { why: "none-free", by: "code", score: 60, held: 10, lentOut: true, reply: "no" },
  { why: "rolled", by: "code", score: undefined, held: 10, lentOut: false, reply: "yes" },
  { why: "rolled", by: "model", score: undefined, held: 10, lentOut: false, reply: "no" },
] as const;

for (const row of CAUSE_ROWS) {
  test(`a lend ask that ends no for ${row.why} (${row.reply === "yes" ? "a yes the roll turns down" : "the chat call's no"}) is journaled with that cause, by ${row.by}, and nothing else`, onClock(async (clock, scope) => {
    const made = row.score === undefined ? chestOwner(scope, true, {}, ROLLED_NO) : aylaRating(scope, row.score);
    made.runtime.containers = row.held === 0 ? [chestAt(2, "dirt", 5)] : [chestAt(1, "bread", row.held), chestAt(2, "dirt", 5)];
    if (row.lentOut) allLentToVex(made.chestBoard);
    const replies = row.reply === "yes" ? [lendReply("yes"), lendReply("yes")] : row.by === "code" ? [noAnswer, noAnswer] : [lendReply("no")];
    made.chat.reply(...replies);
    made.runtime.inbox.push(askWhisper);
    await clockUntil(clock, () => made.chestBoard.state("Ayla", "Theo", monotonicNow()) === "refused");
    await clock.advance(5_000);
    assert.deepEqual(refusals(made.events), [{ kind: "ask_refused", speaker: "Theo", ask: "lend", why: row.why, by: row.by }]);
  }));
}

test("a yes that lends nothing, all of it lent to another while the chat call ran, is journaled as the code's no with that cause", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, events } = chestOwner(scope);
  const release = chat.hold();
  chat.reply(lendReply("yes"));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chat.requests.length === 1);
  allLentToVex(chestBoard);
  release();
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "refused");
  await clock.advance(5_000);
  assert.deepEqual(refusals(events), [{ kind: "ask_refused", speaker: "Theo", ask: "lend", why: "none-free", by: "code" }]);
}));

test("a lend ask that is gone when the whisper comes writes no row, even under a roll that would turn it down", onClock(async (clock, scope) => {
  const { runtime, chat, events } = chestOwner(scope, false, {}, ROLLED_NO);
  chat.reply(lendReply("yes"), lendReply("yes"));
  runtime.inbox.push(askWhisper);
  await clock.advance(5_000);
  assert.deepEqual(refusals(events), []);
}));

test("a lend ask past its answer time writes no row, even under a roll that would turn it down", onClock(async (clock, scope) => {
  const { runtime, chat, events } = chestOwner(scope, true, {}, ROLLED_NO);
  await clock.advance(3 * 60_000);
  chat.reply(lendReply("yes"), lendReply("yes"));
  runtime.inbox.push(askWhisper);
  await clock.advance(5_000);
  assert.deepEqual(refusals(events), []);
}));

test("the owner's own no to an ask is not journaled as a refused ask: it has no code cause", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, events } = chestOwner(scope);
  chat.reply(lendReply("no"));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "refused");
  await clock.advance(5_000);
  assert.deepEqual(refusals(events), []);
}));

test("an asker in authority is never rolled: its lend yes stands though the roll would say no", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat } = chestOwner(scope, true, { authority: ["Theo"] }, ROLLED_NO);
  chat.reply(lendReply("yes"));
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chestBoard.loansTo("Theo").length === 1);
  assert.equal(chat.requests.length, 1);
}));

// An owner who lends an asker nothing (plan 2026-12-26-collab-share-and-lend Task 5b): the chat call is told, and code records the no.

/** Ayla, who rates Theo `score` and counts him no member, with his ask for 3 bread. */
function aylaRating(scope: Parameters<typeof agentFor>[0], score: number) {
  const { settings } = untrustingPersona();
  const temperament = { ...settings.relations.temperament, defaultOpinion: score };
  return chestOwner(scope, true, { settings: { ...settings, relations: { ...settings.relations, temperament } } });
}

const STRANGER_LINE = /"Theo" asks for 3 bread from your chests\. They are no member of your village and not your friend: you do not lend to them\. You may offer them a trade\./u;

const SWAP = { action: "propose", give: [{ item: "oak_log", count: 5 }], get: [{ item: "bread", count: 3 }], first: "me" };
// Without a trade only the bar keeps the order from being taken: a line that made a trade takes none anyway.
for (const { score, trade, trades } of [{ score: 0, trade: undefined, trades: 0 }, { score: 59, trade: SWAP, trades: 1 }]) {
  test(`an outsider rated ${score}, a reply with an order${trade === undefined ? "" : " and a trade"}: the chat call is offered no lend, the no is recorded by code, no order is taken, and the asker reads why and ends its get_items`, onClock(async (clock, scope) => {
    const { runtime, chestBoard, chat, action, events, agent } = aylaRating(scope, score);
    chat.reply({ spoken_to: ["Ayla"], say: "I only lend to friends.", route: "act", request: "give Theo 3 bread", ...(trade !== undefined && { trade }) });
    runtime.inbox.push(askWhisper);
    await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "refused" && runtime.said.length === 1);
    await clock.advance(5_000);
    assert.deepEqual(chestBoard.ask("Ayla", "Theo")?.answer, { lend: "no", why: "stranger" });
    const [system, user] = chat.requests[0] ?? [];
    assert.match(user?.content ?? "", STRANGER_LINE);
    assert.doesNotMatch(`${system?.content}\n${user?.content}`, /"lend"/u);
    assert.deepEqual([takenOrders(events), action.requests.length, chestBoard.loansTo("Theo")], [[], 0, []]);
    assert.equal(agent["relations"]?.book.get("Theo")?.trades.length ?? 0, trades, "the trade of the same line is kept");
    const scores: string[] = [];
    const theo = new ChestAsks({ self: "Theo", board: chestBoard, runtime: new FakeRuntime(), grantMinutes: 10, strangerMinutes: 30, now: () => monotonicNow(), isOnline: () => true, score: async (partner, kind) => { scores.push(`${kind} ${partner}`); }, log: () => undefined });
    await theo.settle();
    await theo.settle();
    assert.deepEqual(scores, ["request_refused Ayla"]);
    assert.deepEqual((await theo.lines(undefined)).states, [`"Ayla" lends from their chests only to their village and friends: you can trade with them for 3 bread`]);
    // What the asker does next: with no loan its get_items ends.
    const result = await clock.settle(runStep({ skill: "get_items", items: [{ item: "bread", count: 3 }] }, contextFor(new FakeRuntime(), { self: "Theo", chestBoard })), 60_000);
    assert.ok(result.status === "done" || result.status === "failed", JSON.stringify(result));
  }));
}

test("a barred ask whose line its speaker has spoken past is read again and answered once", onClock(async (clock, scope) => {
  const { runtime, chestBoard, chat, lines } = aylaRating(scope, 0);
  chat.reply(noAnswer, noAnswer);
  const release = chat.hold();
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => chat.requests.length === 1);
  runtime.inbox.push({ ...askWhisper, message: "please?" });
  // The poll empties the runtime's inbox as it takes the newer line.
  await clockUntil(clock, () => runtime.inbox.length === 0);
  release();
  await clockUntil(clock, () => chestBoard.state("Ayla", "Theo", monotonicNow()) === "refused" && runtime.said.length === 1);
  await clock.advance(5_000);
  assert.equal(chat.requests.length, 2);
  assert.equal(lines.filter((line) => line === "answered Theo's chest ask: no (stranger)").length, 1);
}));

test("a barred ask of a line left alone with no model call is not answered", onClock(async (clock, scope) => {
  const { runtime, chestBoard, mind, lines } = aylaRating(scope, 0);
  let calls = 0;
  mind.chat = async () => { calls += 1; return { route: "ignore", say: "", request: "", asked: false }; };
  runtime.inbox.push(askWhisper);
  await clockUntil(clock, () => calls === 1 && lines.some((line) => line.startsWith('Theo: "could you help me out?" -> ignore')));
  assert.equal(chestBoard.state("Ayla", "Theo", monotonicNow()), "waiting");
}));

test("a barred reply takes on no order: its act, later, request and errand go; its trade, words and asks stay", () => {
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const trade = { action: "propose", give: [{ item: "bread", count: 3 }], get: [{ item: "oak_log", count: 5 }], first: "me" } as const;
  const errand = { partner: "Vex", give: [{ item: "oak_log", count: 8 }], get: [{ item: "iron_ingot", count: 2 }], first: "them" } as const;
  const words: ChatDecision = { say: "Let's trade.", route: "talk", request: "", trade, asksOf: ["Theo"], asksWhat: "logs" };
  for (const route of ["act", "later"] as const) {
    assert.deepEqual(barredOnly({ ...words, route, request: "give Theo 3 bread", errand }, true, "Theo", log), words, route);
  }
  assert.deepEqual(barredOnly({ ...words, route: "stop", request: "stop that" }, true, "Theo", log), { ...words, route: "stop" });
  assert.equal(logs.length, 3);
  assert.equal(barredOnly(words, true, "Theo", log), words);
  const order: ChatDecision = { ...words, route: "act", request: "give Theo 3 bread" };
  assert.equal(barredOnly(order, false, "Theo", log), order);
  assert.equal(logs.length, 3);
});

test("a lend, help or village offer answer opens no request from its asks_of", () => {
  const reply: ChatDecision = { say: "No. Can you bring me iron?", route: "talk", request: "", asksOf: ["Theo"], asksWhat: "iron" };
  const offered = { offered: true, seenOfferId: "o1" } as NonNullable<ChatInput["village"]>;
  const log = () => undefined;
  const answers = [lendOnly({ ...reply, lend: "no" }, "Theo", log), helpOnly({ ...reply, help: "no" }, "Theo", log), answerOnly({ ...reply, village: { action: "refuse" } }, offered, log)];
  for (const answer of answers) {
    assert.deepEqual([answer.asksOf, answer.asksWhat], [undefined, undefined], JSON.stringify(answer));
    assert.equal(answer.say, reply.say, "its words are still said");
  }
  assert.deepEqual([lendOnly(reply, "Theo", log), helpOnly(reply, "Theo", log), answerOnly(reply, offered, log)], [reply, reply, reply], "a reply that answers nothing keeps them");
});
