// Tests of get_items taking from any known chest before it gathers, and noting a chest beyond the range (plan 2026-12-11-l6-storage-stock-a1 Task 9).
import assert from "node:assert/strict";
import test from "node:test";
import { useContainerOutcomes } from "#src/actions/use-container/contract.ts";
import { MAX_CHEST_STOPS } from "../gathering/limits.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { GAIN_SAMPLE_MS, NO_GAIN_MINUTES, watchGain } from "../gain-watch.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { plotRow } from "../village/village-fixtures.test.ts";
import { calls, carried, chestRuntime, detailOf, emptyBatch, GET, GET_ITEM, GRANT, lentBy, place, reports, type Row, shortBatch } from "./get-items-chest-fixtures.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const moveTo = (runtime: FakeRuntime, x: number) => { runtime.snapshot = { ...runtime.snapshot, position: { x, y: 64, z: 0 } }; };

test("a chest 100 blocks away holding the item is withdrawn from: no navigate of its own, no gathering", async () => {
  const runtime = chestRuntime([[100, 64, 0, "chest", "oak_log", 74]]);
  const { took, tookStock } = reports();
  const result = await runStep(GET(20), contextFor(runtime, { tookStock }));
  assert.deepEqual(took, [[{ item: "oak_log", count: 20 }]], "the 20 taken are stock, reported once");
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["use_container"], "the runtime's own reach walks to the chest");
  assert.deepEqual(calls(runtime, "use_container"), [{ operation: "withdraw", x: 100, y: 64, z: 0, items: [{ item_name: "oak_log", count: 20 }] }]);
  assert.match(detailOf(result), /^took 20 oak_log from the chest at x=100 y=64 z=0; got 20 oak_log/u);
  assert.match(runtime.queries[0] ?? "", /replace\(dimension, 'minecraft:', ''\) = 'overworld'/u, "the SQL carries the bot's dimension");
  assert.equal(carried(runtime, "oak_log"), 20);
});

test("the only known chest is in another's house: no withdraw from it, gathering gets all 20", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  const stock = runtime.queryBotData;
  runtime.queryBotData = async (sql) => {
    if (sql.includes("FROM observed_claims")) return [["Theo", "structure", 8, 62, -3, 12, 68, 3, null, null, null, "2026-12-23T10:00:00.000Z"]];
    if (sql.includes("FROM placed_containers")) return [];
    return stock(sql);
  };
  const result = await runStep(GET(20), { ...contextFor(runtime), self: "Tester" });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container"), []);
  assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [20]);
});

test("a barrel is named as it is", async () => {
  const runtime = chestRuntime([[10, 64, 0, "barrel", "oak_log", 74]]);
  const result = await runStep(GET(20), contextFor(runtime));
  assert.match(detailOf(result), /^took 20 oak_log from the barrel at x=10 y=64 z=0; /u);
});

test("a chest with less than asked is emptied and gathering covers the rest", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 5]]);
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container").map((input) => (input.items as { count: number }[])[0]?.count), [5]);
  assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [15], "gathering asks only for what is still missing");
  assert.match(detailOf(result), /^took 5 oak_log from the chest at x=10 y=64 z=0; /u);
  assert.equal(carried(runtime, "oak_log"), 20);
});

test("a withdraw that fails is skipped: gathering gets all 20 and no `took` is said or reported", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  runtime.failNext.use_container = { error: emptyBatch("oak_log", 20) };
  const { took, tookStock } = reports();
  const result = await runStep(GET(20), contextFor(runtime, { tookStock }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [20]);
  assert.doesNotMatch(detailOf(result), /took/u);
  assert.deepEqual(took, []);
});

test("a withdraw the runtime refuses (another's chest) is said in the detail, and gathering gets all 20", async () => {
  const runtime = chestRuntime([[100, 64, 0, "chest", "oak_log", 74]]);
  runtime.failNext.use_container = { error: useContainerOutcomes.notYours("chest", { x: 100, y: 64, z: 0 }, "Theo") };
  const result = await runStep(GET(20), contextFor(runtime));
  assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [20]);
  assert.match(detailOf(result), new RegExp(`could not take from the chest at x=100 y=64 z=0: the chest at 100 64 0 is "Theo"'s, not yours`, "u"));
  assert.doesNotMatch(detailOf(result), /took/u);
});

