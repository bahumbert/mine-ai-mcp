// What the brain adds to a runtime's unknown-item answer: a farm animal named as an item gets its pen's bring.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "#src/test-support/fake-bot/index.ts";
import { craftingBot, craftingRecipe, craftingRegistry } from "#src/test-support/crafting.ts";
import { planCraftingFromInventory } from "#src/utils/craft-plan.ts";
import { sourcesOf } from "#src/world/block-drops.ts";
import { mobNotItemAnswer } from "#src/world/mob-drops.ts";
import { livingWaysOf } from "#src/world/protected-animals.ts";
import { breedChoice } from "../animal-uses.ts";
import type { BotSnapshot, CraftingNeeds, DropSource, ItemCount, MobSource } from "../runtime-client.ts";
import { planted, WHEAT_DROPS, wild } from "../test-support/drop-fixtures.ts";
import { type FakeRecipe, FakeRuntime } from "../testing.ts";
import { firstOfOwnSeed, FOOD_WAY_DEPTH, type FoodWay, foodWay, newKnowledge, unknownItem } from "./how-to-get.ts";
import { planRound } from "./plan-round.ts";

const { bot } = createFakeBot({ version: "1.21.4" });

/** The runtime's own text for a mob name, built as `unknownItemAnswer` builds it: no copied string. */
function mobText(name: string): string {
  const text = mobNotItemAnswer(name, bot.registry.entitiesByName, bot.version, livingWaysOf(bot));
  if (text === null) throw new Error(`${name} is not a mob`);
  return text;
}

const COW = mobText("cow");
// The measured text of a hostile mob (`src/world/mob-drops.test.ts:88`).
const ZOMBIE = "zombie is a mob, not an item: it drops rotten_flesh, carrot, iron_ingot, potato (get_items rotten_flesh hunts it)";
const DONKEY = mobText("donkey");
const PEN_BRING = `; with your pen, pen do:"bring" leads them in`;

/** The runtime's answer to `view_crafting_requirements` for an item it does not know: its text, in the contract's wrapper. */
function runtimeAnswering(answer: string): FakeRuntime {
  const runtime = new FakeRuntime();
  const needs: CraftingNeeds = { status: "unknown", missing: [], error: `[UNKNOWN_CRAFT_ITEMS] Minecraft has no registry items named: ${answer}.` };
  runtime.craftingNeeds = async () => needs;
  return runtime;
}

test("only a farm animal with its living food way gets the pen's bring, before the answer's period", async () => {
  for (const { mob, answer, suffix } of [
    { mob: "cow", answer: COW, suffix: PEN_BRING },
    { mob: "zombie", answer: ZOMBIE, suffix: "" },
    { mob: "donkey", answer: DONKEY, suffix: "" },
  ]) {
    assert.equal(await unknownItem(runtimeAnswering(answer), mob), `[UNKNOWN_CRAFT_ITEMS] Minecraft has no registry items named: ${answer}${suffix}.`, mob);
  }
});

/** The game data `foodWay` reads, as the runtime gives it: planner recipes, block drops, mob drops, furnace inputs. */
interface Game {
  readonly recipes?: Readonly<Record<string, FakeRecipe>>;
  readonly unplannable?: readonly string[];
  /** Planner answers the fake cannot give (a `missing_materials` with no recipe edges: the runtime sends none when incomplete). */
  readonly needs?: Readonly<Record<string, CraftingNeeds>>;
  readonly drops?: Readonly<Record<string, readonly DropSource[]>>;
  readonly mobs?: Readonly<Record<string, readonly MobSource[]>>;
  readonly smelting?: Readonly<Record<string, readonly string[]>>;
}

