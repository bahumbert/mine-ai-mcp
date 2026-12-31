// A give the survival reflex cuts (the body taken: cancelled, refused, or a route refused under cover) is no failed try:
// the trade stays due and the give is taken again (plan 2026-12-24-level6-f-fixes T16, gaps G1 to G7, G9, G10).
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { SITUATION_STOP } from "../actions.ts";
import { BodyDown } from "../body-down.ts";
import type { FakeRuntime } from "../testing.ts";
import type { HandoffEnd } from "./handoff.ts";
import { MINUTE_MS } from "./types.ts";
import { agreed, BREAD, contextOf, handoffOf, IRON, look, onMockedClock, pair, spotAt, tradeOf, type Walker } from "./trade-pair-fixtures.test.ts";

const HOSTILE = "[HOSTILE_CONTACT] fight response for skeleton#9487 at 1,64,0 (6 blocks).";
const COVER = "[NAVIGATION_STOPPED] Pathfinder stopped: route_refused: [COVER_ROUTE_REFUSED] step 10/17 at 1880 68 -103 is in sight of skeleton#9487 at 23.1 blocks; no committed route keeps cover. The reflex still protects the body; choose the next action..";
const MOVING = "[DROP_RECIPIENT_MOVING] Theo did not stand still.";
const NO_PATH = "[NAVIGATION_STOPPED] Pathfinder stopped: no_path.";
const NOTHING_THERE = "[NO_MATCHING_ITEMS] No matching loaded dropped items were observed in the area.";

type Pair = Awaited<ReturnType<typeof agreed>>;
type Cut = (runtime: FakeRuntime) => void;

/** The reflex cuts the next walk or toss: status `cancelled` with its own error, a result of `kind`, `status` and `error` only. */
const cuts = (tool: "navigate" | "drop_item", effect?: () => void): Cut => (runtime) => {
  runtime.failNext[tool] = { status: "cancelled", error: HOSTILE, ...(effect !== undefined && { effect }) };
};
/** The reflex holds the body: every submit is refused until it is released. */
const holdsBody: Cut = (runtime) => {
  runtime.refuseNext = { state: "refused", code: "ACTION_BUSY", error: "[ACTION_BUSY] body owner: hostile_reflex", activeActionId: null, unretrievedActionId: null, lasting: true };
};
/** The walk to a partner is refused by the runtime while a mob in sight holds the bot in cover. */
const refusedUnderCover: Cut = (runtime) => { runtime.failNext.navigate = { error: COVER }; };
/** The lost connection ends the toss: the body restarts under it, so the give is cut, not failed. */
const lostConnection: Cut = (runtime) => { runtime.failNext.drop_item = { error: "[MINECRAFT_DISCONNECTED] Minecraft connection ended: socketClosed" }; };

const give = (clock: FakeClock, w: Walker): Promise<HandoffEnd> => clock.settle(w.relations.runHandoff(handoffOf(w, "give"), contextOf(w)), MINUTE_MS);
const gives = (w: Walker): number => w.handoffs.filter((h) => h.kind === "give").length;
const submits = (w: Walker, tool: string) => w.runtime.submitted.filter((call) => call.tool === tool);
const wasCut = (w: Walker): number => w.log.filter((line) => /^trade: the give for \S+ was cut \(.*\); it is tried again, no try counted$/u.test(line)).length;

/** The partner takes `count` of Ayla's bread at her next toss. */
const takes = (w: Walker, count = 5): void => {
  w.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: count }], recipient: { collected: true, collectedCount: count, settled: true }, effect: () => w.runtime.addItem("bread", -count) });
};

/** The give is taken again after the retake wait: none at 29 s, one at 31 s. */
async function takenAgain(clock: FakeClock, t: Pair): Promise<void> {
  const before = gives(t.ayla);
  await clock.advance(29_000);
  await look(t.ayla);
  assert.equal(gives(t.ayla), before, "no give 29 s after the cut");
  await clock.advance(2_000);
  await look(t.ayla);
  assert.equal(gives(t.ayla), before + 1, "a give 31 s after the cut");
}

