// Tests of agent conversations: opening, groups, closing, orders ending them, status reads, requests from members.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { BrainEvent } from "../brain-log.ts";
import { LlmMind } from "../llm-mind.ts";
import { ModelQueue } from "../model-queue.ts";
import { ConversationBudget, type ConversationController } from "../conversation/controller.ts";
import type { ControllerDeps } from "../conversation/types.ts";
import type { Inbox } from "../inbox.ts";
import type { ChatLine } from "../mind.ts";
import { withPlaceSaid } from "../relations/places.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { acquaintance, newRelation, parseRelationNote, relationNote } from "../relations/record.ts";
import { controlledModel, FakeRuntime, ScriptedModel, testPersona, until } from "../testing.ts";
import { agentFor, clockedAgentFor, clockUntil, heardOnce, noChanceTalkSettings, onClock, others, say, talkOptions, toAyla, type Scope } from "./agent-fixtures.test.ts";
import type { TradePlaces } from "./talk-setup.ts";
import { ACCEPT, PREFS, savedRelations, tradingRuntime } from "./trade-fixtures.test.ts";

test("another agent's line is still ignored outside a conversation, and always without conversations", async (t) => {
  const runtime = new FakeRuntime();
  const withTalks = agentFor(t, runtime, {}, talkOptions());
  await withTalks.agent.handle(say("Vex", "hello everyone", false));
  await withTalks.agent.handle(say("Vex", "Bruno, did you see?", false));
  assert.equal(withTalks.chat.requests.length, 0);
  assert.equal(withTalks.agent.conversation, null);
  const off = agentFor(t, new FakeRuntime());
  await off.agent.handle(say("Vex", "Ayla, got a minute?"));
  assert.equal(off.chat.requests.length, 0, "conversations off: as before");
  assert.equal(off.agent.conversation, null);
});

test("the conversation's windows run on the monotonic clock and its end is written on the wall clock (the controller's two named clocks)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  // The 90 s of clock fire the agent's polls and the conversation look: the silence and range ends are set past them, so the talk is still open to read.
  const conversation = { ...testPersona().settings.conversation, silenceSeconds: 600, outOfRangeSeconds: 600 };
  const settings = { ...testPersona().settings, conversation };
  const { agent, chat, stop } = clockedAgentFor(clock, new FakeRuntime(), { settings }, talkOptions());
  const talks = (agent as unknown as { talks: ConversationController }).talks;
  try {
    chat.reply({ ...toAyla, say: "Sure, what's up?" });
    await agent.handle(say("Vex", "Ayla, hi"));
    assert.notEqual(agent.conversation, null);
    await clock.advance(90_000);
    clock.stepWallClock(-30_000); // WSL steps about 2 s; a 2 s step still rounds to the same 1.5 minutes, so the step is 30 s to show a wall-read window
    assert.equal(talks.facts()?.minutes, 1.5, "the minutes are the monotonic time since the start, the wall step changed nothing");
    chat.reply({ gist: "Talked." });
    talks.end("goodbye");
    const endedAt = Date.now();
    await clock.settle(talks.finished(), 10_000);
    assert.equal(talks.lastTalk("Vex")?.endedAt, endedAt, "the end is a wall time, the one a memory writes as an ISO date");
  } finally {
    await stop();
  }
});

test("an agent's line naming her opens a conversation and is answered; a member's line naming nobody is answered too", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat } = agentFor(t, runtime, {}, talkOptions());
  chat.reply({ ...toAyla, say: "Sure, what's up?" }, { ...toAyla, say: "The farm is fine." });
  await agent.handle(say("Vex", "Ayla, got a minute?"));
  assert.deepEqual(runtime.said, ["Sure, what's up?"]);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /This conversation:/u);
  assert.deepEqual(agent.conversation?.members, ["Ayla", "Vex"]);
  await agent.handle(say("Vex", "how is the farm?", false));
  assert.deepEqual(runtime.said, ["Sure, what's up?", "The farm is fine."]);
  assert.equal(agent.conversation?.lines, 4);
});

test("in a group, a line naming another member is not answered by her, and a nameless one is dropped when a member spoke meanwhile", async (t) => {
  const runtime = new FakeRuntime();
  const settings = { ...testPersona().settings, chatBurstMs: 60_000 };
  const { agent, chat } = agentFor(t, runtime, { settings }, talkOptions());
  chat.reply({ ...toAyla, say: "Hello you two." });
  await agent.handle(say("Vex", "Ayla and Bruno, hello"));
  assert.deepEqual(agent.conversation?.members, ["Ayla", "Vex", "Bruno"]);
  assert.equal(chat.requests.length, 1);
  await agent.handle(say("Bruno", "Vex, how are you?", false));
  assert.equal(chat.requests.length, 1, "a line naming another member: no call");
  // Bruno spoke after the message Ayla is about to read.
  (agent as unknown as { inbox: { push(message: ReturnType<typeof say>): void } }).inbox.push(say("Bruno", "anyone hungry?", false));
  await agent.handle(say("Vex", "I could eat", false), heardOnce(say("Vex", "I could eat", false)));
  assert.equal(chat.requests.length, 1, "a nameless line after which a member spoke: no call");
  chat.reply({ ...toAyla, say: "Me too." });
  await agent.handle(say("Vex", "bread then?", false));
  assert.deepEqual(runtime.said, ["Hello you two.", "Me too."], "nobody spoke since: she answers");
});

