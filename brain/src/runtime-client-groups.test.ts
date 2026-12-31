// The view tools refuse a name list past their limit (16): the client sends a longer list in groups, so the callers keep
// their one call (plan 2026-12-27-fix-meat-hunts Task 1). The stub answers as the tools do and refuses as their contracts do.
import assert from "node:assert/strict";
import test from "node:test";
import { viewBlockDropsInputSchema, MAX_DROP_NAMES } from "#src/actions/view-block-drops/contract.ts";
import { viewSmeltingRecipesInputSchema, MAX_SMELTING_ITEMS } from "#src/actions/view-smelting-recipes/contract.ts";
import { smeltingData } from "#src/world/smelting.ts";
import { foodSources } from "./gathering/food-source.ts";
import { assessHuntFailure } from "./gathering/hunt-drops.ts";
import { HostileInterruptions } from "./gathering/hostile-interruptions.ts";
import type { MobWhereabouts } from "./gathering/mob-source.ts";
import { McpBotRuntime, type BotSnapshot, type ToolClient } from "./runtime-client.ts";
import { runStep } from "./skills.ts";
import { FakeRuntime } from "./testing.ts";
import { shippedFoods } from "./testing-foods.ts";
import { contextFor } from "./skills/skill-fixtures.test.ts";

const RECIPES = smeltingData("1.21.4")?.recipes ?? [];
const FOOD_NAMES = shippedFoods().map(({ name }) => name);
const names = (count: number): string[] => FOOD_NAMES.slice(0, count);

/** What the tools answer for a `view_block_drops` list: an entry per name, nothing dropped, no mob found. */
const dropsAnswer = (key: string, list: readonly string[]) => ({
  items: key === "items" ? list.map((item) => ({ item, sources: [], mobs: [] })) : [],
  blocks: key === "blocks" ? list.map((block) => ({ block, drops: [] })) : [],
  mobs: key === "mobs" ? list.map((mob) => ({ mob, hostile: false, spawnsInDimension: true, loaded: 0, spawnData: false, biomes: [], elsewhere: [] })) : [],
  names: key === "names" ? list.map((name) => ({ name, block: false, item: false, mob: false, creature: false, biome: false, biomeDimension: null, biomeCategory: null, closest: [] })) : [],
});

/** The smelting answer the tool gives for these items: every item it knows, with its recipes (none for most). */
const smeltingOf = (items: readonly string[]) => ({
  items: items.map((item) => ({ item, recipes: RECIPES.filter((recipe) => recipe.output === item).map(({ output, count, inputs }) => ({ output, count, inputs, cookingTicks: 200 })) })),
  fuels: [{ item: "coal", itemsSmelted: 8 }],
});

/**
 * A tool client that answers as the view tools do and refuses as their contracts do: a list past its limit, or a name the
 * contract refuses, rejects the call. `answer` gives the result of a smelting group, or null for the tool's own answer
 * ("succeeded", `smeltingOf` the group; every name asked is a game item here).
 */
function toolsOver(answer: (items: readonly string[]) => Record<string, unknown> | null = () => null): { client: ToolClient; calls: { tool: string; size: number }[] } {
  const calls: { tool: string; size: number }[] = [];
  const client: ToolClient = { close: async () => {}, callTool: async ({ name, arguments: args }) => {
    const input = args ?? {};
    if (name === "view_smelting_recipes") {
      const items = input.items as string[];
      if (items.length > 0) viewSmeltingRecipesInputSchema.shape.items.parse(items);
      calls.push({ tool: name, size: items.length });
      const result = answer(items) ?? { status: "succeeded", smelting: smeltingOf(items) };
      return { structuredContent: { response: { format: "json", data: { result } } } };
    }
    if (name === "view_block_drops") {
      const key = (["items", "blocks", "mobs", "names"] as const).find((field) => input[field] !== undefined);
      if (key === undefined) throw new Error("no list");
      const list = viewBlockDropsInputSchema.shape[key].parse(input[key]) ?? [];
      calls.push({ tool: name, size: list.length });
      return { structuredContent: { response: { format: "json", data: { result: { drops: dropsAnswer(key, list) } } } } };
    }
    throw new Error(`unknown tool ${name}`);
  } };
  return { client, calls };
}

