import assert from "node:assert/strict";
import test from "node:test";
import { Body, INSTANT_TYPING } from "../body.ts";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { FakeRuntime, scriptedMind, testPersona, until } from "../testing.ts";
import { TradeAsks, tradeRoutine } from "../relations/trading.ts";
import type { Trade } from "../relations/types.ts";
import { ConversationBudget, ConversationController } from "./controller.ts";
import type { ControllerDeps } from "./types.ts";
import { monotonicClock, pickPartner, realClock, socialise, type Clock } from "./socialise.ts";

const OPEN = { open: true, to: ["Theo"], topic: "the mine", length: "medium", say: "Theo! Got a minute?" };
/** The opening that proposes a move to Theo (collaboration S5): posted by whisper when the village says so, else said. */
const PROPOSE = { ...OPEN, say: "Theo, shall we live together?", village: { action: "propose" } };
const limits = { openingDistance: 16, talkRange: 64, maxMinutes: 6 };
const TRADE_INTENT = { kind: "trade", want: ["iron_ingot"], offer: [{ item: "bread", count: 10 }] } as const;
/** The slice the fake clock moves in while a test waits for a state (the runtime fake's own wait is 1 ms). */
const SLICE_MS = 50;

/** Moves the fake clock on until `condition` holds (a state, not a duration); fails naming `maxMs` of clock when it never does. */
async function advanceUntil(clock: FakeClock, condition: () => boolean, maxMs = 2_000): Promise<void> {
  for (let passed = 0; !condition(); passed += SLICE_MS) {
    if (passed >= maxMs) throw new Error(`condition not reached within ${maxMs} ms of clock`);
    await clock.advance(SLICE_MS, SLICE_MS);
  }
}

/**
 * `bots`: the names that are bots of this brain (the others are players); `talkRange` 32 is what a server with no chat distance has.
 * `free` is the model slot's state (a test that needs a turn with the talk open says the slot is free); the default is the talk's own.
 */
function setup(localized: boolean, players: FakeRuntime["snapshot"]["players"], { bots = [], talkRange = limits.talkRange, fake, waiting = () => false, village, free }: { readonly bots?: readonly string[]; readonly talkRange?: number; readonly fake?: FakeClock; readonly waiting?: () => boolean; readonly village?: ControllerDeps["village"]; readonly free?: () => boolean } = {}) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players };
  const { chat, mind } = scriptedMind();
  const spoken: { text: string; shout: boolean }[] = [];
  // The controller's log lines (an own turn says why it said nothing).
  const logs: string[] = [];
  let now = 1_000_000;
  /** The controller's time: the fake clock's when the test runs on one. */
  const time = (): number => fake?.now() ?? now;
  // The wall time is `now + wall.offset`: a test steps the wall clock by moving the offset.
  const wall = { offset: 0 };
  // Free for the opening call; once a talk runs the queue is "full", so its end takes the topic as the gist.
  const budget = new ConversationBudget(2);
  // Each talk's end: its reason and its line count, as journaled.
  const ended: { reason: string; lines: number }[] = [];
  const talks = new ConversationController({
    self: "Ayla", persona: testPersona(), mind, budget, modelFree: free ?? (() => talks.current === null), talkRange, localized, isAgent: (name) => bots.includes(name),
    random: () => 0, now: time, wallNow: () => time() + wall.offset, speak: async (text, _to, _whisperTo, shout) => { spoken.push({ text, shout }); },
    journal: (e) => { if (e.event === "ended") ended.push({ reason: String(e.reason), lines: e.lines ?? -1 }); },
    memorize: () => undefined, log: (line) => logs.push(line), history: () => [], waitingFrom: () => waiting(),
    ...(village !== undefined && { village }),
  });
  const clock: Clock = { now: () => now, sleep: async (ms) => { now += ms; } };
  const controller = new AbortController();
  const run = (extra: { clock?: Clock; signal?: AbortSignal; openWaitMs?: number; since?: number; trade?: boolean; intent?: { kind: "trade"; want: string[]; offer: [] }; log?: (line: string) => void; newTalk?: true } = {}) => {
    // `trade`: as `tradeRoutine` does before its talk, the controller holds the ask until a line says it. `intent`: the opening is only told of one.
    const intent = extra.trade === true ? TRADE_INTENT : extra.intent;
    if (extra.trade === true) talks.carryIntent("Theo", TRADE_INTENT);
    return socialise({
      runtime, signal: extra.signal ?? controller.signal, partner: "Theo", talks,
      context: { runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: controller.signal, self: "Ayla" },
      openFacts: { activity: "idle", lately: [], lastFailed: null, ...(intent !== undefined && { intent }) }, limits: { ...limits, talkRange }, since: extra.since ?? 0, ...(extra.openWaitMs !== undefined && { openWaitMs: extra.openWaitMs }), ...(extra.clock !== undefined && { clock: extra.clock }),
      ...(extra.log !== undefined && { log: extra.log }),
      ...(extra.newTalk !== undefined && { newTalk: extra.newTalk }),
    });
  };
  return { runtime, chat, talks, spoken, ended, logs, clock, run, controller, budget, wall, now: time };
}

const theoAt = (x: number) => [{ username: "Theo", position: { x, y: 64, z: 0 } }];
/** The opening calls made: an ended talk's summary is asked in line too, whether or not the model is free. */
const openingCalls = (chat: ReturnType<typeof scriptedMind>["chat"]): number => chat.requests.filter((turns) => turns[0]?.content.includes("You may start a conversation") === true).length;
/** A player out of view, as the game lists one: online, with no position. */
const THEO_FAR = [{ username: "Theo", position: null }];

test("pickPartner prefers the named partner, then the nearest, then the first", () => {
  const snapshot = { ...new FakeRuntime().snapshot, players: [{ username: "Bruno", position: { x: 5, y: 64, z: 0 } }, { username: "Theo", position: { x: 40, y: 64, z: 0 } }] };
  assert.equal(pickPartner("go and chat with Theo", ["Bruno", "Theo"], snapshot), "Theo");
  assert.equal(pickPartner("have a chat", ["Theo", "Bruno"], snapshot), "Bruno");
  assert.equal(pickPartner("have a chat", ["Vex", "Cleo"], snapshot), "Vex");
  assert.equal(pickPartner("have a chat", [], snapshot), null);
});

test("pickPartner picks the named partner, even when another partner is nearer", () => {
  const snapshot = { ...new FakeRuntime().snapshot, players: [{ username: "Bruno", position: { x: 5, y: 64, z: 0 } }, { username: "Theo", position: { x: 40, y: 64, z: 0 } }] };
  assert.equal(pickPartner("go and chat with Theo", ["Bruno", "Theo"], snapshot), "Theo", "Bruno is nearer, the objective names Theo");
});

test("the routine's own sleep ends on an abort, before or during the wait, without throwing and with no timer left", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  for (const clock of [realClock, monotonicClock]) {
    const before = new AbortController();
    before.abort();
    await clock.sleep(1_000, before.signal);
    assert.equal(fake.pendingGlobalTimers(), 0, "an aborted signal starts no timer");
    const during = new AbortController();
    fake.after(10, () => during.abort());
    const started = fake.now();
    await fake.settle(clock.sleep(1_000, during.signal), 1_000, 10);
    assert.ok(fake.now() - started <= 10, "it ended at the abort, not after its 1 s");
    assert.equal(fake.pendingGlobalTimers(), 0, "the abort cleared the wait's timer");
  }
});

test("goes to the partner, opens, follows until the end", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(30));
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN);
  const running = t.run();
  await advanceUntil(fake, () => t.talks.current !== null);
  assert.deepEqual(t.runtime.submitted.map((call) => call.tool).slice(0, 1), ["navigate"], "it walked up first");
  assert.equal(t.spoken[0]?.shout, false, "close enough to hear: not shouted");
  t.talks.said(true);
  const result = await fake.settle(running, 5_000);
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /^talked with Theo/u);
});

