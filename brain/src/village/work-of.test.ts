// What a bot still has to get from the world for an item: the leaves of its recipe tree, each with its activity (collaboration S2b, spec D2).
import assert from "node:assert/strict";
import test from "node:test";
import { GameFacts } from "../agent/game-facts.ts";
import { FOOD } from "../gathering/food-source.ts";
import type { DropSource, MobSource } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { workOf } from "./work-of.ts";

const wild = (block: string, chance = 1): DropSource => ({ block, chance, planted: false });
const planted = (block: string, seed: string): DropSource => ({ block, chance: 1, planted: true, seed });

/** The fake runtime with the game data a case names; everything else is the fake's default. */
function game(setup: (runtime: FakeRuntime) => void = () => {}): FakeRuntime {
  const runtime = new FakeRuntime();
  setup(runtime);
  return runtime;
}

const leaves = (runtime: FakeRuntime, item: string, count: number) => workOf(runtime, new GameFacts(runtime, () => undefined), item, count);

test("a raw block the bot gathers is a leaf with its activity (oak_log 16: 16 woodcutting); an unknown item and FOOD give []", async () => {
  assert.deepEqual(await leaves(game(), "oak_log", 16), [{ item: "oak_log", count: 16, activity: "woodcutting" }]);
  assert.deepEqual(await leaves(game((fake) => { fake.notItems = new Set(["moon_dust"]); }), "moon_dust", 1), []);
  assert.deepEqual(await leaves(game(), FOOD, 1), []);
});

test("planks come from logs: oak_planks 8 with none carried is 2 oak_log, woodcutting (fake recipe: 4 planks per log)", async () => {
  const runtime = game((fake) => {
    fake.recipes = { oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } };
  });
  assert.deepEqual(await leaves(runtime, "oak_planks", 8), [{ item: "oak_log", count: 2, activity: "woodcutting" }]);
});

test("the wood of a craft is searched near the bot first (a birch log near beats an oak log far off); with no wood in the world the plan gets no preferred wood", async () => {
  const near = game((fake) => {
    fake.recipes = { oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } };
    fake.world.set("6,64,0", "birch_log");
    fake.world.set("-30,64,0", "oak_log");
  });
  await leaves(near, "oak_planks", 8);
  // The craft's planner call prefers the near birch (the fake's planner records every call's preference).
  assert.ok(near.preferences.some((prefer) => prefer[0] === "birch_log"), JSON.stringify(near.preferences));

  const bare = game((fake) => {
    fake.recipes = { oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } };
  });
  await leaves(bare, "oak_planks", 8);
  assert.ok(bare.preferences.length > 0 && bare.preferences.every((prefer) => prefer.length === 0), JSON.stringify(bare.preferences));
});

test("planks ready from carried logs need nothing: oak_log 2 and oak_planks 8 carried is []", async () => {
  const runtime = game((fake) => {
    fake.recipes = { oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } };
    fake.snapshot = { ...fake.snapshot, inventory: [{ name: "oak_log", count: 2 }, { name: "oak_planks", count: 8 }] };
  });
  assert.deepEqual(await leaves(runtime, "oak_planks", 8), []);
});

test("iron_ingot cooks from raw_iron, which is mined: with the game's three recipes (ores first) it is 1 raw_iron, mining", async () => {
  const runtime = game((fake) => {
    fake.dropSources = { raw_iron: [wild("iron_ore")] };
    fake.blockTags = { ...fake.blockTags, iron_ore: ["mineable/pickaxe"] };
  });
  // The game's furnace recipes for iron_ingot (src/world/data/smelting/1.21.4.json): one recipe per input, the ores first.
  const gameRecipes = [["deepslate_iron_ore"], ["iron_ore"], ["raw_iron"]];
  runtime.smeltingRecipes = async (items) => ({
    status: "known",
    recipes: Object.fromEntries(items.filter((item) => item === "iron_ingot").map((item) => [item, gameRecipes.map((inputs) => ({ output: item, count: 1, inputs }))])),
    fuels: {},
  });
  assert.deepEqual(await leaves(runtime, "iron_ingot", 1), [{ item: "raw_iron", count: 1, activity: "mining" }]);
});

