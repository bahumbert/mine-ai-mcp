// The pay-back clock of a paid trade waits while the bot that owes deals with a situation, on both sides, and a stop
// never cuts a toss from its credit (plan 2026-12-24-level6-f-fixes T2, gaps G1, G5, G8, G9).
import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import { FakeRuntime } from "../testing.ts";
import { type FakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { SITUATION_STOP } from "../actions.ts";
import { type Handoff, runHandoff } from "./handoff.ts";
import { type ItemCount, MINUTE_MS } from "./types.ts";
import { agreed, aylaPays, BREAD, contextOf, handoffOf, IRON, look, onMockedClock, pair, pass, spotAt, tradeOf, type Walker } from "./trade-pair-fixtures.test.ts";
import { MAX_PAUSE_MS } from "./pay-back-pause.ts";

const SHELTERING = "is sheltering until day";

const scores = (...walkers: Walker[]) => walkers.flatMap((w) => w.journal.flatMap((e) => (e.kind === "relation" ? [`${w.name}:${e.scoreKind}`] : [])));

async function shelter(t: { readonly ayla: Walker; readonly theo: Walker }, why: string | null = SHELTERING): Promise<void> {
  t.theo.relations.trades.busyWith(why);
  await look(t.theo);
  await t.ayla.relations.trades.settled();
}

test("G1, G9: a night over a paid trade: the wait ends told why, and in the morning the give walks to the told spot, then to the partner 30 blocks from it", onMockedClock(async (clock) => {
  const t = await agreed({ view: 20 });
  await aylaPays(t);
  assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.theo).state], ["i_gave", "they_gave"]);
  const waiting = t.ayla.relations.runHandoff(handoffOf(t.ayla, "await"), contextOf(t.ayla));
  await clock.advance(1_000);
  await shelter(t);
  const waited = await clock.settle(waiting, 10_000);
  assert.deepEqual(waited, { outcome: "done", detail: "Theo is sheltering until day: the trade stays and they hand over their side after; go on with your work" });
  const waits = t.ayla.handoffs.filter((h) => h.kind === "await").length;
  await pass(clock, t, 12);
  assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.theo).state], ["i_gave", "they_gave"], "the clock waits for the shelter");
  assert.equal(t.ayla.handoffs.filter((h) => h.kind === "await").length, waits, "no new wait while Theo shelters");
  t.move(t.ayla, 30);
  await shelter(t, null);
  t.theo.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "iron_ingot", dropped: 5 }], recipient: { collected: true, collectedCount: 5, settled: true }, effect: () => { t.theo.runtime.addItem("iron_ingot", -5); } });
  // Theo's walk ends only once Ayla waits again and has told where she is now.
  let release = (): void => {};
  const told = new Promise<void>((resolve) => { release = resolve; });
  const step = t.theo.runtime.wait.bind(t.theo.runtime);
  t.theo.runtime.wait = async (id) => { await told; const answer = await step(id); t.sync(); return answer; };
  t.theo.runtime.durations.navigate = 1;
  const giving = t.theo.relations.runHandoff(handoffOf(t.theo, "give"), contextOf(t.theo));
  await flush();
  await t.ayla.relations.trades.settled();
  await look(t.ayla);
  const again = t.ayla.relations.runHandoff(handoffOf(t.ayla, "await"), contextOf(t.ayla));
  await clock.advance(1_000);
  release();
  const given = await clock.settle(giving, 5 * MINUTE_MS);
  assert.equal(given.outcome, "done", given.detail);
  // The told spot, then the newer one; the walk after it is the give's own approach.
  assert.deepEqual(t.theo.runtime.submitted.filter((c) => c.tool === "navigate").map((c) => c.input.x).slice(0, 2), [0, 30]);
  t.ayla.runtime.addItem("iron_ingot", 5);
  await look(t.ayla);
  await clock.settle(again, MINUTE_MS);
  assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.theo).state], ["done", "done"]);
  assert.deepEqual(scores(t.ayla, t.theo).filter((s) => !s.endsWith("trade_done")), []);
}));