test("calls a partner out of sight with one shout, and gives up after 60 s", async () => {
  const t = setup(true, []);
  t.chat.reply(OPEN);
  const result = await t.run({ clock: t.clock });
  assert.deepEqual(result, { status: "failed", detail: "Theo did not come", reason: "did_not_come" });
  assert.equal(t.spoken.length, 1);
  assert.equal(t.spoken[0]?.shout, true);
  assert.equal(t.talks.current, null, "the record ended out_of_range");
});

test("without localized chat the call is a plain line", async () => {
  const t = setup(false, []);
  t.chat.reply(OPEN);
  await t.run({ clock: t.clock });
  assert.equal(t.spoken[0]?.shout, false);
});

test("a partner who comes within the opening distance is talked with", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, []);
  t.chat.reply(OPEN);
  t.runtime.durations.navigate = 5;
  let looks = 0;
  const clock: Clock = { now: t.clock.now, sleep: async (ms, signal) => { looks += 1; if (looks === 2) t.runtime.snapshot = { ...t.runtime.snapshot, players: theoAt(6) }; await fake.sleep(ms, signal); } };
  const running = t.run({ clock });
  await advanceUntil(fake, () => looks >= 3, 10_000);
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
});

test("with the agent's tick running, an unanswered call fails once: no second call, no follow", async () => {
  const t = setup(true, []);
  t.chat.reply(OPEN, OPEN);
  const clock: Clock = {
    now: t.clock.now,
    sleep: async (ms, signal) => { await t.clock.sleep(ms, signal); await t.talks.tick(await t.runtime.status(), signal); },
  };
  const result = await t.run({ clock });
  assert.deepEqual(result, { status: "failed", detail: "Theo did not come", reason: "did_not_come" });
  assert.equal(t.spoken.length, 1, "one shouted call only");
  assert.deepEqual(t.runtime.submitted.map((call) => call.tool), []);
});

test("resumed after its conversation ended, it finishes without a new opening", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(30));
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN, { gist: "Talked." }, OPEN);
  const first = t.run();
  await advanceUntil(fake, () => t.talks.current !== null);
  t.talks.end("out_of_range");
  t.controller.abort();
  await fake.settle(first, 5_000);
  await fake.settle(t.talks.finished(), 5_000);
  // Set aside while it followed, the record ended meanwhile: run again.
  assert.deepEqual(await fake.settle(t.run({ signal: new AbortController().signal }), 5_000), { status: "done", detail: "talked with Theo: \"Talked.\"" });
  assert.equal(t.chat.requests.length, 2, "the first opening and its gist only");
  assert.equal(t.spoken.length, 1);
});

test("a slow gist does not hold the routine", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(30));
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN);
  t.talks.finished = () => new Promise(() => undefined);
  const waits: number[] = [];
  const clock: Clock = { now: () => waits.reduce((a, b) => a + b, 1_000_000), sleep: async (ms, signal) => { waits.push(ms); await fake.sleep(ms, signal); } };
  const running = t.run({ clock });
  await advanceUntil(fake, () => t.talks.current !== null);
  t.talks.said(true);
  // The report waits GIST_REPORT_MS (10 s) for a gist that never comes: after the follow poll (1 s) that sees the talk over, 10 s and no more.
  const result = await fake.settle(running, 11_500, 500);
  assert.ok(waits.includes(10_000), "it waited the 10 s report window");
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /^talked with Theo/u);
});

test("a full conversation cap with no wait fails at once: 'could not open a talk', with the reason", async () => {
  const t = setup(true, theoAt(3));
  t.budget.tryTake();
  t.budget.tryTake();
  const result = await t.run();
  assert.deepEqual(result, { status: "failed", detail: "could not open a talk with Theo (conversation limit)", reason: "no_talk" });
});

test("with openWaitMs the routine waits for a conversation slot and then opens", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(3));
  t.budget.tryTake();
  t.budget.tryTake();
  t.chat.reply(OPEN);
  fake.after(30, () => t.budget.give());
  const running = t.run({ openWaitMs: 5_000 });
  // The controller looks again at the slot every OPEN_POLL_MS (1 s) of clock.
  await advanceUntil(fake, () => t.talks.current !== null, 2_000);
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
});

test("with openWaitMs a cap that stays full fails at the deadline with the reason", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(3));
  t.budget.tryTake();
  t.budget.tryTake();
  const result = await fake.settle(t.run({ openWaitMs: 60 }), 60);
  assert.deepEqual(result, { status: "failed", detail: "could not open a talk with Theo (conversation limit)", reason: "no_talk" });
});

// Wild trade (plan 2026-12-24-wild-trade, Task 3): words carry to a bot at any distance on a server with no chat distance.
const OUR_BOT = { bots: ["Theo"], talkRange: 32 };

/** `setup` on the shared fake clock, with the agent's own look at the conversation every second of it. */
function looking(players: FakeRuntime["snapshot"]["players"], options: { readonly bots?: readonly string[]; readonly talkRange?: number; readonly waiting?: () => boolean; readonly village?: ControllerDeps["village"] } = OUR_BOT, localized = false) {
  const fake = createFakeClock({ mode: "mocked" });
  const timers = fake.install();
  const t = setup(localized, players, { ...options, fake });
  const stopLooks = fake.every(() => void t.talks.tick(t.runtime.snapshot, t.controller.signal), 1_000);
  return { ...t, fake, [Symbol.dispose]: () => { stopLooks(); timers[Symbol.dispose](); } };
}

const NO_ANSWER = { status: "failed", detail: "Theo did not answer", reason: "did_not_come" } as const;

test("words carry: a bot partner beyond 32 blocks or out of sight, or one traded with at any distance, is spoken to from here (no walk, call wait or follow); unanswered, the routine fails with no gist call", async () => {
  const cases = [[theoAt(33), false], [theoAt(90), false], [[{ username: "Theo", position: null }], true], [theoAt(3), true], [theoAt(20), true]] as const;
  for (const [players, trade] of cases) {
    using t = looking(players);
    t.chat.reply(OPEN);
    const started = t.now();
    const result = await t.fake.settle(t.run({ trade }), 70_000, 500);
    assert.deepEqual(result, NO_ANSWER, JSON.stringify([players, trade]));
    assert.equal(t.chat.requests.length, 1, "nothing was answered: no gist is asked for");
    assert.deepEqual(t.spoken, [{ text: OPEN.say, shout: false }]);
    assert.deepEqual(t.runtime.submitted.map((call) => call.tool), [], "no walk and no follow");
    assert.equal(t.talks.current, null, "the talk ended by silence");
    assert.equal(t.budget.active, 0, "its slot is free");
    // The silence end is 60 s after the line; the agent's look (1 s) sees it, then the routine's own (1 s).
    assert.ok(t.now() - started >= 60_000 && t.now() - started <= 63_000, `waited ${t.now() - started} ms`);
  }
});

test("a trade errand to someone she already talks with says its own line", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(false, theoAt(3), { ...OUR_BOT, fake, free: () => true });
  // The line she hears takes a chat call of its own, the errand's opening the next one.
  t.chat.reply({ ...OPEN, say: "Theo, about those logs." }, { ...OPEN, say: "Theo, about those logs." });
  t.talks.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  assert.equal(t.talks.holds("Theo"), true, "a talk with them is on");
  const errand = t.run({ newTalk: true });
  await advanceUntil(fake, () => t.spoken.length === 1);
  assert.equal(t.spoken[0]?.text, "Theo, about those logs.");
  t.talks.end("out_of_range");
  await fake.settle(errand, 70_000, 500);
});

