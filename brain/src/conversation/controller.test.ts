import assert from "node:assert/strict";
import test from "node:test";
import type { ChatLine, GistPartner, OpeningDecision, OpeningInput } from "../mind.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { FakeRuntime, scriptedMind, testPersona, until } from "../testing.ts";
import { ConversationBudget, ConversationController, maxConversations, type ControllerDeps, type ConversationEvent, type ConversationMemory } from "./controller.ts";

const signal = new AbortController().signal;
const OPEN: OpeningDecision = { open: true, to: ["Theo"], topic: "the mine", length: "short", say: "Theo! How's the mine?" };

function setup(options: { random?: number; budget?: ConversationBudget; modelFree?: () => boolean; localized?: boolean; history?: ChatLine[]; decision?: OpeningDecision; waitForModel?: ControllerDeps["waitForModel"]; relations?: ControllerDeps["relations"]; pollMs?: number; sent?: Promise<void>; memorize?: ControllerDeps["memorize"]; village?: ControllerDeps["village"]; seen?: OpeningInput[]; decisions?: OpeningDecision[] } = {}) {
  const { chat, mind: scripted } = scriptedMind();
  // The openings the mind is asked for are kept in `seen`; `decisions` (in order), then `decision`, is what it answers.
  const mind = options.decision === undefined && options.seen === undefined && options.decisions === undefined ? scripted : Object.assign(Object.create(scripted) as typeof scripted, { openConversation: async (input: OpeningInput, abort: AbortSignal) => { options.seen?.push(input); return options.decisions?.shift() ?? options.decision ?? scripted.openConversation(input, abort); } });
  // `now` is the monotonic reading, the wall time is `now + wallOffset`: a test steps the wall clock by moving `wallOffset`.
  const clock = { now: 1_000_000, wallOffset: 0 };
  const spoken: { text: string; to: readonly string[]; whisperTo: string | null; shout: boolean }[] = [];
  const journal: ConversationEvent[] = [];
  const memories: ConversationMemory[] = [];
  const logs: string[] = [];
  const budget = options.budget ?? new ConversationBudget(2);
  const draw = { value: options.random ?? 0.1 };
  const controller = new ConversationController({
    self: "Ayla", persona: testPersona(), mind, budget, modelFree: options.modelFree ?? (() => true), ...(options.waitForModel !== undefined && { waitForModel: options.waitForModel }), ...(options.relations !== undefined && { relations: options.relations }), ...(options.village !== undefined && { village: options.village }), talkRange: 64, ...(options.pollMs !== undefined && { openPollMs: options.pollMs }),
    ...(options.localized !== undefined && { localized: options.localized }), random: () => draw.value, now: () => clock.now, wallNow: () => clock.now + clock.wallOffset,
    speak: async (text, to, whisperTo, shout) => { spoken.push({ text, to, whisperTo, shout }); await options.sent; },
    journal: (event) => journal.push(event), memorize: options.memorize ?? ((memory) => memories.push(memory)), log: (line) => logs.push(line),
    history: () => options.history ?? [], isAgent: (name) => name !== "Kev",
  });
  const snapshotWith= (players: BotSnapshot["players"]): BotSnapshot => ({ ...new FakeRuntime().snapshot, position: { x: 0, y: 64, z: 0 }, players });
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
  t.clock.now += 30_000;
  assert.equal(await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal), false);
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

test("after the cap, her next line ends it as cap",() => {
  const t = setup({ modelFree: () => false });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  for (let line = 0; line < 23; line += 1) t.controller.heard("Theo", "and", [], "chat");
  assert.equal(t.controller.facts()?.sayGoodbye, true);
  t.controller.said(false);
  assert.equal(t.controller.current, null);
  assert.equal(t.journal.at(-1)?.reason, "cap");
});

/** A talk with `partner` (opened by their line) that Ayla has just ended with her goodbye. */
function afterGoodbye(partner = "Theo") {
  const t = setup({ modelFree: () => false });
  t.controller.heard(partner, "Ayla, hi", ["Ayla"], "chat");
  t.controller.said(true);
  assert.equal(t.controller.current, null);
  return t;
}

