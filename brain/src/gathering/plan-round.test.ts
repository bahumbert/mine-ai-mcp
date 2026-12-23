// Tests of the tool a gathering round still has to make: which harvest tool a block lacks.
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { FakeRuntime } from "../testing.ts";
import { GLASS_RECIPES, HOUSE_RECIPES } from "../skills/skill-fixtures.test.ts";
import { newKnowledge } from "./how-to-get.ts";
import type { CraftingNeeds, ItemCount } from "../runtime-client.ts";
import { MAX_SMELT, planRound, requiresTool, smeltNeeds, toolMissing, type Round } from "./plan-round.ts";

// Planks smelt 1.5 items each: a load rarely divides evenly, and never exceeds one input slot.
for (const { count, input, fuel } of [
  { count: 3, input: 3, fuel: 2 },
  { count: MAX_SMELT, input: MAX_SMELT, fuel: 43 },
  { count: MAX_SMELT + 1, input: MAX_SMELT, fuel: 43 },
]) {
  test(`a furnace load of a ${count}-item job takes ${input} inputs and ${fuel} planks, rounded up`, () => {
    const job = { output: "glass", count, input: "sand", fuel: "oak_planks", fuelCount: Math.ceil(count / 1.5), fuelWorth: 1.5 };
    assert.deepEqual(smeltNeeds(job), [{ item: "furnace", count: 1 }, { item: "sand", count: input }, { item: "oak_planks", count: fuel }]);
  });
}

test("a sealed gravel is gated behind its pickaxe", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  const registry = minecraftData("1.21.4");
  const tools = Object.keys(registry.blocksByName.stone!.harvestTools!).map(Number).sort((a, b) => a - b).map((id) => registry.items[id]!.name);
  const knowledge = Object.assign(newKnowledge(), { sealedBy: new Map([["gravel", { toolClass: "pickaxe", tools, retried: false }]]) });
  const stock = [{ name: "oak_planks", count: 7 }, { name: "stick", count: 2 }];
  runtime.snapshot = { ...runtime.snapshot, inventory: stock };
  const round = await planRound(runtime, [{ item: "gravel", count: 1 }], stock, knowledge);
  if (typeof round === "string") throw new Error(round);
  assert.equal(requiresTool("gravel", stock, knowledge), true);
  assert.equal(toolMissing("gravel", stock, knowledge), "wooden_pickaxe");
  assert.equal(round.toolFirst, "wooden_pickaxe");
  assert.equal(round.toolFirstKind, "pickaxe", "the wall's class overrides gravel's shovel class");
  assert.equal(round.tableFirst, true);
  for (const tool of tools) {
    const inventory = [...stock, { name: tool, count: 1 }];
    assert.equal(requiresTool("gravel", inventory, knowledge), false);
    assert.equal(toolMissing("gravel", inventory, knowledge), null);
  }
  assert.equal(requiresTool("gravel", [...stock, { name: tools[0]!, count: 0 }], knowledge), true);
});

for (const { name, items, sources, expected } of [
  { name: "flint is asked as flint from gravel", items: [{ item: "flint", count: 4 }],
    sources: { flint: [{ block: "gravel", chance: 0.1, planted: false }] },
    expected: [["gravel>flint", { block: "gravel", drop: "flint", count: 4 }]] },
  { name: "gravel and flint together are two entries", items: [{ item: "gravel", count: 2 }, { item: "flint", count: 4 }],
    sources: { flint: [{ block: "gravel", chance: 0.1, planted: false }] },
    expected: [["gravel", { block: "gravel", drop: null, count: 2 }], ["gravel>flint", { block: "gravel", drop: "flint", count: 4 }]] },
  { name: "a log asked as itself has no drop", items: [{ item: "oak_log", count: 3 }], sources: {},
    expected: [["oak_log", { block: "oak_log", drop: null, count: 3 }]] },
  { name: "seeds from grass carry drop wheat_seeds", items: [{ item: "wheat_seeds", count: 8 }],
    sources: { wheat_seeds: [{ block: "short_grass", chance: 0.125, planted: false }] },
    expected: [["short_grass>wheat_seeds", { block: "short_grass", drop: "wheat_seeds", count: 8 }]] },
]) test(name, async () => {
  const runtime = new FakeRuntime();
  runtime.dropSources = sources;
  const round = await planRound(runtime, items, [], newKnowledge());
  if (typeof round === "string") throw new Error(round);
  assert.deepEqual([...round.collect], expected);
});