test("iron Ayla got herself during Theo's shelter is not his payment", onMockedClock(async (clock) => {
  const t = await agreed();
  await aylaPays(t);
  t.move(t.ayla, 300);
  await look(t.ayla);
  await shelter(t);
  await pass(clock, t, 12);
  t.ayla.runtime.addItem("iron_ingot", 5);
  await look(t.ayla);
  await look(t.ayla);
  assert.equal(tradeOf(t.ayla).state, "i_gave");
}));

test("a payment made while Theo shelters: Ayla takes her wait once he is back, not before", onMockedClock(async () => {
  const t = await agreed();
  const waits = () => t.ayla.handoffs.filter((h) => h.kind === "await").length;
  t.theo.relations.trades.busyWith(SHELTERING);
  t.ayla.runtime.addItem("bread", -5);
  t.theo.runtime.addItem("bread", 5);
  await t.ayla.relations.trades.tookInHandoff(tradeOf(t.ayla).id, BREAD);
  await t.ayla.relations.trades.handoffEnded(tradeOf(t.ayla).id, "done", "gave 5 bread to Theo");
  await look(t.theo);
  await t.ayla.relations.trades.settled();
  await look(t.ayla);
  assert.equal(waits(), 0);
  await shelter(t, null);
  await look(t.ayla);
  assert.equal(waits(), 1);
}));

test("G8: the pause is at most 15 minutes a trade: after it the pay-back clock runs again", onMockedClock(async (clock) => {
  const t = await agreed();
  await aylaPays(t);
  await shelter(t);
  await pass(clock, t, 24);
  assert.equal(t.ayla.relations.trades.partnerBusy(tradeOf(t.ayla).id), null, "the 15 minutes are used: Ayla is told the clock runs");
  assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.theo).state], ["i_gave", "they_gave"]);
  await pass(clock, t, 2);
  assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.ayla).brokenBy, tradeOf(t.theo).state, tradeOf(t.theo).brokenBy], ["broken", "them", "broken", "me"]);
  // The forget time of a trade they broke waits too: it is still ticked for a late give past it.
  // Broken at about 25 minutes: 60 minutes to forget plus the 15 paused end at about 100.
  await clock.advance(69 * MINUTE_MS);
  assert.equal(t.ayla.relations.trades.busy(), true);
  await clock.advance(10 * MINUTE_MS);
  assert.equal(t.ayla.relations.trades.busy(), false);
}));

// A part payment pauses both records, the unstarted one included; an unpaid trade ends as today, a shelter or not.
for (const [paid, state] of [[2, "agreed"], [0, "cancelled"]] as const) {
  test(`G8: 11 minutes into a shelter a trade with ${paid} of 5 bread paid is ${state} on both sides, with no score`, onMockedClock(async (clock) => {
    const t = await agreed();
    if (paid > 0) await aylaPays(t, paid);
    await shelter(t);
    await pass(clock, t, 11);
    assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.theo).state], [state, state]);
    assert.deepEqual(scores(t.ayla, t.theo), []);
  }));
}

test("the pay-back time left stands still while it is paused, and the pause is kept with the trade", onMockedClock(async (clock) => {
  const t = await agreed();
  await aylaPays(t);
  const id = tradeOf(t.theo).id;
  await shelter(t);
  const left = [t.theo.relations.trades.payBackLeftMs(id), t.ayla.relations.trades.payBackLeftMs(id)];
  await pass(clock, t, 3);
  assert.deepEqual([t.theo.relations.trades.payBackLeftMs(id), t.ayla.relations.trades.payBackLeftMs(id)], left);
  await shelter(t, null);
  assert.deepEqual([tradeOf(t.theo).pausedMs, tradeOf(t.theo).pausedSince, tradeOf(t.ayla).pausedMs, tradeOf(t.ayla).pausedSince], [3 * MINUTE_MS, null, 3 * MINUTE_MS, null]);
}));

test("a pause still open at a restart ends there, and is counted for the trade", onMockedClock(async (clock) => {
  const t = await agreed();
  await aylaPays(t);
  await shelter(t);
  await pass(clock, t, 2);
  const restarted = pair().theo;
  restarted.relations.load({ relations: t.theo.relations.book.records(), skipped: 0 });
  await clock.advance(10 * MINUTE_MS);
  await look(restarted);
  const trade = tradeOf(restarted);
  assert.deepEqual([trade.state, trade.pausedSince, trade.pausedMs], ["they_gave", null, 12 * MINUTE_MS]);
}));

