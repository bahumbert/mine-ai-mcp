// When trading is worth it for an item: its way (what it is gathered, hunted or farmed from), the places known for it, and
// the persona's own pull (spec 2026-12-24-wild-trade F6).
import assert from "node:assert/strict";
import test from "node:test";
import type { FeelingMultipliers } from "../activity-draw.ts";
import type { Activity, ActivityFacts } from "../activities.ts";
import type { Feeling, Preferences } from "../persona.ts";
import type { DropSource, MobSource } from "../runtime-client.ts";
import { WHEAT_DROPS, wild } from "../test-support/drop-fixtures.ts";
import { type FakeRecipe, FakeRuntime } from "../testing.ts";
import { placeKnown, tradeWorth, wayOf, type PlaceSight, type TradeWorthInput, type Way } from "./trade-worth.ts";


const FACTS: ActivityFacts = { tags: { oak_log: ["logs"], stone: ["mineable/pickaxe"], dirt: ["mineable/shovel"] }, hostile: new Set(["zombie"]), foods: new Set() };
/** The shipped multipliers (`engine-settings.ts`, owner 2026-10-09). */
const MULTIPLIERS: FeelingMultipliers = { loves: 2, likes: 1.5, neutral: 1, dislikes: 0.6, hates: 0.3 };

function prefs(feelings: Partial<Record<Feeling, readonly Activity[]>>): Preferences {
  return { loves: [], likes: [], dislikes: [], hates: [], ...feelings };
}

const EMPTY_WAY: Way = { activities: [], blocks: [], mobs: [], crops: [] };
const WOOD: Way = { activities: ["woodcutting"], blocks: ["oak_log"], mobs: [], crops: [] };
const MINING: Way = { activities: ["mining"], blocks: ["stone"], mobs: [], crops: [] };
const WOOD_AND_MINING: Way = { activities: ["woodcutting", "mining"], blocks: ["oak_log", "stone"], mobs: [], crops: [] };
const WHEAT: Way = { activities: ["farming"], blocks: [], mobs: [], crops: ["wheat"] };

/** The game data a way reads: planner recipes, block drops, mob drops, furnace inputs. */
function gameRuntime(recipes: Readonly<Record<string, FakeRecipe>>, drops: Readonly<Record<string, readonly DropSource[]>>): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.recipes = recipes;
  runtime.dropSources = drops;
  return runtime;
}

test("planks with six logs carried still give woodcutting, the way down to the log", async () => {
  // Planks = 4 from 1 log: the recipe's leaf is the log whatever is carried, so the way is the log's own block.
  const runtime = gameRuntime({ oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } }, { oak_log: [wild("oak_log")] });
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 6 }] };
  assert.deepEqual(await wayOf("oak_planks", runtime, FACTS), WOOD);
});

test("the share counts at 60 times the chance: at 15 minutes for a quarter, and a minute less does not", () => {
  const at = (minutes: number) => tradeWorth({ way: MINING, known: true, preferences: undefined, multipliers: MULTIPLIERS, chances0: { mining: 0.25 }, spent: { mining: minutes } });
  assert.equal(at(14.9), null);
  assert.equal(at(15), "you have had your share of mining this hour");
  assert.equal(at(20), "you have had your share of mining this hour");
});

test("an empty way, or a failed read of it, gives no reason", async () => {
  assert.equal(tradeWorth({ way: EMPTY_WAY, known: false, preferences: prefs({ hates: ["woodcutting"] }), multipliers: MULTIPLIERS, chances0: {}, spent: {} }), null);
  const failing = new FakeRuntime();
  failing.craftingNeeds = async () => { throw new Error("runtime is down"); };
  assert.deepEqual(await wayOf("oak_planks", failing, FACTS), EMPTY_WAY);
});