test("another bot's goodbye in answer to hers opens no new talk; their next line does", () => {
  const t = afterGoodbye();
  t.clock.now += 6_000;
  t.controller.heard("theo", "Goodbye Ayla!", ["Ayla"], "chat");
  assert.equal(t.controller.current, null, "the answer to her goodbye is the last word, whatever the name's case");
  t.clock.now += 6_000;
  t.controller.heard("Theo", "Ayla, wait, I found iron", ["Ayla"], "chat");
  assert.equal(t.controller.isMember("Theo"), true, "one line only is left without an answer");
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

test("each bot of a group talk has its own last word, and the cap's goodbye leaves one too", () => {
  const group = setup({ modelFree: () => false });
  group.controller.heard("Theo", "Ayla and Bruno, hi", ["Ayla", "Bruno"], "chat");
  group.controller.said(true);
  group.controller.heard("Theo", "Bye Ayla", ["Ayla"], "chat");
  group.controller.heard("Bruno", "Bye Ayla", ["Ayla"], "chat");
  assert.equal(group.controller.current, null);

  const capped = setup({ modelFree: () => false });
  for (let line = 0; line < 24; line += 1) capped.controller.heard("Theo", "Ayla, and", ["Ayla"], "chat");
  capped.controller.said(false);
  assert.equal(capped.journal.at(-1)?.reason, "cap");
  capped.controller.heard("Theo", "Bye Ayla", ["Ayla"], "chat");
  assert.equal(capped.controller.current, null);
});

test("a talk that ended without a spoken goodbye, or a new talk since, leaves no last word", () => {
  for (const reason of ["taken_over", "goodbye"] as const) {
    const silent = setup({ modelFree: () => false });
    silent.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
    silent.controller.end(reason);
    silent.controller.heard("Theo", "Ayla, are you there?", ["Ayla"], "chat");
    assert.equal(silent.controller.current?.opener, "Theo", `ended ${reason} without a word`);
  }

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
  assert.deepEqual(t.journal.map((event) => event.event), ["opened", "left", "ended"]);
  assert.equal(t.journal.at(-1)?.reason, "out_of_range");
});

test("without a way to wait, a full queue gives the topic as the gist at once", async () => {
  let free = true;
  const t = setup({ modelFree: () => free });
  t.chat.reply(OPEN);
  await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal);
  free = false;
  t.controller.end("silence");
  assert.equal(t.chat.requests.length, 1, "only the opening");
  assert.equal(t.memories[0]?.talk.gist, "the mine");
});

test("gist waits for a free slot", async () => {
  let free = true;
  let grant!: (ok: boolean) => void;
  const waits: number[] = [];
  const t = setup({ modelFree: () => free, waitForModel: (ms) => { waits.push(ms); return new Promise<boolean>((resolve) => { grant = resolve; }); } });
  t.chat.reply(OPEN, { gist: "Planned the mine." });
  await t.controller.maybeOpen(t.facts(t.theoAt(10)), signal);
  free = false;
  t.controller.end("silence");
  assert.deepEqual(waits, [120_000]);
  assert.equal(t.journal.at(-1)?.event, "opened", "nothing is written while it waits");
  free = true;
  grant(true);
  await t.controller.finished();
  assert.equal(t.chat.requests.length, 2, "the opening and one gist call");
  assert.equal(t.journal.at(-1)?.event === "ended" && t.journal.at(-1)?.gist, "Planned the mine.");
  assert.equal(t.memories[0]?.talk.gist, "Planned the mine.");
});

test("the fallback gist is never empty", async () => {
  const gistOf = async (said: string[], opener: string, topic = "") => {
    const t = setup({ modelFree: () => false, waitForModel: async () => false, history: [{ speaker: "Ayla", text: "great", at: 1_000_002 }] });
    t.controller.heard(opener, said[0] ?? "Ayla, hi", ["Ayla"], "chat");
    for (const text of said.slice(1)) t.controller.heard(opener, text, [], "chat");
    if (topic !== "") t.controller.current!.topic = topic;
    t.controller.end("silence");
    await t.controller.finished();
    return t.memories[0]?.talk.gist;
  };
  assert.equal(await gistOf(["Ayla, hi", "I will bring the logs"], "Theo"), `Theo: "I will bring the logs"`, "no topic: the last line another member said");
  assert.equal(await gistOf(["Ayla, hi"], "GlutenFoul"), 'GlutenFoul: "Ayla, hi"', "no topic: their opening line");
  assert.equal(await gistOf(["Ayla, hi"], "Theo", "the mine"), "the mine", "the topic first");
  assert.equal((await gistOf(["x".repeat(300)], "Theo"))?.length, 120, "cut to 120 characters");
});

test("an empty gist from the model uses the fallback", async () => {
  const t = setup();
  t.chat.reply({ gist: "" });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  t.controller.end("silence");
  await t.controller.finished();
  assert.equal(t.memories[0]?.talk.gist, `Theo: "Ayla, hi"`);
});

test("the brain stopping ends the wait for a slot: the fallback is written, no model call", async () => {
  const t = setup({ modelFree: () => false, waitForModel: () => new Promise<boolean>(() => undefined) });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  const stop = new AbortController();
  t.controller.end("silence", stop.signal);
  stop.abort();
  await t.controller.finished();
  assert.equal(t.chat.requests.length, 0);
  assert.equal(t.memories[0]?.talk.gist, `Theo: "Ayla, hi"`);
  const early = setup({ modelFree: () => false, waitForModel: () => new Promise<boolean>(() => undefined) });
  early.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  const stopped = AbortSignal.abort();
  early.controller.end("silence", stopped);
  await early.controller.finished();
  assert.equal(early.memories[0]?.talk.gist, `Theo: "Ayla, hi"`);
});

test("a new conversation can open while the last gist waits; the gist lands on the old one", async () => {
  let grant!: (ok: boolean) => void;
  const t = setup({ modelFree: () => false, waitForModel: () => new Promise<boolean>((resolve) => { grant = resolve; }) });
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  const oldId = t.controller.current!.id;
  t.controller.end("silence");
  t.clock.now += 11 * 60_000;
  t.controller.heard("Theo", "Ayla, again", ["Ayla"], "chat");
  assert.notEqual(t.controller.current, null);
  assert.notEqual(t.controller.current?.id, oldId);
  grant(false);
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
  assert.match(t.chat.requests[0]?.[1]?.content ?? "", /12 min ago about iron: I promised logs/u);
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
const relationsAsking = { blocksFor: () => [], openingLines: () => [], asked: (names: readonly string[]) => { RELATIONS_ASKED.push(...names); }, ended: () => {} };

/** A village that offers Dirk a move: its line is posted (`whisper`) or the board refuses it (`plain`). */
function villageOffering(answer: "whisper" | "plain", offer: { proposable: boolean } = { proposable: true }) {
  const speaking: string[] = [];
  const village = {
    chatInput: (name: string) => (name === "Dirk" ? { facts: DIRK_FACTS, offered: false, proposable: offer.proposable } : undefined),
    speaking: (decision: { say: string; village?: { action: string } }, speaker: string) => { speaking.push(`${speaker}:${decision.village?.action ?? ""}`); return { say: decision.say, whisper: answer === "whisper" }; },
    underVote: () => undefined,
  };
  return { village, speaking };
}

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
  const village = { chatInput: (name: string) => (name === "Abe" ? { facts: "Abe's facts.", offered: false, proposable: true } : undefined), speaking: (decision: { say: string }) => ({ say: decision.say, whisper: true }), underVote: () => undefined };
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
    const mind = Object.assign(Object.create(inner) as typeof inner, {
      openConversation: async () => {
        await gate;
        return { open: true, to: [other], topic: "x", length: "short" as const, say: `${other}, hello from ${self}` };
      },
    });
    const budget = new ConversationBudget(2);
    const controller = new ConversationController({
      self, persona: testPersona(), mind, budget, modelFree: () => true, talkRange: 64, random: () => 0, now: () => clock.now, wallNow: () => clock.now,
      speak: async (text) => {
        const hear = () => getOther().heard(self, text, [other], "chat");
        if (deliverAtOnce) hear(); else outbox.push(hear);
      },
      journal: () => {}, memorize: () => {}, log: () => {}, history: () => [],
    });
    return { controller, budget, release };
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
  const t = setup({ history: [{ speaker: "Theo", text: "see you", at: 1_000_001 }], relations: { blocksFor: (names) => names.map((name) => ({ name, block: `You and ${name}: new.` })), openingLines: () => [], asked: () => {}, ended: (partners) => ended.push([...partners]) } });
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
  const relations = { blocksFor: () => [], openingLines: () => [], asked: () => {}, ended: (partners: readonly GistPartner[]) => ended.push([...partners]) };
  const plain = setup({ history: [{ speaker: "Theo", text: "see you", at: 1_000_001 }], relations });
  plain.chat.reply({ gist: "Talked iron." });
  plain.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  plain.clock.now += 5_000;
  plain.controller.said(true);
  await plain.controller.finished();
  assert.deepEqual(ended, [], "no partners in the reply");
  const busy = setup({ modelFree: () => false, relations });
  busy.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  busy.controller.said(true);
  await busy.controller.finished();
  assert.deepEqual(ended, [], "no model call, no judgment");
});

const TRADE_INTENT = { kind: "trade" as const, want: ["iron_ingot"], offer: [{ item: "oak_log", count: 32 }] };

test("a carried trade intent reaches the facts of a talk with its partner, until her next line asks it", () => {
  const t = setup();
  t.controller.carryIntent("Theo", TRADE_INTENT);
  assert.equal(t.controller.facts(), undefined);
  t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  assert.deepEqual(t.controller.facts()?.intent, { ...TRADE_INTENT, partner: "Theo" });
  assert.equal(t.controller.askedSince("Theo", 0), false, "shown is not asked");
  t.clock.now += 1_000;
  t.controller.said(false, null);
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
  t.controller.said(false, "Bruno");
  assert.equal(t.controller.askedSince("Theo", 0), false);
  assert.deepEqual(t.controller.facts()?.intent, { ...TRADE_INTENT, partner: "Theo" }, "still pending");
});

test("a reply to the carried partner's line in a group talk is the ask, whatever the name's case", () => {
  const t = groupTalkShowingIntent();
  t.controller.said(false, "THEO");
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

test("a deliberate opening waits for the model to be free, then proceeds", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  let free = false;
  const t = setup({ modelFree: () => free, pollMs: POLL_MS });
  t.chat.reply(OPEN);
  clock.after(30, () => { free = true; });
  assert.equal(await clock.settle(t.controller.openSocial("Theo", THEO_NEAR.position, t.facts(t.snapshotWith([THEO_NEAR])), signal, 2_000), 2_000, POLL_MS), true);
  assert.equal(t.budget.active, 1);
});

test("a deliberate opening uses waitForModel when it is wired", async () => {
  let free = false;
  const waits: number[] = [];
  const t = setup({ modelFree: () => free, pollMs: 5, waitForModel: async (ms) => { waits.push(ms); free = true; return true; } });
  t.chat.reply(OPEN);
  assert.equal(await t.controller.openSocial("Theo", THEO_NEAR.position, t.facts(t.snapshotWith([THEO_NEAR])), signal, 2_000), true);
  assert.equal(waits.length, 1);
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

test("a model that stays busy fails with 'model busy'", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = setup({ modelFree: () => false, pollMs: POLL_MS });
  assert.equal(await clock.settle(t.controller.openSocial("Theo", null, t.facts(t.snapshotWith([])), signal, 40), 40, POLL_MS), false);
  assert.equal(t.controller.openRefusal, "model busy");
  assert.equal(t.budget.active, 0);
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

test("an abort during the wait stops it and takes no slot", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const abort = new AbortController();
  const t = setup({ modelFree: () => false, pollMs: POLL_MS });
  clock.after(20, () => abort.abort());
  const started = clock.now();
  assert.equal(await clock.settle(t.controller.openSocial("Theo", null, t.facts(t.snapshotWith([])), abort.signal, 5_000), 1_000, POLL_MS), false);
  // It ends in the poll that follows the abort, not at its own 5 s deadline.
  assert.ok(clock.now() - started <= 20 + POLL_MS, "ended at the abort");
  assert.equal(clock.pendingGlobalTimers(), 0, "the abort cleared the wait's timer");
  assert.equal(t.budget.active, 0);
  const early = setup({ pollMs: POLL_MS });
  assert.equal(await clock.settle(early.controller.openSocial("Theo", null, early.facts(early.snapshotWith([])), abort.signal, 5_000), 0), false, "already aborted");
  assert.equal(early.budget.active, 0);
  assert.equal(early.chat.requests.length, 0);
});

test("the partner opens to the bot during the wait: the wait ends in their talk, with no model call", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const t = setup({ modelFree: () => false, pollMs: POLL_MS });
  clock.after(20, () => t.controller.heard("Theo", "Ayla, hi", ["Ayla"], "chat"));
  assert.equal(await clock.settle(t.controller.openSocial("Theo", THEO_NEAR.position, t.facts(t.snapshotWith([THEO_NEAR])), signal, 5_000), 5_000, POLL_MS), true);
  assert.equal(t.chat.requests.length, 0);
  assert.equal(t.budget.active, 0);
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
  const relations = { blocksFor: () => [], openingLines: () => [], asked: (names: readonly string[], what: string) => asked.push({ names, what }), ended: () => {} };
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
  const relations = { blocksFor: () => [], openingLines: () => [], asked: (names: readonly string[]) => asked.push(...names), ended: () => {} };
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
  let grant!: (ok: boolean) => void;
  const t = setup({ modelFree: () => false, waitForModel: () => new Promise<boolean>((resolve) => { grant = resolve; }) });
  t.controller.heard("Theo", "Ayla, first talk", ["Ayla"], "chat");
  t.controller.end("silence");
  t.clock.now += 11 * 60_000;
  t.controller.heard("Theo", "Ayla, second talk", ["Ayla"], "chat");
  grant(false);
  await t.controller.finished();
  assert.equal(t.memories[0]?.talk.gist, `Theo: "Ayla, first talk"`);
  t.controller.end("silence");
  grant(false);
  await t.controller.finished();
  assert.equal(t.memories[1]?.talk.gist, `Theo: "Ayla, second talk"`);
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
