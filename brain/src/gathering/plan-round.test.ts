// Tests of the tool a gathering round still has to make: which harvest tool a block lacks.
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { FakeRuntime } from "../testing.ts";
import { GLASS_RECIPES } from "../skills/skill-fixtures.test.ts";
import { newKnowledge } from "./how-to-get.ts";
import { planRound, toolMissing } from "./plan-round.ts";

test("a tool that broke is made again only when no carried item has its family, whatever the item is called", () => {
  const knowledge = newKnowledge(new Set(["shovel"]));
  knowledge.toolClass.set("dirt", "shovel");
  knowledge.harvest.set("dirt", null);
  assert.equal(toolMissing("dirt", [{ name: "mythril_digger", count: 1, families: ["shovel"] }], knowledge), null);
  assert.equal(toolMissing("dirt", [{ name: "wooden_shovel", count: 1, families: [] }], knowledge), "wooden_shovel", "a name alone is no shovel (an older runtime reports no families)");
});

/** Furnace harvest tools in the order view_blocks.kindOf reports from the 1.21.4 registry. */
function furnaceRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  const registry = minecraftData("1.21.4");
  runtime.harvestTools = { furnace: Object.keys(registry.blocksByName.furnace!.harvestTools!).map(Number).sort((a, b) => a - b).map((id) => registry.items[id]!.name) };
  runtime.toolClasses = { furnace: "pickaxe" };
  runtime.recipes = GLASS_RECIPES;
  runtime.smelting = { cooked_beef: ["beef"], glass: ["sand"] };
  runtime.snapshot = { ...runtime.snapshot, inventory: [
    { name: "furnace", count: 1 }, { name: "crafting_table", count: 1 }, { name: "oak_log", count: 4 },
    { name: "beef", count: 1 }, { name: "sand", count: 6 }, { name: "coal", count: 1 },
  ] };
  return runtime;
}

test("cooked food plans the furnace's first harvest tool unless a pickaxe is carried or a placed furnace is in range", async () => {
  for (const { carried, distance, pickaxe, tool } of [
    { carried: true, distance: null, pickaxe: false, tool: "wooden_pickaxe" },
    { carried: true, distance: null, pickaxe: true, tool: null },
    { carried: true, distance: 16, pickaxe: false, tool: null },
    { carried: true, distance: 17, pickaxe: false, tool: "wooden_pickaxe" },
    { carried: false, distance: 48, pickaxe: false, tool: null },
    { carried: false, distance: 49, pickaxe: false, tool: "wooden_pickaxe" },
  ]) {
    const runtime = furnaceRuntime();
    if (!carried) runtime.addItem("furnace", -1);
    if (pickaxe) runtime.addItem("wooden_pickaxe", 1);
    // Enough furnace ingredients that its own recipe brings no stone to collect.
    runtime.addItem("cobblestone", 8);
    if (distance !== null) runtime.world.set(`${distance},64,0`, "furnace");
    const result = await planRound(runtime, [{ item: "cooked_beef", count: 1 }], runtime.snapshot.inventory, newKnowledge());
    if (typeof result === "string") throw new Error(result);
    assert.equal(result.toolFirst, tool, JSON.stringify({ carried, distance, pickaxe }));
    assert.equal(result.toolFirstKind, tool === null ? null : "pickaxe");
    assert.deepEqual(result.smelt.map(({ output }) => output), ["cooked_beef"]);
  }
});

test("a smelted leaf of a craft plans the furnace harvest tool on a later pass", async () => {
  const runtime = furnaceRuntime();
  const finds: string[] = [];
  const findBlocks = runtime.findBlocks.bind(runtime);
  runtime.findBlocks = async (block, limit) => {
    if (block === "furnace") finds.push(block);
    return findBlocks(block, limit);
  };
  const result = await planRound(runtime, [{ item: "glass_pane", count: 16 }], runtime.snapshot.inventory, newKnowledge());
  if (typeof result === "string") throw new Error(result);
  assert.equal(result.toolFirst, "wooden_pickaxe");
  assert.deepEqual(result.smelt.map(({ output, count }) => ({ output, count })), [{ output: "glass", count: 6 }]);
  assert.deepEqual(finds, ["furnace"], "the placed furnace is read once, even across later passes");
});