const runtimeOver = (client: ToolClient): McpBotRuntime => McpBotRuntime.over(client, "Ayla");

test("smeltingRecipes of 33 names is asked in groups of 16, 16 and 1, and the answer joins all three", async () => {
  assert.equal(FOOD_NAMES.length, 33, "the shipped foods the spec names");
  const { client, calls } = toolsOver();
  const read = await runtimeOver(client).smeltingRecipes(FOOD_NAMES);
  assert.deepEqual(calls.map(({ size }) => size), [16, 16, 1]);
  assert.equal(read.status, "known");
  assert.deepEqual(read.recipes.cooked_chicken, [{ output: "cooked_chicken", count: 1, inputs: ["chicken"] }], "the group that asks for cooked_chicken gives it its recipe");
  assert.deepEqual(read.recipes.dried_kelp, [{ output: "dried_kelp", count: 1, inputs: ["kelp"] }], "a recipe of the second group joins the first group's");
  assert.deepEqual(read.fuels, { coal: 8 });
});

test("a list of 16 names is one call, 17 names two, and an empty list one call as before", async () => {
  for (const [count, expected] of [[16, [16]], [17, [16, 1]], [0, [0]]] as const) {
    const { client, calls } = toolsOver();
    await runtimeOver(client).smeltingRecipes(names(count));
    assert.deepEqual(calls.map(({ size }) => size), [...expected], `${count} names`);
  }
  assert.equal(MAX_SMELTING_ITEMS, 16, "the group size is the tool's own limit");
  assert.equal(MAX_DROP_NAMES, 16, "the drop tools' limit is the same");
});

test("a group that answers a runtime failure, no smelting, makes the whole read unknown", async () => {
  const first = names(33)[0]!;
  const { client } = toolsOver((items) => (items.includes(first) ? { kind: "runtime_failure", status: "failed", error: "the server did not answer" } : null));
  const read = await runtimeOver(client).smeltingRecipes(names(33));
  assert.equal(read.status, "unknown");
});

test("a later group that fails with every item listed makes the whole read unknown", async () => {
  const later = names(33)[16]!;
  const { client } = toolsOver((items) => (items.includes(later) ? { status: "failed", error: "the furnace data is not loaded", smelting: smeltingOf(items) } : null));
  const read = await runtimeOver(client).smeltingRecipes(names(33));
  assert.equal(read.status, "unknown");
});

test("a group that fails with one unknown item left out is known, and that item has no recipe in the answer", async () => {
  const later = names(33)[16]!;
  const { client } = toolsOver((items) => (items.includes(later) ? { status: "failed", error: "unknown item", smelting: smeltingOf(items.slice(1)) } : null));
  const read = await runtimeOver(client).smeltingRecipes(names(33));
  assert.equal(read.status, "known");
  assert.equal(later in read.recipes, false);
});

