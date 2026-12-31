import assert from "node:assert/strict";
import test from "node:test";
import type { ChatLine, GistPartner, OpeningDecision, OpeningInput } from "../mind.ts";
import type { ChatModel } from "../chat-model.ts";
import { LlmMind } from "../llm-mind.ts";
import { ModelQueue } from "../model-queue.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { isListedAgent } from "../words-carry.ts";
import { createFakeClock, flush, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { controlledModel, FakeRuntime, listenerCounted, scriptedMind, testPersona, until } from "../testing.ts";
import { ConversationBudget, ConversationController, maxConversations, type ControllerDeps, type ConversationEvent, type ConversationMemory } from "./controller.ts";
import type { SlotNotices } from "./open-wait.ts";

const signal = new AbortController().signal;
const OPEN: OpeningDecision = { open: true, to: ["Theo"], topic: "the mine", length: "short", say: "Theo! How's the mine?" };

function setup(options: { random?: number; budget?: ConversationBudget; modelFree?: () => boolean; localized?: boolean; history?: ChatLine[]; decision?: OpeningDecision; mind?: ControllerDeps["mind"]; waitForModel?: ControllerDeps["waitForModel"]; shutdown?: AbortSignal; relations?: ControllerDeps["relations"]; pollMs?: number; sent?: Promise<void>; memorize?: ControllerDeps["memorize"]; village?: ControllerDeps["village"]; seen?: OpeningInput[]; decisions?: OpeningDecision[]; /** The names that are bots of this brain; the others are players. */ bots?: readonly string[]; declineCooldownMinutes?: number } = {}) {
  const { chat, mind: scripted } = scriptedMind();
  const base = testPersona();
  const persona = options.declineCooldownMinutes === undefined ? base
    : { ...base, settings: { ...base.settings, conversation: { ...base.settings.conversation, declineCooldownMinutes: options.declineCooldownMinutes } } };
  // The openings the mind is asked for are kept in `seen`; `decisions` (in order), then `decision`, is what it answers.
  const mind = options.mind ?? (options.decision === undefined && options.seen === undefined && options.decisions === undefined ? scripted : Object.assign(Object.create(scripted) as typeof scripted, { openConversation: async (input: OpeningInput, abort: AbortSignal) => { options.seen?.push(input); return options.decisions?.shift() ?? options.decision ?? scripted.openConversation(input, abort); } }));
  // `now` is the monotonic reading, the wall time is `now + wallOffset`: a test steps the wall clock by moving `wallOffset`.
  const clock = { now: 1_000_000, wallOffset: 0 };
  const spoken: { text: string; to: readonly string[]; whisperTo: string | null; shout: boolean; place?: Position }[] = [];
  const journal: ConversationEvent[] = [];
  const memories: ConversationMemory[] = [];
  const logs: string[] = [];
  const budget = options.budget ?? new ConversationBudget(2);
  const draw = { value: options.random ?? 0.1 };
  const controller = new ConversationController({
    self: "Ayla", persona, mind, budget, modelFree: options.modelFree ?? (() => true), ...(options.waitForModel !== undefined && { waitForModel: options.waitForModel }), ...(options.shutdown !== undefined && { shutdown: options.shutdown }), ...(options.relations !== undefined && { relations: options.relations }), ...(options.village !== undefined && { village: options.village }), talkRange: 64, ...(options.pollMs !== undefined && { openPollMs: options.pollMs }),
    ...(options.localized !== undefined && { localized: options.localized }), random: () => draw.value, now: () => clock.now, wallNow: () => clock.now + clock.wallOffset,
    speak: async (text, to, whisperTo, shout, place) => { spoken.push({ text, to, whisperTo, shout, ...(place !== undefined && { place }) }); await options.sent; },
    journal: (event) => journal.push(event), memorize: options.memorize ?? ((memory) => memories.push(memory)), log: (line) => logs.push(line),
    history: () => options.history ?? [], isAgent: (name) => isListedAgent({ names: () => options.bots ?? [] }, name),
  });
  const snapshotWith = (players: BotSnapshot["players"]): BotSnapshot => ({ ...new FakeRuntime().snapshot, position: { x: 0, y: 64, z: 0 }, players });
  const theoAt = (blocks: number) => snapshotWith([{ username: "Theo", position: { x: blocks, y: 64, z: 0 } }]);
  const facts = (snapshot: BotSnapshot) => ({ snapshot, activity: "idle", lately: [], lastFailed: null, busy: false });
  return { chat, controller, clock, spoken, journal, memories, logs, budget, draw, snapshotWith, theoAt, facts };
}

test("no model call when nobody is within 16 blocks, the draw fails, or it is busy, the queue full or too soon", async () => {
  let free = true;
  const t = setup({ modelFree: () => free });
  t.chat.reply(OPEN, OPEN, OPEN, OPEN, OPEN);
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(17)), signal), false, "17 blocks");
  assert.equal(await t.controller.maybeOpen(t.facts(t.snapshotWith([])), signal), false, "nobody");
  t.clock.now += 30_000;
  t.draw.value = 0.5;
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false, "the draw fails");
  t.clock.now += 30_000;
  t.draw.value = 0.1;
  assert.equal(await t.controller.maybeOpen({ ...t.facts(t.theoAt(10)), busy: true }, signal), false, "busy");
  free = false;
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false, "queue full");
  free = true;
  t.clock.now += 10_000;
  assert.equal(t.chat.requests.length, 0, "no model call at all");
  assert.ok(t.logs.some((line) => line === "conversation: chance 0.30 drew no"));
});

test("no model call before 30 s since the last check", async () => {
  const t = setup({ random: 0.5 });
  t.chat.reply(OPEN);
  await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal);
  t.clock.now += 29_999;
  t.draw.value = 0;
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false);
  assert.equal(t.chat.requests.length, 0);
});

test("no model call at the budget cap", async () => {
  const budget = new ConversationBudget(1);
  assert.equal(budget.tryTake(), true);
  const t = setup({ budget });
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false);
  assert.equal(t.chat.requests.length, 0);
});

test("opens on yes: one line to Theo, a record with both, an opened row", async () => {
  const t = setup();
  t.chat.reply(OPEN);
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), true);
  assert.deepEqual(t.spoken, [{ text: "Theo! How's the mine?", to: ["Theo"], whisperTo: null, shout: false }]);
  assert.deepEqual(t.controller.current?.members, ["Ayla", "Theo"]);
  assert.equal(t.controller.current?.lines, 1);
  assert.deepEqual(t.journal, [{ kind: "conversation", event: "opened", id: t.controller.current!.id, members: ["Ayla", "Theo"], conversationKind: "chance", topic: "the mine", planned: "short" }]);
  assert.equal(t.budget.active, 1);
});

test("budget given back on open: false, an empty line or an error", async () => {
  const t = setup();
  t.chat.reply({ open: false }, { ...OPEN, say: "" });
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false);
  assert.equal(t.budget.active, 0);
  t.clock.now += 5 * 60_000; // past the rest a "no" gives the pair, so the empty line is asked for
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false);
  assert.equal(t.chat.requests.length, 2, "the empty line was asked for");
  assert.equal(t.budget.active, 0);
  t.clock.now += 30_000;
  t.chat.reply("not json", "still not", "nor this");
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false);
  assert.equal(t.budget.active, 0);
  assert.deepEqual(t.spoken, []);
});

test("pair cooldown: Theo again after an end waits 10 minutes", async () => {
  const t = setup();
  t.chat.reply(OPEN, { gist: "Chatted." }, OPEN);
  await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal);
  t.controller.end("goodbye");
  await t.controller.finished();
  assert.equal(t.budget.active, 0);
  t.clock.now += 9 * 60_000;
  t.draw.value = 0;
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false);
  assert.equal(t.chat.requests.length, 2, "the opening and the gist only");
  t.clock.now += 61_000;
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), true);
});

test("heard: a line naming her opens a record by its speaker; a non-member naming a member joins", () => {
  const t = setup();
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  assert.deepEqual(t.controller.current?.members, ["Ayla", "Theo"]);
  assert.equal(t.controller.current?.opener, "Theo");
  assert.equal(t.controller.current?.lines, 1);
  assert.equal(t.budget.active, 0, "not opened by her: no budget");
  t.controller.heard("Bruno", "Theo, wait for me", ["Theo"], "chat");
  assert.deepEqual(t.controller.current?.members, ["Ayla", "Theo", "Bruno"]);
  assert.equal(t.journal.at(-1)?.event, "joined");
  t.controller.heard("Cleo", "nice weather", [], "chat");
  assert.equal(t.controller.isMember("Cleo"), false);
  assert.equal(t.controller.current?.lines, 2);
});

test("a whisper opens a whisper record", () => {
  const t = setup();
  t.controller.heard("Theo", "psst Ayla", ["Ayla"], "whisper");
  assert.equal(t.controller.current?.whisper, true);
});

test("own line is not heard as a member's", () => {
  const t = setup();
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  const before = t.controller.current!.lines;
  t.controller.heard("Ayla", "hello Theo", ["Theo"], "chat");
  assert.equal(t.controller.current!.lines, before);
  const fresh = setup();
  fresh.controller.heard("Ayla", "hello Theo", ["Ayla", "Theo"], "chat");
  assert.equal(fresh.controller.current, null);
});

test("said with close ends the conversation as goodbye, and journals it with the gist", async () => {
  const t = setup({ history: [{ speaker: "Theo", text: "see you", at: 1_000_001 }] });
  t.chat.reply({ gist: "Talked about nothing much." });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  t.clock.now += 5_000;
  t.controller.said(true);
  assert.equal(t.controller.current, null);
  await t.controller.finished();
  const ended = t.journal.at(-1);
  assert.equal(ended?.event, "ended");
  assert.equal(ended?.reason, "goodbye");
  assert.equal(ended?.lines, 2);
  assert.equal(ended?.gist, "Talked about nothing much.");
  assert.deepEqual(t.memories[0]?.talk.members, ["Theo"], "the memory holds the others only");
  assert.match(t.chat.requests[0]?.[1]?.content ?? "", /Theo: "Ayla, hi"/u);
  assert.doesNotMatch(t.chat.requests[0]?.[1]?.content ?? "", /see you/u, "a member's line of the chat history is not the conversation's: only the lines heard here are");
});

test("a talk whose memory cannot be saved is logged, and finished() still resolves without throwing", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = setup({ memorize: () => Promise.reject(new Error("disk full")) });
  t.chat.reply({ gist: "Talked about nothing much." });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  t.clock.now += 5_000;
  t.controller.said(true);
  assert.equal(t.controller.current, null);
  await clock.settle(t.controller.finished(), 10_000);
  assert.ok(t.logs.some((line) => line.startsWith("conversation: could not save the talk: ") && line.includes("disk full")), t.logs.join("\n"));
});

test("after the cap, her next line ends it as cap", async () => {
  const t = setup({ modelFree: () => false });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  for (let line = 0; line < 23; line += 1) t.controller.heard("Theo", "and", [], "chat");
  assert.equal(t.controller.facts()?.sayGoodbye, true);
  t.controller.said(false);
  assert.equal(t.controller.current, null);
  await t.controller.finished();
  assert.equal(t.journal.at(-1)?.reason, "cap");
});

/** A talk with `partner` (opened by their line) that Ayla has just ended with her goodbye. */
function afterGoodbye(partner = "Theo") {
  const t = setup({ modelFree: () => false, bots: ["Theo", "Bruno"] });
  t.controller.heard(partner, "Ayla, hi", ["Ayla"], "chat");
  t.controller.said(true);
  assert.equal(t.controller.current, null);
  return t;
}

test("another bot's lines after her goodbye open no new talk until the pair was quiet for the window", () => {
  const t = afterGoodbye();
  t.clock.now += 6_000;
  t.controller.heard("theo", "Goodbye Ayla!", ["Ayla"], "chat");
  assert.equal(t.controller.current, null, "the answer to her goodbye is the last word, whatever the name's case");
  t.clock.now += 6_000;
  t.controller.heard("Theo", "Ayla, wait, I found iron", ["Ayla"], "chat");
  assert.equal(t.controller.current, null, "the next line too: each refused line renews the window");
  t.clock.now += 60_000;
  t.controller.heard("Theo", "Ayla, about that iron", ["Ayla"], "chat");
  assert.equal(t.controller.isMember("Theo"), true);
});

test("the last word belongs to the ended talk for silenceSeconds, no longer", () => {
  for (const [after, opens] of [[59_999, false], [60_000, true]] as const) {
    const t = afterGoodbye();
    t.clock.now += after;
    t.controller.heard("Theo", "Ayla, hi again", ["Ayla"], "chat");
    assert.equal(t.controller.current !== null, opens, `${after} ms after her goodbye`);
  }
});

test("a player's line after her goodbye, and a bot that was not in the talk, open a talk at once", () => {
  const player = afterGoodbye("Kev");
  player.controller.heard("Kev", "Ayla, bye!", ["Ayla"], "chat");
  assert.equal(player.controller.current?.opener, "Kev");
  const other = afterGoodbye();
  other.controller.heard("Bruno", "Ayla, got a minute?", ["Ayla"], "chat");
  assert.equal(other.controller.current?.opener, "Bruno");
});

test("each bot of a group talk has its own last word, and the cap's goodbye leaves one too", async () => {
  const group = setup({ modelFree: () => false, bots: ["Theo", "Bruno"] });
  group.controller.heard("Theo", "Ayla and Bruno, hi", ["Ayla", "Bruno"], "chat");
  group.controller.heard("Bruno", "Hi Ayla", ["Ayla"], "chat");
  group.controller.said(true);
  group.controller.heard("Theo", "Bye Ayla", ["Ayla"], "chat");
  group.controller.heard("Bruno", "Bye Ayla", ["Ayla"], "chat");
  assert.equal(group.controller.current, null);

  const capped = setup({ modelFree: () => false, bots: ["Theo"] });
  for (let line = 0; line < 24; line += 1) capped.controller.heard("Theo", "Ayla, and", ["Ayla"], "chat");
  capped.controller.said(false);
  await capped.controller.finished();
  assert.equal(capped.journal.at(-1)?.reason, "cap");
  capped.controller.heard("Theo", "Bye Ayla", ["Ayla"], "chat");
  assert.equal(capped.controller.current, null);
});

test("a talk taken over, or a new talk since her goodbye, leaves no last word", () => {
  const taken = setup({ modelFree: () => false, bots: ["Theo"] });
  taken.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  taken.controller.end("taken_over");
  taken.controller.heard("Theo", "Ayla, are you there?", ["Ayla"], "chat");
  assert.equal(taken.controller.current?.opener, "Theo");

  const since = afterGoodbye();
  since.controller.heard("Bruno", "Ayla and Theo, come", ["Ayla", "Theo"], "chat");
  since.controller.end("taken_over");
  since.controller.heard("Theo", "Ayla, what now?", ["Ayla"], "chat");
  assert.equal(since.controller.current?.opener, "Theo", "the last word was the earlier talk's");
});