test("an avoided common leaf stops collection, but carried avoided stock stays craftable", async () => {
  for (const stock of [0, 4]) {
    const runtime = new FakeRuntime();
    runtime.recipes = { sandstone: { makes: 1, needs: [{ item: "sand", count: 4 }] } };
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }, { name: "sand", count: stock }] };
    const knowledge = Object.assign(newKnowledge(), { avoid: new Set(["sand"]) });
    const round = await planRound(runtime, [{ item: "sandstone", count: 1 }], runtime.snapshot.inventory, knowledge);
    if (stock === 0) {
      assert.equal(typeof round, "string");
      assert.match(String(round), /still needs 4 sand.*no usable alternative recipe/u);
    } else {
      assert.notEqual(typeof round, "string");
      if (typeof round !== "string") {
        assert.deepEqual([...round.collect], []);
        assert.deepEqual(round.craft, [{ item: "sandstone", count: 1 }]);
      }
    }
  }
});

test("recipe-leaf provenance unions shared block leaves and omits hunted ingredients without changing work", async (t) => {
  for (const { items, recipes, sources, mobs, stock, collect, provenance, hunt } of [
    {
      items: [{ item: "arrow", count: 4 }, { item: "coarse_dirt", count: 4 }],
      recipes: {
        arrow: { makes: 4, needs: [{ item: "flint", count: 1 }, { item: "stick", count: 1 }, { item: "feather", count: 1 }] },
        coarse_dirt: { makes: 4, needs: [{ item: "gravel", count: 2 }, { item: "dirt", count: 2 }] },
      },
      sources: { flint: [{ block: "gravel", chance: 0.1, planted: false }] },
      mobs: {}, stock: [{ name: "stick", count: 2 }, { name: "feather", count: 1 }, { name: "dirt", count: 2 }],
      collect: [["gravel>flint", { block: "gravel", drop: "flint", count: 1 }], ["gravel", { block: "gravel", drop: null, count: 2 }]], provenance: [["gravel", new Set(["flint", "gravel"])]], hunt: [],
    },
    {
      items: [{ item: "white_bed", count: 1 }],
      recipes: { white_bed: { makes: 1, needs: [{ item: "white_wool", count: 3 }, { item: "oak_planks", count: 3 }] } },
      sources: {}, mobs: { white_wool: [{ mob: "sheep", chance: 1, hostile: false, loaded: 1 }] },
      stock: [{ name: "oak_planks", count: 3 }],
      collect: [], provenance: [], hunt: [["white_wool", { mob: "sheep", count: 3 }]],
    },
  ]) {
    await t.test(items.map(({ item }) => item).join(", "), async () => {
      const runtime = new FakeRuntime();
      runtime.recipes = recipes;
      runtime.dropSources = sources;
      runtime.mobDrops = mobs;
      runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }, ...stock] };
      const round = await planRound(runtime, items, runtime.snapshot.inventory, newKnowledge());
      if (typeof round === "string") throw new Error(round);
      assert.deepEqual([...round.recipeLeaves], provenance);
      assert.deepEqual([...round.collect], collect);
      assert.deepEqual([...round.forItems], []);
      assert.deepEqual([...round.hunt], hunt);
    });
  }
});