/** The fake's planner (`recipes`, `unplannable`; an item with no recipe is uncraftable), with `needs` answers over it. */
function gameRuntime({ recipes = {}, unplannable = [], needs = {}, drops = {}, mobs = {}, smelting = {} }: Game): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.recipes = recipes;
  runtime.unplannable = unplannable;
  const planned = runtime.craftingNeeds.bind(runtime);
  runtime.craftingNeeds = async (items, prefer) => needs[items[0]!.item] ?? planned(items, prefer);
  runtime.dropSources = drops;
  runtime.mobDrops = mobs;
  runtime.smelting = smelting;
  return runtime;
}

/** A planner answer for a craft whose recipe takes these items once each. */
const readyFrom = (result: string, ingredients: readonly string[]): CraftingNeeds =>
  ({ status: "ready", missing: [], recipes: [{ result, ingredients: ingredients.map((item) => ({ item, count: 1 })) }] });

test("a crop with a seed of its own is farmed, and its seed is fetched when a wild block drops it", async () => {
  // Hay bale makes wheat back (game data, unverified here): the planner fails wheat as it fails coal, naming hay_block.
  const runtime = gameRuntime({
    recipes: { wheat: { makes: 1, needs: [{ item: "hay_block", count: 1 }] } },
    unplannable: ["wheat"],
    drops: WHEAT_DROPS,
  });
  assert.deepEqual(await foodWay(runtime, "wheat"), { way: "farm", crop: "wheat", seed: "wheat_seeds", seedFetch: true });
});

test("a block that drops itself and needs ingredients is farmed through them, whether its recipe fails or is ready", async () => {
  // Hay bale = 9 wheat. The planner fails it and names wheat (craft-plan.test.ts:123-128), or plans it with one edge of
  // 9 wheat (craft-plan.test.ts:109-115, HAY_RECIPES) when the wheat is carried.
  const hay: FakeRecipe = { makes: 1, needs: [{ item: "wheat", count: 9 }] };
  const planner = gameRuntime({
    recipes: { hay_block: hay },
    unplannable: ["hay_block"],
    drops: { ...WHEAT_DROPS, hay_block: [wild("hay_block")] },
  });
  const expected = { way: "farm", crop: "wheat", seed: "wheat_seeds", seedFetch: true, via: "hay_block" };
  assert.deepEqual(await foodWay(planner, "hay_block"), expected);
  const ready = gameRuntime({
    recipes: { hay_block: hay },
    drops: { ...WHEAT_DROPS, hay_block: [wild("hay_block")] },
  });
  ready.addItem("wheat", 9);
  assert.deepEqual(await foodWay(ready, "hay_block"), expected);
});

test("a food with a plain way gets it: fetched from its own block, a craft of fetched leaves, a sure mob drop, or rare", async () => {
  const cases: readonly { readonly label: string; readonly item: string; readonly game: Game; readonly expected: FoodWay }[] = [
    { label: "a log that drops itself with no ingredients", item: "oak_log", game: { drops: { oak_log: [wild("oak_log")] } }, expected: { way: "fetch" } },
    // Sugar is one sugar_cane (game data, unverified here).
    {
      label: "a craft whose every leaf is fetched",
      item: "sugar",
      game: { recipes: { sugar: { makes: 1, needs: [{ item: "sugar_cane", count: 1 }] } }, drops: { sugar_cane: [wild("sugar_cane")] } },
      expected: { way: "fetch" },
    },
    {
      label: "a food a passive mob gives for sure",
      item: "beef",
      game: { drops: { beef: [] }, mobs: { beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }] } },
      expected: { way: "fetch" },
    },
    // Blocks listed likeliest first, as the runtime lists them: the likeliest wild block decides.
    { label: "a drop chance under the rare bound", item: "apple", game: { drops: { apple: [wild("oak_leaves", 0.005)] } }, expected: { way: "rare" } },
    { label: "a drop chance just under the rare bound", item: "apple", game: { drops: { apple: [wild("oak_leaves", 0.09)] } }, expected: { way: "rare" } },
    { label: "a drop chance at the rare bound", item: "apple", game: { drops: { apple: [wild("oak_leaves", 0.1)] } }, expected: { way: "fetch" } },
    {
      label: "the likeliest block is fetched, a rare one behind it does not make it rare",
      item: "apple",
      game: { drops: { apple: [wild("birch_leaves", 0.5), wild("oak_leaves", 0.005)] } },
      expected: { way: "fetch" },
    },
    {
      label: "the likeliest block is rare, so the food is rare",
      item: "apple",
      game: { drops: { apple: [wild("oak_leaves", 0.09), wild("birch_leaves", 0.005)] } },
      expected: { way: "rare" },
    },
  ];
  for (const { label, item, game, expected } of cases) assert.deepEqual(await foodWay(gameRuntime(game), item), expected, label);
});