test("close ends the conversation, journaled as goodbye with its gist", async (t) => {
  const runtime = new FakeRuntime();
  const events: BrainEvent[] = [];
  const { agent, chat } = agentFor(t, runtime, {}, talkOptions({ journal: (event) => events.push(event) }));
  chat.reply({ ...toAyla, say: "Bye, Vex!", close: true }, { gist: "Said hello to Vex." });
  await agent.handle(say("Vex", "Ayla, I must go, bye"));
  assert.equal(agent.conversation, null);
  await until(() => events.some((event) => event.kind === "conversation" && event.event === "ended"));
  const ended = events.find((event) => event.kind === "conversation" && event.event === "ended");
  assert.equal(ended?.kind === "conversation" && ended.reason, "goodbye");
  assert.equal(ended?.kind === "conversation" && ended.gist, "Said hello to Vex.");
  const chatRow = events.find((event) => event.kind === "chat");
  assert.ok(chatRow?.kind === "chat" && chatRow.conversation !== undefined, "the chat row carries the conversation");
});

test("a bot's line after a goodbye gets no chat call, a player's does", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat } = agentFor(t, runtime, {}, talkOptions());
  const talks = (agent as unknown as { talks: ConversationController }).talks;
  chat.reply({ ...toAyla, say: "Bye, Vex.", close: true }, { gist: "Said hello." }, { ...toAyla, say: "Hi, Steve." });
  await agent.handle(say("Vex", "Ayla, hi"));
  await talks.finished();
  assert.equal(agent.conversation, null, "the goodbye ended the talk");
  const before = chat.requests.length;
  await agent.handle(say("Vex", "Ayla, bye"));
  assert.equal(chat.requests.length, before, "Vex's line after the goodbye: no chat call");
  assert.equal(agent.conversation, null);
  await agent.handle(say("Steve", "Ayla, hi"));
  assert.equal(chat.requests.length, before + 1, "a player's line after the goodbye is answered");
});

const insideOf = (agent: unknown) => agent as { talks: ConversationController; relations: AgentRelations };
const talkedWith = (agent: unknown, name: string) => acquaintance(insideOf(agent).relations.book.get(name));

test("a talk with a line from each side makes our bot an acquaintance, also when the gist call fails, and no bot that only stood by", async (t) => {
  const { agent, chat } = agentFor(t, new FakeRuntime(), {}, talkOptions());
  insideOf(agent).relations.book.load([{ ...newRelation("Vex", 1, 0), talkedAt: 1 }]);
  chat.reply({ ...toAyla, say: "Bye, Vex.", close: true }, "no gist");
  await agent.handle(say("Vex", "Ayla and Bruno, hello"));
  await insideOf(agent).talks.finished();
  await until(() => (insideOf(agent).relations.book.get("Vex")?.talkedAt ?? 0) > 1);
  assert.equal(talkedWith(agent, "Bruno"), false, "Bruno was named and said nothing");
});

test("an opening of hers that our bot answers is a talk, one it never answers is not", async (t) => {
  const opening = { open: true, to: ["Vex"], topic: "hello", length: "short", say: "Vex, hi" };
  const open = async (answered: boolean) => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Vex", position: { x: 10, y: 64, z: 0 } }] };
    const { agent, chat } = agentFor(t, runtime, {}, talkOptions({ random: () => 0 }));
    chat.reply(opening, "no gist");
    await until(() => agent.conversation !== null);
    const { talks } = insideOf(agent);
    if (answered) talks.heard("Vex", "hi back", [], "chat");
    talks.end("silence");
    await talks.finished();
    return agent;
  };
  const answered = await open(true);
  await until(() => talkedWith(answered, "Vex"));
  const unanswered = await open(false);
  assert.equal(talkedWith(unanswered, "Vex"), false);
});

test("a talk with a player, or with a bot where Localized Chat limits talk, leaves no acquaintance", async (t) => {
  for (const [name, options] of [["Steve", {}], ["Vex", { localizedChat: { range: 64 } }]] as const) {
    const { agent, chat } = agentFor(t, new FakeRuntime(), {}, talkOptions(options));
    chat.reply({ ...toAyla, say: "Bye.", close: true }, "no gist");
    await agent.handle(say(name, "Ayla, hi"));
    await insideOf(agent).talks.finished();
    assert.equal(talkedWith(agent, name), false, name);
    assert.equal(insideOf(agent).relations.book.get(name), null, `${name}: no record is written`);
  }
});