test("mobWhereabouts, mobSources, blockSources, blockDrops and nameFacts of 17 names are two calls each, all 17 answered", async () => {
  // Each reader gets names of its own kind: entities for the mob reads, blocks for blockDrops, items for the rest.
  const ENTITIES = ["cow", "pig", "sheep", "chicken", "horse", "donkey", "mule", "llama", "rabbit", "cat", "wolf", "fox", "goat", "zombie", "skeleton", "creeper", "spider"];
  const BLOCKS = ["stone", "dirt", "oak_log", "cobblestone", "sand", "gravel", "coal_ore", "iron_ore", "grass_block", "oak_leaves", "glass", "clay", "netherrack", "deepslate", "obsidian", "sandstone", "bricks"];
  const ITEMS = names(17);
  const reads: Record<string, [(runtime: McpBotRuntime) => Promise<Record<string, unknown>>, readonly string[]]> = {
    mobWhereabouts: [(runtime) => runtime.mobWhereabouts(ENTITIES), ENTITIES],
    mobSources: [(runtime) => runtime.mobSources(ITEMS), ITEMS],
    blockSources: [(runtime) => runtime.blockSources(ITEMS), ITEMS],
    blockDrops: [(runtime) => runtime.blockDrops(BLOCKS), BLOCKS],
    nameFacts: [(runtime) => runtime.nameFacts(ITEMS), ITEMS],
  };
  for (const [label, [read, list]] of Object.entries(reads)) {
    assert.equal(list.length, 17, `${label} asks 17 names`);
    const { client, calls } = toolsOver();
    const answer = await read(runtimeOver(client));
    assert.deepEqual(calls.map(({ size }) => size), [16, 1], label);
    assert.deepEqual(Object.keys(answer).sort(), [...list].sort(), `${label} answers every name`);
  }
});

/** A bot at 0 64 0 with the shipped foods, a furnace-free smelting table answered by the tools, and these animals in sight. */
function chickenWorld(options: { mobs?: BotSnapshot["mobs"]; whereabouts?: readonly MobWhereabouts[] } = {}): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.food = shippedFoods();
  runtime.smelting = { cooked_chicken: ["chicken"], cooked_beef: ["beef"] };
  runtime.whereabouts = Object.fromEntries((options.whereabouts ?? []).map((entry) => [entry.mob, entry]));
  runtime.snapshot = { ...runtime.snapshot, mobs: options.mobs ?? [] };
  return runtime;
}

/** The runtime's smelting read goes through the tool client over the stub, as the real client does. */
function overStub(runtime: FakeRuntime): FakeRuntime {
  const real = runtimeOver(toolsOver().client);
  runtime.smeltingRecipes = (items) => real.smeltingRecipes(items);
  return runtime;
}

const CHICKEN = { mob: "chicken", hostile: false, loaded: 2, drops: [{ item: "chicken", chance: 1, food: 2 }, { item: "feather", chance: 1, food: null }] } satisfies MobWhereabouts;
const chickenInSight = (distance: number, count: number) => [{ name: "chicken", kind: "animal" as const, hostile: false, count, distance, position: { x: distance, y: 64, z: 0 } }];

test("a chicken in sight is a source of cooked_chicken, at its distance", async () => {
  const runtime = overStub(chickenWorld({ mobs: chickenInSight(21, 2), whereabouts: [CHICKEN] }));
  const sources = await foodSources(runtime, null, runtime.snapshot, new AbortController().signal);
  assert.deepEqual(sources.map(({ kind, item, mob, distance }) => `${kind} ${item} ${mob ?? "-"} ${Math.round(distance)}`), ["animal cooked_chicken chicken 21"]);
});

test("a refused hunt for beef names the chickens near, cooked", async () => {
  const runtime = overStub(chickenWorld({ mobs: chickenInSight(21, 2), whereabouts: [CHICKEN] }));
  runtime.mobDrops = { beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 0, biomes: ["plains"], explored: null }] };
  const result = await assessHuntFailure({ runtime, signal: new AbortController().signal }, "beef", "cow", { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained." });
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail ?? "" : "", /other food near: 2 chicken 21 blocks away \(cooked_chicken\)/u);
});

test("get_items food 2 with a chicken in sight and a furnace with coal is done, and cooked_chicken is carried", async () => {
  const runtime = overStub(chickenWorld({ mobs: chickenInSight(21, 2), whereabouts: [CHICKEN] }));
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.mobDrops = { chicken: [{ mob: "chicken", chance: 1, hostile: false, loaded: 2 }] };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "coal", count: 8 }, { name: "furnace", count: 1 }] };
  const context = { ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) };
  const result = await runStep({ skill: "get_items", items: [{ item: "food", count: 2 }] }, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.snapshot.inventory.filter((stack) => stack.name === "cooked_chicken").reduce((sum, stack) => sum + stack.count, 0), 2);
});