test("a partial withdraw counts what it moved; a second stop that then fails reports nothing", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74], [20, 64, 0, "chest", "oak_log", 74]]);
  runtime.failNext.use_container = {
    error: shortBatch("oak_log", 20, 3),
    status: "partial",
    effect: () => {
      runtime.addItem("oak_log", 3);
      runtime.failures.use_container = "[CONTAINER_TRANSFER_FAILED] Could not withdraw: the chest holds none now";
    },
  };
  const { took, tookStock } = reports();
  const result = await runStep(GET(20), contextFor(runtime, { tookStock }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /^took 3 oak_log from the chest at x=10 y=64 z=0; /u);
  assert.deepEqual(took, [[{ item: "oak_log", count: 3 }]]);
  assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [17]);
  assert.doesNotMatch(detailOf(result), /stopped short|CONTAINER_BATCH_INCOMPLETE|CONTAINER_TRANSFER_INCOMPLETE/u);
});

test("get_items walks to at most MAX_CHEST_STOPS chests, then gathers the rest", async () => {
  const runtime = chestRuntime(Array.from({ length: MAX_CHEST_STOPS + 1 }, (_, at): Row => [10 * (at + 1), 64, 0, "chest", "oak_log", 1]));
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(calls(runtime, "use_container").length, MAX_CHEST_STOPS);
  assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [20 - MAX_CHEST_STOPS]);
});

test("the only chest is 1500 blocks away: no withdraw, gathering as today, the detail ends with a note", async () => {
  const runtime = chestRuntime([[1200, 64, 800, "chest", "oak_log", 200]]);
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container"), []);
  assert.match(detailOf(result), /; note: you have 200 oak_log in a chest 1442 blocks away at x=1200 y=64 z=800$/u);
  assert.doesNotMatch(detailOf(result), /took/u);
});

test("a gather that fails carries the same note", async () => {
  const runtime = chestRuntime([[1200, 64, 800, "chest", "oak_log", 200]]);
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log within 64 blocks.";
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /; note: you have 200 oak_log in a chest 1442 blocks away at x=1200 y=64 z=800$/u);
});

test("two short items give two note clauses joined by a comma", async () => {
  const runtime = chestRuntime([[1200, 64, 800, "chest", "oak_log", 200], [-1500, 64, 0, "barrel", "dirt", 40]]);
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 2 }, { item: "dirt", count: 2 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /; note: you have 200 oak_log in a chest 1442 blocks away at x=1200 y=64 z=800, 40 dirt in a barrel 1500 blocks away at x=-1500 y=64 z=0$/u);
});

test("a chest in range that holds all of it leaves no note even when a farther chest also holds it", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 30], [3000, 64, 0, "chest", "oak_log", 99]]);
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.doesNotMatch(detailOf(result), /note:/u);
});

test("an abort during the withdraw is stopped, with no gathering", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  const controller = new AbortController();
  runtime.durations.use_container = 2;
  const wait = runtime.wait.bind(runtime);
  runtime.wait = async (actionId) => {
    controller.abort();
    return wait(actionId);
  };
  const result = await runStep(GET(20), contextFor(runtime, { signal: controller.signal }));
  assert.equal(result.status, "stopped");
  assert.deepEqual(calls(runtime, "collect_block"), []);
});

test("a withdraw that meets the count and then a stop: done with the took clause, no gathering", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  const controller = new AbortController();
  const withdraw = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    withdraw(input);
    controller.abort();
  };
  const { took, tookStock } = reports();
  const result = await runStep(GET(20), contextFor(runtime, { signal: controller.signal, tookStock }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /^took 20 oak_log from the chest at x=10 y=64 z=0; got 20 oak_log, now carrying 20 oak_log/u);
  assert.deepEqual(took, [[{ item: "oak_log", count: 20 }]], "reported once, though the stop came right after");
  assert.deepEqual(calls(runtime, "collect_block"), []);
  assert.equal(carried(runtime, "oak_log"), 20);
  // The next action from that end state finishes: a fresh get_items for 20 more withdraws them from the same chest, and is done.
  const next = await runStep(GET(20), contextFor(runtime));
  assert.equal(next.status, "done", JSON.stringify(next));
  assert.equal(carried(runtime, "oak_log"), 40);
});

