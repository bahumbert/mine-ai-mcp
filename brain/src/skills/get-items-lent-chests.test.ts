// Tests of get_items at the chests Ayla lent Tester: what is taken up to the grant, and what a take leaves for the lender
// and the loan.
import assert from "node:assert/strict";
import test from "node:test";
import { useContainerOutcomes } from "#src/actions/use-container/contract.ts";
import { seenChestSql } from "../bot-data-sql.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { leftToTake, type ChestBoard, type ChestPlace } from "../relations/chest-board.ts";
import { runStep } from "../skills.ts";
import type { FakeRuntime } from "../testing.ts";
import { contentsOf } from "../testing-containers.ts";
import { calls, carried, chestRuntime, detailOf, emptyBatch, GET_ITEM, GRANT, lentBy, place, type Row, shortBatch, spendGrant } from "./get-items-chest-fixtures.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** The report Tester hands Ayla of her chest at `x`, which holds `held` bread. */
const reportOf = (x: number, held: number) => ({ by: "Tester", dimension: "overworld", position: { x, y: 64, z: 0 }, blockName: "chest", slotCount: 27, contents: contentsOf(new Map([["bread", held]])), observedAt: "2026-12-25T10:00:00.000Z" });

// Chests Ayla lent Tester (a grant of bread, spec 2026-12-23-collab-s2a-chests D6): read from the loan's places, capped by the grant rows.