test("the talk's hold reads the agent's own inbox", (t) => {
  const { agent } = agentFor(t, new FakeRuntime(), {}, talkOptions());
  const { talks, inbox } = agent as unknown as { talks: { deps: ControllerDeps }; inbox: Inbox };
  assert.equal(talks.deps.waitingFrom?.("Vex"), false);
  inbox.push(say("Vex", "one moment"));
  assert.equal(talks.deps.waitingFrom?.("Vex"), true);
});

test("after a restart an acquaintance is one still, and its next line gets the relations block", async (t) => {
  const { agent, chat } = agentFor(t, new FakeRuntime(), {}, talkOptions());
  const saved = relationNote({ ...newRelation("Vex", 1, 0), talkedAt: 1 });
  insideOf(agent).relations.book.load([parseRelationNote(saved.note)!]);
  assert.equal(talkedWith(agent, "Vex"), true);
  chat.reply({ ...toAyla, say: "Hi, Vex." });
  await agent.handle(say("Vex", "Ayla, hi"));
  assert.match(chat.requests[0]?.[1]?.content ?? "", /You and Vex:/u);
});

test("a bot's lines right after her goodbye are not answered: no model call, nothing said; a player's are", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat } = agentFor(t, runtime, {}, talkOptions({}, false));
  chat.reply({ ...toAyla, say: "Bye, Vex!", close: true }, { gist: "Said bye." });
  await agent.handle(say("Vex", "Ayla, I must go, bye"));
  await agent.handle(say("Vex", "Goodbye, Ayla!"));
  await agent.handle(say("Vex", "Ayla, wait, I found iron"));
  assert.equal(chat.requests.length, 2, "her goodbye and its summary: the lines after it cost no call");
  assert.deepEqual(runtime.said, ["Bye, Vex!"]);

  const withPlayer = agentFor(t, new FakeRuntime(), {}, talkOptions({}, false));
  withPlayer.chat.reply({ ...toAyla, say: "Bye, Steve!", close: true }, { gist: "Said bye." }, { ...toAyla, say: "See you!" });
  await withPlayer.agent.handle(say("Steve", "Ayla, bye"));
  await withPlayer.agent.handle(say("Steve", "Ayla, see you tomorrow"));
  assert.equal(withPlayer.chat.requests.length, 3, "a player is always answered");
});

test("a talk she closed without a spoken goodbye leaves a bot's next line answered", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat } = agentFor(t, runtime, {}, talkOptions({}, false));
  chat.reply({ ...toAyla, say: "", close: true }, { gist: "Said bye." }, { ...toAyla, say: "Here." });
  await agent.handle(say("Vex", "Ayla, I must go, bye"));
  await agent.handle(say("Vex", "Ayla, are you there?"));
  assert.equal(chat.requests.length, 3, "no goodbye was said, so none is the last word");
  assert.deepEqual(runtime.said, ["Here."]);
});

test("an order ends a chance conversation taken_over", async (t) => {
  const runtime = new FakeRuntime();
  const events: BrainEvent[] = [];
  const { agent, chat, action } = agentFor(t, runtime, {}, talkOptions({ journal: (event) => events.push(event) }, false));
  chat.reply({ ...toAyla, say: "Sure." }, { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true }, { gist: "Said hi." });
  action.reply({ done: "got it" });
  await agent.handle(say("Vex", "Ayla, hi"));
  assert.notEqual(agent.conversation, null);
  await agent.handle(say("Steve", "Ayla, collect 5 dirt"));
  assert.equal(agent.conversation, null);
  await insideOf(agent).talks.finished();
  const ended = events.find((event) => event.kind === "conversation" && event.event === "ended");
  assert.equal(ended?.kind === "conversation" && ended.reason, "taken_over");
});

test("simultaneous openings merge: both end with both members", async (t) => {
  const open = (to: string) => ({ open: true, to: [to], topic: "hello", length: "short", say: `${to}, hi` });
  const budget = new ConversationBudget(2);
  const world = (self: string, other: string) => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, players: [{ username: other, position: { x: 10, y: 64, z: 0 } }] };
    const tiers = agentFor(t, runtime, { username: self, displayName: self }, talkOptions({ random: () => 0, otherAgents: others(other), conversations: { budget, modelFree: () => true } }));
    tiers.chat.reply(open(other), { spoken_to: [other], say: "Hi!", route: "talk" }, { spoken_to: [other], say: "Hi again.", route: "talk" });
    return { runtime, ...tiers };
  };
  const ayla = world("Ayla", "Vex");
  const vex = world("Vex", "Ayla");
  await until(() => ayla.agent.conversation !== null && vex.agent.conversation !== null);
  ayla.runtime.inbox.push(say("Vex", "Ayla, hi"));
  vex.runtime.inbox.push(say("Ayla", "Vex, hi"));
  await until(() => ayla.runtime.said.length >= 2 && vex.runtime.said.length >= 2);
  assert.deepEqual([...ayla.agent.conversation!.members].sort(), ["Ayla", "Vex"]);
  assert.deepEqual([...vex.agent.conversation!.members].sort(), ["Ayla", "Vex"]);
  assert.equal(budget.active, 1, "one slot held for the one conversation");
  assert.equal(ayla.agent.conversation!.opener, "Ayla");
  assert.equal(vex.agent.conversation!.opener, "Ayla", "Vex sorts later: it takes Ayla as the opener");
  assert.deepEqual([ayla.runtime.said.length, vex.runtime.said.length], [2, 2], "each side answered the other's line once");
  assert.equal(ayla.chat.requests.length, 2);
  assert.equal(vex.chat.requests.length, 2);
});