test("a withdraw that meets the count, then a death and a stop: stopped, nothing is carried", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  const controller = new AbortController();
  const withdraw = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    withdraw(input);
    // The death drops what was taken: the goal is not carried when the stop is read.
    runtime.snapshot = { ...runtime.snapshot, inventory: [] };
    controller.abort();
  };
  const result = await runStep(GET(20), contextFor(runtime, { signal: controller.signal }));
  assert.deepEqual(result, { status: "stopped" });
  assert.equal(carried(runtime, "oak_log"), 0);
});

test("what came out of its own chests is told as stock, an aborted leg's too; another's chest is not", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 5], [20, 64, 0, "chest", "oak_log", 7], [31, 64, 0, "chest", "oak_log", 9]]);
  const known = { y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1 };
  // 10 is another's; 20 its own; 30 its own, opened by its other half (31).
  runtime.containers = [{ ...known, x: 10, placedBy: "Theo" }, { ...known, x: 20 }, { ...known, x: 30 }];
  const controller = new AbortController();
  const withdraw = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    withdraw(input);
    if (input.x === 31) controller.abort();
  };
  const told: unknown[] = [];
  const result = await runStep(GET(21), contextFor(runtime, { signal: controller.signal, self: "Ayla", tookStock: (items) => told.push(...items) }));
  assert.equal(result.status, "done", "the aborted leg met the count");
  assert.deepEqual(told, [{ item: "oak_log", count: 7 }, { item: "oak_log", count: 9 }]);
});

/** A place at y 64, as its x and z. */
type Spot = readonly [number, number];

/** What a fetch from the chest at the second spot told as stock, with the bot at the third and one own chest at the first (the other half of the same one, or not). */
async function stockToldOf([ownX, ownZ]: Spot, [x, z]: Spot, [fromX, fromZ]: Spot, knownContainers?: FakeRuntime["knownContainers"]): Promise<unknown[]> {
  const runtime = chestRuntime([[x, 64, z, "chest", "oak_log", 5]]);
  runtime.snapshot = { ...runtime.snapshot, position: { x: fromX, y: 64, z: fromZ } };
  // Asked as the bot data is: from the block the bot stands in, within the range given.
  runtime.knownContainers = knownContainers ?? (async (_owner, near, within) => (Math.hypot(ownX - Math.floor(near.x), ownZ - Math.floor(near.z)) <= within ? [{ x: ownX, y: 64, z: ownZ, blockName: "chest", slotCount: 27, usedSlots: 1 }] : []));
  const told: unknown[] = [];
  const result = await runStep(GET(5), contextFor(runtime, { self: "Ayla", tookStock: (items) => told.push(...items) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  return told;
}

test("an own chest at the far end of the range is still its own: from the block it stands in, and by its other half", async () => {
  const five = [{ item: "oak_log", count: 5 }];
  assert.deepEqual(await stockToldOf([1024, 0], [1024, 0], [0.9, 0.5]), five, "1023.1 blocks away, 1024 from the block it stands in");
  assert.deepEqual(await stockToldOf([1025, 0], [1024, 0], [0.9, 0.5]), five, "the half it knows is one block farther than the half it opens");
  assert.deepEqual(await stockToldOf([726, 725], [725, 725], [0.99, 0.99]), five, "across a diagonal the half it knows is 1026.01 from the block it stands in");
  assert.deepEqual(await stockToldOf([1030, 0], [1024, 0], [0.9, 0.5]), [], "a chest beside no own one is another's");
});

test("with the list of its own chests unread, what a chest gives is told as stock", async () => {
  assert.deepEqual(await stockToldOf([10, 0], [10, 0], [0.5, 0.5], async () => { throw new Error("the bot database is locked"); }), [{ item: "oak_log", count: 5 }]);
});

// Main's trust rules hold for the shared warehouse and for a loan too (plan 2026-12-25-collab-after-trust Task 1b): what an
// order takes there is the bot's stock, not fetched work. A chest that is neither, nor its own, is a gain like a gathered one.
/** A chest of iron at (10, 64, 0), and a warehouse plot whose door is `warehouseX` blocks along x. */
function ironChest(warehouseX: number, placedBy?: string): FakeRuntime {
  const runtime = chestRuntime([[10, 64, 0, "chest", "iron_ingot", 64]]);
  runtime.areas.push(plotRow(60, "warehouse", { x: warehouseX, y: 64, z: 0 }, "Theo", { village: true }));
  runtime.containers = [{ x: 10, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, ...(placedBy !== undefined && { placedBy }) }];
  return runtime;
}

const IRON = [{ item: "iron_ingot", count: 64 }];
const BREAD = [{ item: "bread", count: 8 }];
for (const { what, arrange, get, stock } of [
  { what: "a shared warehouse chest another member placed", arrange: () => ({ runtime: ironChest(10, "Theo") }), get: IRON[0]!, stock: [IRON] },
  { what: "a shared warehouse chest the bot itself placed", arrange: () => ({ runtime: ironChest(10) }), get: IRON[0]!, stock: [IRON] },
  { what: "a chest lent to the bot", arrange: () => { const runtime = Object.assign(chestRuntime([]), { chestGrantRows: [GRANT("bread", 8)] }); return { runtime, chestBoard: lentBy(runtime, [place(100, 74)]), self: "Tester" }; }, get: BREAD[0]!, stock: [BREAD] },
  { what: "a chest neither its own, lent nor the warehouse's", arrange: () => ({ runtime: ironChest(100, "Theo") }), get: IRON[0]!, stock: [] },
]) {
  test(`what comes out of ${what} is ${stock.length > 0 ? "" : "not "}told as stock`, async () => {
    const { runtime, ...board } = arrange();
    const { took, tookStock } = reports();
    const result = await runStep(GET_ITEM(get.item, get.count), contextFor(runtime, { tookStock, self: "Ayla", ...board }));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(took, stock);
  });
}

test("an abort after the first of two stops is stopped and the second stop is not tried", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 5], [20, 64, 0, "chest", "oak_log", 5]]);
  const controller = new AbortController();
  const first = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    first(input);
    controller.abort();
  };
  const result = await runStep(GET(8), contextFor(runtime, { signal: controller.signal }));
  assert.equal(result.status, "stopped");
  assert.equal(calls(runtime, "use_container").length, 1);
  assert.deepEqual(calls(runtime, "collect_block"), []);
});

