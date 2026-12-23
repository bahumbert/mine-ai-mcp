// Tests of the restock of get_items (plan 2026-12-20-ranching-r1-fixes-a3 Task a3-6): what a craft used of the carried
// stock is replaced from near only, so a far walk never replaces an item a craft used up.
import assert from "node:assert/strict";
import test from "node:test";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { collectRefusal, contextFor, GLASS_RECIPES } from "./skill-fixtures.test.ts";

const NONE_NEAR_SAND = "[NO_TARGET_IN_RANGE] No sand block left within 64 blocks of where the run started; none is loaded farther either.";
const NONE_NEAR_BIRCH = "[NO_TARGET_IN_RANGE] No birch_log block left within 64 blocks of where the run started; none is loaded farther either.";
const NONE_NEAR_STONE = "[NO_TARGET_IN_RANGE] No stone block left within 64 blocks of where the run started; none is loaded farther either.";

const NONE_NEAR_LOG = "[NO_TARGET_IN_RANGE] No oak_log block left within 64 blocks of where the run started; none is loaded farther either.";

/** The place of every far walk: the block seen there. The walk back to where the fetch started is not counted. */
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
// Joined with main's rule (plan 2026-11-12-house-build-fixes Task 4: a kept item is replaced before the craft uses it, and
// the craft is not run when none can be got): the replacement is asked near only, as a3-6 asks, and its miss ends the
// fetch with the kept glass still carried and the craft named for the model to choose. Level 6 alone crafted the panes
// and answered done with "used 6 glass of what you carried (none near to replace it)".
const KEPT_GLASS_STOP = /^glass_pane would be crafted from 6 of the glass you carry, and no more glass could be got \(.*\): get_items keeps what you carried; \{"skill":"craft_item","item":"glass_pane","count":16\} crafts it from them$/u;
const glassCarried = (runtime: FakeRuntime) => runtime.snapshot.inventory.find((stack) => stack.name === "glass")?.count;
const NEAR_REFUSALS = [
  { code: "NO_TARGET_IN_RANGE", error: NONE_NEAR_SAND },
  { code: "NO_LOADED_MATCHING_TARGETS", error: "[NO_LOADED_MATCHING_TARGETS] Every loaded sand block is out of reach." },
  { code: "NO_REACHABLE_MATCHING_TARGETS", error: "[NO_REACHABLE_MATCHING_TARGETS] Every loaded sand block is out of reach." },
  { code: "TARGETS_UNDER_WATER", error: "[TARGETS_UNDER_WATER] Every loaded sand block is out of reach." },
];
for (const { code, error } of NEAR_REFUSALS) {
  test(`a restock whose near sand is refused with ${code} ends the restock: no walk far, the kept glass and its craft are named`, async () => {
    const runtime = carryingGlass();
    runtime.failures.collect_block = error;
    const result = await runStep({ skill: "get_items", items: [{ item: "glass_pane", count: 16 }] }, contextFor(runtime));
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.deepEqual(farWalks(runtime), [], "no walk to the far sand");
    assert.match(result.status === "failed" ? result.detail : "", KEPT_GLASS_STOP);
    assert.equal(glassCarried(runtime), 6, "the kept glass is still carried");
  });
}

// Red before the review fix (a3-6 head): a walled-in sand (the game's sealed receipt) failed the whole fetch.
test("a restock whose near sand is walled in ends the restock, not the fetch", async () => {
  const runtime = carryingGlass();
  const refused = collectRefusal("all sealed, no tool", "sand");
  runtime.failures.collect_block = refused.error;
  runtime.failureResults.collect_block = refused.result;
  const result = await runStep({ skill: "get_items", items: [{ item: "glass_pane", count: 16 }] }, contextFor(runtime));
  // As the rows above: the kept glass is not used, the stop names its craft (level 6 alone answered done, the glass used).
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.deepEqual(farWalks(runtime), []);
  assert.match(result.status === "failed" ? result.detail : "", KEPT_GLASS_STOP);
  assert.equal(glassCarried(runtime), 6, "the kept glass is still carried");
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

// Spec l6d-s7 S2: while a restock is pending, what the asked items need at any depth is still fetched from far; a block
// only the restock needs stays near. Each scene's first craft takes kept planks or sticks, so the restock is pending from
// it on. The fake's planner expands every craft to its leaves, so what that craft takes and makes is scripted.
const PICKAXE_KIT = [{ name: "oak_planks", count: 8 }, { name: "oak_log", count: 4 }, { name: "crafting_table", count: 1 }];
/** A blast furnace from a furnace: cobblestone is two crafts away from it. */
const DEEP_RECIPES = { ...GLASS_RECIPES, blast_furnace: { makes: 1, needs: [{ item: "furnace", count: 1 }] } };

/** A bot carrying `inventory` whose first craft takes `takes` of it and gives one `made`, with `block` seen far away; a walk moves it. */
function firstCraftTakes(inventory: FakeRuntime["snapshot"]["inventory"], takes: Readonly<Record<string, number>>, made: string, block: string): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.recipes = DEEP_RECIPES;
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, inventory };
  runtime.seen = { [block]: { dimension: "overworld", x: FAR_X, z: 0 } };
  runtime.succeedNext.craft_item = { result: {}, effect: () => {
    for (const [item, count] of Object.entries(takes)) runtime.addItem(item, -count);
    runtime.addItem(made, 1);
  } };
  return runtime;
}