test("a craft with a crop-only leaf is farmed through that leaf, not fetched", async () => {
  // Gold nuggets drop from nether gold ore (game data, unverified here: gold_ore drops raw gold).
  const runtime = gameRuntime({
    recipes: { golden_carrot: { makes: 1, needs: [{ item: "carrot", count: 1 }, { item: "gold_nugget", count: 1 }] } },
    drops: { carrot: [planted("carrot", "carrot")], gold_nugget: [wild("nether_gold_ore")] },
  });
  assert.deepEqual(await foodWay(runtime, "golden_carrot"), { way: "farm", crop: "carrot", seed: "carrot", seedFetch: false, via: "golden_carrot" });
});

/**
 * A chain of `crafts` crafts, each taking the next item, ending in a wild item the last one is fetched as. Each item's answer
 * names one level only: the real planner answers the whole tree at once (`craft-plan.ts:252-290`), so this pins the depth
 * bound, which a whole-tree answer does not reach.
 */
function craftChain(crafts: number): FakeRuntime {
  const needs: Record<string, CraftingNeeds> = {};
  for (let level = 1; level <= crafts; level++) needs[`chain_${level}`] = readyFrom(`chain_${level}`, [`chain_${level + 1}`]);
  return gameRuntime({ needs, drops: { [`chain_${crafts + 1}`]: [wild(`chain_${crafts + 1}`)] } });
}

test("a craft chain is followed FOOD_WAY_DEPTH crafts deep, and one level deeper is none", async () => {
  assert.deepEqual(await foodWay(craftChain(FOOD_WAY_DEPTH), "chain_1"), { way: "fetch" });
  assert.deepEqual(await foodWay(craftChain(FOOD_WAY_DEPTH + 1), "chain_1"), { way: "none" });
});

test("a smelted food is fetched when an input is, else farmed through its farm input", async () => {
  // Baked potato from one potato, which is its own seed (game data, unverified here).
  const runtime = gameRuntime({
    smelting: { cooked_beef: ["beef"], baked_potato: ["potato"] },
    drops: { beef: [], potato: [planted("potato", "potato")] },
    mobs: { beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }] },
  });
  assert.deepEqual(await foodWay(runtime, "cooked_beef"), { way: "fetch" });
  assert.deepEqual(await foodWay(runtime, "baked_potato"), { way: "farm", crop: "potato", seed: "potato", seedFetch: false, via: "baked_potato" });
});

test("a recipe that needs its own item on the path is none, and so is an item the game does not know", async () => {
  // Two items each plan the other: the planner fails both and names the other (unplannable, as coal is).
  const looping = gameRuntime({
    recipes: { a: { makes: 1, needs: [{ item: "b", count: 1 }] }, b: { makes: 1, needs: [{ item: "a", count: 1 }] } },
    unplannable: ["a", "b"],
    drops: { a: [wild("a")], b: [wild("b")] },
  });
  assert.deepEqual(await foodWay(looping, "a"), { way: "none" });
  const unknown = gameRuntime({ needs: { mystery: { status: "unknown", missing: [] } } });
  assert.deepEqual(await foodWay(unknown, "mystery"), { way: "none" });
});

test("a runtime read that throws makes foodWay reject", async () => {
  const runtime = gameRuntime({});
  runtime.blockSources = async () => {
    throw new Error("blockSources read failed");
  };
  await assert.rejects(foodWay(runtime, "wheat"), /blockSources read failed/);
});