test("tick ends out_of_range after 20 s alone", async () => {
  const t = setup({ modelFree: () => false });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  await t.controller.tick(t.snapshotWith([]), signal);
  assert.notEqual(t.controller.current, null);
  t.clock.now += 20_000;
  await t.controller.tick(t.snapshotWith([]), signal);
  assert.equal(t.controller.current, null);
  await t.controller.finished();
  assert.deepEqual(t.journal.map((event) => event.event), ["opened", "left", "ended"]);
  assert.equal(t.journal.at(-1)?.reason, "out_of_range");
});

test("the fallback gist is never empty", async () => {
  const gistOf = async (said: string[], opener: string, topic = "") => {
    // No scripted reply: the summary call fails.
    const t = setup({ history: [{ speaker: "Ayla", text: "great", at: 1_000_002 }] });
    t.controller.heard(opener, said[0] ?? "Ayla, hi", ["Ayla"], "chat");
    for (const text of said.slice(1)) t.controller.heard(opener, text, [], "chat");
    if (topic !== "") t.controller.current!.topic = topic;
    t.controller.end("silence");
    await t.controller.finished();
    return t.memories[0]?.talk.gist;
  };
  assert.equal(await gistOf(["Ayla, hi", "I will bring the logs"], "Theo"), `Theo's last line was: I will bring the logs`, "no topic: the last line another member said");
  assert.equal(await gistOf(["Ayla, hi"], "GlutenFoul"), `GlutenFoul's last line was: Ayla, hi`, "no topic: their opening line");
  assert.equal(await gistOf(["Ayla, hi"], "Theo", "the mine"), "the mine", "the topic first");
  assert.equal((await gistOf(["x".repeat(300)], "Theo"))?.length, 122, "the line cut to 100 characters, unquoted: 22 + 100");
});

test("a sum-up of 400 characters is stored as 300", async () => {
  const t = setup();
  t.chat.reply({ gist: "g".repeat(400) });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  t.controller.end("silence");
  await t.controller.finished();
  assert.equal(t.memories[0]?.talk.gist, "g".repeat(300));
});

test("an opening topic of 90 characters is stored as 80, and a cut on an emoji leaves it whole", async () => {
  const t = setup();
  t.chat.reply({ ...OPEN, topic: `${"a".repeat(79)}😀${"b".repeat(10)}` });
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), true);
  assert.equal(t.controller.current?.topic, `${"a".repeat(79)}😀`);
});

test("an empty gist from the model uses the fallback", async () => {
  const t = setup();
  t.chat.reply({ gist: "" });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  t.controller.end("silence");
  await t.controller.finished();
  assert.equal(t.memories[0]?.talk.gist, `Theo's last line was: Ayla, hi`);
});

test("a new conversation can open while the last gist waits; the gist lands on the old one", async () => {
  const t = setup();
  const release = t.chat.hold();
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  const oldId = t.controller.current!.id;
  t.controller.end("silence");
  t.clock.now += 11 * 60_000;
  t.controller.heard("Theo", "Ayla, again", ["Ayla"], "chat");
  assert.notEqual(t.controller.current, null);
  assert.notEqual(t.controller.current?.id, oldId);
  release();
  await t.controller.finished();
  const ended = t.journal.filter((event) => event.event === "ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0]?.id, oldId);
  assert.equal(t.memories[0]?.talk.id, oldId);
});

test("the last talks feed the next opening and the conversation block", async () => {
  const t = setup();
  t.controller.recalled([{ members: ["Theo"], topic: "iron", gist: "I promised logs", endedAt: new Date(t.clock.now - 12 * 60_000).toISOString() }]);
  t.chat.reply(OPEN);
  await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal);
  assert.match(t.chat.requests[0]?.[1]?.content ?? "", /12 min ago about "iron": "I promised logs"/u);
  assert.equal(t.controller.facts()?.lastGists[0]?.gist, "I promised logs");
});

test("a social opening skips the draw, calls out of earshot with a shout when localized chat is on", async () => {
  const t = setup({ random: 0.99, localized: true });
  t.chat.reply({ ...OPEN, say: "Theo! Come over!" });
  assert.equal(await t.controller.openSocial("Theo", null, t.facts(t.snapshotWith([])), signal), true);
  assert.equal(t.spoken[0]?.shout, true);
  assert.equal(t.controller.current?.kind, "social");
  assert.equal(t.controller.current?.waitUntil, t.clock.now + 60_000);
  assert.match(t.chat.requests[0]?.[1]?.content ?? "", /out of earshot/u);
  const plain = setup({ localized: false });
  plain.chat.reply(OPEN);
  await plain.controller.openSocial("Theo", null, plain.facts(plain.snapshotWith([])), signal);
  assert.equal(plain.spoken[0]?.shout, false);
});

// Move-in plan Task 5f: an opening that proposes a move to its partner posts it and whispers it, or is not said.
const PROPOSE: OpeningDecision = { open: true, to: ["Dirk"], topic: "living together", length: "short", say: "Dirk, shall we live together?", village: { action: "propose" } };
const DIRK_FACTS = "Dirk's facts.";
const RELATIONS_ASKED: string[] = [];
const relationsAsking = { blocksFor: () => [], openingLines: () => [], asked: (names: readonly string[]) => { RELATIONS_ASKED.push(...names); }, talked: () => {}, ended: () => {} };

/** A village that offers Dirk a move: its line is posted (`whisper`) or the board refuses it (`plain`). */
function villageOffering(answer: "whisper" | "plain", offer: { proposable: boolean } = { proposable: true }) {
  const speaking: string[] = [];
  const village = {
    chatInput: (name: string) => (name === "Dirk" ? { facts: DIRK_FACTS, offered: false, proposable: offer.proposable } : undefined),
    speaking: (decision: { say: string; village?: { action: string } }, speaker: string) => { speaking.push(`${speaker}:${decision.village?.action ?? ""}`); return { say: decision.say, whisper: answer === "whisper" }; },
    underVote: () => undefined,
    silentByVote: () => null,
  };
  return { village, speaking };
}

test("a proposal to a bot goes without a place the model copied into it, as any opening line to a bot does", async () => {
  const { village } = villageOffering("whisper");
  const t = setup({ bots: ["Dirk"], village, decision: { ...PROPOSE, say: "Dirk, shall we live together? (I am at 9 64 9)" } });
  assert.equal(await t.controller.openSocial("Dirk", null, t.facts(t.snapshotWith([{ username: "Dirk", position: { x: 40, y: 64, z: 0 } }])), signal), true);
  assert.equal(t.spoken[0]?.text, "Dirk, shall we live together?");
  assert.equal(t.chat.checks.length, 0, "no family check on a line to a bot");
});

test("an opening that proposes a move to its partner posts it: one whisper to Dirk, a whisper record, no item asked", async () => {
  const { village, speaking } = villageOffering("whisper");
  const seen: OpeningInput[] = [];
  RELATIONS_ASKED.length = 0;
  const t = setup({ localized: true, village, seen, relations: relationsAsking, decision: { ...PROPOSE, asksOf: ["Dirk"], asksWhat: "a fence" } });
  assert.equal(await t.controller.openSocial("Dirk", null, t.facts(t.snapshotWith([{ username: "Dirk", position: { x: 40, y: 64, z: 0 } }])), signal), true);
  assert.deepEqual(speaking, ["Dirk:propose"], "the board is asked once, for the partner's line");
  assert.deepEqual(seen[0]?.village, { facts: DIRK_FACTS }, "the opening is given the partner's facts");
  assert.deepEqual(t.spoken, [{ text: PROPOSE.say, to: ["Dirk"], whisperTo: "Dirk", shout: false }], "whispered, not shouted on a localized server");
  assert.equal(t.controller.current?.whisper, true);
  assert.deepEqual(t.controller.current?.members, ["Ayla", "Dirk"]);
  assert.deepEqual(RELATIONS_ASKED, [], "a proposal asks for no item");
});

test("a proposal the board will not take is not said: no line, no record, the budget slot free again", async () => {
  const { village, speaking } = villageOffering("plain");
  const t = setup({ village, decision: PROPOSE });
  assert.equal(await t.controller.openSocial("Dirk", null, t.facts(t.snapshotWith([{ username: "Dirk", position: { x: 40, y: 64, z: 0 } }])), signal), false);
  assert.deepEqual(speaking, ["Dirk:propose"]);
  assert.deepEqual(t.spoken, []);
  assert.equal(t.controller.current, null);
  assert.equal(t.budget.active, 0);
  assert.equal(t.controller.openRefusal, "the proposal to live together was not sent");
});

const UNFIT = { job_unfit: false, say_unfit: true, why: "an insult" };

for (const path of ["opening", "own turn"] as const) {
  test(`a proposal to a player in this bot's ${path} that is not fit is not sent, and the board is told nothing`, async () => {
    const { village, speaking } = villageOffering("whisper");
    const t = setup({ village, decisions: path === "opening" ? [PROPOSE] : [DIRK_OPENING, PROPOSE] });
    if (path === "own turn") await talkWithDirk(t);
    const before = { spoken: t.spoken.length, active: t.budget.active };
    t.chat.checkReply(UNFIT);
    if (path === "opening") {
      assert.equal(await t.controller.openSocial("Dirk", null, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), signal), false);
      assert.equal(t.controller.openRefusal, "the proposal to live together was not sent: my line was not fit for children, say it another way");
      assert.equal(t.controller.current, null);
    } else await t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, signal);
    assert.deepEqual(speaking, []);
    assert.deepEqual({ spoken: t.spoken.length, active: t.budget.active }, before);
  });
}

test("an invitation the village votes on first is not said, and reads as put to the vote, not refused", async () => {
  const village = { ...villageOffering("plain").village, speaking: () => ({ say: "", whisper: false, asking: Promise.resolve() }) };
  const t = setup({ village, decision: PROPOSE });
  assert.equal(await t.controller.openSocial("Dirk", null, t.facts(t.snapshotWith([{ username: "Dirk", position: { x: 40, y: 64, z: 0 } }])), signal), false);
  assert.deepEqual([t.spoken, t.controller.current, t.budget.active], [[], null, 0]);
  assert.deepEqual([t.controller.openPutToVote, t.controller.openRefusal], [true, null]);
});

test("a plain opening to a friend the village still votes on inviting is not said, and no talk opens", async () => {
  const village = { ...villageOffering("whisper").village, underVote: (names: readonly string[]) => names.find((name) => name === "Dirk") };
  const t = setup({ village, decision: { ...PROPOSE, village: undefined } });
  assert.equal(await t.controller.openSocial("Dirk", null, t.facts(t.snapshotWith([{ username: "Dirk", position: { x: 40, y: 64, z: 0 } }])), signal), false);
  assert.deepEqual([t.spoken, t.controller.current, t.budget.active], [[], null, 0]);
  assert.equal(t.controller.openRefusal, "the line was not sent: your village is still voting on inviting Dirk");
});

test("a proposal whose line does not name its partner is dropped: the line is said as today, the board is not asked", async () => {
  const { village, speaking } = villageOffering("whisper");
  const t = setup({ village, decision: { ...PROPOSE, to: ["Theo"], say: "Theo! Shall we live together?" } });
  const near = t.snapshotWith([{ username: "Dirk", position: { x: 10, y: 64, z: 0 } }, { username: "Theo", position: { x: 2, y: 64, z: 0 } }]);
  assert.equal(await t.controller.maybeOpen(t.facts(near), signal), true);
  assert.deepEqual(speaking, [], "the board is not asked");
  assert.deepEqual(t.spoken, [{ text: "Theo! Shall we live together?", to: ["Theo"], whisperTo: null, shout: false }]);
});

test("an opening that does not open, or that carries a trade intent, asks the board for nothing", async () => {
  const { village, speaking } = villageOffering("whisper");
  const closed = setup({ village, decision: { ...PROPOSE, open: false } });
  assert.equal(await closed.controller.openSocial("Dirk", null, closed.facts(closed.snapshotWith([{ username: "Dirk", position: { x: 40, y: 64, z: 0 } }])), signal), false);
  const seen: OpeningInput[] = [];
  const trading = setup({ village, seen, decision: PROPOSE });
  const intent = { kind: "trade" as const, want: ["iron_ingot"], offer: [{ item: "oak_log", count: 32 }] };
  assert.equal(await trading.controller.openSocial("Dirk", null, { ...trading.facts(trading.snapshotWith([{ username: "Dirk", position: { x: 40, y: 64, z: 0 } }])), intent }, signal), true);
  assert.deepEqual(speaking, [], "no board call");
  assert.equal(seen[0]?.village, undefined, "a trading opening is given no village facts");
  assert.deepEqual(trading.spoken, [{ text: PROPOSE.say, to: ["Dirk"], whisperTo: null, shout: false }], "said as a plain line");
});

test("without a village, the opening input has no village key", async () => {
  const seen: OpeningInput[] = [];
  const t = setup({ seen, decision: OPEN });
  await t.controller.openSocial("Theo", null, t.facts(t.snapshotWith([{ username: "Theo", position: { x: 2, y: 64, z: 0 } }])), signal);
  assert.equal("village" in (seen[0] ?? {}), false);
});

test("--max-conversations: default 2, 0 accepted, a negative or fractional value is refused", () => {
  assert.equal(maxConversations(undefined), 2);
  assert.equal(maxConversations("0"), 0);
  assert.equal(maxConversations("3"), 3);
  for (const bad of ["-1", "1.5", "two", ""]) assert.throws(() => maxConversations(bad), /\[BAD_START_ARG\]/u);
});

test("a social opening is skipped, without a model call, when the model queue is full", async () => {
  const t = setup({ modelFree: () => false });
  t.chat.reply(OPEN);
  assert.equal(await t.controller.openSocial("Theo", null, t.facts(t.snapshotWith([])), signal), false);
  assert.equal(t.chat.requests.length, 0);
  assert.equal(t.budget.active, 0);
});

test("simultaneous openings: the username that sorts later takes the other as opener and gives its budget slot back", async () => {
  const t = setup();
  const aaron = { username: "Aaron", position: { x: 5, y: 64, z: 0 } };
  t.chat.reply({ ...OPEN, to: ["Aaron"], say: "Aaron, a word?" });
  await t.controller.maybeOpen(t.facts(t.snapshotWith([aaron])), signal);
  assert.equal(t.budget.active, 1);
  t.controller.heard("Aaron", "Ayla, hi", ["Ayla"], "chat");
  assert.equal(t.controller.current?.opener, "Aaron");
  assert.equal(t.controller.current?.planned, null);
  assert.equal(t.controller.current?.topic, "");
  assert.equal(t.controller.current?.lines, 2);
  assert.equal(t.budget.active, 0);
  assert.equal(t.controller.facts()?.iAmOpener, false);
});

test("simultaneous openings: the username that sorts first keeps its record and its slot", async () => {
  const t = setup();
  const zed = { username: "Zed", position: { x: 5, y: 64, z: 0 } };
  t.chat.reply({ ...OPEN, to: ["Zed"], say: "Zed, a word?" });
  await t.controller.maybeOpen(t.facts(t.snapshotWith([zed])), signal);
  t.controller.heard("Zed", "Ayla, hi", ["Ayla"], "chat");
  assert.equal(t.controller.current?.opener, "Ayla");
  assert.equal(t.budget.active, 1);
  assert.equal(t.controller.current?.lines, 2);
});