/** Every collect answers `miss` until the bot walks to the far place. */
function missUntilFar(runtime: FakeRuntime, miss: string): void {
  const arm = (): void => { runtime.failNext.collect_block = { error: miss, effect: arm }; };
  arm();
  runtime.succeedEffects.navigate = (input) => { if (input.x === FAR_X) delete runtime.failNext.collect_block; };
}

const ASKED_STONE = [
  { asked: "cobblestone", count: 3 },
  { asked: "furnace", count: 1 },
  { asked: "blast_furnace", count: 1 },
];
for (const { asked, count } of ASKED_STONE) {
  test(`an asked ${asked}'s stone, only far, is walked to once while the pickaxe's planks are restocked`, async () => {
    const runtime = firstCraftTakes(PICKAXE_KIT, { oak_planks: 5 }, "wooden_pickaxe", "stone");
    missUntilFar(runtime, NONE_NEAR_STONE);
    const result = await runStep({ skill: "get_items", items: [{ item: asked, count }] }, contextFor(runtime));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(farWalks(runtime), [FAR_X]);
    assert.doesNotMatch(result.detail, /none near to replace it/u);
  });
}

// The asked sticks are carried until the table's craft takes two: their logs, two crafts away, are also the planks restock's.
test("a log that the asked sticks and the restocked planks both need is walked to when only far", async () => {
  const kit = [{ name: "stick", count: 8 }, { name: "oak_planks", count: 3 }, { name: "oak_log", count: 4 }];
  const runtime = firstCraftTakes(kit, { oak_planks: 3, stick: 2, oak_log: 4 }, "crafting_table", "oak_log");
  missUntilFar(runtime, NONE_NEAR_LOG);
  const result = await runStep({ skill: "get_items", items: [{ item: "stick", count: 8 }, { item: "cobblestone", count: 3 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(farWalks(runtime), [FAR_X]);
  assert.doesNotMatch(result.detail, /none near to replace it/u);
});

/** The table's craft takes two kept sticks and most logs; the log that remakes the sticks (two crafts away) is near nowhere. */
function sticksToRestock(): FakeRuntime {
  const kit = [{ name: "stick", count: 2 }, { name: "oak_log", count: 6 }];
  const runtime = firstCraftTakes(kit, { stick: 2, oak_log: 4 }, "crafting_table", "oak_log");
  runtime.failNext.collect_block = { error: NONE_NEAR_LOG };
  return runtime;
}

test("a restock's log, two crafts from the restocked sticks, is not walked for", async () => {
  const runtime = sticksToRestock();
  const result = await runStep({ skill: "get_items", items: [{ item: "cobblestone", count: 3 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(farWalks(runtime), []);
  assert.match(result.detail, /used 2 stick of what you carried \(none near to replace it\)/u);
});

test("the restock's drop records the last refusal, and later hostile contacts do not replace it", async () => {
  const runtime = sticksToRestock();
  // After the miss a new zombie interrupts every craft and collect, so no later round succeeds and clears the refusal.
  let mob = 0;
  const attack = (tool: "craft_item" | "collect_block") => (): void => {
    mob += 1;
    runtime.failNext[tool] = { error: `[HOSTILE_CONTACT] fight response for zombie#${mob} at 1,64,1 (3.0 blocks)`, effect: attack(tool) };
  };
  runtime.failNext.collect_block = { error: NONE_NEAR_LOG, effect: () => { attack("craft_item")(); attack("collect_block")(); } };
  const result = await runStep({ skill: "get_items", items: [{ item: "cobblestone", count: 3 }] }, contextFor(runtime));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.detail, /after 24 rounds of gathering; last refusal: no oak_log within 64 blocks/u);
});

// An asked item's own miss is no restock's: it ends the fetch at once, it does not first drop the restock and try again.
test("an asked stone that is nowhere ends the fetch with its own miss while a restock is pending", async () => {
  const runtime = firstCraftTakes(PICKAXE_KIT, { oak_planks: 5 }, "wooden_pickaxe", "stone");
  runtime.seen = {};
  runtime.failures.collect_block = NONE_NEAR_STONE;
  const result = await runStep({ skill: "get_items", items: [{ item: "cobblestone", count: 3 }] }, contextFor(runtime));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.detail, /no stone within 64 blocks/u);
  assert.doesNotMatch(result.detail, /setback/u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "collect_block").length, 1);
});