test("its own line coming back is not a member's: no wake, no line counted", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { agent, chat, stop } = clockedAgentFor(clock, runtime, {}, talkOptions());
  try {
    chat.reply({ ...toAyla, say: "Hi." });
    await agent.handle(say("Vex", "Ayla, hi"));
    const lines = agent.conversation!.lines;
    runtime.inbox.push(say("Ayla", "Hi."));
    await clock.advance(40); // eight polls of the agent (pollMs 5): the returned line is read, and nothing came of it
    assert.equal(runtime.inbox.length, 0, "the line was read");
    assert.equal(agent.conversation?.lines, lines);
    assert.equal(chat.requests.length, 1);
  } finally {
    await stop();
  }
});

test("an order ends a social conversation: its follow step is aborted, the order runs", async (t) => {
  const runtime = new FakeRuntime();
  runtime.durations.navigate = 5;
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Vex", position: { x: 30, y: 64, z: 0 } }] };
  const events: BrainEvent[] = [];
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "Live well and be friendly.", settings: noChanceTalkSettings() }, talkOptions({ journal: (event) => events.push(event), otherAgents: others("Vex") }));
  planner.reply({ objective: "go and chat with Vex", for: "socialising" });
  chat.reply({ open: true, to: ["Vex"], topic: "the village", length: "long", say: "Vex! Walk with me?" }, { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true }, { gist: "Walked a bit, then an order came." });
  action.reply({ done: "got the dirt" });
  await until(() => agent.conversation?.kind === "social");
  assert.match(agent.activity, /go and chat with Vex/u);
  await agent.handle(say("Steve", "Ayla, collect 5 dirt"));
  assert.equal(agent.conversation, null);
  await until(() => events.some((event) => event.kind === "conversation" && event.event === "ended"));
  const ended = events.find((event) => event.kind === "conversation" && event.event === "ended");
  assert.equal(ended?.kind === "conversation" && ended.reason, "taken_over");
  await until(() => action.requests.length >= 1);
  assert.match(action.requests[0]?.[1]?.content ?? "", /Objective \(asked by Steve\): "collect 5 dirt"/u);
});

/**
 * Ayla about to chat with Vex, next to her, while a reply to another bot holds the model queue's one bot chat slot until
 * `free()`. Her chat and goal calls go through the queue.
 */
function chatSlotHeld(clock: FakeClock, scope: Scope) {
  const queue = new ModelQueue({ slots: 3, chatSlots: 1, file: null });
  const holder = controlledModel("holder");
  void queue.track(holder.model, "Theo").complete([{ role: "system", content: "a reply" }], new AbortController().signal, { lane: "chat", priority: 2 });
  const chat = new ScriptedModel("chat");
  const planner = new ScriptedModel("planner");
  const action = new ScriptedModel("action");
  const mind = new LlmMind({ chat: queue.track(chat, "Ayla"), planner: queue.track(planner, "Ayla"), action: queue.track(action, "Ayla") });
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Vex", position: { x: 3, y: 64, z: 0 } }] };
  const { agent, stop } = clockedAgentFor(clock, runtime, { goal: "Live well and be friendly.", settings: noChanceTalkSettings() },
    talkOptions({ mind, otherAgents: others("Vex"), conversations: { budget: new ConversationBudget(2), modelFree: () => queue.freeFor("Ayla") } }));
  scope.after(async () => { await stop(); });
  planner.reply({ objective: "go and chat with Vex", for: "socialising" });
  return { agent, runtime, queue, chat, action, free: () => holder.settle(0) };
}

const WALK_WITH_ME = { open: true, to: ["Vex"], topic: "the village", length: "short", say: "Vex! Walk with me?" };

test("a social opening that finds the model busy is said when a slot frees", onClock(async (clock, scope) => {
  const t = chatSlotHeld(clock, scope);
  t.chat.reply(WALK_WITH_ME);
  await clockUntil(clock, () => t.queue.waiting() === 1);
  await clock.advance(20_000);
  assert.deepEqual(t.runtime.said, [], "still waiting for its slot");
  t.free();
  await clockUntil(clock, () => t.runtime.said.length > 0);
  assert.deepEqual(t.runtime.said, [withPlaceSaid(WALK_WITH_ME.say, t.runtime.snapshot.position)]);
}));

