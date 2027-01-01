// Tests of the stock an order may send to the village's shared warehouse: `store_items` with "to": "warehouse" takes from
// the bag like a give (spec 2026-12-23-relation-score-range sections 1 and 9; plan 2026-12-25-collab-after-trust Task 1b).
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import type { AgentOptions } from "../agent.ts";
import { memoryNote } from "../memory.ts";
import type { Persona } from "../persona.ts";
import { TradeBoard } from "../relations/board.ts";
import { FakeRuntime, until } from "../testing.ts";
import { VillageBoard } from "../village/board.ts";
import { AYLA_DOOR, DIM, homeAt, plotRow, WAREHOUSE_DOOR } from "../village/village-fixtures.test.ts";
import { answersTo, others, say, talkOptions } from "./agent-fixtures.test.ts";
import { ayla, carrying, finished, type Fixture, logsHeld, ordered, stepEvents, stockRows, strangerRated } from "./consent-fixtures.test.ts";

const WALK = { step: { skill: "go_to", x: 2, y: 64, z: 0 } };
const DONE = { done: "done" };
const store = (count: number) => ({ step: { skill: "store_items", items: [{ item: "oak_log", count }], to: "warehouse" } });
const collect = (count: number) => ({ step: { skill: "collect_block", block: "oak_log", count } });

/** The warehouse's one chest, inside its box. */
const CHEST = { x: 1, y: 64, z: 14 };

/** An Ayla of Theo's village who knows the ready warehouse, with `logs` in her bag; a deposit moves its items out of it. */
function member(t: Parameters<typeof ayla>[0], logs: number, persona: Partial<Persona>, options: Partial<AgentOptions> = {}): Fixture {
  const runtime = carrying(logs);
  runtime.seedLand({ home: AYLA_DOOR, owner: "Ayla" });
  runtime.areas.push(plotRow(50, "home", { x: 21, y: 64, z: 0 }, "Theo", { village: true }), plotRow(51, "warehouse", WAREHOUSE_DOOR, "Ayla"));
  runtime.itemFamilies = { storage: ["chest", "barrel"] };
  runtime.world.set(`${CHEST.x},${CHEST.y},${CHEST.z}`, "chest");
  runtime.simulateInventory = true;
  runtime.succeedEffects.use_container = (input) => {
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, -count);
  };
  runtime.notes.push(memoryNote({ kind: "home", home: homeAt(AYLA_DOOR) }));
  runtime.notes.push(memoryNote({ kind: "village_places", warehouse: { builder: "Ayla", door: WAREHOUSE_DOOR, facing: "south", ...plotBox("warehouse", WAREHOUSE_DOOR), template: "medieval-small", ready: true, stock: [], dimension: DIM, source: "built" } }));
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  return ayla(t, runtime, persona, { villageBoard: board, ...options });
}

const deposits = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "use_container");
const detail = (f: Fixture, at: number) => stepEvents(f.events)[at]?.detail ?? "";
const outcome = (f: Fixture, at: number) => stepEvents(f.events)[at]?.outcome;

test("a stranger's order to the warehouse is refused: the bag is as it was, nothing is charged and the next step runs", async (t) => {
  const f = member(t, 40, strangerRated(0));
  await ordered(f, "Mia", "put 10 logs in the warehouse", store(10), WALK, DONE);
  assert.match(detail(f, 0), /^\[NOT_TRUSTED\] Mia may not take that much of your stock \(you rate them 0\): on their word you may give or drop no more oak_log for now/u);
  assert.equal(logsHeld(f.runtime), 40);
  assert.deepEqual(deposits(f.runtime), []);
  assert.deepEqual(stockRows(f.events), []);
  assert.equal(outcome(f, 1), "done", detail(f, 1));
});

test("a friend at 60 may have a quarter of the logs stored, no more, and it costs as a gift of stock does", async (t) => {
  const f = member(t, 40, strangerRated(60));
  await ordered(f, "Mia", "put your logs in the warehouse", store(11), store(10), DONE);
  assert.match(detail(f, 0), /^\[NOT_TRUSTED\] .* at most 10 more oak_log for now/u);
  assert.equal(outcome(f, 1), "done", detail(f, 1));
  assert.equal(logsHeld(f.runtime), 30);
  assert.equal(stockRows(f.events).length, 1);
});