test("simultaneous openings: the partner's line answering Ayla's call keeps Ayla as opener, topic and plan", async () => {
  const t = setup({ decision: { ...OPEN, to: ["Abe"], say: "Abe, a word?" } });
  assert.equal(await t.controller.openSocial("Abe", null, t.facts(t.snapshotWith([])), signal), true);
  assert.notEqual(t.controller.current?.waitUntil, null, "a call waits for its answer");
  t.controller.heard("Abe", "Ayla, coming!", ["Ayla"], "chat");
  assert.equal(t.controller.current?.opener, "Ayla");
  assert.equal(t.controller.current?.topic, "the mine");
  assert.equal(t.controller.current?.planned, "short");
  assert.equal(t.budget.active, 1, "the call's budget slot is held");
});

test("simultaneous openings: the partner's whisper answering Ayla's whispered proposal keeps Ayla as opener, topic and plan", async () => {
  const village = { chatInput: (name: string) => (name === "Abe" ? { facts: "Abe's facts.", offered: false, proposable: true } : undefined), speaking: (decision: { say: string }) => ({ say: decision.say, whisper: true }), underVote: () => undefined, silentByVote: () => null };
  const t = setup({ village, decision: { ...PROPOSE, to: ["Abe"], topic: "living together", say: "Abe, shall we live together?" } });
  assert.equal(await t.controller.openSocial("Abe", { x: 40, y: 64, z: 0 }, t.facts(t.snapshotWith([{ username: "Abe", position: { x: 40, y: 64, z: 0 } }])), signal), true);
  assert.equal(t.controller.current?.whisper, true);
  t.controller.heard("Abe", "Ayla, yes!", ["Ayla"], "whisper");
  assert.equal(t.controller.current?.opener, "Ayla");
  assert.equal(t.controller.current?.topic, "living together");
  assert.equal(t.controller.current?.planned, "short");
  assert.equal(t.budget.active, 1, "the whispered proposal's budget slot is held");
});

test("a nameless line from someone within talk range joins; from farther away or unknown, it does not", () => {
  const t = setup();
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  t.controller.heard("Steve", "nice day", [], "chat", false);
  t.controller.heard("Cleo", "hello", [], "chat");
  assert.deepEqual(t.controller.current?.members, ["Ayla", "Theo"]);
  t.controller.heard("Steve", "nice day", [], "chat", true);
  assert.deepEqual(t.controller.current?.members, ["Ayla", "Theo", "Steve"]);
  assert.equal(t.journal.at(-1)?.event, "joined");
  const alone = setup();
  alone.controller.heard("Steve", "nice day", [], "chat", true);
  assert.equal(alone.controller.current, null, "near alone opens nothing");
});

test("budget given back when the model keeps writing nameless openings", async () => {
  const t = setup();
  const nameless = { ...OPEN, say: "The ground here is uneven." };
  t.chat.reply(nameless, nameless, nameless, nameless, nameless, nameless);
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false);
  assert.equal(t.budget.active, 0);
  assert.equal(t.controller.current, null);
  assert.deepEqual(t.spoken, []);
});

test("members are the names the opening line names", async () => {
  const t = setup();
  const players = t.snapshotWith([{ username: "Bruno", position: { x: 5, y: 64, z: 0 } }, { username: "Lena", position: { x: 6, y: 64, z: 0 } }]);
  t.chat.reply({ ...OPEN, to: ["Bruno", "Lena"], say: "Bruno, a word?" });
  assert.equal(await t.controller.maybeOpen(t.facts(players), signal), true);
  assert.deepEqual(t.controller.current?.members, ["Ayla", "Bruno"]);
  assert.deepEqual(t.spoken.map((line) => line.to), [["Bruno"]]);
  assert.deepEqual(t.journal[0]?.members, ["Ayla", "Bruno"]);
});

test("an opening whose line names nobody it is for opens nothing, gives the slot back and logs it", async () => {
  const decision: OpeningDecision = { open: true, to: ["Theo"], topic: "x", length: "short", say: "Got a minute?" };
  const social = setup({ decision });
  assert.equal(await social.controller.openSocial("Theo", null, social.facts(social.snapshotWith([])), signal), false);
  assert.equal(social.budget.active, 0);
  assert.deepEqual(social.spoken, []);
  assert.ok(social.logs.includes("conversation: opening names nobody it is for"));
  const chance = setup({ decision });
  assert.equal(await chance.controller.maybeOpen(chance.facts(chance.theoAt(10)), signal), false);
  assert.equal(chance.budget.active, 0);
});

/** Two controllers whose `speak` reaches the other's `heard`, at once or when `deliver` is called; each opening call waits for `release`. */
function pair(deliverAtOnce: boolean) {
  const clock = { now: 1_000_000 };
  const outbox: (() => void)[] = [];
  const make = (self: string, other: string, getOther: () => ConversationController) => {
    const { mind: inner } = scriptedMind();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let asked = 0;
    const mind = Object.assign(Object.create(inner) as typeof inner, {
      openConversation: async (_input: unknown, stop: AbortSignal) => {
        asked += 1;
        await gate;
        stop.throwIfAborted();
        return { open: true, to: [other], topic: "x", length: "short" as const, say: `${other}, hello from ${self}` };
      },
    });
    const budget = new ConversationBudget(2);
    const controller = new ConversationController({
      self, persona: testPersona(), mind, budget, modelFree: () => true, talkRange: 64, random: () => 0, now: () => clock.now, wallNow: () => clock.now, openPollMs: 5,
      speak: async (text) => {
        const hear = () => getOther().heard(self, text, [other], "chat");
        if (deliverAtOnce) hear(); else outbox.push(hear);
      },
      journal: () => {}, memorize: () => {}, log: () => {}, history: () => [],
    });
    return { controller, budget, release, calls: () => asked };
  };
  const ayla: ReturnType<typeof make> = make("Ayla", "Theo", () => theo.controller);
  const theo: ReturnType<typeof make> = make("Theo", "Ayla", () => ayla.controller);
  const snapshot = (otherName: string): BotSnapshot => ({ ...new FakeRuntime().snapshot, position: { x: 0, y: 64, z: 0 }, players: [{ username: otherName, position: { x: 3, y: 64, z: 0 } }] });
  const facts = (otherName: string) => ({ snapshot: snapshot(otherName), activity: "idle", lately: [], lastFailed: null, busy: false });
  return { ayla, theo, outbox, facts };
}

test("two controllers: an opening line that names the other reaches it (Theo opens while Ayla's call is pending)", async () => {
  const p = pair(true);
  const aylaOpening = p.ayla.controller.openSocial("Theo", { x: 3, y: 64, z: 0 }, p.facts("Theo"), signal);
  const theoOpening = p.theo.controller.openSocial("Ayla", { x: 3, y: 64, z: 0 }, p.facts("Ayla"), signal);
  p.theo.release();
  assert.equal(await theoOpening, true);
  assert.equal(p.ayla.controller.current?.opener, "Theo", "heard while her own call was pending");
  p.ayla.release();
  assert.equal(await aylaOpening, false, "she says nothing");
  assert.equal(p.ayla.budget.active, 0);
  assert.equal(p.theo.budget.active, 1);
  assert.equal(p.ayla.controller.current?.opener, "Theo");
});

test("an opening that takes over is said in place of a talk going on with them, or one their line opened meanwhile (live t28a: the terms were never said)", async () => {
  const t = setup();
  t.controller.heard("Theo", "Ayla, you are kind", ["Ayla"], "chat");
  t.chat.reply({ gist: "Thanks." }, OPEN);
  assert.equal(await t.controller.openSocial("Theo", THEO_NEAR.position, { ...t.facts(t.theoAt(3)), takesOver: true }, signal), true);
  assert.deepEqual([t.spoken.length, t.controller.current?.opener, t.budget.active], [1, "Ayla", 1]);

  const p = pair(true);
  const opening = p.ayla.controller.openSocial("Theo", { x: 3, y: 64, z: 0 }, { ...p.facts("Theo"), takesOver: true }, signal);
  p.ayla.controller.heard("Theo", "Ayla, you are kind", ["Ayla"], "chat");
  p.ayla.release();
  assert.equal(await opening, true, "heard while her call was pending: hers is said all the same");
  assert.deepEqual([p.ayla.controller.current?.opener, p.ayla.budget.active], ["Ayla", 1]);
});

test("a queued opening that takes over is not called off by a talk its partner opens while it waits", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const p = pair(true);
  const opening = p.ayla.controller.openSocial("Theo", { x: 3, y: 64, z: 0 }, { ...p.facts("Theo"), takesOver: true }, signal, 60_000);
  p.ayla.controller.heard("Theo", "Ayla, you are kind", ["Ayla"], "chat");
  await clock.advance(100);
  assert.equal(p.ayla.controller.current?.opener, "Theo", "their talk goes on while her line waits for the model");
  p.ayla.release();
  assert.equal(await clock.settle(opening, 1_000, 10), true);
  assert.deepEqual([p.ayla.controller.current?.opener, p.ayla.calls(), p.ayla.budget.active], ["Ayla", 1, 1]);
});

test("two controllers: both openings resolve before either line is heard, one opener is left", async () => {
  const p = pair(false);
  const aylaOpening = p.ayla.controller.openSocial("Theo", { x: 3, y: 64, z: 0 }, p.facts("Theo"), signal);
  const theoOpening = p.theo.controller.openSocial("Ayla", { x: 3, y: 64, z: 0 }, p.facts("Ayla"), signal);
  p.ayla.release();
  p.theo.release();
  assert.equal(await aylaOpening, true);
  assert.equal(await theoOpening, true);
  for (const deliver of p.outbox) deliver();
  assert.equal(p.ayla.controller.current?.opener, "Ayla");
  assert.equal(p.theo.controller.current?.opener, "Ayla");
  assert.equal(p.ayla.budget.active, 1);
  assert.equal(p.theo.budget.active, 0);
});

test("gist partners reach the book, and the gist prompt carries the records", async () => {
  const ended: GistPartner[][] = [];
  const t = setup({ history: [{ speaker: "Theo", text: "see you", at: 1_000_001 }], relations: { blocksFor: (names) => names.map((name) => ({ name, block: `You and ${name}: new.` })), openingLines: () => [], asked: () => {}, talked: () => {}, ended: (partners) => ended.push([...partners]) } });
  t.chat.reply({ gist: "Talked iron.", partners: [{ name: "Theo", nudge: 3, why: "fair", has: ["iron_ingot"], needs: [] }] });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  t.clock.now += 5_000;
  t.controller.said(true);
  await t.controller.finished();
  assert.deepEqual(ended, [[{ name: "Theo", nudge: { value: 3, why: "fair" }, has: ["iron_ingot"], needs: [] }]]);
  assert.match(t.chat.requests[0]?.[0]?.content ?? "", /"partners"/u);
  assert.match(t.chat.requests[0]?.[1]?.content ?? "", /You and Theo: new\./u);
  assert.equal(t.memories[0]?.talk.gist, "Talked iron.");
});

test("a gist with no partners leaves the feelings alone, and the fallback gist never reaches the book", async () => {
  const ended: GistPartner[][] = [];
  const relations = { blocksFor: () => [], openingLines: () => [], asked: () => {}, talked: () => {}, ended: (partners: readonly GistPartner[]) => ended.push([...partners]) };
  const plain = setup({ history: [{ speaker: "Theo", text: "see you", at: 1_000_001 }], relations });
  plain.chat.reply({ gist: "Talked iron." });
  plain.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  plain.clock.now += 5_000;
  plain.controller.said(true);
  await plain.controller.finished();
  assert.deepEqual(ended, [], "no partners in the reply");
  const failed = setup({ relations });
  failed.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  failed.controller.said(true);
  await failed.controller.finished();
  assert.deepEqual(ended, [], "a failed call, no judgment");
});

const TRADE_INTENT = { kind: "trade" as const, want: ["iron_ingot"], offer: [{ item: "oak_log", count: 32 }] };

/** A line whose reply asks its partner for the carried trade (a propose to them, or them named among those it asks). */
const asksThem = (): boolean => true;

test("a carried trade intent reaches the facts of a talk with its partner, until a line of hers asks it", () => {
  const t = setup();
  t.controller.carryIntent("Theo", TRADE_INTENT);
  assert.equal(t.controller.facts(), undefined);
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  assert.deepEqual(t.controller.facts()?.intent, { ...TRADE_INTENT, partner: "Theo" });
  assert.equal(t.controller.askedSince("Theo", 0), false, "shown is not asked");
  t.controller.said(false, "Theo", signal, () => false);
  assert.equal(t.controller.askedSince("Theo", 0), false, "a line that asks nothing is not the ask");
  assert.deepEqual(t.controller.facts()?.intent, { ...TRADE_INTENT, partner: "Theo" }, "it stays in the prompt");
  t.clock.now += 1_000;
  const partners: string[] = [];
  t.controller.said(false, null, signal, (partner) => partners.push(partner) > 0);
  assert.deepEqual(partners, ["Theo"], "the line is asked about the carried partner");
  assert.equal(t.controller.askedSince("THEO", t.clock.now), true, "in a talk of two her line after the facts is the ask, whoever it answers; case-insensitive");
  assert.equal(t.controller.askedSince("Theo", t.clock.now + 1), false);
  assert.equal(t.controller.facts()?.intent, undefined, "asked once");
});

test("a carried intent for someone who is not in the talk is not shown and no line asks it", () => {
  const t = setup();
  t.controller.carryIntent("Theo", TRADE_INTENT);
  t.controller.heard("Bruno", "Ayla, hi", ["Ayla"], "chat");
  assert.equal(t.controller.facts()?.intent, undefined);
  t.controller.said(false);
  assert.equal(t.controller.askedSince("Theo", 0), false);
  assert.equal(t.controller.askedSince("Bruno", 0), false);
});

test("a line said without the intent shown asks nothing", () => {
  const t = setup();
  t.controller.carryIntent("Theo", TRADE_INTENT);
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  t.controller.said(false);
  assert.equal(t.controller.askedSince("Theo", 0), false, "facts() was never asked for");
});

function groupTalkShowingIntent() {
  const t = setup();
  t.controller.carryIntent("Theo", TRADE_INTENT);
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  t.controller.heard("Bruno", "Ayla, and me", ["Ayla"], "chat");
  assert.deepEqual(t.controller.facts()?.intent, { ...TRADE_INTENT, partner: "Theo" }, "Theo is a member of the group talk");
  t.clock.now += 1_000;
  return t;
}

test("a line to another member of a group talk is not the ask", () => {
  const t = groupTalkShowingIntent();
  t.controller.said(false, "Bruno", signal, asksThem);
  assert.equal(t.controller.askedSince("Theo", 0), false);
  assert.deepEqual(t.controller.facts()?.intent, { ...TRADE_INTENT, partner: "Theo" }, "still pending");
});

test("a reply to the carried partner's line in a group talk is the ask, whatever the name's case", () => {
  const t = groupTalkShowingIntent();
  t.controller.said(false, "THEO", signal, asksThem);
  assert.equal(t.controller.askedSince("Theo", t.clock.now), true);
  assert.equal(t.controller.facts()?.intent, undefined);
});