test("a bot partner at 32 is walked to as before", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(false, theoAt(32), OUR_BOT);
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN);
  const running = t.run();
  await advanceUntil(fake, () => t.talks.current !== null);
  assert.deepEqual(t.runtime.submitted.map((call) => call.tool).slice(0, 1), ["navigate"]);
  t.talks.heard("Theo", "hi", [], "chat");
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
});

test("a bot partner that gets beyond 32 blocks or out of sight mid-talk is not followed: it waits where it stands for the talk's end", async () => {
  for (const gone of [theoAt(60), [{ username: "Theo", position: null }]]) {
    const fake = createFakeClock({ mode: "mocked" });
    using _timers = fake.install();
    const t = setup(false, theoAt(3), OUR_BOT);
    t.runtime.durations.navigate = 5;
    t.chat.reply(OPEN);
    let settled = false;
    const running = t.run().finally(() => { settled = true; });
    await advanceUntil(fake, () => t.talks.current !== null);
    t.runtime.snapshot = { ...t.runtime.snapshot, players: gone };
    await fake.advance(2_000, SLICE_MS); // past the routine's next look (1 s)
    const walks = t.runtime.submitted.length;
    await fake.advance(20_000, 500); // past the follow's own give-up on a partner it cannot see (8 looks of 750 ms)
    assert.equal(t.runtime.submitted.length, walks, `no more walking after ${JSON.stringify(gone)}`);
    assert.equal(settled, false, "the talk is still on, so the routine is too");
    t.talks.heard("Theo", "hi", [], "chat");
    t.talks.said(true);
    assert.equal((await fake.settle(running, 12_000, 500)).status, "done");
  }
});

test("a player partner is followed wherever they go, as before", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(false, theoAt(3), { talkRange: 32 });
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN);
  const running = t.run();
  await advanceUntil(fake, () => t.talks.current !== null);
  t.runtime.snapshot = { ...t.runtime.snapshot, players: theoAt(60) };
  await fake.advance(3_000, SLICE_MS);
  assert.ok(t.runtime.submitted.filter((call) => call.tool === "navigate").length >= 3, "it keeps walking after them");
  t.talks.said(true);
  assert.equal((await fake.settle(running, 12_000, 500)).status, "done");
});

test("a player at 90, a bot the status no longer lists, or a bot with localized chat is still called and waited for", async () => {
  for (const [players, options, localized] of [[theoAt(90), { talkRange: 32 }, false], [[], OUR_BOT, false], [theoAt(90), OUR_BOT, true]] as const) {
    using t = looking(players, options, localized);
    t.chat.reply(OPEN);
    assert.deepEqual(await t.fake.settle(t.run(), 70_000, 500), { status: "failed", detail: "Theo did not come", reason: "did_not_come" }, JSON.stringify([players, localized]));
    assert.equal(t.spoken[0]?.shout, localized);
    // Nobody is told a line reaches a partner who is not there to hear it.
    assert.doesNotMatch(t.chat.requests[0]?.[1]?.content ?? "", /still reaches them/u, JSON.stringify([players, localized]));
  }
});

test("a far talk that nothing ends is left after the talk's minutes cap, not waited for for ever", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  // No look ends it here: the talk stays on for as long as the routine waits.
  const t = setup(false, theoAt(90), { ...OUR_BOT, fake });
  t.chat.reply(OPEN);
  const started = t.now();
  assert.deepEqual(await fake.settle(t.run(), 6 * 60_000 + 2_000, 1_000), NO_ANSWER, "the talk is still on and they never said a line");
  assert.ok(t.now() - started >= 6 * 60_000, `waited ${t.now() - started} ms`);
});

test("a far bot partner who only answered before another's talk began is reported as talked with", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(false, theoAt(90), { ...OUR_BOT, fake });
  t.chat.reply(OPEN, { gist: "Talked iron." });
  const running = t.run({ trade: true });
  await advanceUntil(fake, () => t.talks.current !== null);
  t.talks.heard("Theo", "no thanks", [], "chat");
  t.talks.said(true);
  // Before the routine looks again, Bruno's line opens a talk that only names Theo.
  t.talks.heard("Bruno", "Ayla, have you seen Theo?", ["Ayla", "Theo"], "chat");
  assert.equal((await fake.settle(running, 6 * 60_000 + 2_000, 1_000)).status, "done");
});

test("a far bot partner while in a talk with another, also one that names them: nothing is said to them and nothing is reported as talked", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  for (const [line, named] of [["Ayla, hi", ["Ayla"]], ["Ayla, have you seen Theo?", ["Ayla", "Theo"]]] as const) {
    const t = setup(false, [...theoAt(90), { username: "Bruno", position: { x: 3, y: 64, z: 0 } }], { bots: ["Theo", "Bruno"], talkRange: 32 });
    t.talks.heard("Bruno", line, named, "chat");
    const result = await fake.settle(t.run(), 10_000, 1_000);
    assert.equal(result.status === "failed" ? result.reason : result.status, "no_talk", `${line}: ${JSON.stringify(result)}`);
    assert.match(result.status === "failed" ? result.detail : "", /^could not open a talk with Theo \(in a talk with .*Bruno/u);
    assert.equal(t.spoken.length, 0, line);
  }
});

test("a chance talk our bot never answered does not stand for the ask: the trade opens again and says it", async () => {
  using t = looking(theoAt(10));
  t.chat.reply(OPEN, OPEN);
  await t.talks.maybeOpen({ snapshot: t.runtime.snapshot, activity: "idle", lately: [], lastFailed: null, busy: false }, t.controller.signal);
  await t.fake.advance(5_000, 500);
  const running = tradeRoutine({
    runtime: t.runtime, signal: t.controller.signal, partner: "Theo", talks: t.talks,
    context: { runtime: t.runtime, body: new Body(t.runtime, () => undefined, INSTANT_TYPING), signal: t.controller.signal, self: "Ayla" },
    openFacts: { activity: "idle", lately: [], lastFailed: null }, limits: { ...limits, talkRange: 32 },
    since: t.now(), sinceMonotonic: t.now(), wallNow: t.now, want: ["iron_ingot"], asks: new TradeAsks(), trades: { tradeOfAskWith: () => null, owed: () => [] },
  });
  const result = await t.fake.settle(running, 200_000, 500);
  assert.equal(t.spoken.length, 2, "the ask is said");
  assert.equal(t.talks.askedSince("Theo", 0), true);
  assert.deepEqual(result, NO_ANSWER);
});

test("a follow step that throws leaves no watcher behind", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(false, theoAt(10), OUR_BOT);
  t.chat.reply(OPEN);
  t.runtime.submit = async () => { throw new Error("body down"); };
  await assert.rejects(fake.settle(t.run(), 5_000), /body down/u);
  assert.equal(fake.pendingGlobalTimers(), 0);
});

test("an order during a far talk stops the routine at once, with no timer left", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(false, theoAt(90), OUR_BOT);
  t.chat.reply(OPEN);
  const running = t.run();
  await advanceUntil(fake, () => t.talks.current !== null);
  t.controller.abort();
  assert.deepEqual(await fake.settle(running, 2_000), { status: "stopped" });
  assert.equal(fake.pendingGlobalTimers(), 0);
});

