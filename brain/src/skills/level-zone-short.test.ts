// A levelling whose fill runs short in mid-work fetches what is short and sends the batch again.
import assert from "node:assert/strict";
import test from "node:test";
import { buildStructureOutcomes } from "#src/actions/build-structure/contract.ts";
import { stepSchema } from "../actions.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { levelZone } from "./level-zone.ts";
import { builds, contextFor } from "./skill-fixtures.test.ts";

const ZONE = { minX: 2, maxX: 6, minZ: 2, maxZ: 5 };
const SHOVEL = { wooden_shovel: 1 };

/** A fake with these holes open and this bag, whose `build_structure` places what is carried and says what is not. */
function holedZone(holes: readonly string[], carried: Record<string, number>): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: Object.entries(carried).map(([name, count]) => ({ name, count })) };
  runtime.simulateInventory = true;
  runtime.placesBuiltBlocks();
  for (const hole of holes) runtime.world.set(hole, "air");
  return runtime;
}

/** One hole one block deep. */
const ONE_HOLE = ["3,63,4"];
/** One column three deep: three layers, so three batches. */
const DEEP_HOLE = ["3,61,4", "3,62,4", "3,63,4"];

const carried = (runtime: FakeRuntime, item: string): number => runtime.snapshot.inventory.find((stack) => stack.name === item)?.count ?? 0;

/** Takes `lose(call)` of `item` off the bag before the `call`-th build (counted from 0) places its blocks. */
function losing(runtime: FakeRuntime, item: string, lose: (call: number) => number): void {
  const place = runtime.succeedEffects.build_structure!;
  runtime.succeedEffects.build_structure = (input) => {
    const taken = Math.min(lose(builds(runtime).length - 1), carried(runtime, item));
    if (taken > 0) runtime.addItem(item, -taken);
    place(input);
  };
}

const level = (runtime: FakeRuntime, extra: Partial<SkillContext> = {}, options: Parameters<typeof levelZone>[4] = {}) =>
  levelZone(contextFor(runtime, { areas: [], ...extra }), ZONE, 64, "the zone", { below: 3, ...options });

/** The blocks of each fetch, as the gathering asked the runtime for them. */
const fetched = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "collect_block").map((call) => [String(call.input.block_name), Number(call.input.count)]);
/** What each build sent, by block. */
const sent = (runtime: FakeRuntime) => builds(runtime).map((call) => call.blocks.map((cell) => cell.block_name).join("+"));

/** A `build_structure` answer whose audit leaves these groups, and says this much dirt is missing. */
function shortAnswer(groups: readonly { readonly reason: "refused" | "block_not_carried" | "nothing_to_place_against"; readonly count: number }[], missing: number) {
  const wrong = groups.reduce((sum, group) => sum + group.count, 0);
  const error = buildStructureOutcomes.incomplete(wrong, groups.map((group) => `${group.count} ${group.reason}`).join("; "), missing > 0 ? `${missing} dirt` : "");
  const left = groups.map(({ reason, count }) => ({ reason, count, named: [{ x: 3, y: 63, z: 4, ...(reason === "refused" && { cause: "policy" }) }] }));
  return { error, result: { status: "failed", error, structure: { placed: 0, dug: 0, wrong, left, missing: missing > 0 ? [{ block: "dirt", count: missing }] : [] } } };
}

test("a fill one block short fetches that block, the dirt or the one the step names, and sends the batch again with no walk back", async () => {
  for (const { item, fillWith } of [{ item: "dirt", fillWith: undefined }, { item: "cobbled_deepslate", fillWith: "cobbled_deepslate" }]) {
    const runtime = holedZone(ONE_HOLE, { [item]: 1 });
    losing(runtime, item, (call) => (call === 0 ? 1 : 0));
    // The fetch ends far from the zone: the build sent again walks there itself.
    runtime.succeedEffects.collect_block = () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 40.5, y: 64, z: 40.5 } }; };
    const progress: string[] = [];
    const result = await level(runtime, { progress: (text) => progress.push(text) }, { ...(fillWith !== undefined && { fillWith }) });
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(fetched(runtime), [[item, 1]]);
    assert.deepEqual(sent(runtime), [item, item]);
    assert.equal(runtime.world.get("3,63,4"), item);
    assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 0);
    assert.ok(progress.some((text) => text.startsWith(`short of 1 ${item}: fetching them to go on with the zone`)), progress.join(" | "));
  }
});