test("wheat needs a farm of the bot's own to have a place", async () => {
  const runtime = gameRuntime({}, WHEAT_DROPS);
  const sight = (farms: readonly string[]): PlaceSight => ({ runtime, from: { x: 0, y: 64, z: 0 }, mobsInSight: new Set(), farms: new Set(farms), chests: new Set() });
  assert.equal(await placeKnown("wheat", WHEAT, sight([])), false);
  assert.equal(await placeKnown("wheat", WHEAT, sight(["wheat"])), true);
});

test("a source block in sight is a known place; mining stone with no stone found is not", async () => {
  const runtime = gameRuntime({}, {});
  const at = { x: 0, y: 64, z: 0 };
  const none: PlaceSight = { runtime, from: at, mobsInSight: new Set(), farms: new Set(), chests: new Set() };
  assert.equal(await placeKnown("cobblestone", MINING, none), false);
  runtime.world.set("3,64,3", "stone");
  assert.equal(await placeKnown("cobblestone", MINING, none), true);
});

test("a hostile mob in sight or an item in a home chest is a known place, each on its own", async () => {
  const runtime = gameRuntime({}, {});
  const hostile: Way = { activities: ["mob_combat"], blocks: [], mobs: ["zombie"], crops: [] };
  const sight: PlaceSight = { runtime, from: { x: 0, y: 64, z: 0 }, mobsInSight: new Set(["zombie"]), farms: new Set(), chests: new Set(["rotten_flesh"]) };
  assert.equal(await placeKnown("rotten_flesh", hostile, { ...sight, chests: new Set() }), true, "the mob alone");
  assert.equal(await placeKnown("rotten_flesh", hostile, { ...sight, mobsInSight: new Set() }), true, "the chest alone");
  assert.equal(await placeKnown("iron_ingot", hostile, { ...sight, mobsInSight: new Set(), chests: new Set() }), false, "neither");
});

test("a hunted or a farmed item reads its own activity", async () => {
  const runtime = gameRuntime({}, {});
  const hunted: MobSource = { mob: "cow", chance: 1, hostile: false, loaded: 1 };
  runtime.mobDrops = { beef: [hunted] };
  assert.deepEqual(await wayOf("beef", runtime, FACTS), { activities: ["hunting"], blocks: [], mobs: ["cow"], crops: [] });
  assert.deepEqual(await wayOf("wheat", gameRuntime({}, WHEAT_DROPS), FACTS), WHEAT);
});

test("wheat with a hay bale seen or carried is still farmed, and so is bread made of it", async () => {
  // The planner's answers with a hay bale: wheat needs one, a bale is made of wheat (the planner's loop, `craft-plan.ts`).
  const runtime = gameRuntime({}, { ...WHEAT_DROPS, hay_block: [wild("hay_block")], bread: [] });
  const wheat = { result: "wheat", ingredients: [{ item: "hay_block", count: 1 }] };
  runtime.craftingNeeds = async ([entry]) => {
    if (entry?.item === "wheat") return { status: "missing_materials", missing: [{ item: "hay_block", count: 1 }], recipes: [wheat] };
    if (entry?.item === "bread") return { status: "missing_materials", missing: [{ item: "hay_block", count: 1 }], recipes: [wheat, { result: "bread", ingredients: [{ item: "wheat", count: 3 }] }] };
    return { status: "planner_failed", missing: [], ingredients: ["wheat"] };
  };
  const farmed: Way = { activities: ["farming"], blocks: ["hay_block"], mobs: [], crops: ["wheat"] };
  assert.deepEqual(await wayOf("wheat", runtime, FACTS), farmed);
  assert.deepEqual(await wayOf("bread", runtime, FACTS), farmed);
});

test("an item only a hostile mob drops is fought for", async () => {
  const runtime = gameRuntime({}, { rotten_flesh: [] });
  runtime.mobDrops = { rotten_flesh: [{ mob: "zombie", chance: 1, hostile: true, loaded: 1 }] };
  assert.deepEqual(await wayOf("rotten_flesh", runtime, FACTS), { activities: ["mob_combat"], blocks: [], mobs: ["zombie"], crops: [] });
});