// Wild trade Task 6: a named ask to our bot is said from where it stands and waited for; nobody walks before a deal.
test("a trade ask our bot answers is done with its gist, also when it left view while waited for", async () => {
  using t = looking(theoAt(10));
  t.chat.reply(OPEN, { gist: "Talked iron." });
  const running = t.run({ trade: true });
  await advanceUntil(t.fake, () => t.talks.current !== null);
  t.runtime.snapshot = { ...t.runtime.snapshot, players: [{ username: "Theo", position: null }] };
  await t.fake.advance(30_000, 1_000);
  assert.notEqual(t.talks.current, null, "out of sight does not end the wait");
  t.talks.heard("Theo", "no thanks", [], "chat");
  t.talks.said(true);
  assert.deepEqual(await t.fake.settle(running, 5_000, 500), { status: "done", detail: "talked with Theo: \"Talked iron.\"" });
  assert.deepEqual(t.runtime.submitted.map((call) => call.tool), []);
});

test("a trade talk does not end by silence while the partner's line waits to be read, at most to the talk's minutes cap", async () => {
  let waits = true;
  for (const stops of [true, false]) {
    waits = true;
    using t = looking(theoAt(90), { ...OUR_BOT, waiting: () => waits });
    t.chat.reply(OPEN);
    const started = t.now();
    const running = t.run({ trade: true });
    await advanceUntil(t.fake, () => t.talks.current !== null);
    await t.fake.advance(120_000, 1_000);
    assert.notEqual(t.talks.current, null, "their line waits: the silence end holds off");
    if (stops) waits = false;
    assert.equal((await t.fake.settle(running, stops ? 4_000 : 250_000, 1_000)).status, "failed");
    if (!stops) assert.ok(t.now() - started <= 6 * 60_000 + 4_000, `waited ${t.now() - started} ms`);
  }
});

test("a talk with no trade to ask ends by silence while a line waits, as before", async () => {
  using t = looking(theoAt(90), { ...OUR_BOT, waiting: () => true });
  t.chat.reply(OPEN);
  const started = t.now();
  await t.fake.settle(t.run(), 70_000, 500);
  assert.ok(t.now() - started <= 63_000, `waited ${t.now() - started} ms`);
});

test("a player's waiting line does not hold a trade talk past the silence end", async () => {
  using t = looking(theoAt(10), { talkRange: 32, waiting: () => true });
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN);
  const started = t.now();
  await t.fake.settle(t.run({ trade: true }), 70_000, 500);
  assert.ok(t.now() - started <= 63_000, `waited ${t.now() - started} ms`);
});

test("a talk taken over before our bot answered stops the routine, with or without its abort; run again after the abort it opens again", async () => {
  for (const aborted of [true, false]) {
    using t = looking(theoAt(90));
    t.chat.reply(OPEN, OPEN);
    const running = t.run({ trade: true });
    await advanceUntil(t.fake, () => t.talks.current !== null);
    // As the agent takes an order: the talk ends first, then the step is aborted.
    t.talks.end("taken_over");
    if (aborted) t.controller.abort();
    assert.deepEqual(await t.fake.settle(running, 2_000, 500), { status: "stopped" }, `aborted ${aborted}`);
    if (!aborted) continue;
    await t.fake.settle(t.talks.finished(), 2_000);
    const again = t.run({ trade: true, signal: new AbortController().signal });
    assert.deepEqual(await t.fake.settle(again, 70_000, 500), NO_ANSWER);
    assert.equal(t.spoken.length, 2, "asked again after the order");
  }
});

test("set aside while the talk ended unanswered, run again it reports no answer and opens nothing", async () => {
  using t = looking(theoAt(90));
  t.chat.reply(OPEN);
  const first = t.run({ trade: true });
  await advanceUntil(t.fake, () => t.talks.current !== null);
  t.controller.abort();
  await t.fake.settle(first, 2_000);
  await t.fake.advance(65_000, 1_000);
  assert.deepEqual(await t.fake.settle(t.run({ trade: true, signal: new AbortController().signal }), 2_000), NO_ANSWER);
  assert.equal(t.spoken.length, 1);
});

test("a bot only named in someone's talk, never spoken to by her, has left nothing unanswered", async () => {
  const t = setup(false, theoAt(90), { bots: ["Theo"], talkRange: 32 });
  t.chat.reply({ gist: "Talked with Bruno." });
  t.talks.heard("Bruno", "Ayla, have you seen Theo?", ["Ayla", "Theo"], "chat");
  t.talks.said(true);
  await t.talks.finished();
  assert.equal(t.talks.lastEnd("Theo"), null);
  assert.equal(t.talks.lastEnd("Bruno")?.answered, true);
});

test("a trade talk with a player, or with Localized Chat, walks and calls as before", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const near = setup(false, theoAt(20), { talkRange: 32, fake });
  near.runtime.durations.navigate = 5;
  near.chat.reply(OPEN);
  const running = near.run({ trade: true });
  await advanceUntil(fake, () => near.talks.current !== null);
  assert.deepEqual(near.runtime.submitted.map((call) => call.tool).slice(0, 1), ["navigate"], "a player is walked up to");
  near.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done", "a player's silence is reported as before");
  const far = setup(true, theoAt(90), { ...OUR_BOT, fake });
  far.chat.reply(OPEN);
  // 62 s of clock: the 60 s call wait and one poll (2 s).
  assert.deepEqual(await fake.settle(far.run({ trade: true }), 62_000, 500), { status: "failed", detail: "Theo did not come", reason: "did_not_come" });
  assert.equal(far.spoken[0]?.shout, true);
});

// The two clocks (monotonic-clock.ts header): the call's wait is a window (monotonic); `since` is compared with a talk's end (wall).
test("the call's 60 s wait (default clock) ends on monotonic time although the wall clock steps back at each poll", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const s = setup(true, []);
  s.chat.reply(OPEN);
  // Every look at the partner goes with a 2 s step back of the wall clock, as WSL does: a deadline read from the wall
  // clock would never come (the wall time moves back as much as the poll moves on), the monotonic one comes at 60 s.
  const status = s.runtime.status.bind(s.runtime);
  s.runtime.status = async () => {
    fake.stepWallClock(-2_000);
    return status();
  };
  // 62 s of clock: the 60 s wait and one poll (2 s); in slices of a poll.
  assert.deepEqual(await fake.settle(s.run(), 62_000, 2_000), { status: "failed", detail: "Theo did not come", reason: "did_not_come" });
});

test("a talk that ended since the objective started is the one it came for: the end and the start are both wall times", async () => {
  const t = setup(true, theoAt(3));
  t.wall.offset = 1_700_000_000_000;
  const startedWall = t.now() + t.wall.offset;
  t.chat.reply({ gist: "Talked." });
  t.talks.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  await t.clock.sleep(5_000, t.controller.signal);
  t.wall.offset -= 2_000;
  t.talks.end("silence");
  await t.talks.finished();
  assert.deepEqual(await t.run({ since: startedWall }), { status: "done", detail: "talked with Theo: \"Talked.\"" });
  assert.equal(t.spoken.length, 0, "it opened nothing new");
});

// Collaboration move-in, Task 5g: a proposal is whispered, and a whisper carries any distance. So a whispered talk with a
// partner out of earshot is not waited for at their position: the talk runs until its silence or its cap ends it.
/** A village that offers Theo a move: its line is posted by whisper, or said aloud when `whisper` is false. */
function villageOffering(whisper: boolean, proposable = true): ControllerDeps["village"] {
  return {
    chatInput: () => ({ facts: "Theo's facts.", offered: false, proposable }),
    speaking: (decision) => ({ say: decision.say, whisper }),
    underVote: () => undefined,
    silentByVote: () => null,
  };
}

/** A village whose vote holds Theo's answer while `open.vote` is true, told as `fact`. */
function villageVoting(fact: string, open: { vote: boolean }): ControllerDeps["village"] {
  return { ...villageOffering(true)!, silentByVote: () => (open.vote ? fact : null) };
}

const HELD = "Theo has not answered yet";