test("a mob read that throws makes foodWay reject, not a food named by a swallowed read", async () => {
  const runtime = gameRuntime({ drops: WHEAT_DROPS });
  runtime.mobSources = async () => {
    throw new Error("mobSources read failed");
  };
  await assert.rejects(foodWay(runtime, "wheat"), /mobSources read failed/);
});

test("a craft's ingredients are its leaves: an item its recipe edge makes is not read again as a leaf", async () => {
  // The fake answers the whole tree at once: a's edges are a <- b and b <- c, so c is the one leaf.
  const runtime = gameRuntime({
    recipes: { a: { makes: 1, needs: [{ item: "b", count: 1 }] }, b: { makes: 1, needs: [{ item: "c", count: 1 }] } },
    drops: { c: [wild("c")] },
  });
  const asked: string[] = [];
  const planned = runtime.craftingNeeds;
  runtime.craftingNeeds = async (items, prefer) => {
    asked.push(items[0]!.item);
    return planned(items, prefer);
  };
  assert.deepEqual(await foodWay(runtime, "a"), { way: "fetch" });
  assert.equal(asked.includes("b"), false, "b is an edge of a's plan, not a leaf");
});

test("a craft over one fetched and one farmed input is farmed, and a smelt over the same inputs is fetched", async () => {
  // A craft needs all its inputs fetched; a smelt needs any one of its inputs fetched.
  const runtime = gameRuntime({
    recipes: { mix_craft: { makes: 1, needs: [{ item: "beef", count: 1 }, { item: "carrot", count: 1 }] } },
    smelting: { cooked_mix: ["beef", "carrot"] },
    drops: { beef: [], carrot: [planted("carrot", "carrot")] },
    mobs: { beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }] },
  });
  assert.deepEqual(await foodWay(runtime, "cooked_mix"), { way: "fetch" });
  assert.deepEqual(await foodWay(runtime, "mix_craft"), { way: "farm", crop: "carrot", seed: "carrot", seedFetch: false, via: "mix_craft" });
});

test("a missing-materials answer with no recipe edges is made of the items it is missing", async () => {
  // The runtime sends no recipe edges when the answer is incomplete (runtime-client.ts:275-276): the leaves are `missing`.
  const runtime = gameRuntime({
    needs: { cake: { status: "missing_materials", missing: [{ item: "sugar", count: 1 }] } },
    drops: { sugar: [wild("sugar_cane")] },
  });
  assert.deepEqual(await foodWay(runtime, "cake"), { way: "fetch" });
});

test("a ready answer with no edges and no ingredients to name is none", async () => {
  const runtime = gameRuntime({ needs: { thing: { status: "ready", missing: [] } } });
  assert.deepEqual(await foodWay(runtime, "thing"), { way: "none" });
});

test("a smelt the chain reaches with no level left is none, though its input is fetched", async () => {
  const runtime = gameRuntime({
    needs: {
      chain_1: readyFrom("chain_1", ["chain_2"]),
      chain_2: readyFrom("chain_2", ["chain_3"]),
      chain_3: readyFrom("chain_3", ["cooked_beef"]),
    },
    smelting: { cooked_beef: ["beef"] },
    drops: { beef: [] },
    mobs: { beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }] },
  });
  assert.deepEqual(await foodWay(runtime, "chain_1"), { way: "none" });
});

test("a farm whose seed is planted from it resolves, each crop farmed from its seed", async () => {
  const runtime = gameRuntime({ drops: { x: [planted("x", "s")], s: [planted("s", "x")] } });
  let reads = 0;
  const blockSources = runtime.blockSources;
  runtime.blockSources = async (items) => {
    // Without a stop on the path this cycle reads forever: the guard fails the test after a bound of reads.
    if (++reads > 200) throw new Error("foodWay kept reading a seed cycle");
    return blockSources.call(runtime, items);
  };
  assert.deepEqual(await foodWay(runtime, "x"), { way: "farm", crop: "x", seed: "s", seedFetch: false });
});