test("recipe-leaf provenance excludes blocks also needed directly or as exact furnace inputs", async (t) => {
  for (const furnaceInput of [false, true]) {
    await t.test(furnaceInput ? "exact furnace input" : "direct demand", async () => {
      const runtime = furnaceRuntime();
      runtime.recipes = { sandstone: { makes: 1, needs: [{ item: "sand", count: 4 }] } };
      runtime.snapshot = { ...runtime.snapshot, inventory: [
        { name: "crafting_table", count: 1 }, { name: "furnace", count: 1 }, { name: "wooden_pickaxe", count: 1 }, { name: "coal", count: 1 },
      ] };
      const round = await planRound(runtime, [{ item: "sandstone", count: 1 }, { item: furnaceInput ? "glass" : "sand", count: 1 }], runtime.snapshot.inventory, newKnowledge());
      if (typeof round === "string") throw new Error(round);
      assert.deepEqual([...round.recipeLeaves], [], furnaceInput ? "exact furnace input" : "direct demand");
      assert.deepEqual([...round.collect], [["sand", { block: "sand", drop: null, count: 5 }]]);
      assert.deepEqual([...round.forItems], []);
    });
  }
});

test("recipe-leaf provenance rebuilds from the final pass rather than cached sources and omits smelted leaves", async () => {
  const runtime = furnaceRuntime();
  runtime.recipes = {
    glass_pane: GLASS_RECIPES.glass_pane,
    wooden_pickaxe: HOUSE_RECIPES.wooden_pickaxe,
    stone_pickaxe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }] },
  };
  const registry = minecraftData("1.21.4");
  runtime.harvestTools = Object.fromEntries(["furnace", "stone", "deepslate"].map((block) => [block,
    Object.keys(registry.blocksByName[block]!.harvestTools!).map(Number).sort((a, b) => a - b).map((id) => registry.items[id]!.name),
  ]));
  runtime.toolClasses = { furnace: "pickaxe", stone: "pickaxe", deepslate: "pickaxe" };
  runtime.dropSources = { cobblestone: [{ block: "stone", chance: 1, planted: false }], cobbled_deepslate: [{ block: "deepslate", chance: 1, planted: false }] };
  runtime.snapshot = { ...runtime.snapshot, inventory: [
    { name: "crafting_table", count: 1 }, { name: "furnace", count: 1 }, { name: "oak_planks", count: 3 }, { name: "stick", count: 4 }, { name: "coal", count: 1 },
  ] };
  const needs = runtime.craftingNeeds.bind(runtime);
  let batches = 0;
  runtime.craftingNeeds = async (items, prefer) => {
    if (items.some(({ item }) => item === "stone_pickaxe") && items.some(({ item }) => item === "glass_pane") && ++batches > 1) {
      runtime.recipes = { ...runtime.recipes, stone_pickaxe: { makes: 1, needs: [{ item: "cobbled_deepslate", count: 3 }, { item: "stick", count: 2 }] } };
    }
    return needs(items, prefer);
  };
  const knowledge = newKnowledge();
  const round = await planRound(runtime, [{ item: "stone_pickaxe", count: 1 }, { item: "glass_pane", count: 16 }], runtime.snapshot.inventory, knowledge);
  if (typeof round === "string") throw new Error(round);
  assert.equal(knowledge.source.get("cobblestone"), "stone", "an older pass's source remains cached");
  assert.deepEqual([...round.recipeLeaves], [["deepslate", new Set(["cobbled_deepslate"])]]);
  assert.deepEqual([...round.collect], [["sand", { block: "sand", drop: null, count: 6 }], ["deepslate>cobbled_deepslate", { block: "deepslate", drop: "cobbled_deepslate", count: 3 }]]);
  assert.deepEqual([...round.forItems], [["deepslate", "stone_pickaxe"]]);
  assert.deepEqual(round.smelt.map(({ output, count }) => ({ output, count })), [{ output: "glass", count: 6 }]);
});