for (const [when, closes] of [["still open when the talk ends", false], ["over before the talk ends", true]] as const) {
  test(`a partner that says nothing while a vote holds its answer, the vote ${when}: the step is done with that fact, not a failed talk`, async () => {
    const open = { vote: true };
    const t = setup(false, theoAt(90), { ...OUR_BOT, village: villageVoting("put your proposal to Theo to a vote of its village", open) });
    t.chat.reply(PROPOSE);
    const result = await t.run({ clock: ticking(t, () => { open.vote = !closes; }) });
    assert.deepEqual(result, { status: "done", detail: "put your proposal to Theo to a vote of its village", voteWait: true });
    assert.deepEqual(t.ended, [{ reason: "silence", lines: 1 }]);
  });
}

for (const [ended, state, expected] of [
  ["no answer at all", null, { status: "done", detail: HELD, voteWait: true }],
  ["its offer still waiting", "proposed", { status: "done", detail: HELD, voteWait: true }],
  ["its decline", "cancelled", { status: "failed", detail: "Theo did not trade iron_ingot" }],
] as const) {
  test(`an ask to a partner whose answer a vote holds, ${ended}: ${state === "cancelled" ? "its no stands" : "no miss and no refusal is kept"}`, async () => {
    using t = looking(theoAt(10), { ...OUR_BOT, village: villageVoting(HELD, { vote: true }) });
    t.chat.reply(OPEN);
    const asks = new TradeAsks();
    const trade = state === null ? null : { state, give: [], get: [] } as unknown as Trade;
    const result = await t.fake.settle(tradeRoutine({
      runtime: t.runtime, signal: t.controller.signal, partner: "Theo", talks: t.talks,
      context: { runtime: t.runtime, body: new Body(t.runtime, () => undefined, INSTANT_TYPING), signal: t.controller.signal, self: "Ayla" },
      openFacts: { activity: "idle", lately: [], lastFailed: null }, limits: { ...limits, talkRange: 32 },
      since: t.now(), sinceMonotonic: t.now(), wallNow: t.now, want: ["iron_ingot"], asks, trades: { tradeOfAskWith: () => trade, owed: () => [] },
    }), 200_000, 500);
    assert.deepEqual(result, expected);
    assert.equal(asks.refused.isRefused("Theo", ["iron_ingot"], t.now()), state === "cancelled");
    // A miss already kept would make this one a refusal.
    asks.refused.missed("Theo", ["iron_ingot"], t.now());
    assert.equal(asks.refused.isRefused("Theo", ["iron_ingot"], t.now()), state === "cancelled");
  });
}

/**
 * The clock of a running agent: each sleep moves the clock on, then looks at the talks, which is what ends a silent or
 * capped one. `beforeLook` runs once, at the first look (the partner's answer, say). The controller reads the same clock.
 */
function ticking(t: ReturnType<typeof setup>, beforeLook: () => void = () => undefined): Clock {
  let looked = false;
  return {
    now: t.clock.now,
    sleep: async (ms, signal) => {
      if (!looked) { looked = true; beforeLook(); }
      await t.clock.sleep(ms, signal);
      await t.talks.tick(await t.runtime.status(), signal);
    },
  };
}

test("a whispered proposal to a partner out of earshot is not waited for: the talk the partner answers runs to its silence and reads done, with no walk or follow", async () => {
  const t = setup(true, THEO_FAR, { village: villageOffering(true) });
  t.chat.reply(PROPOSE, { gist: "Talked." });
  const result = await t.run({ clock: ticking(t, () => t.talks.heard("Theo", "Yes, let us do that.", ["Ayla"], "whisper")) });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /^talked with Theo/u);
  assert.equal(t.spoken[0]?.shout, false, "the proposal is whispered, not shouted");
  assert.equal(t.talks.current, null, "the routine reports only once the talk is over");
  assert.deepEqual(t.ended.map((e) => e.reason), ["silence"], "the talk ended by its silence");
  assert.equal(t.ended[0]?.lines, 2, "the opening and the partner's answer are the two lines");
  assert.deepEqual(t.runtime.submitted.map((call) => call.tool), [], "no walk, no follow");
});

for (const [whose, village, expected] of [
  ["a real silence fails as any talk", villageOffering(true), NO_ANSWER],
  ["one a vote holds is done with that fact", villageVoting(HELD, { vote: true }), { status: "done", detail: HELD, voteWait: true }],
] as const) {
  test(`a whispered proposal nobody answers ends by the silence: ${whose}`, async () => {
    const t = setup(true, THEO_FAR, { village });
    t.chat.reply(PROPOSE, { gist: "Talked." });
    const result = await t.run({ clock: ticking(t) });
    assert.deepEqual(result, expected);
    assert.equal(t.talks.current, null, "the routine reports only once the talk is over");
    assert.deepEqual(t.ended.map((e) => e.reason), ["silence"], "the talk ended by its silence");
    assert.deepEqual(t.runtime.submitted.map((call) => call.tool), [], "no walk, no follow");
  });
}

test("a vote over before the line is said excuses no silence: the partner that then says nothing did not answer", async () => {
  const open = { vote: true };
  const t = setup(false, theoAt(90), { ...OUR_BOT, village: villageVoting(HELD, open) });
  const release = t.chat.hold();
  t.chat.reply(OPEN, { gist: "He said nothing." });
  const running = t.run({ clock: ticking(t) });
  await until(() => t.chat.requests.length === 1);
  open.vote = false;
  release();
  assert.deepEqual(await running, NO_ANSWER);
  assert.equal(t.spoken.length, 1, "the line was said, after the vote");
});

test("a whispered talk the partner keeps alive is ended by the routine at its minutes cap", async () => {
  const t = setup(true, THEO_FAR, { village: villageOffering(true) });
  t.chat.reply(PROPOSE, { gist: "Talked." });
  const started = t.now();
  const clock: Clock = { now: t.clock.now, sleep: async (ms, signal) => {
    await t.clock.sleep(ms, signal);
    if (t.talks.current !== null) t.talks.heard("Theo", "still here", ["Ayla"], "whisper");
    await t.talks.tick(await t.runtime.status(), signal);
  } };
  assert.equal((await t.run({ clock })).status, "done");
  assert.deepEqual(t.ended.map((e) => e.reason), ["cap"], "the routine ends the talk at its minutes cap");
  assert.ok(t.now() - started >= limits.maxMinutes * 60_000, "the cap is reached only after the minutes bound");
});

test("an abort while a whispered talk is waited for stops the routine and leaves the talk open", async () => {
  const t = setup(true, THEO_FAR, { village: villageOffering(true) });
  t.chat.reply(PROPOSE);
  assert.deepEqual(await t.run({ clock: ticking(t, () => t.controller.abort()) }), { status: "stopped" });
  assert.notEqual(t.talks.current, null, "the talk is left open for the next routine");
});

for (const [where, players] of [["out of earshot", THEO_FAR], ["within earshot", theoAt(3)]] as const) {
  test(`a whisper of a partner ${where} that opens the talk while the model thinks: the routine says no line of its own and reads talked, not "nothing to say"`, async () => {
    const t = setup(true, [...players], { village: villageOffering(true) });
    const release = t.chat.hold();
    t.chat.reply(PROPOSE, { gist: "Talked." });
    const running = t.run({ clock: ticking(t) });
    await until(() => t.chat.requests.length === 1);
    t.talks.heard("Theo", "Ayla, shall we live together?", ["Ayla"], "whisper");
    release();
    const result = await running;
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.match(result.status === "done" ? result.detail : "", /^talked with Theo/u);
    assert.deepEqual(t.spoken, []);
  });
}

