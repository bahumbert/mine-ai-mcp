// When a gift a player hands over interrupts her, and what may pay it (plan 2026-12-23-relation-score-range-a7 Tasks 35, 37).
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { TradeBoard } from "../relations/board.ts";
import type { ForegroundTool } from "../runtime-types.ts";
import { answersTo, clockUntil, onClock, say, type Scope } from "./agent-fixtures.test.ts";
import { ACCEPT, MIN, moodyAgent, PREFS, takenObjectives, tradingRuntime } from "./trade-fixtures.test.ts";

const POLL = 1_000;
/** Two polls of the agent and a little: the first sees the goods, the next takes them. */
const TWO_POLLS = 2 * POLL + 500;
const NOTHING_LIES = "[NO_MATCHING_ITEMS] No matching loaded dropped items were observed in the area.";
const gift = (item: string, count: number) => ({ ...ACCEPT, say: "Thanks.", route: "talk", request: "", trade: { action: "accept", give: [], get: [{ item, count }], first: "them" } });
const order = (request: string) => ({ say: "On it.", route: "act", request, work: "none" });

/** Ayla with Theo two blocks away and nothing on the ground until `toss`: a pick-up then fails as the game answers. */
function scene(t: Scope, o: { readonly goal?: string; readonly board?: TradeBoard } = {}) {
  const runtime = tradingRuntime();
  runtime.simulateInventory = true;
  runtime.failures.pick_up_items = NOTHING_LIES;
  const built = moodyAgent(t, runtime, 0, 0, { preferences: PREFS, ...(o.goal !== undefined && { goal: o.goal }) }, { pollMs: POLL, ...(o.board !== undefined && { tradeBoard: o.board }) });
  const toss = (item: string, count: number, distance = 1) => { delete runtime.failures.pick_up_items; runtime.groundItems.push({ item, count, distance }); };
  const calls = (tool: ForegroundTool) => runtime.submitted.filter((call) => call.tool === tool).length;
  const relations = () => (built.agent as unknown as { relations: AgentRelations }).relations;
  // The book, not the saved notes: a note's write waits behind her long step.
  const trades = () => relations().book.trades();
  const received = () => trades()[0]?.received ?? [];
  const scores = () => built.events.flatMap((event) => (event.kind === "relation" ? [[event.scoreKind, event.delta]] : []));
  return { ...built, runtime, toss, calls, trades, received, scores, relations };
}

/** Theo's line offering the gift, answered and saved as an agreed trade, and two polls of the agent after it. */
async function agree(clock: FakeClock, s: ReturnType<typeof scene>, item: string, count: number) {
  const before = s.trades().length;
  s.chat.reply(gift(item, count));
  await clock.settle(s.agent.handle(say("Theo", `Ayla, a gift for you: ${count} ${item}`)), 30_000);
  await clockUntil(clock, () => s.trades().length > before, 30_000);
  await clock.advance(TWO_POLLS);
}

/** Her own long step is running: `tool` was submitted once and does not end by itself. */
async function busyWith(clock: FakeClock, s: ReturnType<typeof scene>, step: Record<string, unknown>, tool: ForegroundTool) {
  s.runtime.durations[tool] = 1_000_000;
  s.planner.reply({ objective: "rest" });
  s.action.reply(...Array.from({ length: 40 }, () => ({ step })));
  await clockUntil(clock, () => s.calls(tool) === 1, 30_000);
}

const COLLECT_LOGS = { skill: "collect_block", block: "oak_log", count: 16 };

// 4 minutes of the repeated line: at 5 a step that never progresses is ended for giving no sign of life, gift or none.
const NEVER_TOSSED = [
  { what: "three gifts: her sleep is not cut once in 3 minutes", step: { skill: "sleep" }, tool: "sleep", gifts: ["cobblestone", "dirt", "oak_log"], every: 5_000, then: 3 * MIN },
  { what: "one gift line said again every 20 s for 4 minutes: her long step is never cut", step: COLLECT_LOGS, tool: "collect_block", gifts: Array.from({ length: 12 }, () => "cobblestone"), every: 20_000, then: 0 },
] as const;