/** Ayla gives her bread to Theo and asks nothing back. */
async function giftAgreed(): Promise<Pair> {
  const t = pair();
  await t.ayla.relations.trades.onDecision({ action: "propose", give: BREAD, get: [], first: "me" }, "Theo", t.ayla.runtime.snapshot);
  await t.theo.relations.trades.onDecision({ action: "accept", give: [], get: BREAD, first: "them" }, "Ayla", t.theo.runtime.snapshot);
  await t.ayla.relations.trades.settled();
  await look(t.ayla);
  return t;
}

/** Two gives, each cut by `cut`, then one that goes through, leaving the trade `given`: no try is counted and the trade goes on. */
async function cutTwiceThenGiven(clock: FakeClock, t: Pair, cut: Cut, given: string): Promise<void> {
  for (const time of [1, 2]) {
    cut(t.ayla.runtime);
    const end = await give(clock, t.ayla);
    assert.equal(end.outcome, "dropped", `cut ${time}: ${end.detail}`);
    assert.equal(tradeOf(t.ayla).state, "agreed", `cut ${time}: the trade stays due`);
    assert.equal(wasCut(t.ayla), time);
    t.ayla.runtime.refuseNext = null;
    await takenAgain(clock, t);
  }
  takes(t.ayla);
  const end = await give(clock, t.ayla);
  assert.equal(end.outcome, "done", end.detail);
  assert.equal(tradeOf(t.ayla).state, given);
}

for (const { name, start, at, cut, given } of [
  { name: "(a) the walk up to a partner in view 30 blocks away", start: agreed, at: 30, cut: cuts("navigate"), given: "i_gave" },
  { name: "(b) ACTION_BUSY for 30 s, at the walk", start: agreed, at: 30, cut: holdsBody, given: "i_gave" },
  { name: "(c) the toss", start: agreed, at: 2, cut: cuts("drop_item"), given: "i_gave" },
  { name: "(d) a walk refused under cover ([COVER_ROUTE_REFUSED])", start: agreed, at: 30, cut: refusedUnderCover, given: "i_gave" },
  { name: "(h) the walk of a gift", start: giftAgreed, at: 30, cut: cuts("navigate"), given: "done" },
  { name: "(i) a lost connection at the toss, restarted under the body", start: agreed, at: 2, cut: lostConnection, given: "i_gave" },
]) {
  test(`${name}, cut twice, counts no try: the third give goes through`, onMockedClock(async (clock) => {
    const t = await start();
    t.move(t.theo, at);
    await cutTwiceThenGiven(clock, t, cut, given);
    assert.equal(submits(t.ayla, "pick_up_items").length, 0, "nothing left the bag: nothing to pick back");
  }));
}

/** Theo's toss to Ayla is refused as she walks out of his view to `to`, where she says she waits. */
function missesAsSheLeaves(t: Pair, to: number): void {
  t.theo.runtime.dropOutcomes.push({ status: "failed", error: "[DROP_PLAYER_LEFT] Ayla stopped being observed before the items were tossed.", dropped: [], effect: () => {
    t.move(t.ayla, to);
    void t.theo.relations.trades.waitsAt(tradeOf(t.theo).id, "Ayla", spotAt(to));
  } });
}