test("an order given while the social opening waits for a slot runs at once, the queued call dropped, the chat said after it", onClock(async (clock, scope) => {
  const t = chatSlotHeld(clock, scope);
  // The order's own reply is a person's line: it takes an idle slot, past the held bot chat slot.
  t.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true }, { say: "Got your dirt." }, { gist: "Asked for dirt." }, WALK_WITH_ME);
  t.action.reply({ done: "got the dirt" });
  const release = t.action.hold();
  await clockUntil(clock, () => t.queue.waiting() === 1);
  await t.agent.handle(say("Steve", "Ayla, collect 5 dirt"));
  await clockUntil(clock, () => t.action.requests.length >= 1);
  assert.match(t.action.requests[0]?.[1]?.content ?? "", /Objective \(asked by Steve\): "collect 5 dirt"/u);
  assert.equal(t.queue.waiting(), 1, "the opening left the queue: only the summary of the talk the order ended is in line");
  release();
  await clockUntil(clock, () => t.queue.waiting() === 3); // in line: the report of the order, the summary, the opening again
  t.free();
  await clockUntil(clock, () => t.runtime.said.includes(withPlaceSaid(WALK_WITH_ME.say, t.runtime.snapshot.position)));
}));

test("socialising is never offered to a character without conversations", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, planner } = agentFor(t, runtime, { goal: "Live well." });
  planner.reply({ objective: "chat with Vex", for: "socialising" });
  await until(() => planner.requests.length >= 1);
  assert.doesNotMatch(JSON.stringify(planner.requests[0]), /chatting with someone/u);
  assert.equal(agent.conversation, null);
});

test("a runtime that stays down is logged once by the conversation check, again only after a read worked", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { agent, chat, stop } = clockedAgentFor(clock, runtime, {}, talkOptions({ log: (line) => logs.push(line), talkLookMs: 5 }));
  try {
    chat.reply({ ...toAyla, say: "Hi." });
    await agent.handle(say("Vex", "Ayla, hi"));
    await clockUntil(clock, () => logs.some((line) => line.startsWith("listening as")));
    const status = runtime.status.bind(runtime);
    let down = true;
    runtime.status = async () => {
      if (down) throw new Error("runtime down");
      return status();
    };
    await clock.advance(120);
    assert.equal(logs.filter((line) => line.startsWith("conversation check failed")).length, 1);
    down = false;
    await clock.advance(60);
    down = true;
    await clock.advance(60);
    assert.equal(logs.filter((line) => line.startsWith("conversation check failed")).length, 2, "logged again after a read worked");
  } finally {
    await stop();
  }
});

test("no chance opening while a socialising objective is on its way to its partner", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.durations.navigate = 1_500;
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Vex", position: { x: 30, y: 64, z: 0 } }] };
  const settings = { ...testPersona().settings, conversation: { ...testPersona().settings.conversation, checkEverySeconds: 1 } };
  const { agent, chat, planner, stop } = clockedAgentFor(clock, runtime, { goal: "Be friendly.", settings }, talkOptions({ otherAgents: others("Vex"), random: () => 0 }));
  try {
    // While it is still idle its first look may ask about Vex, a bot in view: it says no, which rests that pair.
    chat.reply({ open: false });
    planner.reply({ objective: "go and chat with Vex", for: "socialising" });
    await clockUntil(clock, () => agent.activity.includes("go and chat with Vex"));
    runtime.snapshot = { ...runtime.snapshot, players: [...runtime.snapshot.players, { username: "Bruno", position: { x: 4, y: 64, z: 0 } }] };
    await clock.advance(1_300); // past the conversation check period (1 s): the look ran, and the walk (1.5 s) is still on its way
    assert.doesNotMatch(JSON.stringify(chat.requests), /Bruno/u, "no opening call to Bruno on the way");
    assert.equal(agent.conversation, null);
  } finally {
    await stop();
  }
});

/** The status reads made by the conversation look (found by its frame in the stack: the goal loop reads the status too). */
function countStatusReads(runtime: FakeRuntime): { calls: number } {
  const reads = { calls: 0 };
  const status = runtime.status.bind(runtime);
  runtime.status = async () => {
    if ((new Error().stack ?? "").includes("lookAtConversations")) reads.calls += 1;
    return status();
  };
  return reads;
}