test("a bot-data query that throws leaves today's behaviour byte for byte", async () => {
  const plain = chestRuntime([]);
  const expected = await runStep(GET(4), contextFor(plain));
  const broken = chestRuntime([]);
  broken.queryBotData = async () => { throw new Error("bot data is down"); };
  const result = await runStep(GET(4), contextFor(broken));
  assert.deepEqual(result, expected);
  assert.deepEqual(broken.submitted, plain.submitted);
});

test("the walk back after a chest stop that left the bot 400 blocks away is one navigate, with the heading set to the start and cleared", async () => {
  const runtime = chestRuntime([[400, 64, 0, "chest", "oak_log", 74]]);
  const effect = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    effect(input);
    moveTo(runtime, 400);
  };
  const headings: ({ x: number; z: number } | null)[] = [];
  const result = await runStep(GET(20), contextFor(runtime, { heading: (target) => headings.push(target) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  // The walk back keeps the logs it fetched from being laid on the way (`keep_items`).
  assert.deepEqual(calls(runtime, "navigate"), [{ x: 0, y: 64, z: 0, range: 1, keep_items: ["oak_log"] }]);
  assert.deepEqual(headings, [{ x: 400, z: 0 }, null, { x: 0, z: 0 }, null]);
});

test("a chest stop of 5 and a gather of 15 that ends 300 blocks away: one navigate back", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 5]]);
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    const settled = await submit(tool, input, ...rest);
    if (tool === "collect_block") moveTo(runtime, 300);
    return settled;
  };
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "navigate"), [{ x: 0, y: 64, z: 0, range: 1, keep_items: ["oak_log"] }]);
});