/** A give of Ayla's to Theo (a player, or a bot of this brain) stopped as the pick-back begins: 3 of 5 bread were seen taken. */
async function stoppedPickBack(partner: "player" | "bot") {
  const t = pair();
  const stop = new AbortController();
  const theo = partner === "bot" ? "Theo" : "Steve";
  t.ayla.runtime.snapshot = { ...t.ayla.runtime.snapshot, players: [{ username: theo, position: spotAt(2) }] };
  await t.ayla.relations.trades.onDecision({ action: "propose", give: BREAD, get: IRON, first: "me" }, theo, t.ayla.runtime.snapshot);
  if (partner === "bot") {
    await t.theo.relations.trades.onDecision({ action: "accept", give: IRON, get: BREAD, first: "them" }, "Ayla", t.theo.runtime.snapshot);
    await t.ayla.relations.trades.settled();
  } else await t.ayla.relations.trades.onDecision({ action: "accept", give: BREAD, get: IRON, first: "me" }, theo, t.ayla.runtime.snapshot);
  await look(t.ayla);
  t.ayla.runtime.simulateInventory = true;
  t.ayla.runtime.groundItems = [{ item: "bread", count: 2 }];
  t.ayla.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: false, collectedCount: 3, settled: true }, effect: () => { t.ayla.runtime.addItem("bread", -5); stop.abort(); } });
  const give = handoffOf(t.ayla, "give");
  const ended = await t.ayla.relations.runHandoff(give, contextOf(t.ayla, stop.signal), { finishing: new AbortController().signal });
  return { ...t, give, ended };
}

for (const partner of ["player", "bot"] as const) {
  test(`G5: a stop at the toss to a ${partner} waits for the credit: the retake gives only what is left`, onMockedClock(async (clock) => {
    const t = await stoppedPickBack(partner);
    assert.equal(t.ended.outcome, "dropped", t.ended.detail);
    assert.deepEqual(t.ayla.relations.trades.leftToGive(tradeOf(t.ayla).id), [{ item: "bread", count: 2 }]);
    await clock.advance(31_000);
    await look(t.ayla);
    t.ayla.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 2 }], recipient: { collected: true, collectedCount: 2, settled: true } });
    await t.ayla.relations.runHandoff(handoffOf(t.ayla, "give"), contextOf(t.ayla));
    assert.deepEqual(t.ayla.runtime.submitted.filter((c) => c.tool === "drop_item").map((c) => (c.input.items as { count: number }[])[0]!.count), [5, 2]);
  }));
}

/** Ayla's give of 5 bread and 2 logs to Steve, stopped with `reason` while the drop of the bread runs; `eaten`: bread a reflex ate meanwhile. */
async function stoppedDrop(reason: unknown, eaten = 0) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: spotAt(2) }], inventory: [{ name: "bread", count: 8 }, { name: "oak_log", count: 2 }] };
  const stop = new AbortController();
  runtime.durations.drop_item = 3;
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: true, collectedCount: 5, settled: true } });
  const wait = runtime.wait.bind(runtime);
  runtime.wait = (id) => {
    if (!stop.signal.aborted && runtime.submitted.at(-1)?.tool === "drop_item") { runtime.addItem("bread", -eaten); stop.abort(reason); }
    return wait(id);
  };
  const taken: ItemCount[] = [];
  const result = await runHandoff({ runtime, body: new Body(runtime, () => undefined), signal: stop.signal }, { kind: "give", tradeId: "t", partner: "Steve", items: [...BREAD, { item: "oak_log", count: 2 }] }, (c) => taken.push(c), undefined, undefined, new AbortController().signal);
  assert.equal(result.status, "stopped");
  assert.equal(runtime.submitted.filter((c) => c.tool === "drop_item").length, 1, "nothing more is tossed after the stop");
  return { runtime, taken };
}

test("G5: a situation's stop during the drop does not cut it: what its answer says was taken is credited", async () => {
  const { runtime, taken } = await stoppedDrop(SITUATION_STOP);
  assert.deepEqual(taken, BREAD);
  assert.deepEqual(runtime.cancelled, []);
});