test("in a conversation the status is read at most once per 2 s, and the first look after it opens is not delayed", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const reads = countStatusReads(runtime);
  const { agent, chat, stop } = clockedAgentFor(clock, runtime, {}, talkOptions());
  try {
    chat.reply({ ...toAyla, say: "Sure, what's up?" });
    await clock.advance(50);
    const idle = reads.calls;
    await agent.handle(say("Vex", "Ayla, hi"));
    assert.notEqual(agent.conversation, null);
    assert.ok(idle >= 1, "an idle look was made before the talk opened, so the first look below proves the key");
    await clock.advance(500);
    assert.ok(reads.calls > idle, "the first look after the talk opened came within 500 ms");
    const first = reads.calls;
    await clock.advance(700);
    assert.ok(reads.calls - first <= 1, `${reads.calls - first} status reads in 0.7 s of conversation (poll 5 ms)`);
  } finally {
    await stop();
  }
});

test("in a group talk her reply to the carried partner's line is the trade ask, a reply to another member is not", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat } = agentFor(t, runtime, {}, talkOptions());
  const talks = (agent as unknown as { talks: { carryIntent(partner: string, intent: { kind: "trade"; want: string[]; offer: { item: string; count: number }[] }): void; facts(): unknown; askedSince(partner: string, since: number): boolean } }).talks;
  talks.carryIntent("Vex", { kind: "trade", want: ["iron_ingot"], offer: [{ item: "oak_log", count: 32 }] });
  chat.reply({ ...toAyla, say: "Hi Bruno." }, { to: ["Bruno"], say: "", route: "ignore", request: "" }, { ...toAyla, say: "Fine, Bruno." }, { ...toAyla, say: "Vex, iron for oak?", asks_of: ["Vex"], asks_what: "iron" });
  await agent.handle(say("Bruno", "Ayla, hi"));
  await agent.handle(say("Vex", "Ayla, hey"));
  assert.equal(agent.conversation?.members.length, 3, "Bruno's talk, Vex joined");
  talks.facts();
  await agent.handle(say("Bruno", "Ayla, how are you?"));
  assert.equal(talks.askedSince("Vex", 0), false, "her reply to Bruno is not the ask");
  talks.facts();
  await agent.handle(say("Vex", "Ayla, so?"));
  assert.equal(talks.askedSince("Vex", 0), true, "her reply to Vex is");
});

test("only a reply that proposes to the carried partner, or names them among those it asks, is the trade ask", async (t) => {
  const reply = { spoken_to: ["Ayla"], route: "talk", asks: "", request: "", say: "Busy day, Theo, but I am fine." };
  const propose = { action: "propose", give: [{ item: "bread", count: 5 }], get: [{ item: "iron_ingot", count: 5 }], first: "me" };
  const rows = [
    { name: "a plain answer (vg1c Dara)", reply, asked: false },
    { name: "a proposed trade", reply: { ...reply, trade: propose }, asked: true },
    { name: "the partner among those asked", reply: { ...reply, say: "Theo, any iron for my bread?", asks_of: ["theo"], asks_what: "iron" }, asked: true },
    { name: "another among those asked", reply: { ...reply, say: "Bruno, any iron?", asks_of: ["Bruno"], asks_what: "iron" }, asked: false },
  ];
  for (const row of rows) {
    const { agent, chat } = agentFor(t, tradingRuntime(), {}, talkOptions({ otherAgents: others("Theo", "Bruno") }));
    const talks = (agent as unknown as { talks: ConversationController }).talks;
    talks.carryIntent("Theo", { kind: "trade", want: ["iron_ingot"], offer: [{ item: "bread", count: 5 }] });
    chat.reply(row.reply);
    await agent.handle(say("Theo", "Ayla, how is your day?"));
    assert.match(chat.requests[0]?.[1]?.content ?? "", /You came to trade/u, `${row.name}: the intent was shown`);
    assert.equal(talks.askedSince("Theo", 0), row.asked, row.name);
    assert.equal(talks.facts()?.intent === undefined, row.asked, `${row.name}: an unasked intent stays in the prompt`);
  }
});

test("a player's nameless line from within talk range joins the conversation; from farther away it does not", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat } = agentFor(t, runtime, {}, talkOptions());
  chat.reply({ ...toAyla, say: "Hi Vex." }, { ...toAyla, say: "Hello Steve." });
  await agent.handle(say("Vex", "Ayla, hi"));
  await agent.handle({ ...say("Steve", "lovely weather", false), distance: 100 });
  assert.equal(agent.conversation?.members.includes("Steve"), false);
  await agent.handle({ ...say("Steve", "lovely weather", false), distance: 10 });
  assert.equal(agent.conversation?.members.includes("Steve"), true);
});