test("a miss after the partner left view counts no try: two leave the trade open, and 30 s later the give walks there and is done", onMockedClock(async (clock) => {
  const t = await agreed({ view: 20 });
  t.ayla.runtime.addItem("bread", -5);
  t.theo.runtime.addItem("bread", 5);
  await t.ayla.relations.trades.tookInHandoff(tradeOf(t.ayla).id, BREAD);
  await t.ayla.relations.trades.handoffEnded(tradeOf(t.ayla).id, "done", "gave 5 bread to Theo");
  await look(t.theo);
  await look(t.ayla);
  const step = t.theo.runtime.wait.bind(t.theo.runtime);
  t.theo.runtime.wait = async (action) => { const answer = await step(action); t.sync(); return answer; };
  t.theo.runtime.durations.navigate = 1;
  for (const [time, to] of [[1, 40], [2, 80]] as const) {
    missesAsSheLeaves(t, to);
    const end = await give(clock, t.theo);
    assert.equal(end.outcome, "dropped", `miss ${time}: ${end.detail}`);
    assert.match(end.detail, /before the items were tossed\.; Ayla went out of view$/u, `miss ${time}`);
    assert.deepEqual([tradeOf(t.theo).state, tradeOf(t.ayla).state], ["they_gave", "i_gave"], `miss ${time}: the trade stays`);
    await t.theo.relations.trades.settled();
    const before = gives(t.theo);
    await clock.advance(31_000);
    await look(t.theo);
    assert.equal(gives(t.theo), before + 1, `miss ${time}: taken again`);
  }
  t.theo.runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "iron_ingot", dropped: 5 }], recipient: { collected: true, collectedCount: 5, settled: true }, effect: () => t.theo.runtime.addItem("iron_ingot", -5) });
  const end = await give(clock, t.theo);
  assert.equal(end.outcome, "done", end.detail);
  assert.equal(submits(t.theo, "navigate").some((call) => call.input.x === 80), true, "walked to the spot told");
  assert.equal(tradeOf(t.theo).state, "done");
}));

test("a body down in the pick-back keeps what was seen taken: the error goes on, and the next give hands over the rest", onMockedClock(async (clock) => {
  const t = await agreed();
  const runtime = t.ayla.runtime;
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: true, collectedCount: 3, settled: true }, effect: () => runtime.addItem("bread", -5) });
  const submit = runtime.submit;
  runtime.submit = async (tool, input) => {
    if (tool === "pick_up_items") throw new BodyDown(null, new Error("the host is down"));
    return submit.call(runtime, tool, input);
  };
  await assert.rejects(give(clock, t.ayla), BodyDown);
  assert.deepEqual(t.ayla.relations.trades.leftToGive(tradeOf(t.ayla).id), [{ item: "bread", count: 2 }]);
  runtime.submit = submit;
  runtime.addItem("bread", 2);
  takes(t.ayla, 2);
  const end = await give(clock, t.ayla);
  assert.equal(end.outcome, "done", end.detail);
  assert.deepEqual(submits(t.ayla, "drop_item").at(-1)?.input.items, [{ item_name: "bread", count: 2 }], "only what was left");
  assert.equal(tradeOf(t.ayla).state, "i_gave");
}));

/** A toss cut after `thrown` of the bread left the bag, of which `onFloor` lies on the ground; the reflex moves her to x 9. */
const cutToss = (w: Walker, thrown: number, onFloor: number): Cut => cuts("drop_item", () => {
  w.runtime.addItem("bread", -thrown);
  if (onFloor > 0) w.runtime.groundItems.push({ item: "bread", count: onFloor });
  w.runtime.snapshot = { ...w.runtime.snapshot, position: spotAt(9) };
});

for (const { name, thrown, onFloor, pickBack, left } of [
  { name: "what was tossed lies on the floor: it is picked back", thrown: 5, onFloor: 5, pickBack: undefined, left: 5 },
  { name: "the reflex built with the bread: nothing to pick back, and nothing is credited from the bag", thrown: 3, onFloor: 0, pickBack: NOTHING_THERE, left: 2 },
  { name: "the pick-back is cut too", thrown: 5, onFloor: 5, pickBack: "cancelled", left: 0 },
]) {
  test(`a cut toss with less in the bag looks once around where the bot stood, then ends cut: ${name}`, onMockedClock(async (clock) => {
    const t = await agreed();
    const runtime = t.ayla.runtime;
    runtime.simulateInventory = true;
    cutToss(t.ayla, thrown, onFloor)(runtime);
    if (pickBack === "cancelled") runtime.failNext.pick_up_items = { status: "cancelled", error: HOSTILE };
    else if (pickBack !== undefined) runtime.failures.pick_up_items = pickBack;
    const end = await give(clock, t.ayla);
    assert.equal(end.outcome, "dropped", end.detail);
    assert.deepEqual(submits(t.ayla, "pick_up_items").map((call) => [call.input.item, call.input.x]), [["bread", 2]], "one pick-back, where she stood before the toss (beside Theo), not where the reflex left her");
    assert.equal(wasCut(t.ayla), 1);
    assert.equal(runtime.snapshot.inventory.find((s) => s.name === "bread")?.count ?? 0, left);
    assert.deepEqual(t.ayla.relations.trades.leftToGive(tradeOf(t.ayla).id), BREAD, "no credit");
    assert.equal(tradeOf(t.ayla).state, "agreed");
  }));
}