/** A withdraw leg of 16 polls of 30 simulated seconds (8 minutes), the bot 50 blocks nearer its chest at each, under the no-gain watch. */
async function eightMinuteLeg(withHeading: boolean) {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const runtime = chestRuntime([[800, 64, 0, "chest", "oak_log", 74]]);
  const controller = new AbortController();
  const watch = watchGain(GET(20), runtime.snapshot, controller, { runtime, log: () => undefined, minutes: NO_GAIN_MINUTES, sampleMs: GAIN_SAMPLE_MS });
  runtime.durations.use_container = 16;
  const wait = runtime.wait.bind(runtime);
  runtime.wait = async (actionId) => {
    moveTo(runtime, runtime.snapshot.position.x + 50);
    return wait(actionId);
  };
  const context = contextFor(runtime, { signal: controller.signal, ...(withHeading && { heading: watch.heading }) });
  try {
    const result = await clock.settle(runStep(GET(20), context), 20 * 60_000, GAIN_SAMPLE_MS);
    return { result, stalled: watch.stalled(), runtime };
  } finally {
    watch.stop();
    assert.equal(clock.pendingGlobalTimers(), 0, "the watch's interval is gone with it (T6)");
  }
}

test("an 8-minute withdraw leg that keeps getting nearer its chest is not stopped by the no-gain watch", async () => {
  const { result, stalled, runtime } = await eightMinuteLeg(true);
  assert.equal(stalled, null);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(calls(runtime, "use_container").length, 1, "the leg was the withdraw");
  assert.equal(carried(runtime, "oak_log"), 20);
});

test("the same leg with no heading set is stopped at 5 minutes (red on a build without the heading calls)", async () => {
  const { result, stalled } = await eightMinuteLeg(false);
  assert.match(stalled ?? "", /nothing gained in 5 minutes/u);
  assert.equal(result.status, "stopped");
});

test("what is taken is not scaffolding during the chest leg and the walk back; the list is put back after", async () => {
  const runtime = chestRuntime([[400, 64, 0, "chest", "oak_log", 74]]);
  runtime.snapshot = { ...runtime.snapshot, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "oak_log"] } };
  const during: (readonly string[] | undefined)[] = [];
  const effect = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    during.push(runtime.snapshot.policy?.scaffoldBlocks);
    effect(input);
    moveTo(runtime, 400);
  };
  runtime.succeedEffects.navigate = () => { during.push(runtime.snapshot.policy?.scaffoldBlocks); };
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(during, [["dirt"], ["dirt"]], "the chest leg and the walk back");
  assert.deepEqual(runtime.snapshot.policy?.scaffoldBlocks, ["dirt", "oak_log"]);
});

test("a gather that fails after a stop keeps what was taken and says where the bot stands", async () => {
  const runtime = chestRuntime([[900, 64, 0, "chest", "oak_log", 40]]);
  const effect = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    effect(input);
    moveTo(runtime, 900);
  };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log within 64 blocks.";
  const result = await runStep(GET(60), contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /^took 40 oak_log from the chest at x=900 y=64 z=0; /u);
  assert.match(detailOf(result), /; you are 900 blocks east from where you started fetching: \{"skill":"go_to","x":0,"y":64,"z":0\} walks back/u);
});

test("a failed withdraw far away and then a failed gather still says how far the bot stands (review: after a stop, taken or not)", async () => {
  const runtime = chestRuntime([[900, 64, 0, "chest", "oak_log", 40]]);
  runtime.failNext.use_container = { error: emptyBatch("oak_log", 20), effect: () => moveTo(runtime, 900) };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log within 64 blocks.";
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.doesNotMatch(detailOf(result), /took/u);
  assert.match(detailOf(result), /; you are 900 blocks east from where you started fetching: \{"skill":"go_to","x":0,"y":64,"z":0\} walks back/u);
});

test("an abort during the withdraw clears the heading it set (the watch is not left pointing at the chest)", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  const controller = new AbortController();
  runtime.durations.use_container = 2;
  const wait = runtime.wait.bind(runtime);
  runtime.wait = async (actionId) => {
    controller.abort();
    return wait(actionId);
  };
  const headings: ({ x: number; z: number } | null)[] = [];
  const result = await runStep(GET(20), contextFor(runtime, { signal: controller.signal, heading: (target) => headings.push(target) }));
  assert.equal(result.status, "stopped");
  assert.deepEqual(headings, [{ x: 10, z: 0 }, null]);
});