// What the code does now, no spec decides it: `fromHere` is read before the walk a proposable move asks for.
test("words carry to a bot partner 90 blocks away that a move can be proposed to: no walk, no call and no own turn, the proposal is said once from where the bot stands, not shouted, and unanswered it fails as any talk from here (the join of main's fromHere and the collaboration track's walk to a partner it can propose to)", async () => {
  const t = setup(false, theoAt(90), { ...OUR_BOT, village: villageOffering(true) });
  t.chat.reply(PROPOSE);
  const walkLogs: string[] = [];
  const result = await t.run({ clock: ticking(t), log: (line) => walkLogs.push(line) });
  assert.deepEqual(t.runtime.submitted.map((call) => call.tool), [], "no walk, no follow");
  assert.deepEqual(walkLogs, [], "neither the walk nor the call is announced");
  assert.deepEqual(t.spoken, [{ text: PROPOSE.say, shout: false }]);
  assert.equal(t.chat.requests.length, 1, "the opening only: no own turn, no gist");
  assert.deepEqual([result, t.ended], [NO_ANSWER, [{ reason: "silence", lines: 1 }]]);
});

test("an invitation the village votes on first is a step done, though no talk opened", async () => {
  const village: ControllerDeps["village"] = { ...villageOffering(true)!, speaking: () => ({ say: "", whisper: false, asking: Promise.resolve() }) };
  const t = setup(true, theoAt(3), { village });
  t.chat.reply(PROPOSE);
  const result = await t.run({ clock: t.clock });
  assert.deepEqual(result, { status: "done", detail: "put inviting Theo to a vote of your village" });
  assert.deepEqual([t.spoken, t.talks.current], [[], null]);
});

test("a shouted call, with a village that could propose but no proposal in the opening, is waited for as before: did not come", async () => {
  const t = setup(true, THEO_FAR, { village: villageOffering(true) });
  t.chat.reply(OPEN);
  const result = await t.run({ clock: t.clock });
  assert.deepEqual(result, { status: "failed", detail: "Theo did not come", reason: "did_not_come" });
  assert.equal(t.spoken[0]?.shout, true, "the call is shouted");
  assert.equal(t.talks.current, null, "the record ended out_of_range");
});

/**
 * The status reads of the routine see `players` once a navigate is submitted: the partner has come up with the walk
 * (or gone out of sight during it). The runtime fake answers the walk itself.
 */
function playersOnceWalking(t: ReturnType<typeof setup>, players: FakeRuntime["snapshot"]["players"]): void {
  const status = t.runtime.status.bind(t.runtime);
  t.runtime.status = async () => {
    const snapshot = await status();
    return t.runtime.submitted.some((call) => call.tool === "navigate") ? { ...snapshot, players } : snapshot;
  };
}

// Collaboration move-in, Task 9c: a partner beyond talk range that a move can be proposed to is walked to, not called.
test("a partner beyond talk range that a move can be proposed to is walked to before the opening: no shout", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(100), { village: villageOffering(true) });
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN);
  playersOnceWalking(t, theoAt(3));
  const running = t.run();
  await advanceUntil(fake, () => t.runtime.submitted.some((call) => call.tool === "navigate"));
  assert.equal(t.spoken.length, 0, "no line is spoken before the walk");
  await advanceUntil(fake, () => t.talks.current !== null);
  assert.equal(t.spoken[0]?.shout, false, "the opening is said close by, not shouted");
  t.talks.said(true);
  const result = await fake.settle(running, 5_000);
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /^talked with Theo/u);
});

test("a walk to a proposable partner that is refused: one shouted call, then did not come", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(100), { village: villageOffering(true) });
  // Not a lost body (`RUNTIME_UNAVAILABLE`, which is thrown as a restart): a refusal of the walk itself.
  t.runtime.refuseNext = { state: "refused", code: "NAVIGATION_TARGET_UNSUPPORTED", error: "No walk ends there.", activeActionId: null, unretrievedActionId: null };
  t.chat.reply(OPEN);
  const result = await fake.settle(t.run(), 70_000);
  assert.deepEqual(result, { status: "failed", detail: "Theo did not come", reason: "did_not_come" });
  assert.equal(t.spoken.length, 1, "one shouted line");
  assert.equal(t.spoken[0]?.shout, true);
  assert.equal(t.runtime.refuseNext, null, "the walk was asked and refused");
});

test("a walk to a proposable partner that a reflex cancels: one shouted call, then did not come, no follow", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(100), { village: villageOffering(true) });
  t.runtime.failNext.navigate = { error: "the body was taken", status: "cancelled" };
  t.chat.reply(OPEN);
  const result = await fake.settle(t.run(), 70_000);
  assert.deepEqual(result, { status: "failed", detail: "Theo did not come", reason: "did_not_come" });
  assert.equal(t.spoken.length, 1);
  assert.equal(t.spoken[0]?.shout, true);
  assert.deepEqual(t.runtime.submitted.map((call) => call.tool), ["navigate"], "no follow_player");
});

test("an abort during the walk to a proposable partner stops the routine: no line, and no call decided after it", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(100), { village: villageOffering(true) });
  t.runtime.durations.navigate = 1_000_000;
  t.chat.reply(OPEN);
  const logged: string[] = [];
  const running = t.run({ log: (line) => logged.push(line) });
  await advanceUntil(fake, () => t.runtime.submitted.length > 0);
  t.controller.abort();
  assert.deepEqual(await fake.settle(running, 5_000), { status: "stopped" });
  assert.deepEqual(t.spoken, []);
  // The walk ended by the abort: the routine does not read the move again and decide to call (a line read after the abort).
  assert.deepEqual(logged.filter((line) => line.includes("not reached")), [], "no 'not reached: calling' decision after the abort");
});

test("a move no longer proposable once the walk ends is not called for", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  let walked = (): boolean => false;
  const t = setup(true, theoAt(100), { village: {
    chatInput: () => ({ facts: "Theo's facts.", offered: false, proposable: !walked() }),
    speaking: (decision) => ({ say: decision.say, whisper: true }),
    underVote: () => undefined,
    silentByVote: () => null,
  } });
  walked = () => t.runtime.submitted.some((call) => call.tool === "navigate");
  t.runtime.failNext.navigate = { error: "no path" };
  t.chat.reply(OPEN);
  const result = await fake.settle(t.run(), 70_000);
  assert.equal(t.spoken.length, 0, "no call");
  assert.equal(result.status, "failed");
});

test("a partner who goes out of sight while the walk runs is called and waited for, with no follow", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(100), { village: villageOffering(true) });
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN);
  playersOnceWalking(t, THEO_FAR);
  const result = await fake.settle(t.run(), 70_000);
  assert.deepEqual(result, { status: "failed", detail: "Theo did not come", reason: "did_not_come" });
  assert.equal(t.spoken.length, 1);
  assert.equal(t.spoken[0]?.shout, true, "the call is shouted");
  assert.deepEqual(t.runtime.submitted.map((call) => call.tool), ["navigate"], "no follow_player");
});

// Beyond talk range and not walked to: a trade opening, or no move that can be proposed.
const beyondCases: [string, ControllerDeps["village"], { kind: "trade"; want: string[]; offer: [] } | undefined][] = [
  ["a trade opening", villageOffering(true), { kind: "trade", want: ["dirt"], offer: [] }],
  ["no move that can be proposed", villageOffering(true, false), undefined],
];
for (const [why, village, intent] of beyondCases) {
  test(`${why} beyond talk range is called, not walked to: one shout, did not come, no navigate`, async () => {
    const fake = createFakeClock({ mode: "mocked" });
    using _timers = fake.install();
    const t = setup(true, theoAt(100), { village });
    t.chat.reply(OPEN);
    const result = await fake.settle(t.run(intent === undefined ? {} : { intent }), 70_000);
    assert.deepEqual(result, { status: "failed", detail: "Theo did not come", reason: "did_not_come" });
    assert.equal(t.spoken.length, 1);
    assert.equal(t.spoken[0]?.shout, true, "the call is shouted");
    assert.deepEqual(t.runtime.submitted.map((call) => call.tool), [], "no walk");
  });
}