for (const { what, step, tool, gifts, every, then } of NEVER_TOSSED) {
  test(`nothing tossed, ${what}`, onClock(async (clock, t) => {
    const s = scene(t, { goal: "build yourself a base" });
    await busyWith(clock, s, step, tool);
    for (const item of gifts) {
      s.chat.reply(gift(item, 64));
      await clock.settle(s.agent.handle(say("Theo", `Ayla, a gift for you: 64 ${item}`)), 30_000);
      await clock.advance(every);
    }
    await clock.advance(then);
    assert.deepEqual([s.calls(tool), s.calls("pick_up_items"), s.trades().length], [1, 0, new Set(gifts).size]);
  }));
}

for (const after of [9_000, 90_000]) {
  test(`goods tossed ${after / 1000} s after the agreement, during her own step, are picked up within two polls and scored`, onClock(async (clock, t) => {
    const s = scene(t, { goal: "build yourself a base" });
    await busyWith(clock, s, COLLECT_LOGS, "collect_block");
    await agree(clock, s, "cobblestone", 64);
    await clock.advance(after);
    assert.equal(s.calls("pick_up_items"), 0);
    s.toss("cobblestone", 64);
    await clockUntil(clock, () => s.calls("pick_up_items") === 1, TWO_POLLS);
    await clockUntil(clock, () => s.trades()[0]?.state === "done", 30_000);
    assert.deepEqual(s.scores(), [["gift_received", 12]]);
  }));
}