test("recipe leaves keep only a single immediate consumer, retaining counts and rejecting exact or unknown collisions", async () => {
  for (const { items, legacy = false, omitLeaf = false, expected, count } of [
    { items: [{ item: "stone_pickaxe", count: 2 }], expected: "stone_pickaxe", count: 6 },
    { items: [{ item: "stone_pickaxe", count: 1 }, { item: "furnace", count: 1 }], expected: undefined, count: 11 },
    { items: [{ item: "stone_pickaxe", count: 1 }, { item: "cobbled_deepslate", count: 1 }], expected: undefined, count: 4 },
    { items: [{ item: "stone_pickaxe", count: 1 }], legacy: true, expected: undefined, count: 3 },
    { items: [{ item: "stone_pickaxe", count: 1 }], omitLeaf: true, expected: undefined, count: 3 },
  ]) {
    const runtime = new FakeRuntime();
    runtime.recipes = { ...HOUSE_RECIPES,
      stone_pickaxe: { makes: 1, needs: [{ item: "cobbled_deepslate", count: 3 }, { item: "stick", count: 2 }] },
      furnace: { makes: 1, needs: [{ item: "cobbled_deepslate", count: 8 }] },
    };
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }] };
    const needs = runtime.craftingNeeds.bind(runtime);
    runtime.craftingNeeds = async (items, prefer) => {
      const plan = await needs(items, prefer);
      return { ...plan, recipes: legacy ? undefined : omitLeaf
        ? plan.recipes?.map((recipe) => ({ ...recipe, ingredients: recipe.ingredients.filter(({ item }) => item !== "cobbled_deepslate") })) : plan.recipes };
    };
    const round = await planRound(runtime, items, runtime.snapshot.inventory, newKnowledge());
    if (typeof round === "string") throw new Error(round);
    assert.deepEqual(round.collect.get("cobbled_deepslate"), { block: "cobbled_deepslate", drop: null, count });
    assert.equal(round.forItems?.get("cobbled_deepslate"), expected);
    assert.equal(round.forItems?.get("oak_log"), legacy ? undefined : "oak_planks", "nested leaves belong to their immediate recipe");
  }
});

test("table and harvest-tool recipes retain their own leaf context through fixed-point planning", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.dropSources = { cobblestone: [{ block: "stone", chance: 1, planted: false }] };
  const round = await planRound(runtime, [{ item: "cobblestone", count: 3 }], [], newKnowledge());
  if (typeof round === "string") throw new Error(round);
  assert.equal(round.tableFirst, true);
  assert.equal(round.toolFirst, "wooden_pickaxe");
  assert.ok((round.collect.get("oak_log")?.count ?? 0) > 0);
  assert.deepEqual([...round.forItems ?? []], [["oak_log", "oak_planks"]]);
});

test("smelt input and fuel never acquire crafting context, including fuel crafted from a shared leaf", async () => {
  for (const fuel of ["oak_log", "oak_planks"]) {
    const runtime = furnaceRuntime();
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "furnace", count: 1 }, { name: "crafting_table", count: 1 }, { name: "wooden_pickaxe", count: 1 }] };
    runtime.fuels = { [fuel]: 1.5 };
    const round = await planRound(runtime, [{ item: "glass", count: 1 }, { item: fuel, count: 1 }, { item: "oak_door", count: 3 }], runtime.snapshot.inventory, newKnowledge());
    if (typeof round === "string") throw new Error(round);
    assert.equal(round.smelt[0]?.fuel, fuel);
    assert.ok(round.collect.has("oak_log"));
    assert.equal(round.forItems?.size, 0);
  }
  const runtime = furnaceRuntime();
  runtime.recipes = { ...GLASS_RECIPES, sandstone: { makes: 1, needs: [{ item: "sand", count: 4 }] } };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "furnace", count: 1 }, { name: "crafting_table", count: 1 }, { name: "wooden_pickaxe", count: 1 }, { name: "coal", count: 1 }] };
  const round = await planRound(runtime, [{ item: "glass_pane", count: 16 }, { item: "sandstone", count: 1 }], runtime.snapshot.inventory, newKnowledge());
  if (typeof round === "string") throw new Error(round);
  assert.deepEqual(round.collect.get("sand"), { block: "sand", drop: null, count: 10 });
  assert.equal(round.forItems?.has("sand"), false, "a furnace input discovered on a later pass invalidates earlier craft provenance");
});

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

// Leather pieces: 4 rabbit hides make 1 leather (1.21.4); the planner's answer is stated per case, since the fake's
// leaves ignore carried items. Cow drops leather at chance 1 (src/world/data/mob-drops/1.21.4.json).
const COW = { mob: "cow", chance: 1, hostile: false, loaded: 3 };
const RABBIT = { mob: "rabbit", chance: 1, hostile: false, loaded: 0 };