// The talk range edge (64 blocks, Manhattan): at 64 the partner is still in talk range, so no call; at 65 a call goes out
// unless a move can be proposed to them, then they are walked to first.
// `arrive` is where the walk leaves Theo: still at the edge (64, read again after the walk and not called), or up close (3).
const edgeCases: [string, number, boolean, "walk" | "call", number][] = [
  ["at talk range (64), a move can be proposed", 64, true, "walk", 64],
  ["at talk range (64), no move can be proposed", 64, false, "walk", 64],
  ["one past talk range (65), a move can be proposed", 65, true, "walk", 3],
  ["one past talk range (65), no move can be proposed", 65, false, "call", 65],
];
for (const [why, x, proposable, how, arrive] of edgeCases) {
  test(`${why}: ${how === "walk" ? "walked to first, no shout, opened close by" : "one shout, did not come, no navigate"}`, async () => {
    const fake = createFakeClock({ mode: "mocked" });
    using _timers = fake.install();
    const t = setup(true, theoAt(x), { village: villageOffering(true, proposable) });
    t.chat.reply(OPEN);
    if (how === "call") {
      const result = await fake.settle(t.run(), 70_000);
      assert.deepEqual(result, { status: "failed", detail: "Theo did not come", reason: "did_not_come" });
      assert.equal(t.spoken.length, 1, "one line");
      assert.equal(t.spoken[0]?.shout, true, "the call is shouted");
      assert.deepEqual(t.runtime.submitted.map((call) => call.tool), [], "no walk");
      return;
    }
    t.runtime.durations.navigate = 5;
    playersOnceWalking(t, theoAt(arrive));
    const running = t.run();
    await advanceUntil(fake, () => t.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.equal(t.spoken.length, 0, "no line is spoken before the walk");
    await advanceUntil(fake, () => t.talks.current !== null);
    assert.equal(t.spoken[0]?.shout, false, "the opening is said close by, not shouted");
    t.talks.said(true);
    const result = await fake.settle(running, 5_000);
    assert.equal(result.status, "done");
  });
}

test("a walk without a proposable move that ends out of talk range opens as today: one line, then follow", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(30), { village: villageOffering(true, false) });
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN);
  // Out of sight from the walk until the talk is open (the opening's own line), then back in view for the follow.
  const status = t.runtime.status.bind(t.runtime);
  t.runtime.status = async () => {
    const snapshot = await status();
    const walking = t.runtime.submitted.some((call) => call.tool === "navigate") && t.talks.current === null;
    return walking ? { ...snapshot, players: THEO_FAR } : snapshot;
  };
  const running = t.run();
  // The walk is one navigate; the follow that comes after it is a navigate too (the follow skill walks to the partner).
  await advanceUntil(fake, () => t.runtime.submitted.length >= 2);
  assert.deepEqual(t.runtime.submitted.slice(0, 2).map((call) => call.tool), ["navigate", "navigate"]);
  assert.equal(t.spoken.length, 1, "one opening line");
  t.talks.end("out_of_range");
  assert.equal((await fake.settle(running, 20_000)).status, "done");
});

/**
 * A partner called over, out of sight at the call and in view from the clock's second look on, after `beforeArrive` ran
 * once (what they say as they come, say, or the model slot going busy).
 */
function callClock(t: ReturnType<typeof setup>, fake: FakeClock, beforeArrive: () => void = () => undefined): Clock & { readonly looks: () => number } {
  let looks = 0;
  return {
    now: t.clock.now,
    looks: () => looks,
    sleep: async (ms, signal) => {
      looks += 1;
      if (looks === 2) { beforeArrive(); t.runtime.snapshot = { ...t.runtime.snapshot, players: theoAt(6) }; }
      await fake.sleep(ms, signal);
    },
  };
}

// Collaboration move-in, Task 9e: once together, the bot has its own turn to ask.
test("a called partner who has come gets the bot's own turn: one more opening beside them, with the line said so far, whispered when a move is proposed", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, THEO_FAR, { village: villageOffering(true), free: () => true });
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN, PROPOSE);
  const running = t.run({ clock: callClock(t, fake) });
  await advanceUntil(fake, () => t.spoken.length === 2, 10_000);
  const turn = JSON.stringify(t.chat.requests[1]);
  assert.doesNotMatch(turn, /You want to call over/u, "the turn is beside them, not a call");
  assert.match(turn, /You called them over and they have come\./u);
  assert.match(turn, /Said so far/u);
  assert.match(turn, /Theo! Got a minute\?/u, "the call's line is said so far");
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
  assert.deepEqual(t.spoken.map((line) => [line.text, line.shout]), [["Theo! Got a minute?", true], ["Theo, shall we live together?", false]]);
});

test("a line the partner says as they come is among the said lines of the turn", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, THEO_FAR, { village: villageOffering(true), free: () => true });
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN, PROPOSE);
  const running = t.run({ clock: callClock(t, fake, () => t.talks.heard("Theo", "I'm here!", ["Ayla"], "chat")) });
  await advanceUntil(fake, () => t.spoken.length === 2, 10_000);
  assert.match(JSON.stringify(t.chat.requests[1]), /I'm here!/u);
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
});

test("a turn that finds the model busy on arrival is said once the slot frees within 45 s", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  let free = true;
  const t = setup(true, THEO_FAR, { village: villageOffering(true), free: () => free });
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN, PROPOSE);
  const running = t.run({ clock: callClock(t, fake, () => { free = false; fake.after(5_000, () => { free = true; }); }) });
  await advanceUntil(fake, () => t.spoken.length === 2, 10_000);
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
  assert.equal(t.spoken.length, 2, "the turn was said after the wait");
});

test("a turn whose model stays busy for 45 s says nothing, logs why, and the talk goes on", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  let free = true;
  const t = setup(true, THEO_FAR, { village: villageOffering(true), free: () => free });
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN, PROPOSE);
  const running = t.run({ clock: callClock(t, fake, () => { free = false; }) });
  await advanceUntil(fake, () => t.logs.some((line) => line.includes("own turn: nothing said (model busy)")), 60_000);
  assert.equal(t.chat.requests.length, 1, "no turn was asked");
  assert.equal(t.spoken.length, 1, "only the call");
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
});

test("a partner walked up to in no talk gets the bot's own turn, with the line they said during the walk", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(100), { village: villageOffering(true), free: () => true });
  t.runtime.durations.navigate = 5;
  t.chat.reply(PROPOSE);
  // Walked up close: within the opening distance, where the own turn is asked (a walk that ends further off is not a turn).
  playersOnceWalking(t, theoAt(3));
  const running = t.run();
  await advanceUntil(fake, () => t.runtime.submitted.some((call) => call.tool === "navigate"));
  t.talks.heard("Theo", "Ayla, look at this!", ["Ayla"], "chat");
  await advanceUntil(fake, () => t.spoken.length === 1, 10_000);
  assert.equal(t.chat.requests.length, 1, "one opening, the turn: no call and no second opening");
  assert.match(JSON.stringify(t.chat.requests[0]), /Ayla, look at this!/u);
  assert.doesNotMatch(JSON.stringify(t.chat.requests[0]), /You want to call over|You called them over/u);
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
});