test("an order's stop cuts the drop as before and credits nothing, a bread eaten meanwhile neither", async () => {
  const { runtime, taken } = await stoppedDrop(undefined, 1);
  assert.deepEqual(taken, []);
  assert.equal(runtime.cancelled.length, 1);
});

test("G5: a stop during the wait for a bot's record ends only once that record showed the toss", onMockedClock(async (clock) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: spotAt(2) }], inventory: [{ name: "bread", count: 5 }] };
  const stop = new AbortController();
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: false, collectedCount: 0, settled: true }, effect: () => { runtime.snapshot = { ...runtime.snapshot, inventory: [] }; stop.abort(); } });
  const from = clock.now();
  const witness = { unclaimed: () => (clock.now() - from >= 2_000 ? BREAD : []), cannotReach: () => undefined, clock };
  const taken: ItemCount[] = [];
  const result = await clock.settle(runHandoff({ runtime, body: new Body(runtime, () => undefined), signal: stop.signal }, { kind: "give", tradeId: "t", partner: "Theo", items: BREAD }, (c) => taken.push(c), undefined, witness, new AbortController().signal), 10_000);
  assert.equal(result.status, "done");
  assert.deepEqual(taken, BREAD);
}));

// The payer's side (plan 2026-12-24-level6-f-fixes T13, review 2 of the fixes: B1, B2, watch 1 and 2).

const UNREACHABLE = "[DROP_RECIPIENT_OUT_OF_REACH] Ayla stands still 3 blocks below me, where I found no floor to toss from; nothing was tossed.";
const MOVING = "[DROP_RECIPIENT_MOVING] Ayla did not stand still within 2 blocks for 5 s; nothing was tossed.";
const dropFails = (w: Walker, error: string, effect?: () => void) => w.runtime.dropOutcomes.push({ status: "failed", error, dropped: [], ...(effect !== undefined && { effect }) });
const IRON_TAKEN = { status: "succeeded", error: null, dropped: [{ item: "iron_ingot", dropped: 5 }], recipient: { collected: true, collectedCount: 5, settled: true } } as const;
const gives = (w: Walker): number => w.handoffs.filter((h) => h.kind === "give").length;
const runGive = (clock: FakeClock, w: Walker) => clock.settle(w.relations.runHandoff(handoffOf(w, "give"), contextOf(w)), MINUTE_MS);
const drops = (w: Walker): number => w.runtime.submitted.filter((c) => c.tool === "drop_item").length;

/** `w` shuts itself in (`why` null: it is out again), with no situation: it can take no goods, and its tick tells `other`. */
async function shutIn(w: Walker, other: Walker, why: string | null = SHELTERING): Promise<void> {
  w.relations.trades.cannotTakeNow(why);
  await look(w);
  await other.relations.trades.settled();
}

/** Ayla, who paid or is owed a gift, is busy with a situation (`why`), or no longer (null): her tick tells Theo. */
async function busyPayer(t: { readonly ayla: Walker; readonly theo: Walker }, why: string | null = SHELTERING): Promise<void> {
  t.ayla.relations.trades.busyWith(why);
  await look(t.ayla);
  await t.theo.relations.trades.settled();
}

/** Ayla paid and shelters; Theo's give came to her pit and was refused. */
async function refusedAtHerPit(clock: FakeClock) {
  const t = await agreed();
  await aylaPays(t);
  await busyPayer(t);
  dropFails(t.theo, UNREACHABLE);
  assert.equal((await runGive(clock, t.theo)).outcome, "failed");
  return { ...t, tried: gives(t.theo) };
}

test("B1: the payer shelters and the giver comes: no new give while it shelters, and in the morning both records end done", onMockedClock(async (clock) => {
  const t = await refusedAtHerPit(clock);
  await pass(clock, t, 10);
  assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.theo).state, gives(t.theo)], ["i_gave", "they_gave", t.tried]);
  await busyPayer(t, null);
  await look(t.theo);
  assert.equal(gives(t.theo), t.tried + 1, "due again at once");
  t.theo.runtime.dropOutcomes.push(IRON_TAKEN);
  assert.equal((await runGive(clock, t.theo)).outcome, "done");
  t.ayla.runtime.addItem("iron_ingot", 5);
  await look(t.ayla);
  await look(t.theo);
  assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.theo).state], ["done", "done"]);
  assert.deepEqual(scores(t.ayla, t.theo).filter((s) => !s.endsWith("trade_done")), []);
}));

