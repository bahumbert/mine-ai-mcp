// A placed crafting table no walk reaches (live run 5: a flooded cave, WORKSTATION_NOT_CARRIED) is not a table to use: it is
// recorded, and the round makes one to carry (plan 2026-12-22-live-run5-fixes Task T5).
import assert from "node:assert/strict";
import test from "node:test";
import { describeCall, HOUSE_RECIPES } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { calledTools, gather, gathering } from "./gather-fixtures.test.ts";
import { gatherMaterials } from "./gather-materials.ts";
import { newKnowledge } from "./how-to-get.ts";
import { craftAtHome, craftReplacement } from "./stations.ts";

type Carried = FakeRuntime["snapshot"]["inventory"];

/** A walk that finds no route (navigate contract). */
const NO_ROUTE = "[NAVIGATION_STOPPED] Pathfinder stopped: noPath.";
/** A hostile contact's answer: the bot's reflex, no refusal of the table. */
const HOSTILE = "[HOSTILE_CONTACT] fight response for zombie#1 at 1,64,1 (3.0 blocks)";
/** Placed tables 6 and 8 blocks from the bot (which stands at 0,64,0), both within the 48-block range of a bot with none carried. */
const TABLE_CELL = "6,64,0";
const SECOND_CELL = "8,64,0";
/** A table placed 30 blocks past the work spot and 60 from home: out of reach of home, in range of the work. */
const FAR_CELL = "60,64,0";
const PICKAXE = [{ item: "wooden_pickaxe", count: 1 }];

/** A runtime whose recipes are the house recipes; the placed tables are set in the world; a walk fails only when told. */
function tableRuntime(carried: Carried, tables: readonly string[]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = {
    oak_planks: HOUSE_RECIPES.oak_planks,
    stick: HOUSE_RECIPES.stick,
    crafting_table: HOUSE_RECIPES.crafting_table,
    wooden_pickaxe: HOUSE_RECIPES.wooden_pickaxe,
  };
  runtime.snapshot = { ...runtime.snapshot, inventory: carried };
  for (const cell of tables) runtime.world.set(cell, "crafting_table");
  return runtime;
}

/** The crafts of the table and of the pickaxe, in order: `craft crafting_table` (carried), `craft wooden_pickaxe at table` (set down). */
const tableAndPickaxe = (runtime: FakeRuntime): string[] =>
  runtime.submitted.map(describeCall).filter((call) => /^craft (crafting_table|wooden_pickaxe)/u.test(call));

for (const [label, carried] of [
  ["spare planks", [{ name: "oak_planks", count: 9 }]],
  ["logs", [{ name: "oak_log", count: 3 }]],
] as const) {
  test(`${label} carried, the only table placed out of reach: a table is crafted to carry, then the pickaxe is made at it`, async () => {
    const runtime = tableRuntime([...carried], [TABLE_CELL]);
    runtime.failures.navigate = NO_ROUTE;
    const result = await gather(runtime, PICKAXE);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(tableAndPickaxe(runtime), ["craft crafting_table", "craft wooden_pickaxe at table"], calledTools(runtime).join(", "));
  });
}

test("a lost tool replaced with no table and no wood carried, the only table out of reach: no temporary craft is sent, the cell is recorded, and the round ends with null", async () => {
  const runtime = tableRuntime([], [TABLE_CELL]);
  runtime.failures.navigate = NO_ROUTE;
  const knowledge = newKnowledge();
  const result = await craftReplacement({ ...gathering(runtime), wear: knowledge }, "wooden_pickaxe", "supplies", { home: runtime.snapshot.position }, () => undefined);
  assert.equal(result, null, JSON.stringify(result));
  assert.deepEqual(tableAndPickaxe(runtime), [], calledTools(runtime).join(", "));
  assert.ok(knowledge.refusedTables.has(TABLE_CELL));
});

test("a walk to the table that a hostile contact stops is the result: the table is not recorded, nothing is crafted at it", async () => {
  const runtime = tableRuntime([{ name: "oak_planks", count: 9 }], [TABLE_CELL]);
  runtime.failNext.navigate = { error: HOSTILE };
  const knowledge = newKnowledge();
  const result = await craftAtHome({ ...gathering(runtime), wear: knowledge }, PICKAXE, "supplies", { home: runtime.snapshot.position }, () => undefined);
  assert.equal(result?.status, "failed", JSON.stringify(result));
  assert.match(result.detail, /HOSTILE_CONTACT/u, result.detail);
  assert.equal(knowledge.refusedTables.size, 0);
  assert.deepEqual(tableAndPickaxe(runtime), [], calledTools(runtime).join(", "));
});

