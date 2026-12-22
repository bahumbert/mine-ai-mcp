// Tests of the restock of get_items (plan 2026-12-20-ranching-r1-fixes-a3 Task a3-6): what a craft used of the carried
// stock is replaced from near only, so a far walk never replaces an item a craft used up.
import assert from "node:assert/strict";
import test from "node:test";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { collectRefusal, contextFor, GLASS_RECIPES } from "./skill-fixtures.test.ts";

const NONE_NEAR_SAND = "[NO_TARGET_IN_RANGE] No sand block left within 64 blocks of where the run started; none is loaded farther either.";
const NONE_NEAR_BIRCH = "[NO_TARGET_IN_RANGE] No birch_log block left within 64 blocks of where the run started; none is loaded farther either.";

/** The place of every far walk: a sand or birch_log seen there. The walk back to where the fetch started is not counted. */
const FAR_X = 900;
const farWalks = (runtime: FakeRuntime): unknown[] => runtime.submitted
  .filter((call) => call.tool === "navigate" && call.input.x === FAR_X)
  .map((call) => call.input.x);

/**
 * A bot carrying six glass (made by smelting sand, so kept by get_items) and a furnace with coal, with sand seen far
 * away (x 900) and none near. The fake's planner expands a craft's intermediates down to their leaves; glass has no
 * recipe, so it is a leaf the glass pane's craft uses up.
 */
function carryingGlass(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.recipes = GLASS_RECIPES;
  runtime.smelting = { glass: ["sand"] };
  runtime.walkOnNavigate = true;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "glass", count: 6 }, { name: "furnace", count: 1 }, { name: "coal", count: 8 }, { name: "crafting_table", count: 1 }] };
  runtime.seen = { sand: { dimension: "overworld", x: FAR_X, z: 0 } };
  return runtime;
}

// Red before a3-6 (old code): the restock of the used glass walks to x 900 for the sand that makes it again; the old code
// also fails the step for the codes that are not NO_TARGET_IN_RANGE (NO_REACHABLE and TARGETS_UNDER_WATER).
const NEAR_REFUSALS = [
  { code: "NO_TARGET_IN_RANGE", error: NONE_NEAR_SAND, detail: /used 6 glass of what you carried \(none near to replace it\)/u },
  { code: "NO_LOADED_MATCHING_TARGETS", error: "[NO_LOADED_MATCHING_TARGETS] Every loaded sand block is out of reach.", detail: /used 6 glass of what you carried/u },
  { code: "NO_REACHABLE_MATCHING_TARGETS", error: "[NO_REACHABLE_MATCHING_TARGETS] Every loaded sand block is out of reach.", detail: /used 6 glass of what you carried/u },
  { code: "TARGETS_UNDER_WATER", error: "[TARGETS_UNDER_WATER] Every loaded sand block is out of reach.", detail: /used 6 glass of what you carried/u },
];
for (const { code, error, detail } of NEAR_REFUSALS) {
  test(`a restock whose near sand is refused with ${code} ends the restock: no walk far, the used glass is named`, async () => {
    const runtime = carryingGlass();
    runtime.failures.collect_block = error;
    const result = await runStep({ skill: "get_items", items: [{ item: "glass_pane", count: 16 }] }, contextFor(runtime));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(farWalks(runtime), [], "no walk to the far sand");
    assert.match(result.detail, detail);
  });
}

// Red before the review fix (a3-6 head): a walled-in sand (the game's sealed receipt) failed the whole fetch.
test("a restock whose near sand is walled in ends the restock, not the fetch", async () => {
  const runtime = carryingGlass();
  const refused = collectRefusal("all sealed, no tool", "sand");
  runtime.failures.collect_block = refused.error;
  runtime.failureResults.collect_block = refused.result;
  const result = await runStep({ skill: "get_items", items: [{ item: "glass_pane", count: 16 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(farWalks(runtime), []);
  assert.match(result.detail, /used 6 glass of what you carried \(none near to replace it\)/u);
});

// Plan case (c), as far as the fake allows: ungated collects run before any craft, so the asked birch_log is the first
// collect. Its near miss walks far (once), while the glass the pane craft used is restocked from near (no sand walk).
test("an asked birch_log only far is walked to, while the used glass is restocked from near", async () => {
  const runtime = carryingGlass();
  runtime.seen = { ...runtime.seen, birch_log: { dimension: "overworld", x: FAR_X, z: 0 } };
  runtime.failNext.collect_block = { error: NONE_NEAR_BIRCH };
  const result = await runStep({ skill: "get_items", items: [{ item: "glass_pane", count: 16 }, { item: "birch_log", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(farWalks(runtime), [FAR_X], "the asked birch_log is walked to, once; no walk for the sand");
  assert.match(result.detail, /smelted 6 glass from sand/u);
});

// Guard: an asked item only far is walked to when nothing a craft used is pending.
test("an asked sand only far is walked to", async () => {
  const runtime = carryingGlass();
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  runtime.failNext.collect_block = { error: NONE_NEAR_SAND };
  const result = await runStep({ skill: "get_items", items: [{ item: "sand", count: 6 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(farWalks(runtime), [FAR_X]);
});