test("B1: the payer's pause ends within the retake wait: the held give is due at once", onMockedClock(async (clock) => {
  const t = await refusedAtHerPit(clock);
  await clock.advance(2_000);
  await look(t.theo);
  await busyPayer(t, null);
  await look(t.theo);
  assert.equal(gives(t.theo), t.tried + 1);
}));

test("B1: a payer out of sight who tells no new spot: the pause's end still makes the walking give due", onMockedClock(async (clock) => {
  const t = await agreed({ view: 20 });
  await aylaPays(t);
  await busyPayer(t);
  t.move(t.ayla, 30);
  await look(t.theo);
  await t.theo.relations.trades.waitsAt(tradeOf(t.theo).id, "Ayla", spotAt(30));
  t.theo.runtime.durations.navigate = 1;
  assert.match((await runGive(clock, t.theo)).detail, /The trade stays: Ayla is sheltering until day; your give is tried again by itself once they are free\.$/);
  const tried = gives(t.theo);
  await clock.advance(31_000);
  await look(t.theo);
  assert.equal(gives(t.theo), tried, "held while she shelters");
  await busyPayer(t, null);
  await look(t.theo);
  assert.equal(gives(t.theo), tried + 1);
}));

test("B1: a give held by the payer's pause says why, not that it is being handed over", onMockedClock(async (clock) => {
  const t = await refusedAtHerPit(clock);
  await clock.advance(MINUTE_MS);
  await look(t.theo);
  assert.match(t.theo.relations.trades.block(["Ayla"], []), /you have not given your 5 iron_ingot yet \(Ayla is sheltering until day; it is handed over once they are free: go on with your work\)/);
}));

for (const end of ["restart", "death"] as const) {
  test(`B1: the payer's ${end} ends its pause: the give is due again`, onMockedClock(async (clock) => {
    const t = await refusedAtHerPit(clock);
    await pass(clock, t, 1);
    assert.equal(gives(t.theo), t.tried, "held while she shelters");
    let ayla = t.ayla;
    if (end === "death") {
      await busyPayer(t, "died and is getting back on its feet");
      await clock.advance(MINUTE_MS);
      await busyPayer(t, null);
    } else {
      ayla = t.restart();
      await look(ayla);
      await t.theo.relations.trades.settled();
    }
    await look(t.theo);
    assert.equal(gives(t.theo), t.tried + 1);
    assert.deepEqual([tradeOf(ayla).pausedSince, tradeOf(t.theo).pausedSince], [null, null]);
  }));
}

test("B1: the payer's pause ends at 15 minutes though its bot ticks no more: the give is due again", onMockedClock(async (clock) => {
  const t = await refusedAtHerPit(clock);
  await clock.advance(MAX_PAUSE_MS - MINUTE_MS);
  await look(t.theo);
  assert.equal(gives(t.theo), t.tried);
  await clock.advance(2 * MINUTE_MS);
  await look(t.theo);
  assert.equal(gives(t.theo), t.tried + 1);
}));

for (const outcome of ["failed", "not_taken", "not_there"] as const) {
  test(`B1: a gift to a sheltering bot is not given up on a ${outcome} give`, onMockedClock(async () => {
    const t = pair();
    await t.theo.relations.trades.onDecision({ action: "propose", give: IRON, get: [], first: "me" }, "Ayla", t.theo.runtime.snapshot);
    await t.ayla.relations.trades.onDecision({ action: "accept", give: [], get: IRON, first: "them" }, "Theo", t.ayla.runtime.snapshot);
    await t.theo.relations.trades.settled();
    await look(t.theo);
    await busyPayer(t);
    const id = tradeOf(t.theo).id;
    for (let tries = 0; tries < 2; tries += 1) await t.theo.relations.trades.handoffEnded(id, outcome, "could not reach Ayla");
    await t.ayla.relations.trades.settled();
    assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.theo).state], ["agreed", "agreed"]);
  }));
}