/** Plans the crafts `pieces` with the planner's answer `answer` for them, the carried `stock` and the mobs `mobs` drop from. */
async function planPieces(pieces: readonly ItemCount[], answer: CraftingNeeds, stock: readonly { name: string; count: number }[], mobs: FakeRuntime["mobDrops"]): Promise<Round | string> {
  const runtime = new FakeRuntime();
  runtime.dropSources = { leather: [], rabbit_hide: [] };
  runtime.mobDrops = mobs;
  const inventory = [{ name: "crafting_table", count: 1 }, ...stock];
  runtime.snapshot = { ...runtime.snapshot, inventory };
  const tops = pieces.map(({ item }) => item);
  const plan = runtime.craftingNeeds.bind(runtime);
  runtime.craftingNeeds = async (items, prefer) => (items.some(({ item }) => tops.includes(item)) ? answer : plan(items, prefer));
  return planRound(runtime, pieces, inventory, newKnowledge());
}

test("a piece's leather is hunted from the cow in sight", async () => {
  const round = await planPieces([{ item: "leather_boots", count: 1 }], {
    status: "missing_materials", missing: [{ item: "rabbit_hide", count: 16 }],
    recipes: [{ result: "leather_boots", ingredients: [{ item: "leather", count: 4 }] }, { result: "leather", ingredients: [{ item: "rabbit_hide", count: 16 }] }],
  }, [], { leather: [COW], rabbit_hide: [RABBIT] });
  if (typeof round === "string") throw new Error(round);
  assert.deepEqual([...round.hunt], [["leather", { mob: "cow", count: 4 }]]);
  assert.deepEqual([...round.collect], []);
  assert.deepEqual(round.craft, [{ item: "leather_boots", count: 1 }]);
});

test("carried hides: no hunt", async () => {
  const round = await planPieces([{ item: "leather_boots", count: 1 }], {
    status: "ready", missing: [],
    recipes: [{ result: "leather_boots", ingredients: [{ item: "leather", count: 4 }] }, { result: "leather", ingredients: [{ item: "rabbit_hide", count: 16 }] }],
  }, [{ name: "rabbit_hide", count: 16 }], { leather: [COW], rabbit_hide: [RABBIT] });
  if (typeof round === "string") throw new Error(round);
  assert.deepEqual([...round.hunt], []);
  assert.deepEqual(round.craft, [{ item: "leather_boots", count: 1 }]);
});

// The hunt rows: the planner's answer, the carried stock, and the cows hunted for the leather (the leaves they stand for
// are not gathered: `collect` is empty). The planner gives one `leather` edge per application.
const HUNT_ROWS: { name: string; pieces: ItemCount[]; answer: CraftingNeeds; stock: { name: string; count: number }[]; count: number }[] = [
  {
    name: "part of the hides carried", pieces: [{ item: "leather_boots", count: 1 }], stock: [{ name: "rabbit_hide", count: 4 }], count: 3,
    answer: { status: "missing_materials", missing: [{ item: "rabbit_hide", count: 12 }], recipes: [{ result: "leather_boots", ingredients: [{ item: "leather", count: 4 }] }, { result: "leather", ingredients: [{ item: "rabbit_hide", count: 16 }] }] },
  },
  {
    name: "carried leather lowers the hunt", pieces: [{ item: "leather_boots", count: 1 }], stock: [{ name: "leather", count: 1 }], count: 3,
    answer: { status: "missing_materials", missing: [{ item: "rabbit_hide", count: 12 }], recipes: [{ result: "leather_boots", ingredients: [{ item: "leather", count: 4 }] }, { result: "leather", ingredients: [{ item: "rabbit_hide", count: 12 }] }] },
  },
  {
    // 13 hides missing for 16 per 4 leather: ceil(4 x 13 / 16) = 4 cows, not floor 3.
    name: "the hunt rounds its count up", pieces: [{ item: "leather_boots", count: 1 }], stock: [{ name: "rabbit_hide", count: 3 }], count: 4,
    answer: { status: "missing_materials", missing: [{ item: "rabbit_hide", count: 13 }], recipes: [{ result: "leather_boots", ingredients: [{ item: "leather", count: 4 }] }, { result: "leather", ingredients: [{ item: "rabbit_hide", count: 16 }] }] },
  },
  {
    // Two `leather` edges (16 and 20 hides), not one of 36: 9 leather in all, 36 hides missing: 9 cows, not 38.
    name: "two pieces sum their leather", pieces: [{ item: "leather_boots", count: 1 }, { item: "leather_helmet", count: 1 }], stock: [], count: 9,
    answer: {
      status: "missing_materials", missing: [{ item: "rabbit_hide", count: 36 }],
      recipes: [
        { result: "leather_boots", ingredients: [{ item: "leather", count: 4 }] },
        { result: "leather_helmet", ingredients: [{ item: "leather", count: 5 }] },
        { result: "leather", ingredients: [{ item: "rabbit_hide", count: 16 }] },
        { result: "leather", ingredients: [{ item: "rabbit_hide", count: 20 }] },
      ],
    },
  },
];