test("a second carryIntent replaces the first; releaseIntent removes it and later talks have none", () => {
  const t = setup();
  t.controller.carryIntent("Theo", TRADE_INTENT);
  t.controller.carryIntent("Bruno", { ...TRADE_INTENT, want: ["bread"] });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  assert.equal(t.controller.facts()?.intent, undefined, "Theo's was replaced");
  t.controller.releaseIntent();
  t.controller.heard("Bruno", "Ayla, hi", ["Ayla"], "chat");
  assert.equal(t.controller.facts()?.intent, undefined);
  t.controller.said(false);
  assert.equal(t.controller.askedSince("Bruno", 0), false);
});

test("an opening that carries the intent records the ask for its partner, and it survives the end", async () => {
  const t = setup();
  t.chat.reply(OPEN, { gist: "Talked." });
  const before = t.clock.now;
  assert.equal(await t.controller.openSocial("Theo", { x: 3, y: 64, z: 0 }, { ...t.facts(t.theoAt(3)), intent: TRADE_INTENT }, signal), true);
  assert.equal(t.controller.askedSince("Theo", before), true);
  t.controller.end("goodbye");
  await t.controller.finished();
  assert.equal(t.controller.askedSince("Theo", before), true, "kept after the talk ended");
});

test("an opening without the intent records no ask", async () => {
  const t = setup();
  t.chat.reply(OPEN);
  await t.controller.openSocial("Theo", { x: 3, y: 64, z: 0 }, t.facts(t.theoAt(3)), signal);
  assert.equal(t.controller.askedSince("Theo", 0), false);
});

const THEO_NEAR = { username: "Theo", position: { x: 3, y: 64, z: 0 } };
/** The deliberate opening's poll (`pollMs` of `setup`): the clock moves in slices of it while a test waits. */
const POLL_MS = 5;

/** A model that answers `reply` after `ms` of the fake clock and, as the real client does, gives the call up on an abort. */
function answersAfter(clock: FakeClock, ms: number, reply: object | (() => object), entered: () => void = () => {}): ChatModel {
  return {
    name: "opening",
    complete: (_turns, stop) => new Promise((resolve, reject) => {
      entered();
      if (stop.aborted) return reject(stop.reason);
      const onAbort = (): void => { cancel(); reject(stop.reason); };
      const answer = typeof reply === "function" ? reply() : reply;
      const cancel = clock.after(ms, () => { stop.removeEventListener("abort", onAbort); resolve({ text: JSON.stringify(answer), promptTokens: null, contextTokens: null }); });
      stop.addEventListener("abort", onAbort, { once: true });
    }),
  };
}

const BOT_LINE = { lane: "chat", priority: 2 } as const;
/** The limit of the deliberate openings below, as `OPENING_WAIT_MS` (`relations/trading.ts`). */
const OPENING_MS = 45_000;

/**
 * A model queue of 3 slots with the bot chat cap at 1, a reply to another bot running in it and `held` more behind it, and
 * Ayla's controller whose calls go through it. `end(i)` ends the i-th reply; `asks` holds, for each opening call that
 * reached the model, the replies that had reached it before.
 */
function queuedBot(clock: FakeClock, o: { readonly held?: number; readonly askMs?: number; readonly budget?: ConversationBudget } = {}) {
  const queue = new ModelQueue({ slots: 3, chatSlots: 1, file: null });
  const replies = controlledModel("replies");
  const asks: string[][] = [];
  const opening = answersAfter(clock, o.askMs ?? 0, OPEN, () => asks.push([...replies.entered]));
  for (let i = 0; i <= (o.held ?? 0); i += 1) void queue.track(replies.model, "Theo").complete([{ role: "system", content: `reply ${i}` }], signal, BOT_LINE);
  return { ...openerOn(queue, "Ayla", opening, o.budget), queue, asks, end: (i: number) => replies.settle(i) };
}

/** A controller whose opening calls go through `queue` as `agentId`; `ask` is a deliberate opening to Theo, a trade ask unless `intent` is false. */
function openerOn(queue: ModelQueue, agentId: string, model: ChatModel, budget?: ConversationBudget) {
  const tracked = queue.track(model, agentId);
  const t = setup({ mind: new LlmMind({ chat: tracked, action: tracked, planner: tracked }), modelFree: () => queue.freeFor(agentId), ...(budget !== undefined && { budget }) });
  const ask = (abort: AbortSignal = signal, intent = true) => {
    const facts = t.facts(t.snapshotWith([THEO_NEAR]));
    return t.controller.openSocial("Theo", THEO_NEAR.position, intent ? { ...facts, intent: TRADE_INTENT } : facts, abort, OPENING_MS);
  };
  return { ...t, ask };
}

/** Ends the talk `t` opened and waits for its gist: what is left of the conversation cap is then what others hold. */
async function endTalk(clock: FakeClock, t: ReturnType<typeof setup>): Promise<void> {
  t.controller.end("goodbye");
  await clock.settle(t.controller.finished(), 200_000, 500);
}

test("a trade ask is said while two social openings wait for the model: neither holds a conversation slot", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const budget = new ConversationBudget(2);
  const t = queuedBot(clock, { held: 1, budget });
  const stop = new AbortController();
  const socials = ["Dara", "Mira"].map((id) => openerOn(t.queue, id, answersAfter(clock, 0, OPEN), budget).ask(stop.signal, false));
  assert.equal(budget.active, 0, "in line, they hold nothing");
  clock.after(1_000, () => t.end(0));
  assert.equal(await clock.settle(t.ask(), OPENING_MS, 100), true, "the ask joins the line and is said");
  assert.deepEqual(t.asks, [["reply 0"]], "before the reply already in line");
  stop.abort();
  await clock.settle(Promise.all(socials), OPENING_MS, 100);
  await endTalk(clock, t);
  assert.equal(budget.active, 0);
});

test("an ask put back in line holds nothing there, one slot once it is said and none after the talk", async () => {
  const rows = [
    // Two work calls hold the other slots, so a person's line takes the ask's slot.
    { name: "taken back for a person's line", working: ["Vex", "Dara"], badAnswers: [], askMs: 1_000, intruder: { at: 200, id: "Ayla", options: { lane: "chat", priority: 0, urgent: true } }, lookAt: 300, freeAt: 500 },
    // The first answer is no object, and another bot's reply takes the chat slot between the two rounds.
    { name: "in its second round", working: [], badAnswers: [["not an object"]], askMs: 500, intruder: { at: 100, id: "Vex", options: BOT_LINE }, lookAt: 1_000, freeAt: 2_000 },
  ] as const;
  for (const row of rows) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const queue = new ModelQueue({ slots: 3, chatSlots: 1, file: null });
    const others = controlledModel("others");
    const say = [{ role: "system" as const, content: "another call" }];
    for (const id of row.working) void queue.track(others.model, id).complete(say, signal, { lane: "shared", priority: 4, keep: true });
    const bad: object[] = [...row.badAnswers];
    const t = openerOn(queue, "Ayla", answersAfter(clock, row.askMs, () => bad.shift() ?? OPEN));
    let heldInLine = -1;
    clock.after(row.intruder.at, () => void queue.track(others.model, row.intruder.id).complete(say, signal, row.intruder.options));
    clock.after(row.lookAt, () => { heldInLine = t.budget.active; });
    clock.after(row.freeAt, () => others.settle(row.working.length));
    assert.equal(await clock.settle(t.ask(), OPENING_MS, 100), true, row.name);
    assert.equal(heldInLine, 0, row.name);
    assert.equal(t.budget.active, 1, row.name);
    await endTalk(clock, t);
    assert.equal(t.budget.active, 0, row.name);
  }
});

test("a model slot granted with the cap full asks nothing, goes to the next in line, and the ask waits outside for a free talk", async () => {
  const rows = [
    // `held`: the conversation slots taken once the opening has returned (her own talk, or the other one that never ended).
    { name: "the talk ends and the model frees", capFreeAt: 5_000, modelFreeAt: 6_000, opened: true, refusal: null, held: 1 },
    { name: "the cap never frees", capFreeAt: null, modelFreeAt: null, opened: false, refusal: "conversation limit", held: 1 },
    { name: "the talk ends, the model stays busy", capFreeAt: 5_000, modelFreeAt: null, opened: false, refusal: "model busy", held: 0 },
  ];
  for (const row of rows) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const budget = new ConversationBudget(1);
    const t = queuedBot(clock, { budget });
    const next = controlledModel("next");
    // Held behind the ask: the ask's priority goes first, so it gets the model slot only when the ask gives it back.
    clock.after(50, () => void t.queue.track(next.model, "Vex").complete([{ role: "system", content: "next reply" }], signal, BOT_LINE));
    clock.after(100, () => { assert.equal(budget.tryTake(), true, "the ask holds nothing in line"); t.end(0); });
    let nextEntered = -1;
    clock.after(200, () => { nextEntered = next.entered.length; });
    if (row.capFreeAt !== null) clock.after(row.capFreeAt, () => budget.give());
    if (row.modelFreeAt !== null) clock.after(row.modelFreeAt, () => next.settle(0));
    const started = clock.now();
    assert.equal(await clock.settle(t.ask(), 60_000, 100), row.opened, row.name);
    assert.equal(nextEntered, 1, `${row.name}: the model slot went on`);
    assert.equal(t.controller.openRefusal, row.refusal, row.name);
    assert.ok(clock.now() - started <= OPENING_MS + 1_000, `${row.name}: one limit for all the waits`);
    assert.equal(t.logs.filter((line) => line.startsWith("conversation: opening call failed")).length, row.refusal === "model busy" ? 2 : 1, `${row.name}: given back once while the cap was full`);
    assert.equal(t.asks.length, row.opened ? 1 : 0, row.name);
    assert.equal(budget.active, row.held, row.name);
    assert.equal(t.queue.waiting(), 0, row.name);
    assert.equal(clock.pendingGlobalTimers(), 0, row.name);
    if (row.opened) {
      await endTalk(clock, t);
      assert.equal(budget.active, 0, `${row.name}: the talk's end gives it back`);
    }
  }
});

test("openings in line hold no talk, leave it when the cap fills and stay out while it is full", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const budget = new ConversationBudget(2);
  const t = queuedBot(clock, { budget });
  const stop = new AbortController();
  const five = ["Dara", "Mira", "Cleo", "Bruno", "Vex"].map((id) => openerOn(t.queue, id, answersAfter(clock, 0, OPEN), budget).ask(stop.signal, false));
  assert.equal(t.queue.waiting(), 5);
  assert.equal(budget.active, 0);
  budget.tryTake();
  budget.tryTake();
  await clock.advance(1_000);
  assert.equal(t.queue.waiting(), 0, "out of the line at their next look");
  const more = openerOn(t.queue, "Ayla", answersAfter(clock, 0, OPEN), budget).ask(stop.signal, false);
  await clock.advance(1_000);
  assert.equal(t.queue.waiting(), 0, "none joins the line with the cap full");
  t.end(0);
  stop.abort();
  await clock.settle(Promise.all([...five, more]), 5_000, 500);
  assert.equal(budget.active, 2);
  assert.equal(clock.pendingGlobalTimers(), 0, "no deadline or look is left");
});

test("a proposal whose opening finds the conversation cap full is not posted and not put to the vote: the cap comes first (the join of main's waiting opening and the village's proposal)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const budget = new ConversationBudget(1);
  const { mind } = scriptedMind();
  const { village, speaking } = villageOffering("whisper");
  const t = setup({ budget, village, mind: Object.assign(Object.create(mind) as typeof mind, { openConversation: async () => { budget.tryTake(); return PROPOSE; } }) });
  const facts = t.facts(t.snapshotWith([{ username: "Dirk", position: { x: 40, y: 64, z: 0 } }]));
  assert.equal(await clock.settle(t.controller.openSocial("Dirk", null, facts, signal, OPENING_MS), 0), false);
  assert.deepEqual(speaking, [], "the board is not asked");
  assert.deepEqual([t.controller.openRefusal, t.controller.openPutToVote], ["conversation limit", false]);
  assert.deepEqual([t.spoken, t.controller.current], [[], null]);
});

test("a whispered proposal is noted as a deliberate opening to its partner, as a said opening is (the join of main's closed talks and the village's proposal)", async () => {
  const { village } = villageOffering("whisper");
  const t = setup({ village, decision: PROPOSE });
  assert.equal(t.budget.notedSince("Ayla", "Dirk", 0), false);
  assert.equal(await t.controller.openSocial("Dirk", null, t.facts(t.snapshotWith([{ username: "Dirk", position: { x: 40, y: 64, z: 0 } }])), signal), true);
  assert.equal(t.budget.notedSince("Ayla", "Dirk", 0), true);
});

test("a waiting opening whose model call tells no grant takes its slot when it opens, and none past the cap", async () => {
  const rows = [
    { name: "a slot is free", taken: false, opened: true },
    { name: "another talk takes the last one while it asks", taken: true, opened: false },
  ];
  for (const row of rows) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const budget = new ConversationBudget(1);
    const { mind } = scriptedMind();
    const answer: OpeningDecision = { open: true, to: ["Theo"], topic: "t", length: "short", say: "Theo! hi" };
    const t = setup({ budget, mind: Object.assign(Object.create(mind) as typeof mind, { openConversation: async () => { if (row.taken) budget.tryTake(); return answer; } }) });
    assert.equal(await clock.settle(t.controller.openSocial("Theo", THEO_NEAR.position, t.facts(t.theoAt(3)), signal, OPENING_MS), 0), row.opened, row.name);
    assert.equal(budget.active, 1, row.name);
    assert.equal(t.controller.openRefusal, row.opened ? null : "conversation limit", row.name);
    assert.equal(t.spoken.length, row.opened ? 1 : 0, row.name);
  }
});

test("a trade ask is said before the held replies; a talk with no trade waits behind them", async () => {
  const rows = [
    { name: "a trade ask", intent: true, before: ["reply 0"] },
    { name: "a talk with no trade", intent: false, before: ["reply 0", "reply 1", "reply 2"] },
  ];
  for (const row of rows) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const t = queuedBot(clock, { held: 2 });
    for (const i of [0, 1, 2]) clock.after(100 * (i + 1), () => { if (t.asks.length === 0) t.end(i); });
    assert.equal(await clock.settle(t.ask(signal, row.intent), OPENING_MS, 100), true, row.name);
    assert.deepEqual(t.asks, [row.before], row.name);
    assert.deepEqual(t.spoken.map((line) => line.text), [OPEN.say], row.name);
  }
});