// The partner in view, out of view, or one that does not walk to me (Localized Chat); `theoAt`: where it is once its hit is over.
for (const [partner, options, theoAt] of [["in view", {}, 2], ["out of view", { view: 20 }, 30], ["that does not walk to me", { localized: true }, 2]] as const) {
  test(`B2: a short hit on the giver, a partner ${partner}: the payer waits again after it`, onMockedClock(async (clock) => {
    const t = await agreed(options);
    await aylaPays(t);
    const waiting = t.ayla.relations.runHandoff(handoffOf(t.ayla, "await"), contextOf(t.ayla));
    await clock.advance(1_000);
    await shelter(t, "was hit and is dealing with it");
    assert.equal((await clock.settle(waiting, 10_000)).outcome, "done");
    const waits = () => t.ayla.handoffs.filter((h) => h.kind === "await").length;
    const before = waits();
    t.move(t.theo, theoAt);
    await shelter(t, null);
    await look(t.ayla);
    assert.equal(waits(), before + 1);
  }));
}

test("B2: after a short hit on the giver the payment is not lost: Ayla stands for the give", onMockedClock(async (clock) => {
  const t = await agreed();
  await aylaPays(t);
  let standing = false;
  let waited: Handoff | undefined;
  const standStill = (): void => {
    const next = handoffOf(t.ayla, "await");
    if (next === waited) return;
    waited = next;
    standing = true;
    void t.ayla.relations.runHandoff(next, contextOf(t.ayla)).finally(() => { standing = false; });
  };
  standStill();
  await clock.advance(1_000);
  await shelter(t, "was hit and is dealing with it");
  await clock.advance(2_000);
  await shelter(t, null);
  let ran: Handoff | undefined;
  for (let s = 0; s < 720 && tradeOf(t.theo).state === "they_gave"; s += 5) {
    await clock.advance(5_000);
    await look(t.ayla);
    standStill();
    const give = handoffOf(t.theo, "give");
    if (give !== ran) {
      ran = give;
      // Ayla stands still only while her wait runs; at her work she moves.
      if (standing) t.theo.runtime.dropOutcomes.push(IRON_TAKEN);
      else dropFails(t.theo, MOVING);
      await runGive(clock, t.theo);
    }
    await look(t.theo);
    await t.ayla.relations.trades.settled();
    await t.theo.relations.trades.settled();
  }
  assert.equal(tradeOf(t.theo).state, "done", tradeOf(t.theo).note);
}));

test("watch 2: a spot told while the give walked to the one before is walked to afterwards", onMockedClock(async (clock) => {
  const t = await agreed({ view: 20 });
  await aylaPays(t);
  t.move(t.ayla, 30);
  await look(t.ayla);
  await look(t.theo);
  const id = tradeOf(t.theo).id;
  await t.theo.relations.trades.waitsAt(id, "Ayla", spotAt(30));
  const step = t.theo.runtime.wait.bind(t.theo.runtime);
  t.theo.runtime.wait = async (action) => { const answer = await step(action); t.sync(); return answer; };
  t.theo.runtime.durations.navigate = 1;
  // She moves as Theo tosses, and says where to.
  dropFails(t.theo, MOVING, () => void t.theo.relations.trades.waitsAt(id, "Ayla", spotAt(60)));
  assert.match((await runGive(clock, t.theo)).detail, /DROP_RECIPIENT_MOVING|stand still/);
  t.move(t.ayla, 60);
  const tried = gives(t.theo);
  await clock.advance(31_000);
  await look(t.theo);
  assert.equal(gives(t.theo), tried + 1);
}));

// A partner that cannot take goods (plan 2026-12-26-l7-trade-count T1, run vg4).

test("a partner that shelters gets no toss, and two such gives count no try", onMockedClock(async (clock) => {
  const t = await agreed();
  t.theo.relations.trades.cannotTakeNow(SHELTERING);
  for (let tries = 0; tries < 2; tries += 1) {
    const ended = await runGive(clock, t.ayla);
    assert.deepEqual([ended.outcome, ended.detail], ["busy", "Theo is sheltering until day: nothing given. The trade stays: Theo is sheltering until day; your give is tried again by itself once they are free."]);
  }
  await t.theo.relations.trades.settled();
  assert.equal(drops(t.ayla), 0);
  assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.theo).state], ["agreed", "agreed"]);
}));