test("carried smelt inputs are taken off: with enough raw_iron carried iron_ingot needs nothing, with a part the rest; any recipe's input counts", async () => {
  for (const [carried, rest] of [
    [[{ name: "raw_iron", count: 4 }], []],
    [[{ name: "raw_iron", count: 1 }], [{ item: "raw_iron", count: 3, activity: "mining" }]],
    [[{ name: "iron_ore", count: 3 }, { name: "raw_iron", count: 1 }], []],
  ] as const) {
    const runtime = game((fake) => {
      fake.dropSources = { raw_iron: [wild("iron_ore")] };
      fake.blockTags = { ...fake.blockTags, iron_ore: ["mineable/pickaxe"] };
      fake.smelting = { iron_ingot: ["iron_ore", "raw_iron"] };
      fake.snapshot = { ...fake.snapshot, inventory: [...carried] };
    });
    assert.deepEqual(await leaves(runtime, "iron_ingot", 4), rest, JSON.stringify(carried));
  }
});

test("bread is baked from wheat, which is farmed: one bread is 3 wheat, farming (fake recipe: 3 wheat makes 1 bread)", async () => {
  const runtime = game((fake) => {
    fake.recipes = { bread: { makes: 1, needs: [{ item: "wheat", count: 3 }] } };
    fake.dropSources = { wheat: [planted("wheat", "wheat_seeds")], wheat_seeds: [wild("short_grass", 0.125)] };
  });
  assert.deepEqual(await leaves(runtime, "bread", 1), [{ item: "wheat", count: 3, activity: "farming" }]);
});

test("leather comes from a cow, which is hunted: leather, hunting", async () => {
  const cow: MobSource = { mob: "cow", chance: 1, hostile: false, loaded: 2 };
  const runtime = game((fake) => {
    fake.dropSources = { leather: [] };
    fake.mobDrops = { leather: [cow] };
  });
  assert.deepEqual(await leaves(runtime, "leather", 2), [{ item: "leather", count: 2, activity: "hunting" }]);
});

test("a recipe cycle ends: x needs y and oak_log, y needs x: one oak_log leaf, not one per pass", async () => {
  const runtime = game((fake) => {
    fake.recipes = {
      x: { makes: 1, needs: [{ item: "y", count: 1 }, { item: "oak_log", count: 1 }] },
      y: { makes: 1, needs: [{ item: "x", count: 1 }] },
    };
    const planned = fake.craftingNeeds.bind(fake);
    fake.craftingNeeds = async (items, prefer) => {
      const missing = { x: [{ item: "y", count: 1 }, { item: "oak_log", count: 1 }], y: [{ item: "x", count: 1 }] }[items[0]!.item];
      return missing === undefined ? planned(items, prefer) : { status: "missing_materials", missing, error: "" };
    };
  });
  assert.deepEqual(await leaves(runtime, "x", 1), [{ item: "oak_log", count: 1, activity: "woodcutting" }]);
});

/** A planner answer one level deep: each link of `chain` is missing exactly its next item (the fake's own planner resolves the whole tree). */
function oneLevelAt(chain: readonly string[]): FakeRuntime {
  const next = new Map(chain.slice(0, -1).map((item, i) => [item, chain[i + 1]!]));
  return game((fake) => {
    const planned = fake.craftingNeeds.bind(fake);
    fake.craftingNeeds = async (items, prefer) => {
      const below = next.get(items[0]!.item);
      return below === undefined ? planned(items, prefer) : { status: "missing_materials", missing: [{ item: below, count: 1 }], error: "" };
    };
  });
}

test("the depth limit is FOOD_WAY_DEPTH for crafts and smelts alike: three levels reach the wood, a fourth does not", async () => {
  assert.deepEqual(await leaves(oneLevelAt(["a", "b", "c", "oak_log"]), "a", 1), [{ item: "oak_log", count: 1, activity: "woodcutting" }]);
  assert.deepEqual(await leaves(oneLevelAt(["a", "b", "c", "d", "oak_log"]), "a", 1), []);
  // The last craft's item is smelted from the wood: c (third level) reaches it, d (fourth) does not.
  const smeltedAt = (chain: readonly string[]) => {
    const runtime = oneLevelAt(chain);
    runtime.smelting = { [chain[chain.length - 1]!]: ["oak_log"] };
    return runtime;
  };
  assert.deepEqual(await leaves(smeltedAt(["a", "b", "c"]), "a", 1), [{ item: "oak_log", count: 1, activity: "woodcutting" }]);
  assert.deepEqual(await leaves(smeltedAt(["a", "b", "c", "d"]), "a", 1), []);
});