test("the limit covers only the wait for a slot: a slot at 44 s and a 10 s call are said", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = queuedBot(clock, { askMs: 10_000 });
  clock.after(44_000, () => t.end(0));
  const started = clock.now();
  assert.equal(await clock.settle(t.ask(), 60_000, 500), true);
  assert.ok(clock.now() - started >= 54_000, "the call ran past the limit");
  assert.equal(t.spoken.length, 1);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a chat slot that never frees gives 'model busy', the conversation slot given back once", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const budget = new ConversationBudget(2);
  budget.tryTake();
  const t = queuedBot(clock, { budget });
  const started = clock.now();
  assert.equal(await clock.settle(t.ask(), 60_000, 500), false);
  assert.ok(clock.now() - started >= OPENING_MS);
  assert.equal(t.controller.openRefusal, "model busy");
  assert.ok(t.logs.includes("conversation: opening to Theo refused: model busy"));
  assert.equal(budget.active, 1, "the other talk keeps its slot, and only ours came back");
  assert.deepEqual(t.asks, [], "no call reached the model");
  assert.equal(t.queue.waiting(), 0, "nothing left in the queue");
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("the partner or a stop ends a queued ask with no model call, another talk's slot untouched", async () => {
  const hello = (t: ReturnType<typeof queuedBot>) => t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  const rows = [
    { name: "the partner spoke", opened: true, then: (t: ReturnType<typeof queuedBot>) => hello(t) },
    // The slot frees in the same turn: the grant comes before the next look at the talk.
    { name: "the partner spoke as the slot freed", opened: true, then: (t: ReturnType<typeof queuedBot>) => { hello(t); t.end(0); } },
    { name: "a stop", opened: false, then: (_t: ReturnType<typeof queuedBot>, abort: AbortController) => abort.abort() },
  ];
  for (const row of rows) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const abort = new AbortController();
    const budget = new ConversationBudget(2);
    budget.tryTake(); // another talk's
    const t = queuedBot(clock, { budget });
    let heldInLine = -1;
    clock.after(100, () => { heldInLine = budget.active; });
    clock.after(200, () => row.then(t, abort));
    const started = clock.now();
    assert.equal(await clock.settle(t.ask(abort.signal), OPENING_MS, 100), row.opened, row.name);
    assert.ok(clock.now() - started <= 1_500, `${row.name}: ended at once, not at the limit`);
    assert.deepEqual(t.asks, [], row.name);
    assert.deepEqual(t.spoken, [], row.name);
    assert.equal(t.queue.waiting(), 0, row.name);
    assert.equal(heldInLine, 1, `${row.name}: in line it holds nothing`);
    assert.equal(budget.active, 1, row.name);
    assert.equal(clock.pendingGlobalTimers(), 0, row.name);
  }
});

test("an ask put back in line (its slot taken back, or a repair round) is under the limit and the partner check again", async () => {
  const hello = (t: ReturnType<typeof setup>) => () => t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  const rows = [
    // Two work calls hold the other slots, so a person's line takes the ask's slot.
    { name: "taken back, the partner speaks", taken: true, speaks: true },
    { name: "a repair round held, the partner speaks", taken: false, speaks: true },
    { name: "a repair round held past the limit", taken: false, speaks: false },
  ];
  for (const row of rows) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const queue = new ModelQueue({ slots: 3, chatSlots: 1, file: null });
    const others = controlledModel("others");
    const say = [{ role: "system" as const, content: "another call" }];
    const work = { lane: "shared", priority: 4, keep: true } as const;
    if (row.taken) for (const id of ["Vex", "Dara"]) void queue.track(others.model, id).complete(say, signal, work);
    // The first answer is no object, so the ask goes back for a repair round; the other bot's reply takes the chat slot between.
    const ayla = queue.track(answersAfter(clock, row.taken ? 60_000 : 500, row.taken ? OPEN : ["not an object"]), "Ayla");
    const t = setup({ mind: new LlmMind({ chat: ayla, action: ayla, planner: ayla }), modelFree: () => queue.freeFor("Ayla") });
    if (row.taken) clock.after(200, () => void queue.track(others.model, "Ayla").complete(say, signal, { lane: "chat", priority: 0, urgent: true }));
    else clock.after(100, () => void queue.track(others.model, "Vex").complete(say, signal, BOT_LINE));
    if (row.speaks) clock.after(1_000, hello(t));
    const started = clock.now();
    const asked = t.controller.openSocial("Theo", THEO_NEAR.position, { ...t.facts(t.snapshotWith([THEO_NEAR])), intent: TRADE_INTENT }, signal, OPENING_MS);
    assert.equal(await clock.settle(asked, 60_000, 500), row.speaks, row.name);
    assert.ok(clock.now() - started <= (row.speaks ? 2_500 : OPENING_MS + 1_000), row.name);
    assert.equal(t.controller.openRefusal, row.speaks ? null : "model busy", row.name);
    assert.equal(t.budget.active, 0, row.name);
    assert.equal(clock.pendingGlobalTimers(), 0, row.name);
  }
});

test("the partner opening to the bot while it waits for a conversation slot ends the wait in their talk", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const budget = new ConversationBudget(1);
  budget.tryTake();
  const t = setup({ budget, pollMs: POLL_MS });
  clock.after(20, () => t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat"));
  assert.equal(await clock.settle(t.controller.openSocial("Theo", THEO_NEAR.position, t.facts(t.snapshotWith([THEO_NEAR])), signal, 5_000), 5_000, POLL_MS), true);
  assert.equal(t.chat.requests.length, 0);
  assert.equal(budget.active, 1);
});

test("an ask queued again after another talk keeps the first limit", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = queuedBot(clock);
  clock.after(200, () => t.controller.heard("Cleo", "Ayla, hi", ["Ayla"], "chat"));
  clock.after(30_000, () => t.controller.end("goodbye"));
  const started = clock.now();
  assert.equal(await clock.settle(t.ask(), 90_000, 500), false);
  assert.ok(clock.now() - started <= OPENING_MS + 1_000);
  assert.equal(t.controller.openRefusal, "model busy");
});

test("a talk that begins while the ask is queued is waited out, then the ask is queued again", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = queuedBot(clock);
  clock.after(200, () => t.controller.heard("Cleo", "Ayla, hi", ["Ayla"], "chat"));
  clock.after(3_000, () => t.controller.end("goodbye"));
  clock.after(6_000, () => t.end(0));
  assert.equal(await clock.settle(t.ask(), OPENING_MS, 100), true);
  assert.deepEqual(t.controller.current?.members, ["Ayla", "Theo"]);
  assert.equal(t.asks.length, 2, "the ended talk's summary, in line before it, then the ask");
  assert.equal(t.budget.active, 1);
});

// The first call answers although it was called off (an answer already on its way): its reason is not the next turn's.
test("an opening the model declines after a called-off one gives no reason of the earlier turn", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  let calls = 0;
  const { mind: scripted } = scriptedMind();
  const mind = Object.assign(Object.create(scripted) as typeof scripted, {
    sumUpConversation: async () => ({ gist: "Talked.", partners: [] }),
    openConversation: async (input: SlotNotices) => {
      if (++calls > 1) return { ...OPEN, open: false } as OpeningDecision;
      t.controller.heard("Cleo", "Ayla, hi", ["Ayla"], "chat");
      input.granted?.();
      return OPEN as OpeningDecision;
    },
  });
  const t = setup({ mind, pollMs: POLL_MS });
  clock.after(3_000, () => t.controller.end("goodbye"));
  assert.equal(await clock.settle(t.controller.openSocial("Theo", THEO_NEAR.position, t.facts(t.theoAt(3)), signal, 30_000), 40_000, 100), false);
  assert.equal(calls, 2);
  assert.equal(t.controller.openRefusal, null);
});

test("a full conversation cap fails at the deadline on the monotonic clock, whatever the wall clock does, and names the reason", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const budget = new ConversationBudget(1);
  budget.tryTake();
  const t = setup({ budget, pollMs: POLL_MS });
  // WSL steps its wall clock back in the middle of the wait: a deadline read from `Date.now` would move 2 s out and the 80 ms budget run out.
  clock.after(40, () => clock.stepWallClock(-2_000));
  const started = clock.now();
  assert.equal(await clock.settle(t.controller.openSocial("Theo", THEO_NEAR.position, t.facts(t.snapshotWith([THEO_NEAR])), signal, 80), 80, POLL_MS), false);
  assert.ok(clock.now() - started >= 80, "it waited the whole time");
  assert.equal(t.controller.openRefusal, "conversation limit");
  assert.equal(t.chat.requests.length, 0);
  assert.equal(t.budget.active, 1, "the slot of the other talk is untouched");
  assert.ok(t.logs.some((line) => /opening to Theo refused: conversation limit/u.test(line)));
});

test("no wait: a refusal is immediate and keeps its reason", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = setup({ modelFree: () => false });
  // Zero ms of clock: a sleep of any length would leave the promise pending.
  assert.equal(await clock.settle(t.controller.openSocial("Theo", null, t.facts(t.snapshotWith([])), signal), 0), false);
  assert.equal(t.controller.openRefusal, "model busy");
});

test("a bot in a chance talk with others opens once that talk ends; if it never ends, the reason names who", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = setup({ pollMs: POLL_MS });
  t.controller.heard("Cleo", "Ayla, hi", ["Ayla"], "chat");
  t.chat.reply({ gist: "Chatted." }, OPEN);
  clock.after(30, () => t.controller.end("goodbye"));
  assert.equal(await clock.settle(t.controller.openSocial("Theo", THEO_NEAR.position, t.facts(t.snapshotWith([THEO_NEAR])), signal, 2_000), 2_000, POLL_MS), true);
  assert.deepEqual(t.controller.current?.members, ["Ayla", "Theo"]);
  const stuck = setup({ pollMs: POLL_MS });
  stuck.controller.heard("Cleo", "Ayla, hi", ["Ayla"], "chat");
  assert.equal(await clock.settle(stuck.controller.openSocial("Theo", THEO_NEAR.position, stuck.facts(stuck.snapshotWith([THEO_NEAR])), signal, 40), 40, POLL_MS), false);
  assert.equal(stuck.controller.openRefusal, "in a talk with Cleo");
});

test("an abort during the wait for a conversation slot stops it, and one already aborted opens nothing", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const abort = new AbortController();
  const budget = new ConversationBudget(1);
  budget.tryTake();
  const t = setup({ budget, pollMs: POLL_MS });
  clock.after(20, () => abort.abort());
  const started = clock.now();
  assert.equal(await clock.settle(t.controller.openSocial("Theo", null, t.facts(t.snapshotWith([])), abort.signal, 5_000), 1_000, POLL_MS), false);
  // It ends in the poll that follows the abort, not at its own 5 s deadline.
  assert.ok(clock.now() - started <= 20 + POLL_MS, "ended at the abort");
  assert.equal(clock.pendingGlobalTimers(), 0, "the abort cleared the wait's timer");
  assert.equal(budget.active, 1, "the other talk's slot is untouched");
  const early = setup({ pollMs: POLL_MS });
  assert.equal(await clock.settle(early.controller.openSocial("Theo", null, early.facts(early.snapshotWith([])), abort.signal, 5_000), 0), false, "already aborted");
  assert.equal(early.budget.active, 0);
  assert.equal(early.chat.requests.length, 0);
});

test("the conversation slot comes back on every way a social talk ends, so another opening finds it", async () => {
  const ways: { name: string; end: (t: ReturnType<typeof setup>) => Promise<void> }[] = [
    { name: "goodbye", end: async (t) => t.controller.said(true) },
    { name: "silence", end: async (t) => { t.clock.now += 10 * 60_000; await t.controller.tick(t.theoAt(3), signal); } },
    { name: "out of range", end: async (t) => { await t.controller.tick(t.snapshotWith([]), signal); t.clock.now += 21_000; await t.controller.tick(t.snapshotWith([]), signal); } },
    { name: "taken over", end: async (t) => t.controller.end("taken_over") },
  ];
  for (const way of ways) {
    const budget = new ConversationBudget(1);
    const t = setup({ budget });
    t.chat.reply(OPEN, { gist: "Chatted." }, { gist: "Chatted." });
    assert.equal(await t.controller.openSocial("Theo", THEO_NEAR.position, t.facts(t.theoAt(3)), signal), true, way.name);
    assert.equal(budget.active, 1);
    await way.end(t);
    await t.controller.finished();
    assert.equal(t.controller.current, null, way.name);
    assert.equal(budget.active, 0, `${way.name} gives the slot back`);
    assert.equal(budget.tryTake(), true, `${way.name}: another opening finds a slot`);
  }
  const thrown = setup();
  thrown.chat.reply("not json", "still not", "nor this");
  assert.equal(await thrown.controller.openSocial("Theo", THEO_NEAR.position, thrown.facts(thrown.theoAt(3)), signal), false);
  assert.equal(thrown.budget.active, 0, "an opening call that throws");
  const declined = setup();
  declined.chat.reply({ open: false });
  assert.equal(await declined.controller.openSocial("Theo", THEO_NEAR.position, declined.facts(declined.theoAt(3)), signal), false);
  assert.equal(declined.budget.active, 0, "an opening the model declines");
});

test("two bots at cap 2: after both talks end, a third opening gets a slot", async () => {
  const budget = new ConversationBudget(2);
  const bots = ["Ayla", "Bruno"].map(() => setup({ budget }));
  for (const bot of bots) {
    bot.chat.reply(OPEN, { gist: "Chatted." });
    assert.equal(await bot.controller.openSocial("Theo", THEO_NEAR.position, bot.facts(bot.theoAt(3)), signal), true);
  }
  assert.equal(budget.active, 2);
  const third = setup({ budget, pollMs: 5 });
  third.chat.reply(OPEN);
  assert.equal(await third.controller.openSocial("Theo", THEO_NEAR.position, third.facts(third.theoAt(3)), signal), false, "full");
  for (const bot of bots) bot.controller.said(true);
  await Promise.all(bots.map((bot) => bot.controller.finished()));
  assert.equal(budget.active, 0);
  assert.equal(await third.controller.openSocial("Theo", THEO_NEAR.position, third.facts(third.theoAt(3)), signal, 500), true);
});

test("an opening that asks someone it speaks to for something tells the relations, those not spoken to excepted", async () => {
  const asked: { names: readonly string[]; what: string }[] = [];
  const relations = { blocksFor: () => [], openingLines: () => [], asked: (names: readonly string[], what: string) => asked.push({ names, what }), talked: () => {}, ended: () => {} };
  const t = setup({ relations });
  t.chat.reply({ ...OPEN, say: "Theo, could you give me some iron?", asks_of: ["Theo", "Bruno"], asks_what: "some iron" });
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(5)), signal), true);
  await flush();
  assert.deepEqual(asked, [{ names: ["Theo"], what: "some iron" }]);
  const plain = setup({ relations });
  plain.chat.reply({ ...OPEN, say: "Theo, how is the mine?" });
  assert.equal(await plain.controller.maybeOpen(plain.facts(plain.theoAt(5)), signal), true);
  await flush();
  assert.equal(asked.length, 1, "an opening that asks nothing opens no request");
});

test("an opening's ask opens its request once the line is said, and none when the say fails", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const asked: string[] = [];
  const relations = { blocksFor: () => [], openingLines: () => [], asked: (names: readonly string[]) => asked.push(...names), talked: () => {}, ended: () => {} };
  let sent = () => {};
  const t = setup({ relations, sent: new Promise<void>((resolve) => { sent = resolve; }) });
  t.chat.reply({ ...OPEN, say: "Theo, could you give me some iron?", asks_of: ["Theo"], asks_what: "some iron" });
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(5)), signal), true);
  await clock.advance(POLL_MS);
  assert.deepEqual(asked, [], "still being typed");
  sent();
  await flush();
  assert.deepEqual(asked, ["Theo"]);
  const refused = Promise.reject(new Error("socket closed"));
  refused.catch(() => undefined);
  const failed = setup({ relations, sent: refused });
  failed.chat.reply({ ...OPEN, say: "Theo, could you give me some iron?", asks_of: ["Theo"], asks_what: "some iron" });
  await failed.controller.maybeOpen(failed.facts(failed.theoAt(5)), signal);
  await flush();
  assert.deepEqual(asked, ["Theo"], "a line that was not said asks nothing");
});