test("an unpaid swap whose recipient shuts in: the clock waits and no give is taken; out again, the give is taken and done", onMockedClock(async (clock) => {
  const t = await agreed();
  t.theo.relations.trades.cannotTakeNow(SHELTERING);
  assert.equal((await runGive(clock, t.ayla)).outcome, "busy");
  await shutIn(t.theo, t.ayla);
  const tried = gives(t.ayla);
  await pass(clock, t, 5);
  assert.equal(gives(t.ayla), tried, "held while he shelters");
  assert.notEqual(tradeOf(t.ayla).pausedSince ?? null, null);
  assert.notEqual(tradeOf(t.theo).pausedSince ?? null, null);
  await shutIn(t.theo, t.ayla, null);
  await look(t.ayla);
  assert.equal(gives(t.ayla), tried + 1);
  t.ayla.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: true, collectedCount: 5, settled: true } });
  assert.equal((await runGive(clock, t.ayla)).outcome, "done");
  assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.ayla).pausedSince], ["i_gave", null]);
}));

test("an unpaid swap under a recipient that never comes out is cancelled once the 15 minutes and its own time are used, with no score", onMockedClock(async (clock) => {
  const t = await agreed();
  await shutIn(t.theo, t.ayla);
  await pass(clock, t, 11);
  assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.theo).state], ["agreed", "agreed"], "the clock waits");
  await pass(clock, t, 19);
  assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.theo).state], ["cancelled", "cancelled"]);
  assert.deepEqual(scores(t.ayla, t.theo), []);
}));

test("a bot that paid and shuts itself in with no situation holds the clock too: its partner's give waits", onMockedClock(async (clock) => {
  const t = await agreed();
  await aylaPays(t);
  await shutIn(t.ayla, t.theo);
  const tried = gives(t.theo);
  await pass(clock, t, 12);
  assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.theo).state, gives(t.theo)], ["i_gave", "they_gave", tried]);
  assert.equal(t.theo.relations.trades.partnerBusy(tradeOf(t.theo).id), SHELTERING);
}));

// A payer on a player's order (plan 2026-12-26-l7-trade-count T2): the clocks wait, gives and waits go on.

/** `w` is away on a player's order (`on` false: it is over): its tick tells `other`. */
async function onOrder(w: Walker, other: Walker, on = true): Promise<void> {
  w.relations.trades.awayOnOrder(on);
  await look(w);
  await other.relations.trades.settled();
}
const states = (t: { readonly ayla: Walker; readonly theo: Walker }) => [tradeOf(t.ayla).state, tradeOf(t.theo).state];
const waitsOf = (w: Walker): number => w.handoffs.filter((h) => h.kind === "await").length;

test("the payer's order over, the clock runs again and breaks the trade at its time", onMockedClock(async (clock) => {
  const t = await agreed();
  await aylaPays(t);
  await onOrder(t.theo, t.ayla);
  await pass(clock, t, 5);
  await onOrder(t.theo, t.ayla, false);
  assert.deepEqual([tradeOf(t.ayla).pausedMs, tradeOf(t.ayla).pausedSince], [5 * MINUTE_MS, null]);
  await pass(clock, t, 12);
  assert.deepEqual(states(t), ["broken", "broken"]);
}));

test("a payer on an order is not broken at the pay-back time: the order holds the clock 15 minutes a trade at most", onMockedClock(async (clock) => {
  const t = await agreed();
  await aylaPays(t);
  await onOrder(t.theo, t.ayla);
  await pass(clock, t, 12);
  assert.notEqual(tradeOf(t.ayla).pausedSince ?? null, null, "the payer's record holds the clock");
  await pass(clock, t, 8);
  assert.deepEqual(states(t), ["i_gave", "they_gave"], "10 minutes of pay-back time and the pause");
  await pass(clock, t, 7);
  assert.deepEqual(states(t), ["broken", "broken"]);
}));