test("a toss the reflex cuts while a situation stops the hand-off is still looked for before the stop", onMockedClock(async (clock) => {
  const t = await agreed();
  const runtime = t.ayla.runtime;
  runtime.simulateInventory = true;
  const stop = new AbortController();
  cuts("drop_item", () => {
    runtime.addItem("bread", -5);
    runtime.groundItems.push({ item: "bread", count: 5 });
    stop.abort(SITUATION_STOP);
  })(runtime);
  const end = await clock.settle(t.ayla.relations.runHandoff(handoffOf(t.ayla, "give"), contextOf(t.ayla, stop.signal), { finishing: new AbortController().signal, keptBelow: () => true }), MINUTE_MS);
  assert.deepEqual(end, { outcome: "dropped", detail: "stopped" });
  assert.equal(submits(t.ayla, "pick_up_items").length, 1);
  assert.equal(runtime.snapshot.inventory.find((s) => s.name === "bread")?.count, 5);
}));

test("a pick-back the reflex cuts after a toss not taken ends the give cut: logged, and no try counted", onMockedClock(async (clock) => {
  const t = await agreed();
  const runtime = t.ayla.runtime;
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: false, collectedCount: 0, settled: true } });
  runtime.failNext.pick_up_items = { status: "cancelled", error: HOSTILE };
  const end = await give(clock, t.ayla);
  assert.equal(end.outcome, "dropped", end.detail);
  assert.equal(wasCut(t.ayla), 1);
  await takenAgain(clock, t);
}));

test("(e) one toss not taken, then a cut toss of which the partner's record shows 2 of 5: the third give tosses 3", onMockedClock(async (clock) => {
  const t = await agreed();
  const runtime = t.ayla.runtime;
  runtime.simulateInventory = true;
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: false, collectedCount: 0, settled: true },
    effect: () => { runtime.addItem("bread", -5); runtime.groundItems.push({ item: "bread", count: 5 }); } });
  assert.equal((await give(clock, t.ayla)).outcome, "not_taken");
  await takenAgain(clock, t);
  cuts("drop_item", () => { runtime.addItem("bread", -2); t.theo.runtime.addItem("bread", 2); })(runtime);
  const cut = await give(clock, t.ayla);
  assert.equal(cut.outcome, "dropped", cut.detail);
  await look(t.theo);
  await takenAgain(clock, t);
  takes(t.ayla, 3);
  const end = await give(clock, t.ayla);
  assert.equal(end.outcome, "done", end.detail);
  assert.deepEqual(submits(t.ayla, "drop_item").at(-1)?.input.items, [{ item_name: "bread", count: 3 }]);
}));

for (const { name, cut } of [
  { name: "cancelled", cut: cuts("navigate") },
  { name: "refused under cover", cut: refusedUnderCover },
]) {
  test(`(f) busy, then the walk to the told spot ${name}, partner out of view: the give is taken again after 30 s`, onMockedClock(async (clock) => {
    const t = await agreed({ view: 20 });
    t.ayla.runtime.dropOutcomes.push({ status: "failed", error: MOVING, dropped: [] });
    assert.equal((await give(clock, t.ayla)).outcome, "busy");
    await takenAgain(clock, t);
    t.move(t.theo, 40);
    await look(t.ayla);
    cut(t.ayla.runtime);
    const end = await give(clock, t.ayla);
    assert.equal(end.outcome, "dropped", end.detail);
    await takenAgain(clock, t);
    assert.equal(wasCut(t.ayla), 1);
  }));
}

/** Ayla no longer carries the bread she owes: her give fetches it first. */
const spentBread = async (): Promise<Pair> => {
  const t = await agreed();
  t.ayla.runtime.addItem("bread", -5);
  return t;
};