const gistedLines = async (t: ReturnType<typeof setup>): Promise<string> => {
  t.controller.end("silence");
  await t.controller.finished();
  return t.chat.requests.at(-1)?.[1]?.content ?? "";
};

test("a conversation longer than gistLines gets its last gistLines lines, past the 12-line chat window, none from a stranger", async () => {
  const t = setup();
  t.chat.reply({ gist: "Talked." });
  t.controller.heard("Theo", "Ayla, line 0", ["Ayla"], "chat");
  t.controller.heard("Stranger", "buy cheap iron", [], "chat");
  for (let i = 1; i < 80; i++) { t.clock.now += 1_000; t.controller.heard("Theo", `line ${i}`, [], "chat"); }
  const text = await gistedLines(t);
  assert.equal(text.match(/Theo: "/gu)?.length, 60);
  assert.match(text, /"line 79"/u);
  assert.doesNotMatch(text, /"line 19"/u);
  assert.match(text, /"line 20"/u);
  assert.doesNotMatch(text, /cheap iron/u);
  const short = setup();
  short.chat.reply({ gist: "Talked." });
  short.controller.heard("Theo", "Ayla, line 0", ["Ayla"], "chat");
  for (let i = 1; i < 26; i++) short.controller.heard("Theo", `line ${i}`, [], "chat");
  assert.equal((await gistedLines(short)).match(/Theo: "/gu)?.length, 26, "all 26 lines of a talk shorter than gistLines");
});

test("her lines join the gist in the order said: her opening, and each reply once, none from before the conversation", async () => {
  const history: ChatLine[] = [{ speaker: "Ayla", text: "old news", at: 999_000 }];
  const t = setup({ history, random: 0.1 });
  t.chat.reply(OPEN, { gist: "Talked." });
  await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal);
  t.controller.heard("Theo", "Ayla, fine", ["Ayla"], "chat");
  for (const text of ["reply one", "reply two"]) {
    history.push({ speaker: "Ayla", text, at: t.clock.now });
    t.controller.said(false);
    t.controller.said(false);
    t.clock.now += 1_000;
  }
  const text = await gistedLines(t);
  const order = ["Theo! How's the mine?", "Ayla, fine", "reply one", "reply two"].map((line) => text.indexOf(line));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((at) => at > 0));
  assert.equal(text.match(/reply one/gu)?.length, 1, "kept once though said() ran twice");
  assert.doesNotMatch(text, /old news/u);
});

test("the next conversation's gist holds only its own lines, and a lagging gist keeps the old ones", async () => {
  // No scripted reply: each summary call fails and the talk takes its stock line.
  const t = setup();
  const release = t.chat.hold();
  t.controller.heard("Theo", "Ayla, first talk", ["Ayla"], "chat");
  t.controller.end("silence");
  t.clock.now += 11 * 60_000;
  t.controller.heard("Theo", "Ayla, second talk", ["Ayla"], "chat");
  release();
  await t.controller.finished();
  assert.equal(t.memories[0]?.talk.gist, `Theo's last line was: Ayla, first talk`);
  t.controller.end("silence");
  await t.controller.finished();
  assert.equal(t.memories[1]?.talk.gist, `Theo's last line was: Ayla, second talk`);
});

test("a talk she opened that nobody answered is remembered with who it was with when it has no topic", async () => {
  let free = true;
  const t = setup({ modelFree: () => free });
  t.chat.reply({ ...OPEN, topic: "" });
  await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal);
  free = false;
  t.controller.end("silence");
  await t.controller.finished();
  assert.equal(t.memories[0]?.talk.gist, "with Theo");
});

// The two clocks (monotonic-clock.ts header): `now` times the windows, `wallNow` is what is written down or shown.
const WALL_AT_START = 1_700_000_000_000;

test("a talk's age and end are wall times: a recalled talk 30 min old reads 30 min, the end is written as an ISO time of today, not of 1970", async () => {
  const t = setup({ modelFree: () => false });
  t.clock.wallOffset = WALL_AT_START;
  t.controller.recalled([{ members: ["Theo"], topic: "iron", gist: "logs", endedAt: new Date(t.clock.now + t.clock.wallOffset - 30 * 60_000).toISOString() }]);
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  assert.equal(t.controller.facts()?.lastGists[0]?.minutesAgo, 30, "its age is read from the stored wall end, whatever the monotonic reading is");
  t.clock.now += 5_000;
  t.clock.wallOffset -= 2_000;
  t.controller.end("silence");
  await t.controller.finished();
  const wallNow = t.clock.now + t.clock.wallOffset;
  assert.equal(t.memories[0]?.talk.endedAt, new Date(wallNow).toISOString());
  assert.equal(t.controller.lastTalk("Theo")?.endedAt, wallNow, "socialise compares it with the objective's wall start");
});

test("the pair cooldown and the minutes cap run on the monotonic clock: a wall clock stepped back 2 s shifts neither", async () => {
  const t = setup({ random: 0.1 });
  t.clock.wallOffset = WALL_AT_START;
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  t.clock.now += 6 * 60_000;
  t.clock.wallOffset -= 2_000;
  assert.equal(t.controller.facts()?.minutes, 6, "the minutes are the monotonic time since the start");
  assert.equal(t.controller.facts()?.sayGoodbye, true, "the 6-minute cap is reached on that same reading");
  t.controller.end("silence");
  await t.controller.finished();
  const cooldown = testPersona().settings.conversation.pairCooldownMinutes * 60_000;
  t.chat.reply(OPEN);
  t.clock.now += cooldown - 30_001;
  t.clock.wallOffset += 5_000;
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false, "inside the cooldown, whatever the wall clock did");
  t.clock.now += 30_000;
  t.clock.wallOffset -= 2_000;
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false, "1 ms before the cooldown ends (30 s after the last check)");
  t.clock.now += 30_000;
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), true, "open once it is over");
});

test("an own line from before the talk stays out of it: the history's wall time is compared with the talk's wall start", async () => {
  const history: ChatLine[] = [];
  const t = setup({ history });
  t.clock.wallOffset = WALL_AT_START;
  const startedWall = t.clock.now + t.clock.wallOffset;
  history.push({ speaker: "Ayla", text: "before the talk", at: startedWall - 5_000 });
  t.chat.reply({ gist: "Talked." });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  t.controller.said(false);
  t.clock.now += 5_000;
  t.clock.wallOffset -= 2_000;
  history.push({ speaker: "Ayla", text: "after hello", at: t.clock.now + t.clock.wallOffset });
  t.controller.said(false);
  const text = await gistedLines(t);
  assert.match(text, /after hello/u);
  assert.doesNotMatch(text, /before the talk/u);
});

// Collaboration move-in, Task 9e: the bot's own turn in a talk with a partner who is near (ownTurn).
const AT_DIRK = { x: 40, y: 64, z: 0 };
const DIRK_OPENING: OpeningDecision = { ...OPEN, to: ["Dirk"], say: "Dirk! How's the mine?" };

/** The bot opens a talk with Dirk (a plain line), so the controller holds a record with him as a member. */
async function talkWithDirk(t: ReturnType<typeof setup>): Promise<void> {
  assert.equal(await t.controller.openSocial("Dirk", null, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), signal), true);
}

test("the bot's own turn beside a called partner: one opening asked with the lines said so far, and the proposal whispered to him", async () => {
  const { village, speaking } = villageOffering("whisper");
  const seen: OpeningInput[] = [];
  const t = setup({ village, seen, decisions: [DIRK_OPENING, PROPOSE] });
  await talkWithDirk(t);
  const budget = t.budget.active;
  await t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), true, signal);
  assert.equal(seen.length, 2, "the opening and one own turn");
  assert.equal(seen[0]?.called, undefined, "the opening is not a call");
  assert.equal(seen[1]?.called, true, "the own turn after a call says so");
  assert.deepEqual(seen[1]?.said, [{ speaker: "Ayla", text: DIRK_OPENING.say }], "the lines said so far are given");
  assert.deepEqual(speaking, ["Dirk:propose"]);
  assert.deepEqual(t.spoken.at(-1), { text: PROPOSE.say, to: ["Dirk"], whisperTo: "Dirk", shout: false });
  assert.equal(t.budget.active, budget, "an own turn takes no budget slot");
});

for (const path of ["opening", "own turn"] as const) {
  // A player's invitation is followed by code's own place line, which must not reach them before the line it follows.
  test(`the village is told when the proposal of an ${path} is out, not before`, async () => {
    let release!: () => void;
    const sent = new Promise<void>((resolve) => { release = resolve; });
    const followed: number[] = [];
    const { village } = villageOffering("whisper");
    const t = setup({
      sent, decisions: path === "opening" ? [PROPOSE] : [DIRK_OPENING, PROPOSE],
      village: { ...village, speaking: (decision) => ({ say: decision.say, whisper: true, said: (line: Promise<void>) => { void line.then(() => followed.push(t.spoken.length)); } }) },
    });
    if (path === "opening") await t.controller.openSocial("Dirk", null, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), signal);
    else {
      await talkWithDirk(t);
      await t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, signal);
    }
    await flush();
    assert.deepEqual(followed, [], "the line is not sent yet");
    release();
    await flush();
    assert.deepEqual(followed, [path === "opening" ? 1 : 2]);
    assert.equal(t.spoken.at(-1)?.text, PROPOSE.say);
  });
}

test("a turn whose answer does not name its partner says nothing, logs why, and the talk goes on", async () => {
  const { village } = villageOffering("whisper");
  const t = setup({ village, decisions: [DIRK_OPENING, { ...PROPOSE, say: "Hello there" }] });
  await talkWithDirk(t);
  await t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, signal);
  assert.equal(t.spoken.length, 1, "only the opening");
  assert.ok(t.logs.includes("conversation: own turn: nothing said (the line does not name them)"));
  assert.equal(t.controller.isMember("Dirk"), true);
});

test("a turn whose model call fails says nothing and logs why", async () => {
  const { village } = villageOffering("whisper");
  const t = setup({ village });
  t.chat.reply(DIRK_OPENING);
  await talkWithDirk(t);
  t.chat.unavailable();
  await t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, signal);
  assert.equal(t.spoken.length, 1, "only the opening");
  assert.ok(t.logs.includes("conversation: own turn: nothing said (the call failed)"));
});

test("a turn during which the bot is said to in the talk says nothing: the answer came too late", async () => {
  const { village, speaking } = villageOffering("whisper");
  const t = setup({ village, decisions: [DIRK_OPENING, PROPOSE] });
  await talkWithDirk(t);
  const turn = t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, signal);
  t.controller.said(false);
  await turn;
  assert.deepEqual(speaking, [], "the board is not asked");
  assert.equal(t.spoken.length, 1, "only the opening");
  assert.ok(t.logs.includes("conversation: own turn: nothing said (the talk was said in during the call)"));
});

test("a turn whose talk ends during the call says nothing", async () => {
  const { village } = villageOffering("whisper");
  const t = setup({ village, decisions: [DIRK_OPENING, PROPOSE] });
  t.chat.reply({ gist: "Dirk and the mine." });
  await talkWithDirk(t);
  const turn = t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, signal);
  t.controller.end("silence");
  await turn;
  await t.controller.finished();
  assert.equal(t.spoken.length, 1, "only the opening");
  assert.ok(t.logs.includes("conversation: own turn: nothing said (the talk ended)"));
});

test("a turn whose proposal the board does not whisper says nothing: no whisper, the talk goes on", async () => {
  const { village, speaking } = villageOffering("plain");
  const t = setup({ village, decisions: [DIRK_OPENING, PROPOSE] });
  await talkWithDirk(t);
  await t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, signal);
  assert.deepEqual(speaking, ["Dirk:propose"], "the board is asked");
  assert.equal(t.spoken.length, 1, "only the opening");
  assert.ok(t.logs.includes("conversation: own turn: nothing said (the proposal was not whispered)"));
  assert.equal(t.controller.isMember("Dirk"), true);
});

test("a turn with a trade intent asks the model for nothing", async () => {
  const { village } = villageOffering("whisper");
  const seen: OpeningInput[] = [];
  const t = setup({ village, seen, decisions: [DIRK_OPENING, PROPOSE] });
  await talkWithDirk(t);
  const intent = { kind: "trade" as const, want: ["iron_ingot"], offer: [{ item: "oak_log", count: 32 }] };
  await t.controller.ownTurn("Dirk", AT_DIRK, { ...t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), intent }, false, signal);
  assert.equal(seen.length, 1, "only the opening");
  assert.equal(t.spoken.length, 1);
});

/** The fake clock's step while a test waits for an own turn's 45 s wait (`clock.advance`). */
const WAIT_SLICE_MS = 50;

test("a turn whose model frees at 44.9 s of its 45 s wait is said: the wait is counted on the clock", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { village } = villageOffering("whisper");
  let free = true;
  const t = setup({ village, modelFree: () => free, decisions: [DIRK_OPENING, PROPOSE] });
  await talkWithDirk(t);
  free = false;
  const turn = t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, signal);
  await clock.advance(44_900, WAIT_SLICE_MS);
  free = true;
  await clock.settle(turn, 5_000);
  assert.equal(t.spoken.length, 2, "the opening and the turn's whispered proposal");
  assert.equal(t.logs.some((line) => line.includes("own turn: nothing said")), false, "no reason is logged");
});

test("a turn whose model stays busy through its 45 s wait is logged at 45 s, with no call", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { village } = villageOffering("whisper");
  let free = true;
  const seen: OpeningInput[] = [];
  const t = setup({ village, modelFree: () => free, seen, decisions: [DIRK_OPENING, PROPOSE] });
  await talkWithDirk(t);
  free = false;
  const turn = t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, signal);
  await clock.advance(44_900, WAIT_SLICE_MS);
  assert.equal(t.logs.some((line) => line.includes("own turn: nothing said")), false, "still waiting at 44.9 s");
  await clock.settle(turn, 5_000);
  assert.ok(t.logs.includes("conversation: own turn: nothing said (model busy)"));
  assert.equal(t.spoken.length, 1, "only the opening");
  assert.equal(seen.length, 1, "no call: only the opening asked the model");
});

test("a turn aborted while the model is busy says nothing and logs why", async () => {
  const { village } = villageOffering("whisper");
  let free = true;
  const t = setup({ village, modelFree: () => free, decisions: [DIRK_OPENING, PROPOSE] });
  await talkWithDirk(t);
  free = false;
  const stop = new AbortController();
  stop.abort();
  await t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, stop.signal);
  assert.equal(t.spoken.length, 1, "only the opening");
  assert.ok(t.logs.includes("conversation: own turn: nothing said (aborted)"));
});

