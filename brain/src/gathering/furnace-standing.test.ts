// A furnace standing in reach serves a smelt without a carried one; a carried one is made only when no standing one serves
// (plan 2026-12-22-level6-d-fixes-brain Task B12, spec l6d-s8 F5).
import assert from "node:assert/strict";
import test from "node:test";
import { GLASS_RECIPES, HOUSE_RECIPES } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { calledTools, gather, gathering } from "./gather-fixtures.test.ts";
import { gatherMaterials } from "./gather-materials.ts";
import { newKnowledge } from "./how-to-get.ts";
import { askedCollectsWhileRestocking } from "./restock.ts";

const IRON = [{ item: "iron_ingot", count: 3 }];
/** The smelt call's refusal of a furnace that holds someone's items (smelt-item contract, `FURNACE_NOT_EMPTY`). */
const FURNACE_OCCUPIED = "[FURNACE_NOT_EMPTY] The furnace has pre-existing raw_iron; nothing was inserted.";
/** The smelt call's refusal of a standing furnace the bot cannot see (smelt-item contract). */
const NOT_IN_SIGHT = "[FURNACE_NOT_IN_SIGHT] No clear line from a standing place near the furnace at 3,64,0 reaches it; the bot stood at 0,64,0. Use another furnace or a carried one (temporary_workstation).";
/**
 * A furnace inside another's protected house: a route may walk there but not dig or place (movement-policy.test.ts), so no
 * code names protection; the smelt's walk to see the furnace fails (smelt-item contract).
 */
const PROTECTED_WALK = "[FURNACE_NOT_IN_SIGHT] The walk to a place that sees the furnace at 3,64,0 failed (noPath); the bot stood at 0,64,0. Use another furnace or a carried one (temporary_workstation).";
/** A walk to the standing furnace that finds no route (navigate contract). */
const NO_ROUTE = "[NAVIGATION_STOPPED] Pathfinder stopped: noPath.";
/** A hostile contact's answer: the bot's reflex, no refusal of the furnace. */
const HOSTILE = "[HOSTILE_CONTACT] fight response for zombie#1 at 1,64,1 (3.0 blocks)";
const NONE_STONE = "[NO_TARGET_IN_RANGE] No stone block left within 64 blocks of where the run started; none is loaded farther either.";

type Carried = FakeRuntime["snapshot"]["inventory"];

/** A smelting runtime: raw iron smelts to iron ingots, a furnace is 8 cobblestone; a walk moves the bot. */
function smeltRuntime(carried: Carried, standingAt?: string): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.recipes = { oak_planks: HOUSE_RECIPES.oak_planks, furnace: GLASS_RECIPES.furnace, iron_nugget: { makes: 9, needs: [{ item: "iron_ingot", count: 1 }] } };
  runtime.smelting = { iron_ingot: ["raw_iron"] };
  runtime.snapshot = { ...runtime.snapshot, inventory: carried };
  if (standingAt !== undefined) runtime.world.set(standingAt, "furnace");
  return runtime;
}

const KIT = [{ name: "raw_iron", count: 3 }, { name: "coal", count: 2 }, { name: "crafting_table", count: 1 }, { name: "wooden_pickaxe", count: 1 }];
const KIT_AND_STONE = [...KIT, { name: "cobblestone", count: 8 }];

/** The furnace the bot crafts and the smelt calls, in order. */
const furnaceCalls = (runtime: FakeRuntime): string[] => calledTools(runtime).filter((call) => ["craft furnace", "smelt_item"].includes(call));


test("a standing furnace 3 blocks away smelts the iron, and no furnace is crafted", async () => {
  const runtime = smeltRuntime(KIT, "3,64,0");
  const result = await gather(runtime, IRON);
  assert.equal(result.status, "done", JSON.stringify(result));
  const calls = calledTools(runtime);
  assert.deepEqual(calls.filter((call) => ["craft furnace", "navigate", "smelt_item"].includes(call)), ["navigate", "smelt_item"], calls.join(", "));
});