test("each short batch is fetched for with the cells of the later ones, though a later one is as short as an earlier one", async () => {
  const runtime = holedZone(DEEP_HOLE, { dirt: 3 });
  // The first send of the first and of the second batch lose the dirt they hold: the first and the third send of all.
  losing(runtime, "dirt", (call) => (call === 0 || call === 2 ? 3 : 0));
  const result = await level(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(fetched(runtime), [["dirt", 3], ["dirt", 2]]);
  assert.equal(builds(runtime).length, 5);
});

test("cells with nothing to place against behind an uncarried one are fetched for too", async () => {
  // In a bridged floor or a column only the front cell of a shortage reads uncarried: a cell whose neighbour is still
  // unbuilt is `unsupported` before its block is looked for (`build-process.ts` `classify`).
  const runtime = holedZone(["3,63,4", "4,63,4", "5,63,4"], { dirt: 3 });
  const short = shortAnswer([{ reason: "nothing_to_place_against", count: 2 }, { reason: "block_not_carried", count: 1 }], 3);
  runtime.failNext.build_structure = { ...short, effect: () => runtime.addItem("dirt", -3) };
  const result = await level(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(fetched(runtime), [["dirt", 3]]);
});

test("a shortage that does not shrink ends the leveling after one fetch", async () => {
  const runtime = holedZone(ONE_HOLE, { dirt: 1 });
  losing(runtime, "dirt", () => 1);
  let refusedGround = 0;
  const result = await level(runtime, {}, { onGroundRefused: () => { refusedGround += 1; } });
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.ok(result.detail.startsWith("leveling stopped at 1/1: [BUILD_INCOMPLETE]"), result.detail);
  assert.ok(result.detail.includes("short of 1 dirt"), result.detail);
  assert.deepEqual(fetched(runtime), [["dirt", 1]]);
  assert.equal(builds(runtime).length, 2);
  assert.equal(refusedGround, 0, "a shortage is no fault of the ground");
});

test("a shortage that shrinks is fetched again", async () => {
  const runtime = holedZone(["3,63,4", "4,63,4"], { dirt: 2 });
  losing(runtime, "dirt", (call) => (call === 0 ? 2 : call === 1 ? 1 : 0));
  const result = await level(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(fetched(runtime), [["dirt", 2], ["dirt", 1]]);
});

test("a stone fill the bot chose itself turns to dirt when it runs short: no stone is mined", async () => {
  const runtime = holedZone(DEEP_HOLE, { cobbled_deepslate: 3 });
  losing(runtime, "cobbled_deepslate", (call) => (call === 0 ? 3 : 0));
  const result = await level(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(fetched(runtime), [["dirt", 3]]);
  assert.deepEqual(sent(runtime), ["cobbled_deepslate", "dirt", "dirt", "dirt"]);
});

test("a stone fill turned to dirt takes the dirt already spare with no fetch", async () => {
  const runtime = holedZone(ONE_HOLE, { cobbled_deepslate: 5, dirt: 4 });
  losing(runtime, "cobbled_deepslate", (call) => (call === 0 ? 5 : 0));
  const result = await level(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(fetched(runtime), []);
  assert.deepEqual(sent(runtime), ["cobbled_deepslate", "dirt"]);
});

test("a fetched block that is not spare when the bag is read ends the leveling", async () => {
  const runtime = holedZone(ONE_HOLE, { dirt: 1 });
  losing(runtime, "dirt", (call) => (call === 0 ? 1 : 0));
  // A trade struck during the fetch owes the dirt it brings: the read after the fetch finds none to spare.
  let owed: readonly { item: string; count: number; partner: string; tradeId: string }[] = [];
  runtime.succeedEffects.collect_block = () => { owed = [{ item: "dirt", count: 1, partner: "Ayla", tradeId: "t1" }]; };
  let refusedGround = 0;
  const result = await level(runtime, { owed: () => owed }, { onGroundRefused: () => { refusedGround += 1; } });
  assert.deepEqual(result, { status: "failed", detail: "leveling stopped at 1/1: short of 1 dirt after fetching it: carry 1 before the next try" });
  assert.equal(builds(runtime).length, 1);
  assert.equal(refusedGround, 0);
  // The trade settled, the next try levels with what it carries.
  owed = [];
  const again = await level(runtime, { owed: () => owed });
  assert.equal(again.status, "done", JSON.stringify(again));
  assert.equal(runtime.world.get("3,63,4"), "dirt");
});

test("of refused and uncarried cells only the uncarried ones are fetched: a refused cell is left, and what is missing alone is no shortage", async () => {
  const holes = ["2,63,4", "3,63,4", "4,63,4", "5,63,4"];
  const runtime = holedZone(holes, { dirt: 4 });
  const short = shortAnswer([{ reason: "refused", count: 1 }, { reason: "block_not_carried", count: 3 }], 4);
  runtime.failNext.build_structure = { ...short, effect: () => {
    runtime.addItem("dirt", -carried(runtime, "dirt"));
    // The batch sent again is answered with the refused cell alone, whose block the audit still counts as missing.
    runtime.failNext.build_structure = shortAnswer([{ reason: "refused", count: 1 }], 1);
  } };
  const result = await level(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(fetched(runtime), [["dirt", 3]]);
  assert.equal(builds(runtime).length, 2);
  assert.ok(result.detail.includes("left 1 cell it may not dig"), result.detail);
});

test("a tool lost for good in a short batch fails as a tool loss, with no fetch", async () => {
  // A water cell at the level is capped first (the fill), then a grass cell is dug: the shovel is still needed.
  const runtime = holedZone([], { ...SHOVEL, dirt: 1 });
  runtime.world.set("3,64,4", "water");
  runtime.world.set("5,64,4", "grass_block");
  runtime.notDropped = new Set([...runtime.notDropped, "wooden_shovel"]);
  runtime.failNext.build_structure = { ...shortAnswer([{ reason: "block_not_carried", count: 1 }], 1), status: "partial", error: "[TOOL_TIER_LOST] wooden_shovel was lost at 3,64,4; family: shovel; no shovel remains.", effect: () => {
    runtime.addItem("wooden_shovel", -1);
    runtime.addItem("dirt", -1);
  } };
  const result = await level(runtime);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.ok(result.detail.startsWith("leveling stopped at 1/2: [TOOL_TIER_LOST]"), result.detail);
  assert.deepEqual(fetched(runtime).filter(([block]) => block === "dirt"), []);
});

test("a fetch that fails ends the leveling with the shortage and the fetch's words, and the same step with the dirt carried ends done", async () => {
  const runtime = holedZone(ONE_HOLE, { dirt: 1 });
  losing(runtime, "dirt", (call) => (call === 0 ? 1 : 0));
  // The fetch fails far from the zone: the answer says how to come back.
  runtime.failures.collect_block = "[NO_LOADED_MATCHING_TARGETS] Observed 0 loaded dirt blocks.";
  runtime.failNext.collect_block = { error: runtime.failures.collect_block, effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 40.5, y: 64, z: 40.5 } }; } };
  let refusedGround = 0;
  const result = await level(runtime, {}, { onGroundRefused: () => { refusedGround += 1; } });
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.ok(result.detail.startsWith("leveling stopped at 1/1: short of 1 dirt; "), result.detail);
  assert.ok(result.detail.includes("[NO_LOADED_MATCHING_TARGETS] Observed 0 loaded dirt blocks."), result.detail);
  assert.ok(result.detail.includes("go_to"), result.detail);
  assert.equal(builds(runtime).length, 1);
  assert.equal(refusedGround, 0);
  runtime.addItem("dirt", 1);
  const again = await runStep(stepSchema.parse({ skill: "level_area", x1: 2, z1: 2, x2: 6, z2: 5, y: 64 }), contextFor(runtime, { areas: [] }));
  assert.equal(again.status, "done", JSON.stringify(again));
  assert.equal(runtime.world.get("3,63,4"), "dirt");
});

test("a stop during the fetch ends stopped, with no further build and the zone released", async () => {
  const runtime = holedZone(ONE_HOLE, { dirt: 1 });
  losing(runtime, "dirt", (call) => (call === 0 ? 1 : 0));
  const stop = new AbortController();
  runtime.succeedNext.collect_block = { result: {}, effect: () => stop.abort() };
  const result = await level(runtime, { signal: stop.signal });
  assert.deepEqual(result, { status: "stopped" });
  assert.equal(builds(runtime).length, 1);
  assert.ok(runtime.submitted.some((call) => call.tool === "unprotect_region"));
});

/** A layer of six holes, the two rows of the zone at the level's floor. */
const LAYER = ["3,63,3", "4,63,3", "5,63,3", "3,63,4", "4,63,4", "5,63,4"];
/** How many of these cells hold `block` in the fake's world. */
const cellsHolding = (runtime: FakeRuntime, block: string, cells: readonly string[] = LAYER): number => cells.filter((cell) => runtime.world.get(cell) === block).length;

test("a stone fill one block short keeps the stone laid: only the cell not laid turns to dirt, and no stone is dug", async () => {
  // SF1: the batch is sent again with its laid cells kept. Rows: no dirt carried (one is fetched); one dirt carried (the fetch that
  // would find nothing is never asked, so no cell laid is open again).
  for (const { dirt, fetch } of [{ dirt: 0, fetch: [["dirt", 1]] }, { dirt: 1, fetch: [] }] as const) {
    const runtime = holedZone(LAYER, { cobbled_deepslate: 6, ...(dirt > 0 && { dirt }) });
    losing(runtime, "cobbled_deepslate", (call) => (call === 0 ? 1 : 0));
    if (dirt > 0) runtime.failures.collect_block = "[NO_LOADED_MATCHING_TARGETS] Observed 0 loaded dirt blocks.";
    const result = await level(runtime);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.equal(LAYER.filter((cell) => runtime.world.get(cell) === "air").length, 0);
    assert.equal(cellsHolding(runtime, "cobbled_deepslate"), 5);
    assert.equal(cellsHolding(runtime, "dirt"), 1);
    assert.deepEqual(fetched(runtime), fetch);
  }
});

test("a stone fill whose batch cannot be read digs nothing: the step ends short and no dirt is sent", async () => {
  // SF1 (unread): after the first send, either the read throws (no answer), or a cell reads unloaded. Nothing is turned to dirt.
  for (const unread of ["throws", "unloaded"] as const) {
    const runtime = holedZone(LAYER, { cobbled_deepslate: 6 });
    if (unread === "throws") {
      losing(runtime, "cobbled_deepslate", (call) => (call === 0 ? 1 : 0));
      const readBox = runtime.blocksIn.bind(runtime);
      let reads = 0;
      runtime.blocksIn = async (min, max) => {
        reads += 1;
        if (reads > 1) throw new Error("transport failed: no answer to the block read");
        return readBox(min, max);
      };
    } else {
      const place = runtime.succeedEffects.build_structure!;
      runtime.succeedEffects.build_structure = (input) => {
        runtime.addItem("cobbled_deepslate", -1);
        place(input);
        runtime.world.set("3,63,3", "unloaded");
      };
    }
    const result = await level(runtime);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.ok(result.detail.startsWith("leveling stopped at 1/1: [BUILD_INCOMPLETE]"), result.detail);
    assert.equal(cellsHolding(runtime, "dirt"), 0);
    assert.deepEqual(fetched(runtime), []);
    assert.equal(builds(runtime).length, 1);
  }
});

test("a stone fill turned to dirt that runs short again is fetched for once more, then the shortage stops: the laid stone stays", async () => {
  // SF1 and the loop bound: two shortages after the turn make two fetches; the third one at the same count ends the leveling.
  const runtime = holedZone(["3,63,4", "4,63,4"], { cobbled_deepslate: 2 });
  const place = runtime.succeedEffects.build_structure!;
  runtime.succeedEffects.build_structure = (input) => {
    const call = builds(runtime).length - 1;
    if (call === 0) runtime.addItem("cobbled_deepslate", -1);
    if (call === 1) runtime.addItem("dirt", -1);
    if (call === 2) runtime.addItem("dirt", -1);
    place(input);
  };
  const result = await level(runtime);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.deepEqual(fetched(runtime), [["dirt", 1], ["dirt", 1]]);
  assert.equal(builds(runtime).length, 3);
  assert.equal(runtime.world.get("3,63,4"), "cobbled_deepslate");
});

test("a fill short for dirt kept for the house is fetched for with the reserve counted, and goes on", async () => {
  // SF2: 4 dirt carried, 3 of them kept for the house: one cell short after the build, so 4 more are fetched, not 1.
  const runtime = holedZone(ONE_HOLE, { dirt: 4 });
  losing(runtime, "dirt", (call) => (call === 0 ? 4 : 0));
  const result = await levelZone(contextFor(runtime, { areas: [] }), ZONE, 64, "the zone", { below: 3 }, [{ item: "dirt", count: 3 }]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(fetched(runtime), [["dirt", 4]]);
  assert.equal(runtime.world.get("3,63,4"), "dirt");
});

test("a fetch for a short fill asks no more than the bag has room for, and the text names the count that would do", async () => {
  // SF2 (bounded): a full bag (36 stacks) holds no more dirt; the fetch is not asked, and the words say how much would do.
  const carriedFull = { dirt: 4, ...Object.fromEntries(Array.from({ length: 36 }, (_, index) => [`junk_${index}`, 1])) };
  const runtime = holedZone(ONE_HOLE, carriedFull);
  losing(runtime, "dirt", (call) => (call === 0 ? 4 : 0));
  const result = await levelZone(contextFor(runtime, { areas: [] }), ZONE, 64, "the zone", { below: 3 }, [{ item: "dirt", count: 3 }]);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.ok(result.detail.includes("the bag has room for 0 more, and 4 more would do"), result.detail);
  assert.deepEqual(fetched(runtime), []);
  assert.equal(builds(runtime).length, 1);
});

test("after the bag-full stop, with room made, the next try fills the hole", async () => {
  // The next action from the stop: the bag is emptied of the junk, the same reserve is kept, and the step runs again.
  const carriedFull = { dirt: 4, ...Object.fromEntries(Array.from({ length: 36 }, (_, index) => [`junk_${index}`, 1])) };
  const runtime = holedZone(ONE_HOLE, carriedFull);
  losing(runtime, "dirt", (call) => (call === 0 ? 4 : 0));
  const reserve = [{ item: "dirt", count: 3 }];
  const first = await levelZone(contextFor(runtime, { areas: [] }), ZONE, 64, "the zone", { below: 3 }, reserve);
  assert.equal(first.status, "failed", JSON.stringify(first));
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 4 }] };
  const again = await levelZone(contextFor(runtime, { areas: [] }), ZONE, 64, "the zone", { below: 3 }, reserve);
  assert.equal(again.status, "done", JSON.stringify(again));
  assert.equal(runtime.world.get("3,63,4"), "dirt");
});

test("a fetch for a short fill is capped at the room left when the room is less than the fetch would need", async () => {
  // SF2 (bounded, the other side): 63 dirt with 60 kept for the house give a spare of 3, the three holes, so no preflight fetch.
  // Three cells are short and 2 more of the later ones would do (need 5, fetch 2), but the one free cell of the dirt stack holds 1.
  const runtime = holedZone(DEEP_HOLE, { dirt: 63, ...Object.fromEntries(Array.from({ length: 35 }, (_, index) => [`junk_${index}`, 1])) });
  runtime.failNext.build_structure = shortAnswer([{ reason: "block_not_carried", count: 3 }], 3);
  const result = await levelZone(contextFor(runtime, { areas: [] }), ZONE, 64, "the zone", { below: 3 }, [{ item: "dirt", count: 60 }]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(fetched(runtime)[0], ["dirt", 1]);
});

test("worn armour and the off-hand take no slot of the bag: a short fill is still fetched", async () => {
  const runtime = holedZone(ONE_HOLE, { dirt: 4, ...Object.fromEntries(Array.from({ length: 31 }, (_, index) => [`junk_${index}`, 1])) });
  const worn = (["head", "torso", "legs", "feet", "off-hand"] as const).map((location) => ({ name: `worn_${location}`, count: 1, location }));
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, ...worn] };
  losing(runtime, "dirt", (call) => (call === 0 ? 4 : 0));
  const result = await levelZone(contextFor(runtime, { areas: [] }), ZONE, 64, "the zone", { below: 3 }, [{ item: "dirt", count: 3 }]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(fetched(runtime), [["dirt", 4]]);
});