test("a second order inside 30 minutes finds the friend's share at 100 taken", async (t) => {
  const f = member(t, 40, strangerRated(100));
  await ordered(f, "Mia", "put 20 logs in the warehouse", store(20), DONE);
  assert.equal(logsHeld(f.runtime), 20, detail(f, 0));
  await ordered(f, "Mia", "put one more in", store(1), DONE);
  assert.match(detail(f, 1), /^\[NOT_TRUSTED\] .* no more oak_log for now/u);
  assert.equal(logsHeld(f.runtime), 20);
});

test("what a stranger's order fetched goes to the warehouse free of the share and of its cost", async (t) => {
  const f = member(t, 40, strangerRated(0));
  await ordered(f, "Mia", "collect 5 logs for the warehouse", collect(5), store(6), store(5), DONE);
  assert.match(detail(f, 1), /^\[NOT_TRUSTED\] .* at most 5 more oak_log for now/u);
  assert.equal(outcome(f, 2), "done", detail(f, 2));
  assert.equal(logsHeld(f.runtime), 40);
  assert.deepEqual(stockRows(f.events), []);
});

test("an order of an authority name empties the whole stock into the warehouse", async (t) => {
  const f = member(t, 40, strangerRated(0));
  await ordered(f, "Server", "put your logs in the warehouse", store(40), DONE);
  assert.equal(outcome(f, 0), "done", detail(f, 0));
  assert.equal(logsHeld(f.runtime), 0);
  assert.deepEqual(stockRows(f.events), []);
});

test("a stranger's order to put the logs into the bot's own home chest is not checked", async (t) => {
  const f = member(t, 40, strangerRated(0));
  f.runtime.containers = [{ x: 0, y: 64, z: -2, blockName: "chest", slotCount: 27, usedSlots: 0 }];
  await ordered(f, "Mia", "put your logs away at home", { step: { skill: "store_items", items: [{ item: "oak_log", count: 40 }], to: "home" } }, DONE);
  assert.equal(outcome(f, 0), "done", detail(f, 0));
  assert.equal(logsHeld(f.runtime), 0);
  assert.deepEqual(stockRows(f.events), []);
});

// Spec section 9: between bots, a trust refusal with nothing handed over answers "refused"; what went in is handed.
for (const { how, steps, answer } of [
  { how: "refused, then done with nothing stored", steps: [store(20), DONE], answer: "refused" },
  { how: "refused, then given up", steps: [store(20), { give_up: "no" }], answer: "refused" },
  { how: "refused, then a smaller store done", steps: [store(20), store(10), DONE], answer: "done" },
]) {
  test(`a bot's order to the warehouse, ${how}, is answered ${answer}`, async (t) => {
    const board = new TradeBoard();
    // Tom is a bot with no village row: a member (Theo) would have all of the logs.
    const answers = answersTo(board, "Tom");
    const f = member(t, 40, strangerRated(60), talkOptions({ tradeBoard: board, otherAgents: others("Tom") }));
    await ordered(f, "Tom", "put logs in the warehouse", ...steps);
    assert.deepEqual(answers, ["agreed", answer]);
  });
}

// Plan 2026-12-26-collab-share-and-lend Task 3a: a bot of the village (Theo, whose home row the records hold) may have all
// of each kind, whatever it is rated. Mia is a player the records list; Tom is a bot with no row.
const bots = () => talkOptions({ tradeBoard: new TradeBoard(), otherAgents: others("Theo", "Tom") });

/** Ayla of Theo's village, rating a stranger `rated`, with Theo in talk range. */
function housemate(t: Parameters<typeof ayla>[0], logs: number, rated: number): Fixture {
  const f = member(t, logs, strangerRated(rated), bots());
  f.runtime.snapshot = { ...f.runtime.snapshot, players: [...f.runtime.snapshot.players, { username: "Theo", position: { x: 2, y: 64, z: 2 } }] };
  return f;
}

test("a bot of the village rated 0 may have all 100 logs stored, and it costs as a gift of all the stock does", async (t) => {
  const f = housemate(t, 100, 0);
  await ordered(f, "Theo", "put your logs in the warehouse", store(100), DONE);
  assert.equal(outcome(f, 0), "done", detail(f, 0));
  assert.equal(logsHeld(f.runtime), 0);
  assert.deepEqual(stockRows(f.events).map((row) => row.delta), [-4]);
});