// Plan a7 Task 41: the reply only thanks; the gift question's answer agrees the gift.
test("a player's gift line thanked for with no trade is agreed by the gift question and scored when the goods arrive", onClock(async (clock, t) => {
  const s = scene(t);
  s.chat.reply({ ...gift("cobblestone", 64), trade: undefined, spoken_to: ["Ayla"] }).giftReply({ gift: [{ item: "cobblestone", count: 64 }] });
  await clock.settle(s.agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone")), 30_000);
  await clockUntil(clock, () => s.trades().length === 1, 30_000);
  s.toss("cobblestone", 64);
  await clockUntil(clock, () => s.trades()[0]?.state === "done", 30_000);
  assert.deepEqual([s.received(), s.scores(), s.chat.requests.length, s.chat.giftAsks.length], [[{ item: "cobblestone", count: 64 }], [["gift_received", 12]], 1, 1]);
}));

test("goods tossed while she is still answering the line are the gift", onClock(async (clock, t) => {
  const s = scene(t);
  const release = s.chat.hold();
  s.chat.reply(gift("cobblestone", 64));
  const heard = s.agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
  await clock.advance(2_000);
  s.toss("cobblestone", 64);
  release();
  await clock.settle(heard, 30_000);
  await clockUntil(clock, () => s.trades()[0]?.state === "done", 30_000);
  assert.deepEqual([s.scores(), s.calls("pick_up_items")], [[["gift_received", 12]], 1]);
}));

test("what she drops while she answers the line is not the gift", onClock(async (clock, t) => {
  const s = scene(t);
  s.runtime.snapshot = { ...s.runtime.snapshot, inventory: [{ name: "cobblestone", count: 10 }] };
  await clock.advance(20_000);
  const release = s.chat.hold();
  s.chat.reply(gift("cobblestone", 64));
  const heard = s.agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
  await clock.advance(2_000);
  s.runtime.snapshot = { ...s.runtime.snapshot, inventory: [] };
  s.toss("cobblestone", 10);
  await clock.advance(2_000);
  release();
  await clock.settle(heard, 30_000);
  await clock.advance(MIN);
  assert.deepEqual([s.trades().length, s.calls("pick_up_items")], [1, 0]);
}));

for (const [toss, another] of [[12_000, false], [2_000, true]] as const) {
  test(`goods tossed ${toss / 1000} s before the line are the gift${another ? ", another gift open" : ""}`, onClock(async (clock, t) => {
    const s = scene(t);
    if (another) await agree(clock, s, "dirt", 64);
    await clock.advance(20_000);
    s.toss("cobblestone", 64);
    await clock.advance(toss);
    await agree(clock, s, "cobblestone", 64);
    await clock.advance(MIN);
    assert.deepEqual([s.calls("pick_up_items"), s.scores()], [1, [["gift_received", 12]]]);
  }));
}

for (const own of [false, true]) {
  test(`an earlier gift of the item leaves no baseline behind: ${own ? "her stack dropped since is not the next gift" : "the next gift is picked up although goods lay there then"}`, onClock(async (clock, t) => {
    const s = scene(t);
    if (!own) s.toss("cobblestone", 64);
    await clock.advance(61_000);
    await agree(clock, s, "cobblestone", 32);
    await clock.advance(20 * MIN);
    s.runtime.groundItems = [];
    if (own) s.toss("cobblestone", 64); // dropped by her, with no gift open
    await clock.advance(10 * MIN);
    const release = s.chat.hold();
    s.chat.reply(gift("cobblestone", 64));
    const heard = s.agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
    await clock.advance(2_000);
    if (!own) s.toss("cobblestone", 64); // tossed while she answers: no tick has looked at the ground since the line
    release();
    await clock.settle(heard, 30_000);
    await clock.advance(MIN);
    assert.deepEqual([s.calls("pick_up_items"), s.scores()], own ? [0, []] : [1, [["gift_received", 12]]]);
  }));
}

test("10 blocks she places in the reading of the toss are not taken off the gift", onClock(async (clock, t) => {
  const s = scene(t);
  s.runtime.snapshot = { ...s.runtime.snapshot, inventory: [{ name: "cobblestone", count: 64 }] };
  await agree(clock, s, "cobblestone", 64);
  s.runtime.addItem("cobblestone", -10);
  s.toss("cobblestone", 64);
  await clock.advance(MIN);
  assert.deepEqual([s.received(), s.scores()], [[{ item: "cobblestone", count: 64 }], [["gift_received", 12]]]);
}));

test("a block placed each second since before the line is not taken off the gift tossed after it", onClock(async (clock, t) => {
  const s = scene(t);
  s.runtime.snapshot = { ...s.runtime.snapshot, inventory: [{ name: "cobblestone", count: 64 }] };
  const build = async (seconds: number) => { for (let i = 0; i < seconds; i += 1) { s.runtime.addItem("cobblestone", -1); await clock.advance(1_000); } };
  await build(12);
  const release = s.chat.hold();
  s.chat.reply(gift("cobblestone", 64));
  const heard = s.agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone"));
  await build(1);
  s.toss("cobblestone", 64);
  await build(5);
  release();
  await clock.settle(heard, 30_000);
  await clock.advance(MIN);
  assert.deepEqual(s.scores(), [["gift_received", 12]]);
}));

// One block she mined and left lying each 3 s.
test("goods that keep appearing while she mines cut her step at the first and then only at each turn", onClock(async (clock, t) => {
  const s = scene(t, { goal: "build yourself a base" });
  await busyWith(clock, s, COLLECT_LOGS, "collect_block");
  await agree(clock, s, "cobblestone", 64);
  delete s.runtime.failures.pick_up_items;
  for (let i = 0; i < 60; i += 1) {
    // One heap, as if the game merges them (unverified): sixteen separate drops would fill the list.
    s.runtime.groundItems = [{ item: "cobblestone", count: (s.runtime.groundItems[0]?.count ?? 0) + 1, distance: 1 }];
    await clock.advance(3_000);
  }
  assert.equal(s.calls("pick_up_items"), 4, "at once, then 15, 30 and 60 s later, and none past startMinutes");
}));

for (const [by, speaker, reply] of [
  ["a line of the giver's", "Theo", { say: "Yes.", route: "talk", request: "" }],
  ["a stop ends her step", "Steve", { say: "Ok.", route: "stop", request: "" }],
] as const) {
  test(`goods held back while she mines are picked up before their turn after ${by}`, onClock(async (clock, t) => {
    const s = scene(t, { goal: "build yourself a base" });
    await busyWith(clock, s, COLLECT_LOGS, "collect_block");
    await agree(clock, s, "cobblestone", 64);
    s.toss("cobblestone", 1);
    await clock.advance(3_000);
    s.toss("cobblestone", 63);
    await clock.advance(3_000);
    assert.equal(s.calls("pick_up_items"), 1, "only the first came at once");
    s.chat.reply(reply);
    s.runtime.inbox.push(say(speaker, "Ayla, stop that")); // read by the poll, as in the game: a line of the giver's starts its watch
    await clockUntil(clock, () => s.calls("pick_up_items") === 2, 8_000);
    await clockUntil(clock, () => s.trades()[0]?.state === "done", 30_000);
  }));
}

test("goods an open gift awaits stay the gift when a second gift of the item is agreed", onClock(async (clock, t) => {
  const s = scene(t);
  await agree(clock, s, "cobblestone", 32);
  s.runtime.groundItems.push({ item: "cobblestone", count: 32, distance: 1 }); // the pick-up still fails
  await clock.advance(61_000);
  await agree(clock, s, "cobblestone", 64);
  delete s.runtime.failures.pick_up_items;
  await clock.advance(3 * MIN);
  assert.equal(s.trades().flatMap((trade) => trade.received).reduce((sum, r) => sum + r.count, 0), 32);
}));

test("goods out of reach are tried a bounded number of times, and a further toss at once", onClock(async (clock, t) => {
  const s = scene(t);
  await agree(clock, s, "cobblestone", 64);
  s.runtime.groundItems.push({ item: "cobblestone", count: 32 }); // the pick-up still fails
  await clock.advance(20_000);
  assert.equal(s.calls("pick_up_items"), 2, "at once, and 15 s later");
  s.runtime.groundItems.push({ item: "cobblestone", count: 8 });
  await clockUntil(clock, () => s.calls("pick_up_items") === 3, TWO_POLLS);
  await clock.advance(12 * MIN);
  // One more 60 s after that one; the wait then doubles to a turn past `startMinutes` (3), so none.
  assert.equal(s.calls("pick_up_items"), 4);
  assert.deepEqual(s.trades().map((trade) => [trade.state, trade.note]), [["cancelled", "nobody gave"]]);
}));

test("goods just beyond the pick-up radius start no collect; within it they do", onClock(async (clock, t) => {
  const s = scene(t);
  await agree(clock, s, "cobblestone", 64);
  s.toss("cobblestone", 64, 6.1);
  await clock.advance(MIN);
  assert.equal(s.calls("pick_up_items"), 0);
  s.runtime.groundItems = [{ item: "cobblestone", count: 64, distance: 6 }];
  await clockUntil(clock, () => s.calls("pick_up_items") === 1, TWO_POLLS);
}));

test("a runtime that lists no dropped items: the first turn may cut her step, the later ones wait for it to end", onClock(async (clock, t) => {
  const s = scene(t, { goal: "build yourself a base" });
  s.runtime.listsDroppedItems = false;
  await busyWith(clock, s, COLLECT_LOGS, "collect_block");
  await agree(clock, s, "cobblestone", 64);
  await clock.advance(200_000);
  assert.deepEqual([s.calls("pick_up_items"), s.calls("collect_block")], [1, 2]);
}));

for (const giverAt of [2, 100]) {
  test(`stone she mines on orders never pays a gift, the giver ${giverAt} blocks away`, onClock(async (clock, t) => {
    const s = scene(t);
    s.runtime.durations.collect_block = 3;
    const stone = { step: { skill: "collect_block", block: "stone", count: 32 } };
    s.action.reply(stone, { done: "got it" }, stone, { done: "got it" });
    await agree(clock, s, "cobblestone", 64);
    s.runtime.snapshot = { ...s.runtime.snapshot, players: [{ username: "Theo", position: { x: giverAt, y: 64, z: 0 } }] };
    for (const mined of [32, 64]) {
      s.chat.reply(order("collect 32 stone"), { say: "There." });
      await clock.settle(s.agent.handle(say("Steve", "Ayla, collect 32 stone")), 30_000);
      await clockUntil(clock, () => s.runtime.snapshot.inventory.some((stack) => stack.name === "cobblestone" && stack.count === mined), MIN);
      await clock.advance(30_000);
    }
    assert.deepEqual([s.received(), s.scores()], [[], []]);
  }));
}

test("goods she drops herself on an order do not pay a gift; what is tossed after does, and no more", onClock(async (clock, t) => {
  const s = scene(t);
  s.runtime.snapshot = { ...s.runtime.snapshot, inventory: [...s.runtime.snapshot.inventory, { name: "cobblestone", count: 64 }] };
  s.runtime.succeedEffects.drop_item = () => { s.runtime.addItem("cobblestone", -64); s.toss("cobblestone", 64); };
  await agree(clock, s, "cobblestone", 64);
  s.action.reply({ step: { skill: "drop_item", items: [{ item: "cobblestone", count: 64 }] } }, { done: "dropped" });
  s.chat.reply(order("drop 64 cobblestone"), { say: "There." });
  await clock.settle(s.agent.handle(say("Theo", "Ayla, drop your cobblestone")), 30_000);
  await clock.advance(MIN);
  assert.deepEqual([s.calls("drop_item"), s.calls("pick_up_items"), s.received()], [1, 0, []], takenObjectives(s.events).join("\n"));
  // Less than the whole side: the trade's cap cannot hide one of her own counted with it.
  s.toss("cobblestone", 40);
  await clock.advance(MIN);
  assert.deepEqual([s.received(), s.scores()], [[{ item: "cobblestone", count: 40 }], []]);
}));

test("goods that lay there for over a minute before the line are not the gift", onClock(async (clock, t) => {
  const s = scene(t);
  s.toss("cobblestone", 64);
  await clock.advance(61_000);
  await agree(clock, s, "cobblestone", 64);
  await clock.advance(MIN);
  assert.deepEqual([s.calls("pick_up_items"), s.received()], [0, []]);
}));

for (const [when, lay, then] of [["near, walked away from and back to", 1, [9, 2]], ["beyond the radius, walked up to", 8, [3]]] as const) {
  test(`goods that lay there for over a minute before the line, ${when}, are still not the gift`, onClock(async (clock, t) => {
    const s = scene(t);
    s.toss("cobblestone", 64, lay);
    await clock.advance(61_000);
    await agree(clock, s, "cobblestone", 64);
    for (const distance of then) {
      s.runtime.groundItems = [{ item: "cobblestone", count: 64, distance }];
      await clock.advance(10_000);
    }
    assert.deepEqual([s.calls("pick_up_items"), s.received()], [0, []]);
  }));
}

test("a gift lying beyond sixteen nearer drops, which the status cannot list, is still picked up", onClock(async (clock, t) => {
  const s = scene(t);
  await agree(clock, s, "cobblestone", 64);
  for (let i = 0; i < 16; i += 1) s.toss("rotten_flesh", 1, 0.5);
  s.toss("cobblestone", 64);
  await clockUntil(clock, () => s.trades()[0]?.state === "done", MIN);
}));

test("past startMinutes, goods that appear start no collect; the gift said again starts its time over", onClock(async (clock, t) => {
  const s = scene(t);
  await agree(clock, s, "cobblestone", 64);
  await clock.advance(4 * MIN);
  s.toss("cobblestone", 64);
  await clock.advance(MIN);
  assert.equal(s.calls("pick_up_items"), 0);
  s.chat.reply(gift("cobblestone", 64));
  await clock.settle(s.agent.handle(say("Theo", "Ayla, a gift for you: 64 cobblestone")), 30_000);
  await clockUntil(clock, () => s.calls("pick_up_items") === 1, TWO_POLLS);
}));

test("after a collect of the gift is stopped, what her own step mines is not the gift", onClock(async (clock, t) => {
  const s = scene(t);
  await agree(clock, s, "cobblestone", 64);
  s.runtime.durations.pick_up_items = 1_000_000;
  s.toss("cobblestone", 64);
  await clockUntil(clock, () => s.calls("pick_up_items") === 1, MIN);
  s.chat.reply({ say: "Ok.", route: "stop", request: "" });
  await clock.settle(s.agent.handle(say("Theo", "Ayla, stop that")), 30_000);
  await clock.advance(10_000);
  s.runtime.groundItems = [];
  s.runtime.durations.collect_block = 5;
  s.action.reply({ step: { skill: "collect_block", block: "stone", count: 32 } }, { done: "got it" });
  s.chat.reply(order("collect 32 stone"), { say: "There." });
  await clock.settle(s.agent.handle(say("Steve", "Ayla, collect 32 stone")), 30_000);
  await clockUntil(clock, () => s.runtime.snapshot.inventory.some((stack) => stack.name === "cobblestone"), MIN);
  await clock.advance(30_000);
  assert.deepEqual(s.received(), []);
}));

test("a bot's gift that reaches the bag while an order of hers runs is still counted", onClock(async (clock, t) => {
  const board = new TradeBoard();
  answersTo(board, "Theo");
  board.post({ id: "Theo-Ayla-1", proposer: "Theo", partner: "Ayla", give: [{ item: "cobblestone", count: 64 }], get: [], first: "me", postedAt: 1 });
  const s = scene(t, { board });
  s.runtime.durations.collect_block = 1_000_000;
  s.action.reply({ step: COLLECT_LOGS }, { done: "got it" });
  s.chat.reply(order("collect 16 oak_log"), { say: "There." });
  await clock.settle(s.agent.handle(say("Steve", "Ayla, collect 16 oak_log")), 30_000);
  await clockUntil(clock, () => s.calls("collect_block") === 1, 30_000);
  await agree(clock, s, "cobblestone", 64);
  s.runtime.addItem("cobblestone", 64);
  await clockUntil(clock, () => s.trades()[0]?.state === "done", MIN);
}));

test("goods that reach the bag while she is idle and the giver near pay the gift; during a step of hers they do not", onClock(async (clock, t) => {
  const s = scene(t, { goal: "build yourself a base" });
  await busyWith(clock, s, COLLECT_LOGS, "collect_block");
  await agree(clock, s, "cobblestone", 64);
  s.runtime.addItem("cobblestone", 16);
  await clock.advance(MIN);
  assert.deepEqual(s.received(), [], "her step ran: its gains are hers");
  const idle = scene(t);
  await agree(clock, idle, "cobblestone", 64);
  idle.runtime.addItem("cobblestone", 16);
  await clockUntil(clock, () => idle.received().length > 0, TWO_POLLS);
  assert.deepEqual(idle.received(), [{ item: "cobblestone", count: 16 }]);
}));

test("goods tossed while an order runs are collected after it, and what the order mines is not the gift", onClock(async (clock, t) => {
  const s = scene(t);
  s.runtime.durations.collect_block = 5;
  s.action.reply({ step: { skill: "collect_block", block: "stone", count: 32 } }, { done: "got it" });
  await agree(clock, s, "cobblestone", 64);
  s.chat.reply(order("collect 32 stone"), { say: "There." });
  await clock.settle(s.agent.handle(say("Steve", "Ayla, collect 32 stone")), 30_000);
  await clockUntil(clock, () => s.calls("collect_block") === 1, 30_000);
  s.toss("cobblestone", 40);
  await clockUntil(clock, () => s.received().length > 0, MIN);
  await clock.advance(TWO_POLLS);
  assert.deepEqual(s.received(), [{ item: "cobblestone", count: 40 }], "the 32 she mined are no part of it");
}));

test("a gift tossed in part, then ended by the clock, leaves her owing nothing: she may trade what she was handed", onClock(async (clock, t) => {
  const s = scene(t);
  await agree(clock, s, "cobblestone", 64);
  s.toss("cobblestone", 40);
  await clock.advance(11 * MIN);
  assert.deepEqual(s.trades().map((trade) => [trade.state, trade.note]), [["cancelled", "they gave only 40 of 64 cobblestone"]]);
  assert.deepEqual([s.relations().trades.owed(), s.scores()], [[], []]);
  const snapshot = { ...await s.runtime.status(), players: [{ username: "Bruno", position: { x: 1, y: 64, z: 0 } }] };
  assert.equal(s.relations().trades.checkDecision({ action: "propose", give: [{ item: "cobblestone", count: 40 }], get: [{ item: "bread", count: 1 }], first: "me" }, "Bruno", snapshot), null);
}));