test("a turn taken 58 s after the last line and answered 5 s later: its own clock restart keeps the talk from a silence", async () => {
  const { village } = villageOffering("whisper");
  const t = setup({ village });
  t.chat.reply(DIRK_OPENING, DIRK_OPENING);
  await talkWithDirk(t);
  const snapshot = t.snapshotWith([{ username: "Dirk", position: AT_DIRK }]);
  const release = t.chat.hold();
  t.clock.now += 58_000;
  const turn = t.controller.ownTurn("Dirk", AT_DIRK, t.facts(snapshot), false, signal);
  await until(() => t.chat.requests.length === 2);
  t.clock.now += 5_000;
  await t.controller.tick(snapshot, signal);
  assert.notEqual(t.controller.current, null, "63 s after the opening line but 5 s after the turn began: not a silence");
  release();
  await turn;
  assert.equal(t.spoken.length, 2, "the answer is said");
});

test("a turn aborted while its call is pending says nothing: the answer that comes later is dropped", async () => {
  const { village } = villageOffering("whisper");
  const t = setup({ village });
  t.chat.reply(DIRK_OPENING, DIRK_OPENING);
  await talkWithDirk(t);
  const release = t.chat.hold();
  const stop = new AbortController();
  const turn = t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, stop.signal);
  await until(() => t.chat.requests.length === 2);
  stop.abort();
  release();
  await turn;
  assert.equal(t.spoken.length, 1, "only the opening");
  assert.ok(t.logs.includes("conversation: own turn: nothing said (aborted)"));
});

test("a turn whose move stops being proposable while its call is pending says nothing: the board is not asked", async () => {
  const offer = { proposable: true };
  const { village, speaking } = villageOffering("whisper", offer);
  const t = setup({ village });
  t.chat.reply(DIRK_OPENING, PROPOSE);
  await talkWithDirk(t);
  const release = t.chat.hold();
  const turn = t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, signal);
  await until(() => t.chat.requests.length === 2);
  offer.proposable = false;
  release();
  await turn;
  assert.deepEqual(speaking, [], "the board is not asked");
  assert.equal(t.spoken.length, 1, "only the opening");
  assert.ok(t.logs.includes("conversation: own turn: nothing said (no move can be proposed)"));
});

test("a turn's plain line that asks its partner for something is said to him alone, and the ask goes to the relations", async () => {
  RELATIONS_ASKED.length = 0;
  const { village } = villageOffering("whisper");
  const ask: OpeningDecision = { ...OPEN, to: ["Dirk"], say: "Dirk, could you spare a torch?", asksOf: ["Dirk"], asksWhat: "a torch" };
  const t = setup({ village, relations: relationsAsking, decisions: [DIRK_OPENING, ask] });
  await talkWithDirk(t);
  await t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, signal);
  assert.deepEqual(t.spoken.at(-1), { text: ask.say, to: ["Dirk"], whisperTo: null, shout: false });
  await flush();
  assert.deepEqual(RELATIONS_ASKED, ["Dirk"]);
});

test("a turn in a talk held by whisper: its plain line is whispered to him", async () => {
  const { village } = villageOffering("whisper");
  const t = setup({ village, decisions: [DIRK_OPENING] });
  t.controller.heard("Dirk", "Ayla, psst", ["Ayla"], "whisper");
  assert.equal(t.controller.isMember("Dirk"), true);
  await t.controller.ownTurn("Dirk", AT_DIRK, t.facts(t.snapshotWith([{ username: "Dirk", position: AT_DIRK }])), false, signal);
  assert.deepEqual(t.spoken.at(-1), { text: DIRK_OPENING.say, to: ["Dirk"], whisperTo: "Dirk", shout: false });
});

// Wild trade (plan 2026-12-24-wild-trade, Task 3): on a server with no chat distance words carry to our bots.
type Players = BotSnapshot["players"];
const blocksOff = (username: string, blocks: number) => ({ username, position: { x: blocks, y: 64, z: 0 } });

test("tick: a bot member at 100 or out of sight is kept; a player is dropped after 20 s, and so is a bot with localized chat", async () => {
  const looks: readonly Players[] = [[blocksOff("Theo", 100)], [{ username: "Theo", position: null }], []];
  for (const players of looks) {
    for (const [options, kept] of [[{ bots: ["Theo"] }, true], [{}, false], [{ bots: ["Theo"], localized: true }, false]] as const) {
      const t = setup({ modelFree: () => false, ...options });
      t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
      await t.controller.tick(t.snapshotWith(players), signal);
      t.clock.now += 20_000;
      await t.controller.tick(t.snapshotWith(players), signal);
      assert.equal(t.controller.current !== null, kept, `${JSON.stringify(options)} ${JSON.stringify(players)}`);
    }
  }
});

test("tick: a bot only named in a talk, which never spoke, is dropped for distance as before; one her own opening spoke to is kept", async () => {
  const away = [blocksOff("Tester", 100), blocksOff("Cleo", 200)];
  const named = setup({ bots: ["Cleo"], modelFree: () => false });
  named.controller.heard("Tester", "Ayla, where is Cleo?", ["Ayla", "Cleo"], "chat");
  const addressed = setup({ bots: ["Cleo"] });
  addressed.chat.reply({ ...OPEN, to: ["Cleo"], say: "Cleo! Over there?" });
  assert.equal(await addressed.controller.openSocial("Cleo", { x: 200, y: 64, z: 0 }, addressed.facts(addressed.snapshotWith(away)), signal), true);
  for (const t of [named, addressed]) {
    await t.controller.tick(t.snapshotWith(away), signal);
    t.clock.now += 20_000;
    await t.controller.tick(t.snapshotWith(away), signal);
  }
  assert.equal(named.controller.current, null, "the player left, and Cleo was never in the talk");
  assert.deepEqual(addressed.controller.current?.members, ["Ayla", "Cleo"]);
});

test("maybeOpen: with no one within 16 blocks, the nearest bot in view is the only candidate: never a player or an unseen bot", async () => {
  const t = setup({ bots: ["Theo", "Cleo", "Vex"] });
  t.chat.reply({ ...OPEN, to: ["Cleo"], say: "Cleo! Over there?" });
  const players = [blocksOff("Bruno", 40), blocksOff("Theo", 90), blocksOff("Cleo", 60), { username: "Vex", position: null }];
  assert.equal(await t.controller.maybeOpen(t.facts(t.snapshotWith(players)), signal), true);
  const asked = t.chat.requests[0]?.[1]?.content ?? "";
  assert.match(asked, /Near you:\n- Cleo, 60 blocks away; never talked\n/u);
  assert.doesNotMatch(asked, /Bruno|Theo|Vex|calling/u);
  assert.deepEqual(t.spoken, [{ text: "Cleo! Over there?", to: ["Cleo"], whisperTo: null, shout: false, place: { x: 0, y: 64, z: 0 } }]);
  assert.deepEqual(t.controller.current?.members, ["Ayla", "Cleo"]);
  assert.equal(t.controller.current?.waitUntil, null, "no call: nothing to wait for");
});

test("maybeOpen: someone within 16 blocks comes before any bot farther off", async () => {
  const t = setup({ bots: ["Theo"] });
  t.chat.reply({ ...OPEN, to: ["Bruno"], say: "Bruno, hello!" });
  assert.equal(await t.controller.maybeOpen(t.facts(t.snapshotWith([blocksOff("Theo", 90), blocksOff("Bruno", 16)])), signal), true);
  assert.doesNotMatch(t.chat.requests[0]?.[1]?.content ?? "", /Theo/u);
});

test("maybeOpen: with localized chat a bot beyond 16 is no candidate", async () => {
  const t = setup({ bots: ["Theo"], localized: true });
  t.chat.reply(OPEN);
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(17)), signal), false);
  assert.equal(t.chat.requests.length, 0);
});

test("maybeOpen: a resting pair is passed over for the next nearest bot in view, near or far", async () => {
  for (const restingAt of [10, 60]) {
    const t = setup({ bots: ["Theo", "Cleo"] });
    t.chat.reply(OPEN, { gist: "Chatted." }, { ...OPEN, to: ["Cleo"], say: "Cleo! Over there?" });
    await t.controller.maybeOpen(t.facts(t.theoAt(restingAt)), signal);
    t.controller.end("goodbye");
    await t.controller.finished();
    t.clock.now += 30_000;
    assert.equal(await t.controller.maybeOpen(t.facts(t.snapshotWith([blocksOff("Theo", restingAt), blocksOff("Cleo", 90)])), signal), true, `Theo at ${restingAt}`);
    assert.deepEqual(t.controller.current?.members, ["Ayla", "Cleo"]);
  }
});

test("open: false about a bot beyond 16 blocks rests the pair 10 minutes, though no talk happened", async () => {
  const t = setup({ bots: ["Theo"] });
  t.chat.reply({ open: false }, OPEN);
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(17)), signal), false);
  t.clock.now += 10 * 60_000 - 1;
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(17)), signal), false);
  assert.equal(t.chat.requests.length, 1, "no second call while it rests");
  t.clock.now += 30_000;
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(17)), signal), true);
});

test("no rest after a failed call or an empty line", async () => {
  const cases = [
    ["a failed call at 90", 90, ["not json", "still not", "nor this"]],
    ["an empty line at 90", 90, [{ ...OPEN, say: "" }]],
  ] as const;
  for (const [name, blocks, replies] of cases) {
    const t = setup({ bots: ["Theo"] });
    t.chat.reply(...replies, OPEN);
    assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(blocks)), signal), false, name);
    t.clock.now += 30_000;
    assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(blocks)), signal), true, name);
  }
});

const FIVE_MINUTES = 5 * 60_000;

test("draw no, then draw yes 30 s later: no opening call, though a deliberate opening is said during the rest", async () => {
  const t = setup({ random: 0.99 });
  t.chat.reply(OPEN);
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false);
  t.clock.now += 30_000;
  t.draw.value = 0;
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false);
  assert.equal(t.chat.requests.length, 0);
  assert.equal(t.logs.filter((line) => line.startsWith("conversation: chance")).length, 1, "the resting pair is not even drawn for");
  assert.equal(await t.controller.openSocial("Theo", THEO_NEAR.position, t.facts(t.theoAt(3)), signal), true);
});

test("a pair rests 5 minutes after a draw no, near or far: drawn again at 5 minutes, not 1 ms before", async () => {
  for (const blocks of [10, 60]) {
    for (const [after, opens] of [[FIVE_MINUTES - 1, false], [FIVE_MINUTES, true]] as const) {
      const t = setup({ random: 0.99, bots: ["Theo"] });
      t.chat.reply(OPEN);
      assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(blocks)), signal), false);
      t.clock.now += after;
      t.draw.value = 0;
      assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(blocks)), signal), opens, `${after} ms at ${blocks}`);
      assert.equal(t.chat.requests.length, opens ? 1 : 0);
    }
  }
});

test("a partner who came into view after the no is offered; the one asked about is not", async () => {
  const t = setup({ random: 0.99 });
  t.chat.reply({ ...OPEN, to: ["Bruno"], say: "Bruno, hello!" });
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false);
  t.clock.now += 30_000;
  t.draw.value = 0;
  assert.equal(await t.controller.maybeOpen(t.facts(t.snapshotWith([blocksOff("Theo", 10), blocksOff("Bruno", 12)])), signal), true);
  const asked = t.chat.requests[0]?.[1]?.content ?? "";
  assert.match(asked, /Near you:\n- Bruno, /u);
  assert.doesNotMatch(asked, /Theo/u);
});

test("a model's open: false rests everyone it was asked about 5 minutes, at 3 blocks too; with the setting at 0 only a far pair rests, its 10 minutes", async () => {
  const near = [blocksOff("Theo", 3), blocksOff("Bruno", 5)];
  const rows = [
    { players: near, options: {}, after: FIVE_MINUTES - 1, opens: false },
    { players: near, options: {}, after: FIVE_MINUTES, opens: true },
    { players: near, options: { declineCooldownMinutes: 0 }, after: 30_000, opens: true },
    { players: [blocksOff("Theo", 16)], options: { bots: ["Theo"], declineCooldownMinutes: 0 }, after: 30_000, opens: true },
    { players: [blocksOff("Theo", 17)], options: { bots: ["Theo"], declineCooldownMinutes: 0 }, after: 10 * 60_000 - 1, opens: false },
  ];
  for (const { players, options, after, opens } of rows) {
    const t = setup(options);
    t.chat.reply({ open: false }, OPEN);
    assert.equal(await t.controller.maybeOpen(t.facts(t.snapshotWith(players)), signal), false);
    t.clock.now += after;
    assert.equal(await t.controller.maybeOpen(t.facts(t.snapshotWith(players)), signal), opens, `${after} ms ${JSON.stringify(options)}`);
    assert.equal(t.chat.requests.length, opens ? 2 : 1);
  }
});

test("a chance opening to everyone speaks to those the model was told of, near or far, and no one else", async () => {
  const cases = [
    { name: "the one far bot asked about", options: { bots: ["Theo"] }, players: [blocksOff("Theo", 90)] },
    { name: "not Cleo, 30 blocks off, who was not asked about", options: {}, players: [blocksOff("Theo", 16), blocksOff("Cleo", 30)] },
  ];
  for (const { name, options, players } of cases) {
    const t = setup(options);
    t.chat.reply({ ...OPEN, to: ["everyone"], say: "Theo and Cleo, hello!" });
    assert.equal(await t.controller.maybeOpen(t.facts(t.snapshotWith(players)), signal), true, name);
    assert.deepEqual(t.spoken.map((line) => line.to), [["Theo"]], name);
    assert.deepEqual(t.controller.current?.members, ["Ayla", "Theo"], name);
  }
});

test("openSocial to a bot beyond talk range, seen or not: opened from here, no call and no wait", async () => {
  for (const [position, heading] of [[{ x: 90, y: 64, z: 0 }, "Near you:\n- Theo, 90 blocks away;"], [null, "You want to talk to:\n- Theo, out of sight;"]] as const) {
    const t = setup({ bots: ["Theo"] });
    t.chat.reply(OPEN);
    assert.equal(await t.controller.openSocial("Theo", position, t.facts(t.snapshotWith([{ username: "Theo", position }])), signal), true);
    const asked = t.chat.requests[0]?.[1]?.content ?? "";
    assert.match(asked, new RegExp(heading, "u"));
    assert.doesNotMatch(asked, /call over|out of earshot/u);
    assert.equal(t.controller.current?.waitUntil, null);
  }
});

const HELD_FROM_HERE = [
  { name: "a trade to a bot 90 blocks off", bots: ["Theo"], blocks: 90, trading: true },
  { name: "a trade to a bot within talk range: nobody walks before a deal", bots: ["Theo"], blocks: 30, trading: true },
  { name: "a talk with a bot beyond talk range", bots: ["Theo"], blocks: 90, trading: false },
] as const;
const WALKED_TO = [
  { name: "a talk with a bot within talk range", options: { bots: ["Theo"] }, trading: false },
  { name: "a trade with a player", options: {}, trading: true },
  { name: "a trade with a bot where chat has a distance", options: { bots: ["Theo"], localized: true }, trading: true },
] as const;
const TRADE = { kind: "trade" as const, want: ["iron_ingot"], offer: [] };

/** The request of the opening call to Theo `blocks` off. */
async function openingAsked(options: Parameters<typeof setup>[0], blocks: number, trading: boolean): Promise<string> {
  const t = setup(options);
  t.chat.reply(OPEN);
  const facts = { ...t.facts(t.theoAt(blocks)), ...(trading && { intent: TRADE }) };
  assert.equal(await t.controller.openSocial("Theo", { x: blocks, y: 64, z: 0 }, facts, signal), true);
  return t.chat.requests[0]?.[1]?.content ?? "";
}