test("a player the village records list is no member: a stranger's share", async (t) => {
  const f = housemate(t, 100, 0);
  f.runtime.areas.push(plotRow(52, "home", { x: 42, y: 64, z: 0 }, "Mia", { village: true }));
  await ordered(f, "Mia", "put 1 log in the warehouse", store(1), WALK, DONE);
  assert.match(detail(f, 0), /^\[NOT_TRUSTED\] Mia may not take that much of your stock .* no more oak_log for now/u);
  assert.equal(logsHeld(f.runtime), 100);
  assert.equal(outcome(f, 1), "done", detail(f, 1));
});

for (const { rated, asked, allowed } of [{ rated: 0, asked: 1, allowed: "no" }, { rated: 60, asked: 26, allowed: "at most 25" }]) {
  test(`a bot with no village row rated ${rated} keeps the score's share of 100 logs: ${allowed}`, async (t) => {
    const f = housemate(t, 100, rated);
    await ordered(f, "Tom", "put your logs in the warehouse", store(asked), WALK, DONE);
    assert.match(detail(f, 0), new RegExp(`^\\[NOT_TRUSTED\\] Tom is another bot .* ${allowed} more oak_log for now`, "u"));
    assert.equal(logsHeld(f.runtime), 100);
    assert.equal(outcome(f, 1), "done", detail(f, 1));
  });
}

test("a member whose village row goes between two steps is refused at the second, and the next step runs", async (t) => {
  const f = housemate(t, 100, 0);
  // Another neighbour keeps the warehouse a village's once Theo's row is gone, so the second store still reaches the check.
  f.runtime.areas.push(plotRow(53, "home", { x: 42, y: 64, z: 0 }, "Kev", { village: true }));
  const deposit = f.runtime.succeedEffects.use_container!;
  f.runtime.succeedEffects.use_container = (input) => {
    deposit(input);
    f.runtime.areas = f.runtime.areas.filter((area) => area.owner !== "Theo");
  };
  await ordered(f, "Theo", "put your logs in the warehouse", store(10), store(9), WALK, DONE);
  assert.equal(outcome(f, 0), "done", detail(f, 0));
  assert.match(detail(f, 1), /^\[NOT_TRUSTED\] Theo .* no more oak_log for now/u);
  assert.equal(logsHeld(f.runtime), 90);
  assert.equal(outcome(f, 2), "done", detail(f, 2));
});

test("a member's second order, after 100 logs given, may have what is held by then", async (t) => {
  const f = housemate(t, 100, 0);
  await ordered(f, "Theo", "put your logs in the warehouse", store(100), DONE);
  f.runtime.addItem("oak_log", 10);
  await ordered(f, "Theo", "these too", store(10), DONE);
  assert.equal(outcome(f, 1), "done", detail(f, 1));
  assert.equal(logsHeld(f.runtime), 0);
});

// The room-making drop keeps the score's share: a member's right is to what it asks for, not to what the bag sheds. A drop
// the member asks for is allowed, so the hint says not to make room that way, never that it may not.
test("a full bag on a member's order at 0 names no drop of the stock, and a drop asked for still runs", async (t) => {
  const f = housemate(t, 100, 0);
  f.runtime.failNext.collect_block = { error: "[INVENTORY_FULL] no free inventory slot" };
  await ordered(f, "Theo", "collect stone", { step: { skill: "collect_block", block: "stone", count: 5 } }, { step: { skill: "drop_item", items: [{ item: "oak_log" }] } }, DONE);
  assert.match(detail(f, 0), /do not drop all your oak_log to make room/u);
  assert.doesNotMatch(detail(f, 0), /drop_item|you may not drop/u);
  assert.equal(outcome(f, 1), "done", detail(f, 1));
});

test("the warehouse store of its own goal is not checked", async (t) => {
  const f = member(t, 40, { ...strangerRated(0), goal: "Keep the village supplied." });
  f.planner.reply({ objective: "Put your logs in the warehouse." }, { rest: 60 });
  f.action.reply(store(40), DONE);
  void f.agent.handle(say("Mia", "hello"));
  await until(() => finished(f.events).length > 0);
  assert.equal(outcome(f, 0), "done", detail(f, 0));
  assert.equal(logsHeld(f.runtime), 0);
});