test("a walked-up friend's own turn that goes to the village's vote says nothing to them, and the step is no failure", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const village: ControllerDeps["village"] = { ...villageOffering(true)!, speaking: () => ({ say: "", whisper: false, asking: Promise.resolve() }) };
  const t = setup(true, theoAt(100), { village, free: () => true });
  t.runtime.durations.navigate = 5;
  t.chat.reply(PROPOSE);
  playersOnceWalking(t, theoAt(3));
  const running = t.run();
  await advanceUntil(fake, () => t.runtime.submitted.some((call) => call.tool === "navigate"));
  t.talks.heard("Theo", "Ayla, look at this!", ["Ayla"], "chat");
  await advanceUntil(fake, () => t.logs.some((line) => line.startsWith("conversation: own turn answer")), 10_000);
  assert.deepEqual(t.spoken, [], "nothing said beside the vote");
  assert.ok(t.logs.some((line) => line.includes("own turn: nothing said (the proposal went to the vote)")), t.logs.join("\n"));
  assert.equal(t.chat.requests.length, 1, "one opening asked, not a second one after the vote");
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
});

test("no turn when no move can be proposed to a called partner who has come", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, THEO_FAR, { village: villageOffering(true, false) });
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN);
  const clock = callClock(t, fake);
  const running = t.run({ clock });
  // Past the arrival: the routine has read them at their position and gone on to follow.
  await advanceUntil(fake, () => clock.looks() >= 3, 10_000);
  assert.equal(t.spoken.length, 1, "only the call");
  assert.equal(t.chat.requests.length, 1, "no second opening");
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
});

test("no turn when the talk with the partner was already open before the call", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, THEO_FAR, { village: villageOffering(true), free: () => true });
  t.runtime.durations.navigate = 5;
  t.talks.heard("Theo", "Hi Ayla!", ["Ayla"], "chat");
  t.chat.reply(PROPOSE);
  const clock = callClock(t, fake);
  const running = t.run({ clock });
  await advanceUntil(fake, () => clock.looks() >= 3, 10_000);
  assert.equal(t.chat.requests.length, 0, "the talk was theirs: no call, no turn");
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
});

test("a talk that ends while the own turn waits is not opened again: the step reads as talked", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  let free = true;
  const t = setup(true, THEO_FAR, { village: villageOffering(true), free: () => free });
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN, PROPOSE);
  // The model is busy as the partner comes, and the talk ends a second into the turn's wait (the turn starts 2 s after the call's look).
  const running = t.run({ clock: callClock(t, fake, () => { free = false; fake.after(3_000, () => { t.talks.said(true); free = true; }); }) });
  const outcome: { status?: string } = {};
  void running.then((r) => { outcome.status = r.status; });
  await fake.advance(20_000, SLICE_MS);
  assert.equal(t.spoken.length, 1, "only the call: no second opening after the talk ended");
  assert.equal(openingCalls(t.chat), 1, "the turn was never asked: the talk ended while it waited");
  assert.equal(outcome.status, "done");
});

test("a walk-up talk that ends while the own turn waits is not opened again: the step reads as talked", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  let free = true;
  const t = setup(true, theoAt(100), { village: villageOffering(true), free: () => free });
  t.runtime.durations.navigate = 5;
  t.chat.reply(PROPOSE);
  playersOnceWalking(t, theoAt(3));
  const running = t.run();
  await advanceUntil(fake, () => t.runtime.submitted.some((call) => call.tool === "navigate"));
  t.talks.heard("Theo", "Ayla, look at this!", ["Ayla"], "chat");
  free = false;
  fake.after(2_000, () => { t.talks.said(true); free = true; });
  const outcome: { status?: string } = {};
  void running.then((r) => { outcome.status = r.status; });
  await fake.advance(20_000, SLICE_MS);
  assert.equal(t.spoken.length, 0, "nothing said: the talk ended while the turn waited");
  assert.equal(openingCalls(t.chat), 0, "no opening after the talk ended");
  assert.equal(outcome.status, "done");
});

test("a talk opened during the walk, then the partner out of range: no call was made, so no turn says one was", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(100), { village: villageOffering(true), free: () => true });
  t.runtime.durations.navigate = 5;
  t.chat.reply(PROPOSE);
  // Theo stays out of talk range through the walk (proposable, so it is not called), then comes within the opening distance.
  let at = 100;
  const status = t.runtime.status.bind(t.runtime);
  t.runtime.status = async () => {
    const snapshot = await status();
    return t.runtime.submitted.some((call) => call.tool === "navigate") ? { ...snapshot, players: theoAt(at) } : snapshot;
  };
  const clock: Clock = { now: t.clock.now, sleep: async (ms, signal) => { at = 6; await fake.sleep(ms, signal); } };
  const running = t.run({ clock });
  await advanceUntil(fake, () => t.runtime.submitted.some((call) => call.tool === "navigate"));
  t.talks.heard("Theo", "Ayla, look at this!", ["Ayla"], "chat");
  await fake.advance(10_000, SLICE_MS);
  const asked = t.chat.requests.map((request) => JSON.stringify(request));
  assert.equal(asked.filter((text) => /You called them over/u.test(text)).length, 0, "no call was made, so no turn says one was");
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
});

test("no turn when the talk with the partner was already open before the walk", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, theoAt(100), { village: villageOffering(true), free: () => true });
  t.runtime.durations.navigate = 5;
  t.talks.heard("Theo", "Hi Ayla!", ["Ayla"], "chat");
  t.chat.reply(PROPOSE);
  playersOnceWalking(t, theoAt(3));
  const running = t.run();
  await advanceUntil(fake, () => t.runtime.submitted.some((call) => call.tool === "navigate"));
  await fake.advance(10_000, SLICE_MS);
  assert.equal(t.chat.requests.length, 0, "the talk was theirs before the walk: no turn");
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
});

test("a turn whose answer does not open is logged and nothing is said", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = setup(true, THEO_FAR, { village: villageOffering(true), free: () => true });
  t.runtime.durations.navigate = 5;
  t.chat.reply(OPEN, { ...PROPOSE, open: false });
  const running = t.run({ clock: callClock(t, fake) });
  await advanceUntil(fake, () => t.logs.some((line) => line.startsWith("conversation: own turn: nothing said")), 10_000);
  assert.ok(t.logs.includes("conversation: own turn: nothing said (open is false)"), `logged: ${t.logs.join(" | ")}`);
  assert.equal(t.spoken.length, 1, "only the call was said");
  t.talks.said(true);
  assert.equal((await fake.settle(running, 5_000)).status, "done");
});

// The reason the model reads is true: "had nothing to say" is only a model that declined (review 2026-12-26).
test("an opening whose call failed says so, not that there was nothing to say", async () => {
  const t = setup(true, theoAt(3));
  t.chat.reply("not json", "still not", "nor this");
  assert.deepEqual(await t.run(), { status: "failed", detail: "could not open a talk with Theo (my opening line could not be written)", reason: "no_talk" });
});

test("an opening overtaken by another's talk names that talk", async () => {
  const t = setup(true, theoAt(3));
  t.chat.reply(OPEN);
  const release = t.chat.hold();
  const running = t.run();
  await until(() => t.chat.requests.length === 1);
  t.talks.heard("Cleo", "Ayla, got a minute?", ["Ayla"], "chat", true);
  release();
  assert.deepEqual(await running, { status: "failed", detail: "could not open a talk with Theo (a talk with Cleo began)", reason: "no_talk" });
});

test("a chance opening that fails leaves the deliberate opening's reason alone", async () => {
  const t = setup(true, theoAt(3));
  t.chat.reply("not json", "still not", "nor this");
  assert.equal(await t.talks.maybeOpen({ snapshot: t.runtime.snapshot, activity: "idle", lately: [], lastFailed: null, busy: false }, t.controller.signal), false);
  assert.equal(t.talks.openRefusal, null);
});