// The mob's own entry says it is hostile: none of its kind has to be in view (review 2026-12-26).
test("an item only a hostile mob drops is fought for, with no such mob in sight", async () => {
  const runtime = gameRuntime({}, { bone: [] });
  runtime.mobDrops = { bone: [{ mob: "skeleton", chance: 1, hostile: true, loaded: 0 }] };
  assert.deepEqual((await wayOf("bone", runtime, FACTS)).activities, ["mob_combat"]);
});

test("a failed mob read gives the empty way, not the way of the recipe", async () => {
  const runtime = gameRuntime({ white_wool: { makes: 1, needs: [{ item: "string", count: 4 }] } }, { white_wool: [wild("white_wool")], string: [wild("cobweb")] });
  runtime.mobSources = async () => { throw new Error("runtime is down"); };
  assert.deepEqual(await wayOf("white_wool", runtime, FACTS), EMPTY_WAY);
});

test("the reason is the first that holds: a hate, then a dislike, then a share of the hour, then no known place", () => {
  const base: TradeWorthInput = { way: MINING, known: true, preferences: undefined, multipliers: MULTIPLIERS, chances0: {}, spent: {} };
  const cases: readonly (readonly [string, Partial<TradeWorthInput>, string | null])[] = [
    ["a hated activity", { preferences: prefs({ hates: ["mining"] }) }, "you hate mining"],
    ["a hate before a dislike", { way: WOOD_AND_MINING, preferences: prefs({ dislikes: ["woodcutting"], hates: ["mining"] }) }, "you hate mining"],
    ["a dislike before a share", { preferences: prefs({ dislikes: ["mining"] }), chances0: { mining: 0.25 }, spent: { mining: 20 } }, "you dislike mining"],
    ["a share before no place", { known: false, chances0: { mining: 0.25 }, spent: { mining: 20 } }, "you have had your share of mining this hour"],
    ["the weakest pull is the bound, not the strongest", { way: WOOD_AND_MINING, preferences: prefs({ dislikes: ["woodcutting", "trading"] }) }, "you dislike cutting wood"],
    ["a chance of zero is no share", { chances0: { mining: 0 }, spent: { mining: 0 } }, null],
    ["a disliked woodcutting, with trading neutral, gives its reason", { way: WOOD, preferences: prefs({ dislikes: ["woodcutting"] }) }, "you dislike cutting wood"],
    ["trading hated more than the way's activity gives no reason", { way: WOOD, preferences: prefs({ dislikes: ["woodcutting"], hates: ["trading"] }) }, null],
    ["no known place, with nothing else holding, gives that reason", { known: false }, "you know no place for it"],
    ["a known place, with nothing else holding, gives no reason", {}, null],
  ];
  for (const [name, change, expected] of cases) assert.equal(tradeWorth({ ...base, ...change }), expected, name);
});

test("the walk stops at its craft levels: none at zero, the log's way at one", async () => {
  const runtime = gameRuntime({ oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] } }, { oak_log: [wild("oak_log")] });
  assert.deepEqual(await wayOf("oak_planks", runtime, FACTS, 0), EMPTY_WAY);
  assert.deepEqual(await wayOf("oak_planks", runtime, FACTS, 1), WOOD);
});

test("a smelted item's way is the way of its furnace inputs", async () => {
  const runtime = gameRuntime({}, { cobblestone: [wild("stone")] });
  runtime.smelting = { stone: ["cobblestone"] };
  assert.deepEqual(await wayOf("stone", runtime, FACTS), MINING);
});

test("a block on the explored map is a known place, where get_items would walk", async () => {
  const runtime = gameRuntime({}, {});
  runtime.seen = { stone: { dimension: runtime.snapshot.dimension, x: 500, z: 0 } };
  const none: PlaceSight = { runtime, from: { x: 0, y: 64, z: 0 }, mobsInSight: new Set(), farms: new Set(), chests: new Set() };
  assert.equal(await placeKnown("cobblestone", MINING, none), true);
});
