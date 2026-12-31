// A work answer's line is public chat: it passes the family check before it is said (review 2026-12-31, brain-chat 1).
// Both callers: a hit's answer (the step never waits) and an order's answer after a stock refusal (checked, then said).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { clockUntil, onClock, say } from "./agent-fixtures.test.ts";
import { ayla, carrying, finished, give, stepEvents, strangerRated } from "./consent-fixtures.test.ts";
import { FETCH, HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";

const UNFIT_CHECK = { job_unfit: false, say_unfit: true, why: "an insult" };
const FIT_CHECK = { job_unfit: false, say_unfit: false, why: "" };
const WARNING = "Stay back, Bob.";
const WARNED = { ...HOME, say: WARNING };

type Hit = ReturnType<typeof setup>;
const hitDecided = (h: Hit) => h.situations().some((event) => event.event === "decided" && event.situation === "hit");
const walked = (h: Hit) => h.runtime.submitted.some((call) => call.tool === "navigate");

/** An agent at its own work, hit by Bob; the model's answer to the hit walks home with a warning. */
async function hitByBob(h: Hit): Promise<void> {
  ordinary(h);
  h.action.reply(FETCH, WARNED);
  await h.start();
  h.runtime.hurtEvents.push({ attacker: "Bob", direct: null, kind: "player_attack", near: [], at: 1 });
}

// The unread check, the model away, the log lines and the rule off are `second-look.test.ts`'s (`mayBeSaid`).
test("a hit answer's unfit line is not said, and the step still runs", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.chat.checkReply(UNFIT_CHECK);
  try {
    await hitByBob(h);
    await reaches(clock, () => walked(h) && h.chat.checks.length === 1);
    await flush();
    assert.deepEqual(h.runtime.said, []);
  } finally { await h.stop(); }
});

test("a hit's step is applied while the line's check is still open, and the line is said once it passes", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const release = h.chat.holdCheck();
  try {
    await hitByBob(h);
    await reaches(clock, () => walked(h));
    assert.deepEqual([h.chat.checks.length, h.runtime.said], [1, []], "the check is open: nothing said yet");
    release();
    await flush();
    assert.deepEqual(h.runtime.said, [WARNING]);
  } finally { release(); await h.stop(); }
});

test("a hit answer's line whose run ends before the verdict is not said", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const release = h.chat.holdCheck();
  try {
    await hitByBob(h);
    await reaches(clock, () => hitDecided(h) && h.chat.checks.length === 1);
    await h.stop();
    release();
    await flush();
    assert.deepEqual(h.runtime.said, []);
  } finally { release(); await h.stop(); }
});

const LINE = "Not for free. A trade?";
const ORDER = { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "give me 10 logs" };
const WALK = { thought: "Walk off.", step: { skill: "go_to", x: 2, y: 64, z: 0 }, say: LINE };

/** Ayla, ordered by a stranger to give what the stock rule refuses: the work answers after it may carry a line. */
function refusedOrder(t: Parameters<typeof ayla>[0]) {
  return ayla(t, carrying(40), strangerRated(0), { obeyRandom: () => 0 });
}

/** Mia's order reaches Ayla, on the mocked clock. */
const order = (clock: FakeClock, f: ReturnType<typeof refusedOrder>, text = "give me 10 logs") => clock.settle(f.agent.handle(say("Mia", `Ayla, ${text}`)), 10_000);

test("an order's fit line is checked, said once, and no narration follows", onClock(async (clock, scope) => {
  const f = refusedOrder(scope);
  f.chat.reply(ORDER);
  f.action.reply(give(10), { give_up: "no", say: LINE });
  await order(clock, f);
  await clockUntil(clock, () => f.runtime.said.includes(LINE) && finished(f.events).length === 1);
  assert.equal(f.runtime.said.filter((said) => said === LINE).length, 1);
  assert.equal(f.chat.checks.length, 2, "the order's ack and the line");
  assert.equal(f.chat.requests.length, 1, "no narration");
}));

