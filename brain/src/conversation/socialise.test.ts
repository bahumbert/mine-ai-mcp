import assert from "node:assert/strict";
import test from "node:test";
import { Body, INSTANT_TYPING } from "../body.ts";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { FakeRuntime, scriptedMind, testPersona, until } from "../testing.ts";
import { TradeAsks, tradeRoutine } from "../relations/trading.ts";
import { ConversationBudget, ConversationController } from "./controller.ts";
import { monotonicClock, pickPartner, realClock, socialise, type Clock } from "./socialise.ts";

const OPEN = { open: true, to: ["Theo"], topic: "the mine", length: "medium", say: "Theo! Got a minute?" };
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

/** `bots`: the names that are bots of this brain (the others are players); `talkRange` 32 is what a server with no chat distance has. */
function setup(localized: boolean, players: FakeRuntime["snapshot"]["players"], { bots = [], talkRange = limits.talkRange, fake, waiting = () => false }: { readonly bots?: readonly string[]; readonly talkRange?: number; readonly fake?: FakeClock; readonly waiting?: () => boolean } = {}) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players };
  const { chat, mind } = scriptedMind();
  const spoken: { text: string; shout: boolean }[] = [];
  let now = 1_000_000;
  /** The controller's time: the fake clock's when the test runs on one. */
  const time = (): number => fake?.now() ?? now;
  // The wall time is `now + wall.offset`: a test steps the wall clock by moving the offset.
  const wall = { offset: 0 };
  // Free for the opening call; once a talk runs the queue is "full", so its end takes the topic as the gist.
  const budget = new ConversationBudget(2);
  const talks = new ConversationController({
    self: "Ayla", persona: testPersona(), mind, budget, modelFree: () => talks.current === null, talkRange, localized, isAgent: (name) => bots.includes(name),
    random: () => 0, now: time, wallNow: () => time() + wall.offset, speak: async (text, _to, _whisperTo, shout) => { spoken.push({ text, shout }); }, journal: () => undefined,
    memorize: () => undefined, log: () => undefined, history: () => [], waitingFrom: () => waiting(),
  });
  const clock: Clock = { now: () => now, sleep: async (ms) => { now += ms; } };
  const controller = new AbortController();
  const run = (extra: { clock?: Clock; signal?: AbortSignal; openWaitMs?: number; since?: number; trade?: boolean } = {}) => {
    const intent = extra.trade === true ? TRADE_INTENT : undefined;
    // As `tradeRoutine` does before its talk: the controller holds the ask until a line says it.
    if (intent !== undefined) talks.carryIntent("Theo", intent);
    return socialise({
      runtime, signal: extra.signal ?? controller.signal, partner: "Theo", talks,
      context: { runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: controller.signal, self: "Ayla" },
      openFacts: { activity: "idle", lately: [], lastFailed: null, ...(intent !== undefined && { intent }) }, limits: { ...limits, talkRange }, since: extra.since ?? 0, ...(extra.openWaitMs !== undefined && { openWaitMs: extra.openWaitMs }), ...(extra.clock !== undefined && { clock: extra.clock }),
    });
  };
  return { runtime, chat, talks, spoken, clock, run, controller, budget, wall, now: time };
}

const theoAt = (x: number) => [{ username: "Theo", position: { x, y: 64, z: 0 } }];

test("pickPartner prefers the named partner, then the nearest, then the first", () => {
  const snapshot = { ...new FakeRuntime().snapshot, players: [{ username: "Bruno", position: { x: 5, y: 64, z: 0 } }, { username: "Theo", position: { x: 40, y: 64, z: 0 } }] };
  assert.equal(pickPartner("go and chat with Theo", ["Bruno", "Theo"], snapshot), "Theo");
  assert.equal(pickPartner("have a chat", ["Theo", "Bruno"], snapshot), "Bruno");
  assert.equal(pickPartner("have a chat", ["Vex", "Cleo"], snapshot), "Vex");
  assert.equal(pickPartner("have a chat", [], snapshot), null);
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
function looking(players: FakeRuntime["snapshot"]["players"], options: { readonly bots?: readonly string[]; readonly talkRange?: number; readonly waiting?: () => boolean } = OUR_BOT, localized = false) {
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