test("a request from a conversation member keeps the conversation", async (t) => {
  const runtime = new FakeRuntime();
  const events: BrainEvent[] = [];
  const { agent, chat, action } = agentFor(t, runtime, {}, talkOptions({ journal: (event) => events.push(event) }, false));
  const act = { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true };
  chat.reply({ ...toAyla, say: "Sure." }, act, { ...toAyla, say: "Almost done, Vex." }, { gist: "x" });
  action.reply({ done: "got it" });
  await agent.handle(say("Vex", "Ayla, hi"));
  const record = agent.conversation;
  assert.notEqual(record, null);
  await agent.handle(say("Vex", "Ayla, collect 5 dirt"));
  assert.equal(agent.conversation, record, "the same record: the favour did not end it");
  assert.ok(!events.some((event) => event.kind === "conversation" && event.event === "ended"));
  // The next line of the member is still handled inside the conversation.
  await agent.handle(say("Vex", "how is it going?", false));
  // The done report of the favour may be asked after it: the line's own request is the last one that is not a report.
  const lineRequest = chat.requests.filter((turns) => !(turns[1]?.content ?? "").includes(") is done:")).at(-1);
  assert.match(lineRequest?.[1]?.content ?? "", /This conversation:/u);
  assert.equal(agent.conversation, record);
});

test("a request from someone who is not a member still ends it taken_over", async (t) => {
  const runtime = new FakeRuntime();
  const events: BrainEvent[] = [];
  const { agent, chat, action } = agentFor(t, runtime, {}, talkOptions({ journal: (event) => events.push(event) }, false));
  chat.reply({ ...toAyla, say: "Sure." }, { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true }, { gist: "Said hi." });
  action.reply({ done: "got it" });
  await agent.handle(say("Vex", "Ayla, hi"));
  await agent.handle(say("Steve", "Ayla, collect 5 dirt"));
  assert.equal(agent.conversation, null);
  await insideOf(agent).talks.finished();
  assert.equal(events.some((event) => event.kind === "conversation" && event.event === "ended" && event.reason === "taken_over"), true);
});

test("a stop from a member still ends the conversation taken_over", async (t) => {
  const runtime = new FakeRuntime();
  const events: BrainEvent[] = [];
  const { agent, chat } = agentFor(t, runtime, {}, talkOptions({ journal: (event) => events.push(event) }, false));
  chat.reply({ ...toAyla, say: "Sure." }, { spoken_to: ["Ayla"], say: "Stopping.", route: "stop", request: "" }, { gist: "Said hi." });
  await agent.handle(say("Vex", "Ayla, hi"));
  await agent.handle(say("Vex", "Ayla, stop", false));
  assert.equal(agent.conversation, null);
  await insideOf(agent).talks.finished();
  assert.equal(events.some((event) => event.kind === "conversation" && event.event === "ended" && event.reason === "taken_over"), true);
});

test("a later from a member keeps the conversation going", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat, action } = agentFor(t, runtime, {}, talkOptions({}, false));
  chat.reply({ ...toAyla, say: "Sure." }, { spoken_to: ["Ayla"], say: "Later.", route: "later", request: "collect 5 dirt" });
  action.reply({ done: "got it" });
  await agent.handle(say("Vex", "Ayla, hi"));
  const record = agent.conversation;
  await agent.handle(say("Vex", "Ayla, collect 5 dirt when you can", false));
  assert.equal(agent.conversation, record);
});

test("a favour agreed with the partner of a social conversation keeps it; the routine resumes without a second opening", async (t) => {
  const runtime = new FakeRuntime();
  runtime.durations.navigate = 5;
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Vex", position: { x: 30, y: 64, z: 0 } }] };
  const events: BrainEvent[] = [];
  const { agent, chat, action, planner } = agentFor(t, runtime, { goal: "Live well and be friendly.", settings: noChanceTalkSettings() }, talkOptions({ journal: (event) => events.push(event), otherAgents: others("Vex") }));
  planner.reply({ objective: "go and chat with Vex", for: "socialising" });
  chat.reply(
    { open: true, to: ["Vex"], topic: "the village", length: "long", say: "Vex! Walk with me?" },
    { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true },
    { gist: "Talked about the village." }, { gist: "Talked about the village." },
  );
  action.reply({ done: "got the dirt" });
  await until(() => agent.conversation?.kind === "social");
  const record = agent.conversation;
  await agent.handle(say("Vex", "Ayla, please collect 5 dirt"));
  assert.equal(agent.conversation, record, "the favour did not end the conversation");
  await until(() => action.requests.length >= 1);
  assert.equal(events.filter((event) => event.kind === "conversation" && event.event === "opened").length, 1, "one opening only");
});