test("a piece's leather is hunted from the cow in sight, by its planner's edges", async () => {
  for (const { name, pieces, answer, stock, count } of HUNT_ROWS) {
    const round = await planPieces(pieces, answer, stock, { leather: [COW], rabbit_hide: [RABBIT] });
    if (typeof round === "string") throw new Error(`${name}: ${round}`);
    assert.deepEqual([...round.hunt], [["leather", { mob: "cow", count }]], name);
    assert.deepEqual([...round.collect], [], name);
  }
});

// Rows where the hunt must not replace the craft: each keeps today's refusal, which names the hides.
const KEEP_ROWS: { name: string; answer: CraftingNeeds; mobs: FakeRuntime["mobDrops"] }[] = [
  {
    name: "no passive source", mobs: { leather: [{ ...COW, loaded: 0 }], rabbit_hide: [RABBIT] },
    answer: { status: "missing_materials", missing: [{ item: "rabbit_hide", count: 16 }], recipes: [{ result: "leather_boots", ingredients: [{ item: "leather", count: 4 }] }, { result: "leather", ingredients: [{ item: "rabbit_hide", count: 16 }] }] },
  },
  {
    name: "an older runtime without recipes", mobs: { leather: [COW], rabbit_hide: [RABBIT] },
    answer: { status: "missing_materials", missing: [{ item: "rabbit_hide", count: 16 }] },
  },
  {
    name: "a hostile source", mobs: { leather: [{ mob: "hoglin", chance: 1, hostile: true, loaded: 3 }], rabbit_hide: [RABBIT] },
    answer: { status: "missing_materials", missing: [{ item: "rabbit_hide", count: 16 }], recipes: [{ result: "leather_boots", ingredients: [{ item: "leather", count: 4 }] }, { result: "leather", ingredients: [{ item: "rabbit_hide", count: 16 }] }] },
  },
];

test("no passive source, an older runtime or a hostile source keeps today's path", async () => {
  for (const { name, answer, mobs } of KEEP_ROWS) {
    const round = await planPieces([{ item: "leather_boots", count: 1 }], answer, [], mobs);
    assert.equal(typeof round, "string", name);
    assert.match(String(round), /rabbit_hide/u, name);
  }
});

test("a bed with carried string hunts no sheep", async () => {
  const round = await planPieces([{ item: "white_bed", count: 1 }], {
    status: "ready", missing: [],
    recipes: [
      { result: "white_bed", ingredients: [{ item: "white_wool", count: 3 }, { item: "oak_planks", count: 3 }] },
      { result: "white_wool", ingredients: [{ item: "string", count: 12 }] },
    ],
  }, [{ name: "string", count: 12 }, { name: "oak_planks", count: 3 }], { white_wool: [{ mob: "sheep", chance: 1, hostile: false, loaded: 3 }] });
  if (typeof round === "string") throw new Error(round);
  assert.deepEqual([...round.hunt], []);
  assert.deepEqual(round.craft, [{ item: "white_bed", count: 1 }]);
});