test("70 raw iron at home: the furnace the first load leaves standing smelts the rest, and no second one is made", async () => {
  const runtime = smeltRuntime([{ name: "raw_iron", count: 70 }, { name: "coal", count: 9 }, { name: "furnace", count: 1 }]);
  runtime.seedLand({ home: runtime.snapshot.position });
  const result = await gather(runtime, [{ item: "iron_ingot", count: 70 }]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(furnaceCalls(runtime), ["smelt_item", "smelt_item"], calledTools(runtime).join(", "));
});

// A standing furnace that refuses. `refuses` scripts it: a smelt refusal (the furnace is not tried again), a walk that
// never arrives every time.
const smeltRefusal = (error: string) => (runtime: FakeRuntime): void => { runtime.failNext.smelt_item = { error }; };
const REFUSED_SMELT_CALLS = ["smelt_item", "craft furnace", "smelt_item"];
const STANDING_REFUSALS = [
  { name: "occupied", why: FURNACE_OCCUPIED, refuses: smeltRefusal(FURNACE_OCCUPIED), calls: REFUSED_SMELT_CALLS },
  { name: "not in sight", why: NOT_IN_SIGHT, refuses: smeltRefusal(NOT_IN_SIGHT), calls: REFUSED_SMELT_CALLS },
  { name: "protected", why: PROTECTED_WALK, refuses: smeltRefusal(PROTECTED_WALK), calls: REFUSED_SMELT_CALLS },
  { name: "out of reach", why: NO_ROUTE, refuses: (runtime: FakeRuntime): void => { runtime.failures.navigate = NO_ROUTE; }, calls: ["craft furnace", "smelt_item"] },
];
for (const { name, why, refuses, calls } of STANDING_REFUSALS) {
  test(`a standing furnace that is ${name}: one furnace is crafted, set down, and the smelt is done`, async () => {
    const runtime = smeltRuntime(KIT_AND_STONE, "3,64,0");
    refuses(runtime);
    const result = await gather(runtime, IRON);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(furnaceCalls(runtime), calls, calledTools(runtime).join(", "));
    assert.equal(runtime.submitted.filter((call) => call.tool === "smelt_item").at(-1)?.input.temporary_workstation, true);
  });

  test(`a standing furnace that is ${name}, with no other to make: the failure names the refusal and what to do`, async () => {
    const runtime = smeltRuntime(KIT, "3,64,0");
    refuses(runtime);
    runtime.failures.collect_block = NONE_STONE;
    const result = await gather(runtime, IRON);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.ok(result.detail.endsWith(`; the furnace close by was not used (${why}): craft a furnace to carry, or clear what stops that one, then try again`), result.detail);
  });
}

test("the gathering after one that failed on a refused furnace tries that furnace again and finishes in it", async () => {
  const runtime = smeltRuntime(KIT, "3,64,0");
  runtime.failNext.smelt_item = { error: FURNACE_OCCUPIED };
  runtime.failures.collect_block = NONE_STONE;
  const failed = await gather(runtime, IRON);
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  const before = furnaceCalls(runtime).length;
  const next = await gather(runtime, IRON);
  assert.equal(next.status, "done", JSON.stringify(next));
  assert.deepEqual(furnaceCalls(runtime).slice(before), ["smelt_item"], calledTools(runtime).join(", "));
});

test("a refused furnace is not named once nothing is left to smelt", async () => {
  const runtime = smeltRuntime([...KIT_AND_STONE, { name: "raw_iron", count: 4 }], "3,64,0");
  runtime.failNext.smelt_item = { error: FURNACE_OCCUPIED };
  // The smelt's furnace stays where it was set down; the craft after it fails.
  runtime.succeedEffects.smelt_item = () => {
    runtime.addItem("furnace", -1);
    runtime.failNext.craft_item = { error: "[CRAFT_EXECUTION_FAILED] The server rejected the recipe." };
  };
  const result = await gather(runtime, [{ item: "iron_ingot", count: 3 }, { item: "iron_nugget", count: 9 }]);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.detail, /\[CRAFT_EXECUTION_FAILED\]/u);
  assert.doesNotMatch(result.detail, /furnace close by/u);
});