// ---- the real planner over the game's recipes and loot tables (plan 2026-12-22-level6-d-fixes-brain Task B4, s5 S1, S2) ----

/**
 * A hay bale is made of 9 wheat and wheat is made back from a bale (the 1.21.4 recipes), with a golden apple and sugar (made
 * of sugar cane) beside them.
 */
const HAY_RECIPES = [
  craftingRecipe("hay_block", 1, { wheat: 9 }, true),
  craftingRecipe("wheat", 9, { hay_block: 1 }),
  craftingRecipe("golden_apple", 1, { gold_ingot: 8, apple: 1 }, true),
  craftingRecipe("sugar", 1, { sugar_cane: 1 }),
];

/** The crop and block facts `blockSources` gives the game's loot tables (a crop only planted, a wild block, both). */
const onlyPlanted = (item: string) => {
  const sources = sourcesOf(item, "1.21.4");
  return sources.some((source) => source.planted) && !sources.some((source) => !source.planted);
};
const dropsItself = (item: string) => sourcesOf(item, "1.21.4").some((source) => !source.planted && source.block === item);

/**
 * The runtime's planner as `runtime-client.ts` maps it: `craft-plan.ts` runs on the crafting fake with the carried items and
 * the explored (`seen`) counts, the loot tables behind its crop and own-block marks, and the game's block sources.
 */
class PlannedRuntime extends FakeRuntime {
  constructor(
    private readonly bag: Readonly<Record<string, number>>,
    private readonly seenCounts: Readonly<Record<string, number>>,
  ) {
    super();
  }

  override async craftingNeeds(items: readonly ItemCount[]): Promise<CraftingNeeds> {
    const targets = items.map(({ item, count }) => ({ ...craftingRegistry.itemsByName[item]!, count }));
    const { plan } = planCraftingFromInventory(craftingBot(this.bag, true, HAY_RECIPES).bot, targets, {
      seen: (item) => ({ count: this.seenCounts[item] ?? 0, nearest: null }),
      cropOnly: onlyPlanted,
      gatheredAsItself: dropsItself,
    });
    const recipes = plan.steps.map((step) => ({ result: step.item, ingredients: step.ingredients.map((ingredient) => ({ item: ingredient.item, count: ingredient.count })) }));
    const complete = plan.status === "ready" || plan.status === "missing_materials";
    return { status: plan.status, missing: plan.missingMaterials, ...(complete && { recipes }), ...(plan.ingredients && { ingredients: plan.ingredients }) };
  }

  override async blockSources(items: readonly string[]): Promise<Readonly<Record<string, readonly DropSource[]>>> {
    return Object.fromEntries(items.map((item) => [item, sourcesOf(item, "1.21.4")]));
  }
}

/** The breed line's food for a cow or a horse eating `eats`, with `carried` in the bag and `seen` explored. */
async function breedFoodWith(eats: readonly string[], carried: Readonly<Record<string, number>>, seen: Readonly<Record<string, number>>) {
  const runtime = new PlannedRuntime(carried, seen);
  const ways = new Map<string, FoodWay>();
  for (const food of eats) ways.set(food, await foodWay(runtime, food));
  const inventory = Object.entries(carried).map(([name, count]) => ({ name, count, families: [] })) as BotSnapshot["inventory"];
  return breedChoice(eats, inventory, ways);
}

test("wheat with a bale seen is fetched from the bale, never none: with none carried, and with 16 carried (s5 S1)", async () => {
  // The seen bale is the route the planner names (hay_block, gathered and crafted back into wheat): a fetch, not a farm.
  assert.deepEqual(await foodWay(new PlannedRuntime({}, { hay_block: 1 }), "wheat"), { way: "fetch" });
  assert.deepEqual(await foodWay(new PlannedRuntime({ wheat: 16 }, { hay_block: 1 }), "wheat"), { way: "fetch" });
});