test("an opening held from where she stands does not say she chose to go there", async () => {
  for (const { name, bots, blocks, trading } of HELD_FROM_HERE) {
    const asked = await openingAsked({ bots }, blocks, trading);
    assert.match(asked, /\nYou chose to talk with them\./u, name);
    assert.doesNotMatch(asked, /go and talk/u, name);
  }
});

test("an opening to someone she walked up to says she chose to go and talk", async () => {
  for (const { name, options, trading } of WALKED_TO) {
    assert.match(await openingAsked(options, 10, trading), /You chose to go and talk with them\./u, name);
  }
});

test("openSocial beyond talk range stays a call to a player, and to a bot with localized chat", async () => {
  for (const options of [{}, { bots: ["Theo"], localized: true }]) {
    const t = setup(options);
    t.chat.reply(OPEN);
    assert.equal(await t.controller.openSocial("Theo", { x: 90, y: 64, z: 0 }, t.facts(t.theoAt(90)), signal), true);
    assert.match(t.chat.requests[0]?.[1]?.content ?? "", /You want to call over:/u);
    assert.equal(t.controller.current?.waitUntil, t.clock.now + 60_000);
    assert.equal(t.spoken[0]?.shout, options.localized === true);
  }
});

// A talk's summary stands in the model queue's line (plan 2026-12-26-l7-talk-cost Task 2). The talk below is Theo's one line.
const STOCK_GIST = `Theo's last line was: Ayla, hi`;
const SUMMARY = { gist: "Planned the mine." };

/** Theo's talk, ready to end, of a controller whose calls go through `queue`: `model` answers them. */
function talkOnQueue(queue: ModelQueue, model: ChatModel, options: Parameters<typeof setup>[0] = {}) {
  const tracked = queue.track(model, "Ayla");
  const t = setup({ mind: new LlmMind({ chat: tracked, action: tracked, planner: tracked }), modelFree: () => queue.freeFor("Ayla"), ...options });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  return t;
}

/** A queue of 3 slots, bot chat capped at 1, with a reply to another bot holding that one; `free()` ends it. */
function heldChatSlot() {
  const queue = new ModelQueue({ slots: 3, chatSlots: 1, file: null });
  const replies = controlledModel("replies");
  void queue.track(replies.model, "Vex").complete([{ role: "system", content: "reply 0" }], signal, BOT_LINE);
  return { queue, replies, free: () => replies.settle(0) };
}

test("a talk's summary stands in line: after the bot reply held before it, before a deliberate opening queued earlier", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { queue, replies, free } = heldChatSlot();
  const order: string[] = [];
  const opening = openerOn(queue, "Ayla", answersAfter(clock, 0, OPEN, () => order.push("opening"))).ask(signal, false);
  void queue.track(replies.model, "Dara").complete([{ role: "system", content: "reply 1" }], signal, BOT_LINE);
  const ending = talkOnQueue(queue, answersAfter(clock, 0, SUMMARY, () => order.push("summary")));
  ending.controller.end("silence");
  free();
  await clock.advance(0);
  assert.deepEqual([replies.entered, order], [["reply 0", "reply 1"], []], "the reply in line first");
  replies.settle(1);
  assert.equal(await clock.settle(opening, OPENING_MS, 100), true);
  await clock.settle(ending.controller.finished(), 0);
  assert.deepEqual(order, ["summary", "opening"]);
  assert.equal(ending.memories[0]?.talk.gist, SUMMARY.gist);
});

// T2 (plan 2026-12-27-l7-live-findings): a summary is queued before a bot's reply and still goes behind it.
test("a bot's reply queued after a talk's summary is granted first when the chat slot frees", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { queue, replies, free } = heldChatSlot();
  const order: string[] = [];
  const ending = talkOnQueue(queue, answersAfter(clock, 0, SUMMARY, () => order.push("summary")));
  ending.controller.end("silence");
  void queue.track(replies.model, "Dara").complete([{ role: "system", content: "reply 1" }], signal, BOT_LINE);
  free();
  await clock.advance(0);
  assert.deepEqual([replies.entered, order], [["reply 0", "reply 1"], []], "the reply queued after the summary goes first");
  replies.settle(1);
  await clock.advance(0);
  assert.deepEqual(order, ["summary"], "the summary is granted once the reply has gone");
  await clock.settle(ending.controller.finished(), 1_000);
  assert.equal(ending.memories[0]?.talk.gist, SUMMARY.gist);
});

// T2 (plan 2026-12-27-l7-live-findings): live 2026-12-27, the bots' replies came every 8 s and took 9 s each: the summary
// waited behind them for the whole 120 s, and got the stock line.
test("a summary behind a bot's reply every 8 s is held for the whole 120 s: the stock line at 120,000 ms, and no call reaches the model", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const queue = new ModelQueue({ slots: 3, chatSlots: 1, file: null });
  let replyCalls = 0;
  const dara = queue.track(answersAfter(clock, 9_000, { say: "ok" }, () => { replyCalls += 1; }), "Dara");
  void dara.complete([{ role: "system", content: "reply 0" }], signal, BOT_LINE);
  let summaryCalls = 0;
  const t = talkOnQueue(queue, answersAfter(clock, 0, SUMMARY, () => { summaryCalls += 1; }));
  t.controller.end("silence");
  for (let k = 1; k <= 15; k += 1) clock.after(8_000 * k, () => void dara.complete([{ role: "system", content: `reply ${k}` }], signal, BOT_LINE));
  await clock.advance(119_999);
  assert.deepEqual([t.memories.length, summaryCalls], [0, 0], "still held at 119,999 ms");
  await clock.advance(1);
  await clock.settle(t.controller.finished(), 0);
  assert.equal(t.memories[0]?.talk.gist, STOCK_GIST, "the stock line at 120,000 ms");
  await clock.advance(200_000);
  assert.deepEqual([summaryCalls, queue.waiting(), queue.inFlight(), clock.pendingGlobalTimers()], [0, 0, 0, 0], "the summary left the line: no call reached the model, no timer is left");
  assert.ok(replyCalls > 0, "the replies did run");
});

// T2 control: one idle second in the line lets the summary through (the replies come every 10 s, each takes 9 s).
test("a summary is granted in the idle second between two bot replies", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const queue = new ModelQueue({ slots: 3, chatSlots: 1, file: null });
  const dara = queue.track(answersAfter(clock, 9_000, { say: "ok" }), "Dara");
  void dara.complete([{ role: "system", content: "reply 0" }], signal, BOT_LINE);
  const t = talkOnQueue(queue, answersAfter(clock, 0, SUMMARY));
  t.controller.end("silence");
  clock.after(10_000, () => void dara.complete([{ role: "system", content: "reply 1" }], signal, BOT_LINE));
  await clock.advance(9_000);
  await clock.settle(t.controller.finished(), 1_000);
  assert.equal(t.memories[0]?.talk.gist, SUMMARY.gist, "the summary is asked at 9,000 ms, when no reply waits");
});

test("a summary held for a slot takes the stock line at 120,000 ms, not 1 ms before, and leaves the line", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { queue } = heldChatSlot();
  let asked = 0;
  const t = talkOnQueue(queue, answersAfter(clock, 0, SUMMARY, () => { asked += 1; }));
  t.controller.end("silence");
  await clock.advance(119_999);
  assert.deepEqual([t.memories.length, queue.waiting()], [0, 1], "still in line");
  await clock.advance(1);
  await clock.settle(t.controller.finished(), 0);
  assert.equal(t.memories[0]?.talk.gist, STOCK_GIST);
  assert.deepEqual([queue.waiting(), asked, clock.pendingGlobalTimers()], [0, 0, 0]);
});

test("each way a summary ends leaves no timer and no listener; the limit covers only the wait for the slot", async () => {
  interface Stops { readonly end: AbortController; readonly shutdown: AbortController; readonly free: () => void }
  const down: ChatModel = { name: "down", complete: () => Promise.reject(new Error("model down")) };
  const rows: { name: string; gist: string; model?: ChatModel; then: (clock: FakeClock, stops: Stops) => void }[] = [
    { name: "granted before the limit, answered after it", gist: SUMMARY.gist, then: (clock, stops) => void clock.after(100_000, stops.free) },
    { name: "the call fails", gist: STOCK_GIST, model: down, then: (clock, stops) => void clock.after(1_000, stops.free) },
    { name: "the end's signal aborts while held", gist: STOCK_GIST, then: (clock, stops) => void clock.after(1_000, () => stops.end.abort()) },
    { name: "the brain shuts down while held", gist: STOCK_GIST, then: (clock, stops) => void clock.after(1_000, () => stops.shutdown.abort()) },
  ];
  for (const row of rows) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { queue, free } = heldChatSlot();
    const end = listenerCounted();
    const shutdown = listenerCounted();
    const t = talkOnQueue(queue, row.model ?? answersAfter(clock, 60_000, SUMMARY), { shutdown: shutdown.abort.signal });
    t.controller.end("silence", end.abort.signal);
    assert.equal(queue.waiting(), 1, row.name);
    row.then(clock, { end: end.abort, shutdown: shutdown.abort, free });
    await clock.settle(t.controller.finished(), 200_000, 1_000);
    assert.equal(t.memories[0]?.talk.gist, row.gist, row.name);
    assert.deepEqual([queue.waiting(), clock.pendingGlobalTimers(), end.listeners(), shutdown.listeners()], [0, 0, 0, 0], row.name);
  }
});

test("a brain that has shut down takes the stock line at once: no call reaches the model", async () => {
  const queue = new ModelQueue({ slots: 3, chatSlots: 1, file: null });
  const model = controlledModel("summary");
  const t = talkOnQueue(queue, model.model, { shutdown: AbortSignal.abort() });
  t.controller.end("silence");
  await t.controller.finished();
  assert.equal(t.memories[0]?.talk.gist, STOCK_GIST);
  assert.deepEqual([model.entered.length, queue.inFlight(), queue.waiting()], [0, 0, 0]);
});

test("a person's line takes the slot back mid-summary: the call asks again past the limit and its gist is kept", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { queue, free } = heldChatSlot();
  const others = controlledModel("others");
  const say = [{ role: "system" as const, content: "another call" }];
  for (const id of ["Dara", "Mira"]) void queue.track(others.model, id).complete(say, signal, { lane: "shared", priority: 4, keep: true });
  let asked = 0;
  const t = talkOnQueue(queue, answersAfter(clock, 1_000, SUMMARY, () => { asked += 1; }));
  t.controller.end("silence");
  clock.after(100_000, free); // granted before the limit
  clock.after(100_500, () => void queue.track(others.model, "Ayla").complete(say, signal, { lane: "chat", priority: 0, urgent: true }));
  clock.after(200_000, () => others.settle(2)); // the person's line ends past the limit
  await clock.settle(t.controller.finished(), 300_000, 500);
  assert.equal(t.memories[0]?.talk.gist, SUMMARY.gist);
  assert.deepEqual([asked, clock.pendingGlobalTimers()], [2, 0]);
});

test("with the slots unknown the summary is asked at once, its bot's own call in flight", async () => {
  const queue = new ModelQueue({ slots: null, file: null });
  const own = controlledModel("own");
  void queue.track(own.model, "Ayla").complete([{ role: "system", content: "work" }], signal);
  const model = controlledModel("summary");
  const t = talkOnQueue(queue, model.model);
  t.controller.end("silence");
  await flush();
  assert.equal(model.entered.length, 1);
  model.settle(0, new Error("done with it"));
  await t.controller.finished();
});

test("a heard line and openSocial start a new talk while the last one's summary is still held; a chance opening waits", async () => {
  for (const next of ["a heard line", "openSocial"]) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { queue, free } = heldChatSlot();
    const replies: object[] = [SUMMARY, OPEN];
    const t = talkOnQueue(queue, answersAfter(clock, 0, () => replies.shift()!));
    t.controller.end("silence");
    assert.equal(queue.waiting(), 1, next);
    t.clock.now += 11 * 60_000;
    assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(3)), signal), false, "a chance opening waits until the summary has gone");
    assert.ok(!t.logs.some((line) => line.startsWith("conversation: chance")), next);
    if (next === "a heard line") {
      t.controller.heard("Theo", "Ayla, again", ["Ayla"], "chat");
      free();
    } else {
      clock.after(1_000, free);
      assert.equal(await clock.settle(t.controller.openSocial("Theo", THEO_NEAR.position, t.facts(t.theoAt(3)), signal, OPENING_MS), OPENING_MS, 100), true, next);
    }
    assert.deepEqual(t.controller.current?.members, ["Ayla", "Theo"], next);
    await clock.settle(t.controller.finished(), 1_000, 100);
    assert.equal(t.memories[0]?.talk.gist, SUMMARY.gist, next);
  }
});

// An invitation says where the speaker is (plan 2026-12-26-l7-talk-cost Task 4): every opening line to a bot carries the place.
test("a non-trade opening to a bot is spoken with the speaker's place, which the talk's own lines do not keep", async () => {
  const t = setup({ bots: ["Theo"] });
  t.chat.reply(OPEN, { gist: "Talked." });
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), true);
  assert.deepEqual(t.spoken, [{ text: OPEN.say, to: ["Theo"], whisperTo: null, shout: false, place: { x: 0, y: 64, z: 0 } }]);
  t.controller.heard("Theo", "Fine", ["Ayla"], "chat");
  t.controller.end("goodbye");
  await t.controller.finished();
  assert.doesNotMatch(t.chat.requests[1]?.[1]?.content ?? "", /I am at/u, "the summary reads the line without the place");
});

test("the place goes with an opening that names a bot, replacing the one the model copied; a player or a localized chat is told none", async () => {
  const COPIED = " (I am at 9 9 9)";
  const here = { x: 0, y: 64, z: 0 };
  for (const { name, bots, say, to, localized, text, place } of [
    { name: "a player", bots: [], say: `Theo! Come.${COPIED}`, to: ["Theo"], localized: false, text: `Theo! Come.${COPIED}`, place: undefined },
    { name: "a bot and a player", bots: ["Theo"], say: "Theo, Cleo! Come.", to: ["Theo", "Cleo"], localized: false, text: "Theo, Cleo! Come.", place: here },
    { name: "a bot, a copied place", bots: ["Theo"], say: `Theo! Come.${COPIED}`, to: ["Theo"], localized: false, text: "Theo! Come.", place: here },
    { name: "a bot, localized chat", bots: ["Theo"], say: `Theo! Come.${COPIED}`, to: ["Theo"], localized: true, text: `Theo! Come.${COPIED}`, place: undefined },
  ]) {
    const t = setup({ bots, localized });
    t.chat.reply({ ...OPEN, to, say });
    const players = to.map((username) => ({ username, position: { x: 10, y: 64, z: 0 } }));
    assert.equal(await t.controller.maybeOpen(t.facts(t.snapshotWith(players)), signal), true, name);
    assert.deepEqual({ text: t.spoken[0]?.text, place: t.spoken[0]?.place }, { text, place }, name);
  }
});