test("under the partner's order I wait for its side as before, told nothing of busy", onMockedClock(async (clock) => {
  const t = await agreed();
  await aylaPays(t);
  await onOrder(t.theo, t.ayla);
  const id = tradeOf(t.ayla).id;
  assert.equal(t.ayla.relations.trades.partnerBusy(id), null);
  t.ayla.relations.trades.awaitEnded(id, "dropped");
  const waits = waitsOf(t.ayla);
  await clock.advance(31_000);
  await look(t.ayla);
  assert.equal(waitsOf(t.ayla), waits + 1);
}));

test("a situation over the order pauses in full again, and its end leaves the order's clock-only pause", onMockedClock(async (clock) => {
  const t = await agreed();
  await aylaPays(t);
  await onOrder(t.theo, t.ayla);
  const id = tradeOf(t.ayla).id;
  t.theo.relations.trades.awayOnOrder(false);
  await shelter(t, "is getting food");
  assert.equal(t.ayla.relations.trades.partnerBusy(id), "is getting food");
  t.ayla.relations.trades.awaitEnded(id, "dropped");
  const waits = waitsOf(t.ayla);
  await clock.advance(31_000);
  await look(t.ayla);
  assert.equal(waitsOf(t.ayla), waits, "no wait while it is busy");
  t.theo.relations.trades.busyWith(null);
  await onOrder(t.theo, t.ayla);
  assert.equal(t.ayla.relations.trades.partnerBusy(id), null);
  await look(t.ayla);
  assert.equal(waitsOf(t.ayla), waits + 1, "waited for again");
  assert.notEqual(tradeOf(t.ayla).pausedSince ?? null, null);
}));

test("I paid and await, on an order: no pause, and their give goes on", onMockedClock(async () => {
  const t = await agreed();
  await aylaPays(t);
  await onOrder(t.ayla, t.theo);
  assert.deepEqual([tradeOf(t.ayla).pausedSince ?? null, tradeOf(t.theo).pausedSince ?? null], [null, null]);
  assert.equal(gives(t.theo), 1);
}));

test("part paid both ways, the payer on an order: its partner's give still comes due", onMockedClock(async (clock) => {
  const t = pair();
  await t.theo.relations.trades.onDecision({ action: "propose", give: IRON, get: BREAD, first: "me" }, "Ayla", t.theo.runtime.snapshot);
  await t.ayla.relations.trades.onDecision({ action: "accept", give: BREAD, get: IRON, first: "them" }, "Theo", t.ayla.runtime.snapshot);
  await t.theo.relations.trades.settled();
  await look(t.ayla);
  const id = tradeOf(t.theo).id;
  await t.theo.relations.trades.tookInHandoff(id, [{ item: "iron_ingot", count: 2 }]);
  t.theo.runtime.addItem("iron_ingot", -2);
  t.ayla.runtime.addItem("iron_ingot", 2);
  await t.ayla.relations.trades.tookInHandoff(id, [{ item: "bread", count: 2 }]);
  t.ayla.runtime.addItem("bread", -2);
  t.theo.runtime.addItem("bread", 2);
  await look(t.theo);
  await look(t.ayla);
  await onOrder(t.ayla, t.theo);
  assert.notEqual(tradeOf(t.theo).pausedSince ?? null, null, "the payer's clock waits");
  t.theo.relations.trades.handoffDropped(id);
  const tried = gives(t.theo);
  await clock.advance(31_000);
  await look(t.theo);
  assert.equal(gives(t.theo), tried + 1);
}));

test("a bot shut in that is owed nothing by the trade pauses no clock", onMockedClock(async () => {
  const t = pair();
  await t.theo.relations.trades.onDecision({ action: "propose", give: IRON, get: [], first: "me" }, "Ayla", t.theo.runtime.snapshot);
  await t.ayla.relations.trades.onDecision({ action: "accept", give: [], get: IRON, first: "them" }, "Theo", t.ayla.runtime.snapshot);
  await t.theo.relations.trades.settled();
  await look(t.ayla);
  await shutIn(t.theo, t.ayla);
  assert.equal(tradeOf(t.theo).state, "agreed");
  assert.deepEqual([tradeOf(t.theo).pausedSince ?? null, t.ayla.relations.trades.partnerBusy(tradeOf(t.ayla).id)], [null, null]);
}));