test("wheat with a bale carried and none in hand is fetched: the planner is ready from the carried bale, so get_items crafts it (s5 S1)", async () => {
  assert.deepEqual(await foodWay(new PlannedRuntime({ hay_block: 1 }, {}), "wheat"), { way: "fetch" });
});

test("a cow's breed line keeps 16 wheat named: with no hay known (the farm form), with a bale seen, with a bale carried (s5 S1)", async () => {
  assert.equal((await breedFoodWith(["wheat"], {}, {}))?.grows?.crop, "wheat");
  assert.equal((await breedFoodWith(["wheat"], { wheat: 16 }, {}))?.carried, 16);
  assert.equal((await breedFoodWith(["wheat"], { wheat: 16 }, { hay_block: 1 }))?.carried, 16);
  assert.equal((await breedFoodWith(["wheat"], { wheat: 16, hay_block: 1 }, {}))?.carried, 16);
});

test("a cow's breed line with 0 wheat and a bale seen or carried names wheat as fetched, no farm grows (s5 S1)", async () => {
  const seen = await breedFoodWith(["wheat"], {}, { hay_block: 1 });
  assert.equal(seen?.food, "wheat");
  assert.equal(seen?.grows, undefined);
  const carried = await breedFoodWith(["wheat"], { hay_block: 1 }, {});
  assert.equal(carried?.food, "wheat");
  assert.equal(carried?.grows, undefined);
});

test("golden apples carried name the line: 4 name them, not sugar or the farm; 2 name them; 1 keeps the rare filter, so wheat (s5 S2)", async () => {
  const eats = ["wheat", "sugar", "hay_block", "apple", "golden_apple"];
  assert.equal((await breedFoodWith(eats, { golden_apple: 4 }, {}))?.food, "golden_apple");
  assert.equal((await breedFoodWith(["wheat", "golden_apple"], { golden_apple: 2 }, {}))?.food, "golden_apple");
  assert.equal((await breedFoodWith(["wheat", "golden_apple"], { golden_apple: 1 }, {}))?.food, "wheat");
});

/** A carrot as the game gives it: its own seed, no wild block, and a zombie that drops it at `chance`. */
function carrotGame(chance: number, needs: Game["needs"] = {}): FakeRuntime {
  return gameRuntime({
    needs,
    drops: { carrot: [planted("carrot", "carrot")], gold_nugget: [wild("nether_gold_ore")] },
    mobs: { carrot: [{ mob: "zombie", chance, hostile: true }] },
  });
}

test("a carrot asked for says how many kills the asked count takes: 16 asked, and the 8 a craft is missing", async () => {
  // The planner's answer for 8 golden carrots with the gold in hand: the carrots are the missing leaf.
  const golden: Game["needs"] = { golden_carrot: { status: "missing_materials", missing: [{ item: "carrot", count: 8 }], recipes: [{ result: "golden_carrot", ingredients: [{ item: "carrot", count: 8 }, { item: "gold_nugget", count: 64 }] }] } };
  for (const { item, count, said } of [
    { item: "carrot", count: 16, said: /drops it 0\.8% of the time, about 1920 kills for 16 \(hunt zombie for carrot\)/u },
    { item: "golden_carrot", count: 8, said: /drops it 0\.8% of the time, about 960 kills for 8 \(/u },
  ]) {
    const refusal = await planRound(carrotGame(0.008333, golden), [{ item, count }], [{ name: "crafting_table", count: 1 }], newKnowledge());
    assert.match(typeof refusal === "string" ? refusal : "", said, item);
  }
});

test("a first crop with no count asked says the kills for 1, and a sure drop says none", async () => {
  assert.match((await firstOfOwnSeed(carrotGame(0.008333), "carrot")) ?? "", /drops it 0\.8% of the time, about 120 kills for 1 \(hunt zombie for carrot\)/u);
  assert.match((await firstOfOwnSeed(carrotGame(1), "carrot")) ?? "", /drops it 100\.0% of the time \(hunt zombie for carrot\)/u);
});