test("the same item asked twice is taken from the chests as one sum: chests of 6 and 10, oak_log 5 and 7 asked: 6 then 6", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 6], [20, 64, 0, "chest", "oak_log", 10]]);
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 5 }, { item: "oak_log", count: 7 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container").map((input) => (input.items as { count: number }[])[0]?.count), [6, 6]);
  assert.equal(carried(runtime, "oak_log"), 12);
});

test("a failed withdraw from an own chest is passed: the next known chest in range is walked to and gives", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74], [900, 64, 0, "chest", "oak_log", 74]]);
  runtime.failNext.use_container = { error: emptyBatch("oak_log", 20) };
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container").map((input) => input.x), [10, 900]);
  assert.equal(carried(runtime, "oak_log"), 20);
});

// Stock reports (plan 2026-12-23-relation-score-range-a2 Task 4): what a withdraw gives is told once as stock, not as fetched work.
test("a withdraw that moves 3 and is then aborted: stopped, and the 3 are reported once", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  const controller = new AbortController();
  runtime.succeedEffects.use_container = () => {
    runtime.addItem("oak_log", 3);
    controller.abort();
  };
  const took: { item: string; count: number }[][] = [];
  const result = await runStep(GET(20), contextFor(runtime, { signal: controller.signal, tookStock: (taken) => took.push([...taken]) }));
  assert.equal(result.status, "stopped", JSON.stringify(result));
  assert.deepEqual(took, [[{ item: "oak_log", count: 3 }]]);
  assert.deepEqual(calls(runtime, "collect_block"), []);
});

test("a withdraw whose status cannot be read after it says no `took`, and reports the asked count as stock", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  // One read fails, the one right after the withdraw (the walk's own reads are not this stop's).
  let failRead = false;
  const status = runtime.status.bind(runtime);
  runtime.status = async () => {
    if (failRead) {
      failRead = false;
      throw new Error("status link down");
    }
    return status();
  };
  const withdraw = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    withdraw(input);
    failRead = true;
  };
  const { took, tookStock } = reports();
  const result = await runStep(GET(20), contextFor(runtime, { tookStock }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.doesNotMatch(detailOf(result), /took/u, "the count the read could not confirm is not said as taken");
  assert.deepEqual(took, [[{ item: "oak_log", count: 20 }]], "the asked count still counts as stock");
});

/** The bag read right after the first withdraw fails, once. */
function failReadAfterFirstWithdraw(runtime: FakeRuntime): void {
  const withdraw = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    runtime.succeedEffects.use_container = withdraw;
    withdraw(input);
    failOnce(runtime);
  };
}

test("with the bag unread after a withdraw, the next chest is asked only for what the first was not", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 5], [20, 64, 0, "chest", "oak_log", 74]]);
  failReadAfterFirstWithdraw(runtime);
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container").map((input) => input.items), [[{ item_name: "oak_log", count: 5 }], [{ item_name: "oak_log", count: 15 }]]);
  assert.equal(carried(runtime, "oak_log"), 20);
});

test("with the bag unread after a withdraw that failed, the next chest is asked for all of it", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 5], [20, 64, 0, "chest", "oak_log", 74]]);
  runtime.failNext.use_container = { error: "[CONTAINER_NOT_PRESENT] no container at that cell", effect: () => failOnce(runtime) };
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container").map((input) => (input.items as { count: number }[])[0]!.count), [5, 20]);
});

/** The next bag read fails, once. */
function failOnce(runtime: FakeRuntime): void {
  const status = runtime.status.bind(runtime);
  runtime.status = async () => {
    runtime.status = status;
    throw new Error("status link down");
  };
}

test("a submit that moves 3 and then throws reports the 3, and its error is the one that comes out", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (...args: Parameters<FakeRuntime["submit"]>) => {
    if (args[0] !== "use_container") return submit(...args);
    runtime.addItem("oak_log", 3);
    throw new Error("[CONTAINER_TRANSFER_BROKEN] the link dropped after the withdraw moved 3");
  };
  const { took, tookStock } = reports();
  await assert.rejects(runStep(GET(20), contextFor(runtime, { tookStock })), /the link dropped after the withdraw moved 3/u);
  assert.deepEqual(took, [[{ item: "oak_log", count: 3 }]]);
});