/** A home 20 blocks from the bot (which stands at 0,64,0): the walk back to it is needed (farther than 3 blocks). */
const FAR_HOME = { x: 20, y: 64, z: 0 };

test("the walk back to the site ends with no route, a standing furnace out of reach, one carried: the furnace is set down where the bot stands, and the smelt is done", async () => {
  const runtime = smeltRuntime([{ name: "raw_iron", count: 3 }, { name: "coal", count: 2 }, { name: "furnace", count: 1 }], "3,64,0");
  runtime.failures.navigate = NO_ROUTE;
  const result = await gatherMaterials(gathering(runtime), IRON, "supplies", FAR_HOME);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(furnaceCalls(runtime), ["smelt_item"], calledTools(runtime).join(", "));
  assert.equal(runtime.submitted.filter((call) => call.tool === "smelt_item").at(-1)?.input.temporary_workstation, true);
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate" && call.input.x === 3).length, 1, "the standing furnace is walked to once");
});

test("the walk back to the site ends with no route, a standing furnace out of reach, none carried: one is crafted and the smelt is done", async () => {
  const runtime = smeltRuntime(KIT_AND_STONE, "3,64,0");
  runtime.failures.navigate = NO_ROUTE;
  const result = await gatherMaterials(gathering(runtime), IRON, "supplies", FAR_HOME);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(furnaceCalls(runtime), ["craft furnace", "smelt_item"], calledTools(runtime).join(", "));
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate" && call.input.x === 3).length, 1, "the standing furnace is walked to once");
});

test("a standing furnace whose walk fails at first smelts on the retry, and no furnace is crafted", async () => {
  const runtime = smeltRuntime(KIT_AND_STONE, "3,64,0");
  runtime.failNext.navigate = { error: NO_ROUTE };
  const result = await gather(runtime, IRON);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(furnaceCalls(runtime), ["smelt_item"], calledTools(runtime).join(", "));
});

// A survival setback is no refusal of the furnace: the round is a setback and a later one smelts in it. The walk is
// interrupted twice, so the retry from the site is interrupted too.
const SETBACKS = [
  { name: "a hostile contact at the smelt", tool: "smelt_item", error: HOSTILE, times: 1, calls: ["smelt_item", "smelt_item"] },
  { name: "a hostile contact at the walk", tool: "navigate", error: HOSTILE, times: 2, calls: ["smelt_item"] },
  { name: "a tool tier lost at the smelt", tool: "smelt_item", error: "[TOOL_TIER_LOST] wooden_pickaxe was lost; family: pickaxe.", times: 1, calls: ["smelt_item", "smelt_item"] },
] as const;
for (const { name, tool, error, times, calls } of SETBACKS) {
  test(`${name} to the standing furnace: the smelt is done in it, no furnace is crafted`, async () => {
    const runtime = smeltRuntime(KIT_AND_STONE, "3,64,0");
    runtime.failNext[tool] = { error, ...(times > 1 && { effect: () => { runtime.failNext[tool] = { error }; } }) };
    const result = await gather(runtime, IRON);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(furnaceCalls(runtime), calls, calledTools(runtime).join(", "));
  });
}

// Neither a reflex that held the body nor a submit the runtime refused says anything of the furnace: the gathering ends
// with that answer, as at any other action, and makes no second furnace.
const NOT_THE_FURNACE: readonly { readonly name: string; readonly refuse: (runtime: FakeRuntime) => void; readonly answer: RegExp }[] = [
  { name: "a reflex that held the body to its limit", answer: /REFLEX_LIMIT/u,
    refuse: (runtime) => { runtime.failNext.smelt_item = { error: "[REFLEX_LIMIT] hostile_reflex held the body for 60 s, its limit; it was stopped and the body released." }; } },
];
for (const { name, refuse, answer } of NOT_THE_FURNACE) {
  test(`${name} is no refusal of the standing furnace: the gathering ends with it, no furnace is crafted`, async () => {
    const runtime = smeltRuntime(KIT_AND_STONE, "3,64,0");
    refuse(runtime);
    const result = await gather(runtime, IRON);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.match(result.detail, answer);
    assert.doesNotMatch(result.detail, /furnace close by/u);
    assert.ok(!furnaceCalls(runtime).includes("craft furnace"), calledTools(runtime).join(", "));
  });
}