/** The reflex cuts every dig of the fetch: each answers `cancelled` with its error. */
const cutsEveryDig: Cut = (runtime) => {
  runtime.failNext.collect_block = { status: "cancelled", error: HOSTILE, effect: () => cutsEveryDig(runtime) };
};

for (const { name, cut } of [
  { name: "is cancelled by the reflex each time", cut: cutsEveryDig },
  // (unverified): no action was seen ending `failed` with this code; it stands for the plan's "ended HOSTILE_CONTACT".
  { name: "ends failed with HOSTILE_CONTACT", cut: ((runtime) => { runtime.failures.collect_block = HOSTILE; }) as Cut },
  { name: "is refused for 30 s (the reflex holds the body)", cut: holdsBody },
]) {
  test(`(g) short, and the get-back ${name}: the give ends cut and the trade stays due`, onMockedClock(async (clock) => {
    const t = await spentBread();
    cut(t.ayla.runtime);
    // Whoever listened to the body before the fetch still hears each action and gets the listener back.
    const context = contextOf(t.ayla);
    const heard: string[] = [];
    const listener: NonNullable<typeof context.body.onAction> = (tool) => { heard.push(tool); };
    context.body.onAction = listener;
    const end = await clock.settle(t.ayla.relations.runHandoff(handoffOf(t.ayla, "give"), context), 5 * MINUTE_MS);
    assert.equal(context.body.onAction, listener);
    assert.ok(heard.includes("collect_block"), heard.join(", "));
    assert.equal(end.outcome, "dropped", end.detail);
    assert.equal(tradeOf(t.ayla).state, "agreed");
    assert.equal(wasCut(t.ayla), 1);
    t.ayla.runtime.refuseNext = null;
    await takenAgain(clock, t);
  }));
}

test("control: a get-back that finds nothing breaks the trade", onMockedClock(async (clock) => {
  const t = await spentBread();
  t.ayla.runtime.failures.collect_block = "[NOT_FOUND] no bread block within reach";
  const end = await clock.settle(t.ayla.relations.runHandoff(handoffOf(t.ayla, "give"), contextOf(t.ayla)), 5 * MINUTE_MS);
  assert.equal(end.outcome, "items_gone", end.detail);
  assert.equal(tradeOf(t.ayla).state, "broken");
}));