test("a hostile contact on a replacement's table walk: that failure is the result, the table is not recorded, nothing is crafted", async () => {
  const runtime = tableRuntime([{ name: "oak_log", count: 2 }, { name: "crafting_table", count: 1 }], [TABLE_CELL]);
  runtime.failNext.navigate = { error: HOSTILE };
  const knowledge = newKnowledge();
  const result = await craftReplacement({ ...gathering(runtime), wear: knowledge }, "wooden_pickaxe", "supplies", { home: runtime.snapshot.position }, () => undefined);
  assert.equal(result?.status, "failed", JSON.stringify(result));
  assert.match(result.detail, /HOSTILE_CONTACT/u, result.detail);
  assert.equal(knowledge.refusedTables.size, 0);
  assert.deepEqual(tableAndPickaxe(runtime), [], calledTools(runtime).join(", "));
});

test("a table the walk from the work fails to reach, with none in range of home: a table is crafted to carry, then the pickaxe is made at it", async () => {
  const runtime = tableRuntime([{ name: "oak_planks", count: 9 }], [FAR_CELL]);
  const home = { ...runtime.snapshot.position };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: 0 } };
  runtime.failNext.navigate = { error: NO_ROUTE };
  runtime.succeedEffects.navigate = (input) => { runtime.snapshot = { ...runtime.snapshot, position: { x: Number(input.x), y: 64, z: Number(input.z) } }; };
  // gatherMaterials keeps its own knowledge, so the recording shows only in the crafts: no pickaxe at the far table, a table carried first.
  const result = await gatherMaterials(gathering(runtime), PICKAXE, "supplies", home);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(tableAndPickaxe(runtime), ["craft crafting_table", "craft wooden_pickaxe at table"], calledTools(runtime).join(", "));
});

test("a second table placed out of reach too: once the first is recorded the walk tries the second, and both cells are recorded", async () => {
  const runtime = tableRuntime([{ name: "oak_planks", count: 9 }], [TABLE_CELL, SECOND_CELL]);
  runtime.failures.navigate = NO_ROUTE;
  const knowledge = newKnowledge();
  const context = { ...gathering(runtime), wear: knowledge };
  const site = { home: runtime.snapshot.position };
  assert.equal(await craftAtHome(context, PICKAXE, "supplies", site, () => undefined), null);
  assert.equal(await craftAtHome(context, PICKAXE, "supplies", site, () => undefined), null);
  assert.deepEqual([...knowledge.refusedTables].sort(), [SECOND_CELL, TABLE_CELL].sort());
});

test("a replacement tool whose table walk fails: the table is recorded, and the tool is made at a table carried", async () => {
  // Logs, not planks: the fake's planner takes carried planks as craftable, so only logs close the pickaxe's leaves.
  const runtime = tableRuntime([{ name: "oak_log", count: 2 }, { name: "crafting_table", count: 1 }], [TABLE_CELL]);
  runtime.failures.navigate = NO_ROUTE;
  const knowledge = newKnowledge();
  const result = await craftReplacement({ ...gathering(runtime), wear: knowledge }, "wooden_pickaxe", "supplies", { home: runtime.snapshot.position }, () => undefined);
  assert.equal(result?.status, "done", `${JSON.stringify(result)}; ${calledTools(runtime).join(", ")}`);
  assert.deepEqual(tableAndPickaxe(runtime), ["craft wooden_pickaxe at table"], calledTools(runtime).join(", "));
  assert.ok(knowledge.refusedTables.has(TABLE_CELL));
});

test("a table within reach where it stands is used, and no table is crafted", async () => {
  const runtime = tableRuntime([{ name: "oak_planks", count: 9 }], [TABLE_CELL]);
  const result = await gather(runtime, PICKAXE);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(tableAndPickaxe(runtime), ["craft wooden_pickaxe"], calledTools(runtime).join(", "));
});

/** A home 20 blocks from the bot (which stands at 0,64,0): the walk back to it is needed (farther than 3 blocks). */
const FAR_HOME = { x: 20, y: 64, z: 0 };

for (const [label, error] of [["no route", NO_ROUTE], ["a slow walk", "[NAVIGATION_SLOW] The walk got almost no nearer."]] as const) {
  test(`the walk back to the site ends with ${label}, no table near, one carried: the craft runs where the bot stands, and is done`, async () => {
    const runtime = tableRuntime([{ name: "oak_planks", count: 9 }, { name: "crafting_table", count: 1 }], []);
    runtime.failNext.navigate = { error };
    const site = { home: FAR_HOME };
    const result = await craftAtHome({ ...gathering(runtime), wear: newKnowledge() }, PICKAXE, "supplies", site, () => undefined);
    assert.equal(result?.status, "done", `${JSON.stringify(result)}; ${calledTools(runtime).join(", ")}`);
    assert.deepEqual(site.home, runtime.snapshot.position, "the site moves to where the bot stands");
  });
}