// A reply is written for the talk its line came in: the one that replaced it is another's (review 2026-12-26).
for (const close of [true, false]) test(`a reply to Theo, its talk replaced while it was written, leaves Cleo's talk alone (close ${close})`, onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  const at = (x: number) => ({ x, y: 64, z: 0 });
  runtime.snapshot = { ...runtime.snapshot, position: at(0), players: [{ username: "Theo", position: at(3) }, { username: "Cleo", position: at(5) }] };
  const logs: string[] = [];
  const events: BrainEvent[] = [];
  const { agent, chat, mind } = agentFor(scope, runtime, {}, talkOptions({ otherAgents: others("Theo", "Cleo"), random: () => 0.99, log: (line) => logs.push(line), journal: (event) => events.push(event) }));
  const { talks } = agent as unknown as { talks: ConversationController };
  Object.assign(mind, { sumUpConversation: async () => ({ gist: "Talked.", partners: [] }),
    openConversation: async () => ({ open: true, to: ["Cleo"], topic: "a swap", length: "short", say: "Cleo, 8 logs for 2 iron?" }) });
  await clockUntil(clock, () => logs.some((line) => line.startsWith("listening as")));
  chat.reply({ ...toAyla, say: "Bye Theo!", close });
  const release = chat.hold();
  const handled = agent.handle(say("Theo", "Ayla, see you later"));
  await clockUntil(clock, () => chat.requests.length === 1);
  const theirs = talks.current!.id;
  talks.end("taken_over"); // what a trade errand with another partner does
  await clock.settle(talks.openSocial("Cleo", at(5), { snapshot: runtime.snapshot, activity: "idle", lately: [], lastFailed: null }, new AbortController().signal), 5_000);
  const id = talks.current!.id;
  release();
  await clock.settle(handled, 30_000);
  assert.ok(runtime.said.includes("Bye Theo!"), "the reply is still said");
  assert.equal(talks.current?.id, id);
  assert.equal(talks.current?.lines, 1);
  assert.equal(events.find((event) => event.kind === "chat")?.conversation, theirs, "the journal files the reply under the talk it was written in");
}));

/** Vex, 300 blocks east of Ayla, opens a talk with her that asks for no trade; resolves with the line as it goes on the wire. */
async function vexOpening(clock: FakeClock, scope: Scope): Promise<string> {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 300, y: 64, z: 0 }, players: [{ username: "Ayla", position: null }] };
  const vex = agentFor(scope, runtime, { id: "vex", username: "Vex", displayName: "Vex", settings: noChanceTalkSettings() }, talkOptions({ otherAgents: others("Ayla") }));
  vex.chat.reply({ open: true, to: ["Ayla"], topic: "hello", length: "short", say: "Ayla, how are you?" });
  await clock.settle(insideOf(vex.agent).talks.openSocial("Ayla", null, { snapshot: runtime.snapshot, activity: "idle", lately: [], lastFailed: null }, new AbortController().signal), 5_000);
  await clockUntil(clock, () => runtime.said.length === 1);
  const kept = (vex.agent as unknown as { history: ChatLine[] }).history.map((line) => line.text);
  assert.deepEqual(kept, ["Ayla, how are you?"], "the speaker's history keeps the line without the place");
  return runtime.said[0]!;
}

/** Ayla with 10 bread, Vex listed online and out of her sight. */
function aylaNotSeeingVex(scope: Scope) {
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Vex", position: null }] };
  return { runtime, ...agentFor(scope, runtime, { preferences: PREFS, settings: noChanceTalkSettings() }, talkOptions({ pollMs: 500 })) };
}

test("an unseen bot's talk that began without a trade tells its place, and a trade it proposes then is accepted (plan 2026-12-26-l7-talk-cost Task 4)", onClock(async (clock, t) => {
  const opening = await vexOpening(clock, t);
  const { agent, chat, runtime } = aylaNotSeeingVex(t);
  chat.reply({ ...toAyla, say: "Hi, Vex." }, ACCEPT, { ...toAyla, say: "Coming." });
  await agent.handle(say("Vex", opening));
  await clockUntil(clock, () => runtime.said.length === 1);
  assert.match(chat.requests[0]?.[1]?.content ?? "", /- Unseen Vex last said they were at 300 64 0\./u);
  await agent.handle(say("Vex", "Ayla, bread for iron?"));
  await clockUntil(clock, () => savedRelations(runtime)[0]?.trades.length === 1);
  await agent.handle(say("Vex", "Ayla, are you ready?"));
  await clockUntil(clock, () => chat.requests.length === 3);
  const duringTrade = chat.requests[2]?.[1]?.content ?? "";
  assert.match(duringTrade, /\(at 300 64 0\)/u, "the trade lines say the place");
  assert.doesNotMatch(duringTrade, /Unseen Vex/u, "so it is not said twice");
}));

test("the place an opening with no trade told is held while the talk lasts, then pruned (plan 2026-12-26-l7-talk-cost Task 4)", onClock(async (clock, t) => {
  const opening = await vexOpening(clock, t);
  const { agent, chat } = aylaNotSeeingVex(t);
  const { places } = (agent as unknown as { tradePlaces: TradePlaces }).tradePlaces;
  chat.reply({ ...toAyla, say: "Hi, Vex." }, { gist: "Said hello." });
  await agent.handle(say("Vex", opening));
  await clock.advance(6_000);
  assert.deepEqual(places.of("Vex"), { x: 300, y: 64, z: 0 }, "held while the talk lasts");
  insideOf(agent).talks.end("goodbye");
  await clock.advance(6_000);
  assert.equal(places.of("Vex"), null);
}));