test("control: a get-back the trade's clock cuts is items gone, not a cut", onMockedClock(async (clock) => {
  const t = await spentBread();
  t.ayla.runtime.durations.collect_block = 1_000_000;
  await clock.advance(8 * MINUTE_MS + 55_000);
  const end = await clock.settle(t.ayla.relations.runHandoff(handoffOf(t.ayla, "give"), contextOf(t.ayla)), 5 * MINUTE_MS);
  assert.equal(end.outcome, "items_gone", end.detail);
  assert.match(end.detail, /the trade's clock ran out/u);
}));

/** Theo pays first: Ayla's give is due on a paid trade. */
async function theoPaid(): Promise<Pair> {
  const t = pair();
  await t.theo.relations.trades.onDecision({ action: "propose", give: IRON, get: BREAD, first: "me" }, "Ayla", t.theo.runtime.snapshot);
  await t.ayla.relations.trades.onDecision({ action: "accept", give: BREAD, get: IRON, first: "them" }, "Theo", t.ayla.runtime.snapshot);
  await t.theo.relations.trades.settled();
  await look(t.theo);
  await look(t.ayla);
  const id = tradeOf(t.theo).id;
  t.theo.runtime.addItem("iron_ingot", -5);
  t.ayla.runtime.addItem("iron_ingot", 5);
  await t.theo.relations.trades.tookInHandoff(id, IRON);
  await t.theo.relations.trades.handoffEnded(id, "done", "gave 5 iron_ingot to Ayla");
  await look(t.ayla);
  await look(t.theo);
  return t;
}

for (const { paid, start, state, brokenBy } of [
  { paid: "an unpaid", start: agreed, state: "cancelled", brokenBy: null },
  { paid: "a paid", start: theoPaid, state: "broken", brokenBy: "me" },
]) {
  test(`G9: a give cut every time on ${paid} trade ends at the pay-back time, ${state}`, onMockedClock(async (clock) => {
    const t = await start();
    t.move(t.theo, 30);
    const started = gives(t.ayla);
    for (let taken = started; tradeOf(t.ayla).state !== state && taken < started + 30; taken += 1) {
      cuts("navigate")(t.ayla.runtime);
      assert.equal((await give(clock, t.ayla)).outcome, "dropped");
      await clock.advance(31_000);
      await look(t.ayla);
    }
    assert.deepEqual([tradeOf(t.ayla).state, tradeOf(t.ayla).brokenBy ?? null], [state, brokenBy]);
    const elapsed = gives(t.ayla) - started;
    assert.ok(elapsed >= 18 && elapsed <= 20, `about one give each 31 s for 10 minutes, not ${elapsed}`);
  }));
}

test("a give cut under a situation stays the agent's: it is not asked for again while kept", onMockedClock(async (clock) => {
  const t = await agreed();
  t.move(t.theo, 30);
  cuts("navigate")(t.ayla.runtime);
  const before = gives(t.ayla);
  const end = await clock.settle(t.ayla.relations.runHandoff(handoffOf(t.ayla, "give"), contextOf(t.ayla), { keptBelow: () => true }), MINUTE_MS);
  assert.equal(end.outcome, "dropped");
  await clock.advance(61_000);
  await look(t.ayla);
  assert.equal(gives(t.ayla), before);
  assert.equal(wasCut(t.ayla), 0);
}));

test("control: two walks that fail for another reason end the trade", onMockedClock(async (clock) => {
  const t = await agreed();
  t.move(t.theo, 30);
  t.ayla.runtime.failures.navigate = NO_PATH;
  assert.equal((await give(clock, t.ayla)).outcome, "failed");
  await takenAgain(clock, t);
  assert.equal((await give(clock, t.ayla)).outcome, "failed");
  assert.equal(tradeOf(t.ayla).state, "broken");
}));

test("control: an order's stop during the toss is a plain drop, no cut", onMockedClock(async (clock) => {
  const t = await agreed();
  t.ayla.runtime.durations.drop_item = 1_000_000;
  const stop = new AbortController();
  const running = t.ayla.relations.runHandoff(handoffOf(t.ayla, "give"), contextOf(t.ayla, stop.signal));
  await clock.advance(1_000);
  stop.abort();
  const end = await clock.settle(running, MINUTE_MS);
  assert.deepEqual(end, { outcome: "dropped", detail: "stopped" });
  assert.equal(wasCut(t.ayla), 0);
}));

const collects = (w: Walker): number => w.handoffs.filter((h) => h.kind === "collect").length;
const receivedBy = (w: Walker) => tradeOf(w).received;

/** Theo gives first: Ayla is owed `get`, his line starts her collect watch, and 6 s later her collect is asked for. */
async function collectAsked(clock: FakeClock, get = IRON): Promise<Pair> {
  const t = pair();
  t.theo.runtime.addItem("coal", 3);
  await t.theo.relations.trades.onDecision({ action: "propose", give: get, get: BREAD, first: "me" }, "Ayla", t.theo.runtime.snapshot);
  await t.ayla.relations.trades.onDecision({ action: "accept", give: BREAD, get, first: "them" }, "Theo", t.ayla.runtime.snapshot);
  await t.theo.relations.trades.settled();
  await look(t.theo);
  await look(t.ayla);
  t.ayla.relations.trades.heardLine("Theo", Date.now(), 2);
  await clock.advance(6_000);
  await look(t.ayla);
  assert.equal(collects(t.ayla), 1, "one collect 5 s after his line");
  t.ayla.runtime.simulateInventory = true;
  t.ayla.runtime.groundItems = get.map((g) => ({ ...g }));
  return t;
}

const collectRun = (clock: FakeClock, w: Walker, signal?: AbortSignal): Promise<HandoffEnd> => clock.settle(w.relations.runHandoff(handoffOf(w, "collect"), contextOf(w, signal)), MINUTE_MS);

/** Ayla's first collect, its pick-up cut by the reflex. */
async function collectCut(clock: FakeClock): Promise<Pair> {
  const t = await collectAsked(clock);
  t.ayla.runtime.failNext.pick_up_items = { status: "cancelled", error: HOSTILE };
  assert.equal((await collectRun(clock, t.ayla)).outcome, "dropped");
  return t;
}

/** Ticks Ayla every 6 s for `ms`. */
async function looksFor(clock: FakeClock, t: Pair, ms: number): Promise<void> {
  for (let passed = 0; passed < ms; passed += 6_000) {
    await clock.advance(6_000);
    await look(t.ayla);
  }
}

const hostileAt = (t: Pair, x: number | null): void => { t.ayla.runtime.snapshot = { ...t.ayla.runtime.snapshot, hostiles: x === null ? [] : [{ name: "skeleton", position: spotAt(x) }] }; };

test("two items, the pick-up of the second is cut: the first one's credit keeps the retry, which brings the rest", onMockedClock(async (clock) => {
  const coal = [{ item: "coal", count: 3 }];
  const t = await collectAsked(clock, [...IRON, ...coal]);
  const context = contextOf(t.ayla);
  const act = context.body.act.bind(context.body);
  let pickUps = 0;
  context.body.act = (tool, ...rest) => {
    if (tool === "pick_up_items" && (pickUps += 1) === 2) t.ayla.runtime.failNext.pick_up_items = { status: "cancelled", error: HOSTILE };
    return act(tool, ...rest);
  };
  const cut = await clock.settle(t.ayla.relations.runHandoff(handoffOf(t.ayla, "collect"), context), MINUTE_MS);
  assert.equal(cut.outcome, "dropped", cut.detail);
  await looksFor(clock, t, 12_000);
  assert.deepEqual(receivedBy(t.ayla), IRON, "the iron was credited by a tick");
  assert.equal(collects(t.ayla), 2, "the coal is still to be picked up");
  assert.equal((await collectRun(clock, t.ayla)).outcome, "done");
  await look(t.ayla);
  assert.deepEqual(receivedBy(t.ayla), [...IRON, ...coal]);
}));

test("a cut collect waits out a hostile within contact range, and goes once it is gone", onMockedClock(async (clock) => {
  const t = await collectCut(clock);
  hostileAt(t, 8);
  await looksFor(clock, t, 60_000);
  assert.equal(collects(t.ayla), 1, "no second collect while it stands there");
  hostileAt(t, null);
  await look(t.ayla);
  assert.equal(collects(t.ayla), 2);
}));

test("5 blocks from the spot the retried collect walks back to it first, then picks up", onMockedClock(async (clock) => {
  const t = await collectCut(clock);
  t.move(t.ayla, -5);
  await looksFor(clock, t, 6_000);
  assert.equal(collects(t.ayla), 2);
  const before = t.ayla.runtime.submitted.length;
  assert.equal((await collectRun(clock, t.ayla)).outcome, "done");
  assert.deepEqual(t.ayla.runtime.submitted.slice(before).map((call) => [call.tool, call.input.x]), [["navigate", 0], ["pick_up_items", undefined]]);
}));

test("a walk back the reflex cuts is another cut: the next retry walks to the same spot", onMockedClock(async (clock) => {
  const t = await collectCut(clock);
  t.move(t.ayla, -5);
  await looksFor(clock, t, 6_000);
  t.ayla.runtime.failNext.navigate = { status: "cancelled", error: HOSTILE, effect: () => t.move(t.ayla, -3) };
  const cut = await collectRun(clock, t.ayla);
  assert.equal(cut.outcome, "dropped", cut.detail);
  assert.equal(submits(t.ayla, "pick_up_items").length, 1, "no pick-up after the cut walk");
  await looksFor(clock, t, 6_000);
  assert.equal(collects(t.ayla), 3);
  assert.equal((await collectRun(clock, t.ayla)).outcome, "done");
  assert.equal(submits(t.ayla, "navigate").at(-1)?.input.x, 0, "the spot of the first cut");
}));

test("the walk back passes over the dropped goods: the collect counts them, though the pick-up then finds nothing", onMockedClock(async (clock) => {
  const t = await collectCut(clock);
  t.move(t.ayla, -5);
  await looksFor(clock, t, 6_000);
  // The game puts walked-over drops in the bag.
  t.ayla.runtime.succeedEffects.navigate = () => { t.ayla.runtime.addItem("iron_ingot", 5); t.ayla.runtime.groundItems = []; };
  t.ayla.runtime.failures.pick_up_items = NOTHING_THERE;
  const end = await collectRun(clock, t.ayla);
  assert.equal(end.outcome, "done", end.detail);
}));

test("a walk back that fails for another reason still picks up from where she stands", onMockedClock(async (clock) => {
  const t = await collectCut(clock);
  await looksFor(clock, t, 6_000);
  t.ayla.runtime.failNext.navigate = { error: NO_PATH };
  assert.equal((await collectRun(clock, t.ayla)).outcome, "done");
  assert.equal(submits(t.ayla, "navigate").length, 1);
  await look(t.ayla);
  assert.deepEqual(receivedBy(t.ayla), IRON);
}));

test("a stop during the walk back ends the retried collect stopped, with no pick-up", onMockedClock(async (clock) => {
  const t = await collectCut(clock);
  await looksFor(clock, t, 6_000);
  t.ayla.runtime.durations.navigate = 1_000_000;
  const stop = new AbortController();
  const running = t.ayla.relations.runHandoff(handoffOf(t.ayla, "collect"), contextOf(t.ayla, stop.signal));
  await clock.advance(1_000);
  assert.equal(submits(t.ayla, "navigate").length, 1, "the walk back has begun");
  stop.abort();
  assert.deepEqual(await clock.settle(running, MINUTE_MS), { outcome: "dropped", detail: "stopped" });
  assert.equal(submits(t.ayla, "pick_up_items").length, 1);
}));

test("two tosses 6 s apart with no cut: the first credit ends the watch, no collect", onMockedClock(async (clock) => {
  const t = pair();
  await t.theo.relations.trades.onDecision({ action: "propose", give: IRON, get: BREAD, first: "me" }, "Ayla", t.theo.runtime.snapshot);
  await t.ayla.relations.trades.onDecision({ action: "accept", give: BREAD, get: IRON, first: "them" }, "Theo", t.ayla.runtime.snapshot);
  await t.theo.relations.trades.settled();
  await look(t.theo);
  await look(t.ayla);
  t.ayla.relations.trades.heardLine("Theo", Date.now(), 2);
  for (const count of [3, 2]) {
    t.ayla.runtime.addItem("iron_ingot", count);
    await look(t.ayla);
    await looksFor(clock, t, 6_000);
  }
  assert.deepEqual(receivedBy(t.ayla), IRON);
  assert.equal(collects(t.ayla), 0);
}));

test("a collect the reflex cut is picked up later, though the partner has walked 40 blocks off, and they are not blamed", onMockedClock(async (clock) => {
  const t = await collectAsked(clock);
  // The ground holds the iron: the second collect really picks it up (the fake answers `succeeded` only with a gain).
  t.ayla.runtime.failNext.pick_up_items = { status: "cancelled", error: HOSTILE };
  const cut = await clock.settle(t.ayla.relations.runHandoff(handoffOf(t.ayla, "collect"), contextOf(t.ayla)), MINUTE_MS);
  assert.equal(cut.outcome, "dropped", cut.detail);
  assert.equal(tradeOf(t.ayla).state, "agreed", "the trade stays due");
  assert.equal(tradeOf(t.ayla).brokenBy ?? null, null, "the partner is not blamed");
  // The body is free again: the watch picks the iron up once more, where it was cut, and that collect goes through.
  t.move(t.theo, 40);
  await clock.advance(6_000);
  await look(t.ayla);
  assert.equal(collects(t.ayla), 2, "the cut collect is taken again");
  const again = await clock.settle(t.ayla.relations.runHandoff(handoffOf(t.ayla, "collect"), contextOf(t.ayla)), MINUTE_MS);
  assert.equal(again.outcome, "done", again.detail);
  await look(t.ayla);
  assert.equal(tradeOf(t.ayla).state, "they_gave", "the iron came in");
  assert.deepEqual(receivedBy(t.ayla), IRON);
  assert.equal(t.ayla.runtime.snapshot.inventory.find((s) => s.name === "iron_ingot")?.count, 5);
}));