// A walk the runtime refused with RUNTIME_UNAVAILABLE is a restart under the body (body.ts RESTART_CODES): it throws out of
// the gathering like any restart, for the step runner to handle; it is not a failed walk, and no furnace is crafted.
test("a walk the runtime refused to run is a restart, not a refusal of the standing furnace: no furnace is crafted", async () => {
  const runtime = smeltRuntime(KIT_AND_STONE, "3,64,0");
  runtime.refuseNext = { state: "refused", code: "RUNTIME_UNAVAILABLE", error: "The bot connection has ended.", activeActionId: null, unretrievedActionId: null };
  await assert.rejects(gather(runtime, IRON), /\[BODY_RESTARTED\] the body restarted: navigate was not done/u);
  assert.ok(!furnaceCalls(runtime).includes("craft furnace"), calledTools(runtime).join(", "));
});

test("a cancel at the walk to the standing furnace stops the gathering: nothing smelted, nothing crafted", async () => {
  const runtime = smeltRuntime(KIT_AND_STONE, "3,64,0");
  const controller = new AbortController();
  runtime.failNext.navigate = { error: NO_ROUTE, effect: () => controller.abort() };
  const result = await gatherMaterials({ ...gathering(runtime), signal: controller.signal }, IRON, "supplies", runtime.snapshot.position);
  assert.equal(result.status, "stopped", JSON.stringify(result));
  assert.deepEqual(furnaceCalls(runtime), []);
});

test("70 raw iron at home with an occupied standing furnace: the one crafted and left there smelts the rest", async () => {
  const kit = [{ name: "raw_iron", count: 70 }, { name: "coal", count: 20 }, { name: "crafting_table", count: 1 }, { name: "wooden_pickaxe", count: 1 }, { name: "cobblestone", count: 8 }];
  const runtime = smeltRuntime(kit, "3,64,0");
  runtime.seedLand({ home: runtime.snapshot.position });
  runtime.failNext.smelt_item = { error: FURNACE_OCCUPIED };
  runtime.failures.collect_block = NONE_STONE;
  const result = await gather(runtime, [{ item: "iron_ingot", count: 70 }]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(furnaceCalls(runtime), ["smelt_item", "craft furnace", "smelt_item", "smelt_item"], calledTools(runtime).join(", "));
  const walkedToRefused = runtime.submitted.filter((call) => call.tool === "navigate" && call.input.x === 3);
  assert.equal(walkedToRefused.length, 1, "the occupied furnace is not walked to again");
});

test("a standing furnace gone between the plan and the walk: one is crafted and the smelt is done", async () => {
  const runtime = smeltRuntime(KIT_AND_STONE, "3,64,0");
  const find = runtime.findBlocks.bind(runtime);
  let lookups = 0;
  runtime.findBlocks = async (name, limit) => {
    // The plan's lookup sees it; it is broken before the walk's.
    if (name === "furnace" && ++lookups === 2) runtime.world.delete("3,64,0");
    return find(name, limit);
  };
  const result = await gather(runtime, IRON);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(furnaceCalls(runtime), ["craft furnace", "smelt_item"], calledTools(runtime).join(", "));
});

// The asked items are planned alone, only to know what they need: that plan settles nothing about lost tools.
test("planning the asked items alone for a restock keeps a lost tool's class", async () => {
  const runtime = smeltRuntime([{ name: "wooden_pickaxe", count: 1 }]);
  runtime.itemFamilies = { pickaxe: ["wooden_pickaxe"] };
  const knowledge = newKnowledge(new Set(["pickaxe"]));
  await askedCollectsWhileRestocking(runtime, [{ item: "oak_planks", count: 1 }], [], runtime.snapshot.inventory, knowledge, { asked: new Set(), foods: new Set() });
  assert.deepEqual([...knowledge.lost], ["pickaxe"]);
});