test("a chest Ayla lent is withdrawn from up to the grant: 3 granted, 8 asked, 3 taken from it and 5 gathered, the take clause says lent by Ayla", async () => {
  const runtime = chestRuntime([]);
  runtime.chestGrantRows = [GRANT("bread", 3)];
  const result = await runStep(GET_ITEM("bread", 8), contextFor(runtime, { self: "Tester", chestBoard: lentBy(runtime, [place(100, 74)]) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container"), [{ operation: "withdraw", x: 100, y: 64, z: 0, items: [{ item_name: "bread", count: 3 }] }]);
  assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [5]);
  assert.match(detailOf(result), /took 3 bread from the chest at x=100 y=64 z=0 lent by "Ayla"/u);
  assert.equal(carried(runtime, "bread"), 8);
});

test("two lent chests, A holding 1 and B 9, 3 granted, 8 asked: A gives 1, B is asked the 2 the grant still allows, 5 gathered", async () => {
  const runtime = chestRuntime([]);
  runtime.chestGrantRows = [GRANT("bread", 3)];
  const result = await runStep(GET_ITEM("bread", 8), contextFor(runtime, { self: "Tester", chestBoard: lentBy(runtime, [place(100, 1), place(200, 9)]) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container"), [
    { operation: "withdraw", x: 100, y: 64, z: 0, items: [{ item_name: "bread", count: 1 }] },
    { operation: "withdraw", x: 200, y: 64, z: 0, items: [{ item_name: "bread", count: 2 }] },
  ]);
  assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [5]);
});

test("a lent chest and the bot's own chest at one place are one stop: the own chest's 8 are taken, uncapped, and no `lent by` is said", async () => {
  const runtime = chestRuntime([[100, 64, 0, "chest", "bread", 74]]);
  runtime.chestGrantRows = [GRANT("bread", 3)];
  // The cell is the bot's own in the world: the loan only names it.
  const result = await runStep(GET_ITEM("bread", 8), contextFor(runtime, { self: "Tester", chestBoard: lentBy(runtime, [place(100, 74)], false) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container"), [{ operation: "withdraw", x: 100, y: 64, z: 0, items: [{ item_name: "bread", count: 8 }] }]);
  assert.deepEqual(calls(runtime, "collect_block"), []);
  assert.doesNotMatch(detailOf(result), /lent by/u);
});

test("two lent chests, A holding 9 for 3 granted and asked: A gives 3 and B is not walked to", async () => {
  const runtime = chestRuntime([]);
  runtime.chestGrantRows = [GRANT("bread", 3)];
  const result = await runStep(GET_ITEM("bread", 3), contextFor(runtime, { self: "Tester", chestBoard: lentBy(runtime, [place(100, 9), place(200, 9)]) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container").map((input) => input.x), [100]);
  assert.equal(carried(runtime, "bread"), 3);
});

test("a lent chest A believed to hold 3 gives 1: the stop after it asks B for the 2 still missing (the plan is made again before each stop)", async () => {
  const runtime = chestRuntime([]);
  runtime.chestGrantRows = [GRANT("bread", 3)];
  runtime.failNext.use_container = { error: shortBatch("bread", 3, 1), status: "partial", effect: () => { runtime.addItem("bread", 1); spendGrant(runtime, "bread", 1); } };
  const result = await runStep(GET_ITEM("bread", 3), contextFor(runtime, { self: "Tester", chestBoard: lentBy(runtime, [place(100, 3), place(200, 9)]) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container"), [
    { operation: "withdraw", x: 100, y: 64, z: 0, items: [{ item_name: "bread", count: 3 }] },
    { operation: "withdraw", x: 200, y: 64, z: 0, items: [{ item_name: "bread", count: 2 }] },
  ]);
  assert.deepEqual(calls(runtime, "collect_block"), []);
  assert.equal(carried(runtime, "bread"), 3);
});

/** Each way a lent chest lends nothing, with the grant rows and the board it is given; all 8 are gathered and no chest is withdrawn from. */
const LENDS_NOTHING: readonly { readonly why: string; readonly prepare: (runtime: FakeRuntime) => void; readonly board: (runtime: FakeRuntime) => ChestBoard | undefined }[] = [
  { why: "no grant row (no grant of Ayla's bread)", prepare: () => {}, board: (runtime) => lentBy(runtime, [place(100, 74)]) },
  {
    why: "a grant read that fails",
    prepare: (runtime) => {
      runtime.chestGrantRows = [GRANT("bread", 3)];
      const read = runtime.queryBotData;
      runtime.queryBotData = async (sql) => {
        if (sql.includes("FROM chest_grants")) throw new Error("grants unreadable");
        return read(sql);
      };
    },
    board: (runtime) => lentBy(runtime, [place(100, 74)]),
  },
  { why: "a loan with no places", prepare: (runtime) => { runtime.chestGrantRows = [GRANT("bread", 3)]; }, board: (runtime) => lentBy(runtime, []) },
  { why: "a loan Ayla stopped", prepare: (runtime) => { runtime.chestGrantRows = [GRANT("bread", 3)]; }, board: (runtime) => { const board = lentBy(runtime, [place(100, 74)]); board.stop("Ayla", "Tester"); return board; } },
  { why: "no chest board", prepare: (runtime) => { runtime.chestGrantRows = [GRANT("bread", 3)]; }, board: () => undefined },
  {
    why: "a chest in another dimension than the bot's",
    prepare: (runtime) => {
      runtime.chestGrantRows = [GRANT("bread", 3)];
      runtime.snapshot = { ...runtime.snapshot, dimension: "minecraft:the_nether" };
    },
    board: (runtime) => lentBy(runtime, [place(100, 74)]),
  },
];

for (const { why, prepare, board } of LENDS_NOTHING) {
  test(`a lent chest that lends nothing is not withdrawn from (${why}): all 8 gathered`, async () => {
    const runtime = chestRuntime([]);
    prepare(runtime);
    const chestBoard = board(runtime);
    const result = await runStep(GET_ITEM("bread", 8), contextFor(runtime, { self: "Tester", ...(chestBoard !== undefined && { chestBoard }) }));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(calls(runtime, "use_container"), []);
    assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [8]);
  });
}

test("a lent chest beyond the range is noted as lent, never as the bot's own: \"Ayla\" lends you 3 bread", async () => {
  const runtime = chestRuntime([]);
  runtime.chestGrantRows = [GRANT("bread", 3)];
  const result = await runStep(GET_ITEM("bread", 8), contextFor(runtime, { self: "Tester", chestBoard: lentBy(runtime, [place(1500, 74)]) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container"), []);
  assert.match(detailOf(result), /; note: "Ayla" lends you 3 bread in a chest 1500 blocks away at x=1500 y=64 z=0$/u);
  assert.doesNotMatch(detailOf(result), /you have/u);
});

test("a grant the near chest used up is not noted: 3 granted, 9 at the near lent chest and 9 beyond the range, 8 asked: no note", async () => {
  const runtime = chestRuntime([]);
  runtime.chestGrantRows = [GRANT("bread", 3)];
  const result = await runStep(GET_ITEM("bread", 8), contextFor(runtime, { self: "Tester", chestBoard: lentBy(runtime, [place(100, 9), place(1500, 9)]) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container").map((input) => input.x), [100]);
  assert.doesNotMatch(detailOf(result), /note:/u);
});

test("the note of a lent chest beyond the range gives what the grant still allows after the withdraw: 5 granted, 3 taken near, 2 left: lends you 2 bread", async () => {
  const runtime = chestRuntime([]);
  runtime.chestGrantRows = [GRANT("bread", 5)];
  const result = await runStep(GET_ITEM("bread", 8), contextFor(runtime, { self: "Tester", chestBoard: lentBy(runtime, [place(100, 3), place(1500, 9)]) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /; note: "Ayla" lends you 2 bread in a chest 1500 blocks away at x=1500 y=64 z=0$/u);
});

test("a partial withdraw the runtime cuts short with a kept code says what it took, then the runtime's own error: no `stopped short`, no `could not take`", async () => {
  const cases = [
    // More than the grant allowed (5 taken of 3): the grant is used up, and the bot's inventory gained the 5. The took clause
    // counts the 3 the stop asked for: a chest is never said to give more than was asked of it (`given`, chest-stock.ts), and
    // the runtime's own error after it says the 5.
    { error: useContainerOutcomes.overGrant(5, "bread", 3, "Ayla", useContainerOutcomes.overGrantBecause.inventoryGain), gained: 5, spent: 3, took: 3 },
    { error: useContainerOutcomes.windowClosed("2 bread", true), gained: 2, spent: 2, took: 2 },
  ];
  for (const { error, gained, spent, took } of cases) {
    const runtime = chestRuntime([]);
    runtime.chestGrantRows = [GRANT("bread", 3)];
    runtime.failNext.use_container = { error, status: "partial", effect: () => { runtime.addItem("bread", gained); spendGrant(runtime, "bread", spent); } };
    const result = await runStep(GET_ITEM("bread", 8), contextFor(runtime, { self: "Tester", chestBoard: lentBy(runtime, [place(100, 74)]) }));
    assert.match(detailOf(result), new RegExp(`^took ${took} bread from the chest at x=100 y=64 z=0 lent by "Ayla"; the chest at x=100 y=64 z=0: `, "u"), detailOf(result));
    assert.ok(detailOf(result).includes(error), detailOf(result));
    assert.doesNotMatch(detailOf(result), /stopped short|could not take/u);
  }
});

// What a take leaves for the lender and the loan (plan 2026-12-23-collab-s2a-chests Task 11b). `lentBy` asks for 8 bread.

/** A board lending the chest at 100 and a bot with a grant of 3 bread; `step` fetches `count` bread. */
function borrower(rows: readonly Row[] = [], places: readonly ChestPlace[] = [place(100, 74)]) {
  const runtime = chestRuntime(rows);
  runtime.chestGrantRows = [GRANT("bread", 3)];
  const board = lentBy(runtime, places);
  const step = (count: number, signal?: AbortSignal) => runStep(GET_ITEM("bread", count), contextFor(runtime, { self: "Tester", chestBoard: board, ...(signal !== undefined && { signal }) }));
  const left = () => leftToTake(board.loansTo("Tester")[0]!);
  return { runtime, board, step, left };
}

test("a granted withdraw hands the owner what the chest held and counts what it gave on the loan", async () => {
  const { runtime, board, step, left } = borrower();
  const result = await step(3);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(board.takeReports("Ayla"), [reportOf(100, 71)]);
  assert.deepEqual(left(), [{ item: "bread", count: 5 }]);
  assert.deepEqual(board.takeHelped("Tester").map((ask) => ask.owner), ["Ayla"]);
  assert.ok(runtime.queries.includes(seenChestSql("Tester", { x: 100, y: 64, z: 0 }, runtime.snapshot.dimension)!), "the row read is this bot's own of that cell");
  // Gone from the lender's chest as of the time it was seen: the record that report writes counts it.
  assert.deepEqual(board.takenFrom("Ayla"), [{ x: 100, y: 64, z: 0, item: "bread", count: 3, borrower: "Tester", at: "2026-12-25T10:00:00.000Z" }]);
});

test("goods asked back from a bot are taken before its own chests, and nothing is left recorded", async () => {
  const { runtime, board, step } = borrower([[50, 64, 0, "chest", "bread", 74]]);
  board.left.put({ owner: "Ayla", asker: "Tester", dimension: "overworld" }, { x: 100, y: 64, z: 0, blockName: "chest" }, [{ item: "bread", count: 3 }], "2026-12-24T10:00:00.000Z");
  board.ask("Ayla", "Tester")!.back = true;
  await step(3);
  assert.deepEqual(calls(runtime, "use_container").filter((input) => input.operation === "withdraw").map((input) => input.x), [100]);
  assert.deepEqual(board.left.by("Tester", "overworld"), []);
});

test("a withdraw from the bot's own chest hands no report and counts nothing on a loan", async () => {
  const { board, step, left } = borrower([[10, 64, 0, "chest", "bread", 74]]);
  const result = await step(3);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(board.takeReports("Ayla"), []);
  assert.deepEqual(left(), [{ item: "bread", count: 8 }]);
  assert.deepEqual(board.takeHelped("Tester"), []);
});

test("a step stopped after a granted withdraw keeps the take's count and its report", async () => {
  const { runtime, board, step, left } = borrower();
  const controller = new AbortController();
  const withdraw = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    withdraw(input);
    controller.abort();
  };
  const result = await step(8, controller.signal);
  assert.equal(result.status, "stopped");
  assert.deepEqual(left(), [{ item: "bread", count: 5 }]);
  assert.deepEqual(board.takeReports("Ayla"), [reportOf(100, 71)]);
});

test("a withdraw whose window or last click the runtime could not confirm hands no report, and still counts what was gained", async () => {
  for (const sentence of [useContainerOutcomes.windowClosed("2 bread", true), useContainerOutcomes.unansweredClick]) {
    const error = `${shortBatch("bread", 3, 2)} ${sentence}`;
    const { runtime, board, step, left } = borrower();
    runtime.failNext.use_container = { error, status: "partial", effect: () => { runtime.addItem("bread", 2); spendGrant(runtime, "bread", 3); } };
    await step(8);
    assert.deepEqual(board.takeReports("Ayla"), [], error);
    assert.deepEqual(left(), [{ item: "bread", count: 6 }], error);
  }
});

// What the code does now, no spec decides it: `given` caps what a chest gave at what the stop asked of it, and the loan and the stock hear that count.
test("an over-grant (5 bread gained on a grant of 3) charges the loan the 3 asked, tells 3 as stock taken, and leaves the 2 more as bread the gather finds in the bag (the join of main's took clause and stock and the collaboration track's loan)", async () => {
  const { runtime, board, left } = borrower();
  const error = useContainerOutcomes.overGrant(5, "bread", 3, "Ayla", useContainerOutcomes.overGrantBecause.inventoryGain);
  runtime.failNext.use_container = { error, status: "partial", effect: () => { runtime.addItem("bread", 5); spendGrant(runtime, "bread", 3); } };
  const stock: { item: string; count: number }[] = [];
  await runStep(GET_ITEM("bread", 8), contextFor(runtime, { self: "Tester", chestBoard: board, tookStock: (items) => stock.push(...items) }));
  assert.deepEqual(left(), [{ item: "bread", count: 5 }]);
  assert.deepEqual(stock, [{ item: "bread", count: 3 }]);
  assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [3]);
});

// What the code does now, no spec decides it: in a hand-off what came out is the withdraw's own answer, else the chest as seen before and after, never the bag.
test("in a hand-off, a withdraw the reflex cut at a lent chest it holds no contents of, 2 bread in the bag by then: no took clause for it, the loan charged nothing, no stock told, the trades told nothing came out, and the next lent chest asked for all the grant allows (the join of main's withdraw beside trades and the collaboration track's lent chest)", async () => {
  const { runtime, board, left } = borrower([], [place(100, 74), place(200, 74)]);
  // The look into the lent chest answers; the withdraw after it is the one cut.
  const cut = { error: "Cancelled: the survival reflex took the body.", status: "cancelled", effect: () => runtime.addItem("bread", 2) } as const;
  runtime.succeedNext.use_container = { result: {}, effect: () => { runtime.failNext.use_container = cut; } };
  const stock: { item: string; count: number }[] = [];
  const brought: (readonly { item: string; count: number }[])[] = [];
  const result = await runStep(GET_ITEM("bread", 3), contextFor(runtime, { self: "Tester", chestBoard: board, tookStock: (items) => stock.push(...items), takingOut: () => (came) => { brought.push(came); } }));
  assert.deepEqual(calls(runtime, "use_container").filter((input) => input.operation === "withdraw").map((input) => [input.x, input.items]), [[100, [{ item_name: "bread", count: 3 }]], [200, [{ item_name: "bread", count: 3 }]]]);
  assert.match(detailOf(result), /^took 3 bread from the chest at x=200 y=64 z=0 lent by "Ayla"; /u);
  assert.doesNotMatch(detailOf(result), /x=100/u);
  // Only what the second chest gave is counted: the cut stop charged the loan nothing.
  assert.deepEqual(left(), [{ item: "bread", count: 5 }]);
  assert.deepEqual([stock, brought], [[{ item: "bread", count: 3 }], [[], [{ item: "bread", count: 3 }]]]);
});

test("a withdraw the chest gave nothing to (it was opened) hands its report and counts nothing taken", async () => {
  const { runtime, board, step, left } = borrower();
  runtime.failNext.use_container = { error: emptyBatch("bread", 3) };
  await step(8);
  assert.deepEqual(board.takeReports("Ayla"), [reportOf(100, 74)]);
  // The chest still shows bread: nothing of the loan is lowered.
  assert.deepEqual(left(), [{ item: "bread", count: 8 }]);
});

test("a lent take followed by a stop that throws is still counted and reported", async () => {
  const { runtime, board, step, left } = borrower([], [place(100, 2), place(200, 74)]);
  const withdraw = runtime.succeedEffects.use_container!;
  let sent = 0;
  runtime.succeedEffects.use_container = (input) => {
    sent += 1;
    if (sent === 2) throw new Error("[BODY_RESTARTED] gone");
    withdraw(input);
  };
  await step(8).catch(() => undefined);
  assert.equal(sent, 2, "the second stop, the other lent chest, was tried");
  assert.deepEqual(left(), [{ item: "bread", count: 6 }]);
  assert.deepEqual(board.takeReports("Ayla"), [reportOf(100, 0)]);
});

test("a chest row that cannot be read, or is not there, leaves the take counted and the step unchanged", async () => {
  for (const read of [async () => [], async () => { throw new Error("bot data is down"); }]) {
    const { runtime, board, step, left } = borrower();
    const query = runtime.queryBotData;
    runtime.queryBotData = async (sql) => sql.includes("FROM observed_containers WHERE") ? read() : query(sql);
    using _installed = createFakeClock({ mode: "mocked" }).install();
    const now = new Date().toISOString();
    const result = await step(3);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(board.takeReports("Ayla"), []);
    assert.deepEqual(left(), [{ item: "bread", count: 5 }]);
    // With no sight of the chest after, the taking is dated now: only a later look of the lender's counts it.
    const [taken] = board.takenFrom("Ayla");
    assert.deepEqual([taken?.count, taken?.at], [3, now], JSON.stringify(taken));
  }
});

/** A bot whose claim read fails: it cannot tell which known chest is its own. */
function unjudging(rows: readonly Row[], places: readonly ChestPlace[], granted: number): { readonly runtime: FakeRuntime; readonly step: () => Promise<{ status: string; detail?: string }> } {
  const runtime = chestRuntime(rows);
  runtime.chestGrantRows = granted > 0 ? [GRANT("bread", granted)] : [];
  const query = runtime.queryBotData;
  runtime.queryBotData = async (sql) => {
    if (sql.includes("FROM observed_claims")) throw new Error("claims unreadable");
    return query(sql);
  };
  const board = lentBy(runtime, places);
  return { runtime, step: () => runStep(GET_ITEM("bread", 8), contextFor(runtime, { self: "Tester", chestBoard: board })) };
}

test("a claim read that fails leaves a lent chest the lender's, never the bot's own: capped by the grant, said lent, not said as `you have`", async () => {
  const near = unjudging([[100, 64, 0, "chest", "bread", 74]], [place(100, 74)], 3);
  const taken = await near.step();
  assert.deepEqual(calls(near.runtime, "use_container").map((input) => (input.items as { count: number }[])[0]?.count), [3]);
  assert.match(detailOf(taken), /lent by "Ayla"/u);
  // The chest is Ayla's in the world too: what was taken is paid from the grant.
  assert.deepEqual(near.runtime.chestGrantRows.map(([item, remaining]) => [item, remaining]), [["bread", 0]]);
  const far = unjudging([[1500, 64, 0, "chest", "bread", 9]], [place(1500, 9)], 3);
  assert.match(detailOf(await far.step()), /; note: "Ayla" lends you 3 bread in a chest 1500 blocks away/u);
  const spent = unjudging([[1500, 64, 0, "chest", "bread", 9]], [place(1500, 9)], 0);
  assert.doesNotMatch(detailOf(await spent.step()), /note:|you have/u);
});