for (const [end, answer] of [["give_up", { give_up: "no", say: LINE }], ["done", { done: "nothing given", say: LINE }]] as const) {
  test(`an order ended by ${end} with an unfit line: the line is not said and the narration tells the player`, onClock(async (clock, scope) => {
    const f = refusedOrder(scope);
    f.chat.reply(ORDER, { say: "I kept my logs." }).checkReply(FIT_CHECK, UNFIT_CHECK);
    f.action.reply(give(10), answer);
    await order(clock, f);
    await clockUntil(clock, () => f.runtime.said.includes("I kept my logs."));
    assert.equal(f.runtime.said.includes(LINE), false);
    assert.equal(finished(f.events).length, 1);
  }));
}

test("an order's unfit line on a step: not said, and the step runs", onClock(async (clock, scope) => {
  const f = refusedOrder(scope);
  f.chat.reply(ORDER, { say: "I walked off." }).checkReply(FIT_CHECK, UNFIT_CHECK);
  f.action.reply(give(10), WALK, { done: "walked" });
  await order(clock, f);
  await clockUntil(clock, () => finished(f.events).length === 1);
  assert.equal(f.runtime.said.includes(LINE), false);
  assert.equal(stepEvents(f.events)[1]?.outcome, "done", stepEvents(f.events)[1]?.detail);
}));

/** An order whose work line's check stays open: resolves once the check is asked; `release` answers it. */
async function orderWithOpenCheck(clock: FakeClock, f: ReturnType<typeof refusedOrder>): Promise<() => void> {
  f.chat.holdCheck()(); // the order's ack
  const release = f.chat.holdCheck();
  await order(clock, f);
  await clockUntil(clock, () => f.chat.checks.length === 2);
  return release;
}

test("an order replaced while its line is checked: nothing said or run then; resumed, the line is said once and the step runs once", onClock(async (clock, scope) => {
  const f = refusedOrder(scope);
  f.chat.reply(ORDER, { ...ORDER, say: "Sure.", request: "look around" }, { say: "Looked." }, { say: "Walked off." });
  f.action.reply(give(10), WALK, { done: "looked around" }, WALK, { done: "walked" });
  const release = await orderWithOpenCheck(clock, f);
  try {
    await order(clock, f, "look around");
    release();
    await clockUntil(clock, () => finished(f.events).length === 2);
    assert.equal(f.runtime.said.filter((said) => said === LINE).length, 1, "said once, by the resumed order");
    assert.equal(stepEvents(f.events).length, 2, "the refused give, then the walk once");
  } finally { release(); }
}));

test("a hit that arrives while an order's line is checked acts without waiting for the check", onClock(async (clock, scope) => {
  const f = refusedOrder(scope);
  f.chat.reply(ORDER);
  f.action.reply(give(10), WALK, HOME);
  const release = await orderWithOpenCheck(clock, f);
  try {
    f.runtime.hurtEvents.push({ attacker: "Tom", direct: null, kind: "player_attack", near: [], at: 1 });
    await clockUntil(clock, () => f.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.equal(f.runtime.said.includes(LINE), false);
  } finally { release(); }
}));

test("a hit decided while the order's work call runs is not held behind a check of that call's line", onClock(async (clock, scope) => {
  const f = refusedOrder(scope);
  f.action.hold()(); // the refused give
  const release = f.action.hold();
  f.chat.reply(ORDER);
  f.action.reply(give(10), HOME, WALK); // the hit's answer is read while the work call is held
  try {
    await order(clock, f);
    await clockUntil(clock, () => f.action.requests.length === 2);
    f.runtime.hurtEvents.push({ attacker: "Tom", direct: null, kind: "player_attack", near: [], at: 1 });
    await clockUntil(clock, () => f.action.requests.length === 3 && f.events.some((event) => event.kind === "situation" && event.event === "decided"));
    release();
    await clockUntil(clock, () => f.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.equal(f.chat.checks.length, 1, "the ack only: the dropped call's line is not checked");
  } finally { release(); }
}));

test("an order whose run stops while its line is checked is not finished and says nothing", onClock(async (clock, scope) => {
  const stops: (() => Promise<void>)[] = [];
  const f = refusedOrder({ after: (stop) => { stops.push(stop); scope.after(stop); } });
  f.chat.reply(ORDER);
  f.action.reply(give(10), { done: "nothing given", say: LINE });
  const release = await orderWithOpenCheck(clock, f);
  try {
    const stopped = stops[0]!();
    release();
    await clock.settle(stopped, 10_000);
    assert.equal(f.runtime.said.includes(LINE), false);
    assert.equal(finished(f.events).length, 0);
  } finally { release(); }
}));