/** The real refusal of a temporary craft with no table carried (src/actions/temporary-workstation.ts:338); the fake would craft. */
const NOT_CARRIED = "[WORKSTATION_NOT_CARRIED] No crafting_table is carried for temporary use.";

test("the walk back to the site ends with no route, no table near, none carried: the craft's own failure is the result", async () => {
  const runtime = tableRuntime([{ name: "oak_planks", count: 9 }], []);
  runtime.failNext.navigate = { error: NO_ROUTE };
  runtime.failNext.craft_item = { error: NOT_CARRIED };
  const result = await craftAtHome({ ...gathering(runtime), wear: newKnowledge() }, PICKAXE, "supplies", { home: FAR_HOME }, () => undefined);
  assert.deepEqual(result, { status: "failed", detail: NOT_CARRIED }, JSON.stringify(result));
});

test("the walk back to the site fails after the bot moved on the way: the table in reach from there is walked to, not set down again", async () => {
  const runtime = tableRuntime([{ name: "oak_planks", count: 9 }], ["60,64,0"]);
  runtime.failNext.navigate = { error: NO_ROUTE, effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 40, y: 64, z: 0 } }; } };
  const result = await craftAtHome({ ...gathering(runtime), wear: newKnowledge() }, PICKAXE, "supplies", { home: { x: 80, y: 64, z: 0 } }, () => undefined);
  assert.equal(result?.status, "done", JSON.stringify(result));
  assert.deepEqual(tableAndPickaxe(runtime), ["craft wooden_pickaxe"], calledTools(runtime).join(", "));
});

test("a table near that the walk could not reach, and the walk back fails too: the table is walked to once, its cell recorded, and null", async () => {
  const runtime = tableRuntime([{ name: "oak_planks", count: 9 }], [TABLE_CELL]);
  runtime.failures.navigate = NO_ROUTE;
  const knowledge = newKnowledge();
  const result = await craftAtHome({ ...gathering(runtime), wear: knowledge }, PICKAXE, "supplies", { home: FAR_HOME }, () => undefined);
  assert.equal(result, null, JSON.stringify(result));
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate" && call.input.x === 6).length, 1, calledTools(runtime).join(", "));
  assert.ok(knowledge.refusedTables.has(TABLE_CELL));
  assert.deepEqual(tableAndPickaxe(runtime), [], calledTools(runtime).join(", "));
});

test("a walk back to the site that a hostile contact stops is the result: nothing is crafted", async () => {
  const runtime = tableRuntime([{ name: "oak_planks", count: 9 }], []);
  runtime.failNext.navigate = { error: HOSTILE };
  const result = await craftAtHome({ ...gathering(runtime), wear: newKnowledge() }, PICKAXE, "supplies", { home: FAR_HOME }, () => undefined);
  assert.ok(result?.status === "failed" && /HOSTILE_CONTACT/u.test(result.detail), JSON.stringify(result));
  assert.deepEqual(tableAndPickaxe(runtime), [], calledTools(runtime).join(", "));
});

test("a cancel at the walk back to the site stops the craft: nothing is crafted and the result is stopped", async () => {
  const runtime = tableRuntime([{ name: "oak_planks", count: 9 }, { name: "crafting_table", count: 1 }], []);
  const controller = new AbortController();
  runtime.failNext.navigate = { error: NO_ROUTE, effect: () => controller.abort() };
  const site = { home: FAR_HOME };
  const result = await craftAtHome({ ...gathering(runtime), signal: controller.signal, wear: newKnowledge() }, PICKAXE, "supplies", site, () => undefined);
  assert.deepEqual(result, { status: "stopped" }, JSON.stringify(result));
  assert.deepEqual(tableAndPickaxe(runtime), [], calledTools(runtime).join(", "));
  assert.equal(site.home, FAR_HOME, "a cancelled walk does not move the site");
});

test("a cancel at the walk to the table stops the craft: nothing is crafted at it and the result is stopped", async () => {
  const runtime = tableRuntime([{ name: "oak_planks", count: 9 }], [TABLE_CELL]);
  const controller = new AbortController();
  runtime.failNext.navigate = { error: NO_ROUTE, effect: () => controller.abort() };
  const result = await craftAtHome({ ...gathering(runtime), signal: controller.signal, wear: newKnowledge() }, PICKAXE, "supplies", { home: runtime.snapshot.position }, () => undefined);
  assert.deepEqual(result, { status: "stopped" }, JSON.stringify(result));
  assert.deepEqual(tableAndPickaxe(runtime), [], calledTools(runtime).join(", "));
});
