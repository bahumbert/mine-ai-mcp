// What the bot can supply for a bill of materials (spec 2026-12-24-small-homes D4 "Which"): carried or in its home's chests,
// a block that drops it seen within SUPPLY_RANGE or a routine one, or crafted or smelted from what is supplied, two levels.
import assert from "node:assert/strict";
import test from "node:test";
import { FixedGameData } from "../gathering/fixed-game-data.ts";
import { McpBotRuntime } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { type SupplyReads, SUPPLY_RANGE, supplyOf, supplyReadsOf } from "./supply.ts";

const FROM = { x: 0, y: 64, z: 0 };
const NOTHING_HELD = (_item: string) => 0;
const heldOf = (counts: Readonly<Record<string, number>>) => (item: string) => counts[item] ?? 0;
/** The reads of one check by a bot with its own game data (nothing kept from another test). */
const readsOf = (runtime: FakeRuntime, held: (item: string) => number = NOTHING_HELD, data = new FixedGameData()) => supplyReadsOf(runtime, FROM, held, data);

/** The fake's drop of `item` is none: it is a made item, not a block's drop. */
function dropsNothing(runtime: FakeRuntime, ...items: readonly string[]): void {
  runtime.notDropped = new Set([...runtime.notDropped, ...items]);
}

/** Marks `block` seen at a chunk middle (`x, z`) of `dimension`, the frontier map's answer. */
function see(runtime: FakeRuntime, block: string, dimension: string, x: number, z: number): void {
  runtime.seen = { ...runtime.seen, [block]: { dimension, x, z } };
}

/** The missing items of `bill` for a bot at {@link FROM} carrying nothing. */
function missingOf(runtime: FakeRuntime, bill: readonly { item: string; count: number }[]) {
  return supplyOf(bill, readsOf(runtime));
}

/** Records each runtime read of a supply check in `asked`, as `<read> <first argument>`. */
function countReads(runtime: FakeRuntime, asked: string[]): void {
  const counted = <Args extends readonly unknown[], Answer>(name: string, read: (...args: Args) => Answer) => (...args: Args): Answer => {
    asked.push(`${name} ${JSON.stringify(args[0])}`);
    return read(...args);
  };
  runtime.blockSources = counted("drops", runtime.blockSources.bind(runtime));
  runtime.seenMaterials = counted("seen", runtime.seenMaterials.bind(runtime));
  runtime.craftingNeeds = counted("craft", runtime.craftingNeeds.bind(runtime));
  runtime.smeltingRecipes = counted("smelt", runtime.smeltingRecipes.bind(runtime));
}

test("the reads of one check ask the runtime each question once, however many bills ask it", async () => {
  const runtime = new FakeRuntime();
  const asked: string[] = [];
  countReads(runtime, asked);
  const reads = readsOf(runtime);
  const bill = [{ item: "oak_planks", count: 8 }];
  assert.deepEqual(await Promise.all([supplyOf(bill, reads), supplyOf(bill, reads)]), [{ missing: ["oak_planks"] }, { missing: ["oak_planks"] }]);
  assert.ok(asked.length > 0);
  assert.deepEqual(asked, [...new Set(asked)]);
});

test("what the game's data answers is asked once for every bot that shares it; what is seen is read at every check", async () => {
  const data = new FixedGameData();
  const bill = [{ item: "glass_pane", count: 1 }, { item: "oak_planks", count: 8 }];
  const check = async (runtime: FakeRuntime) => {
    const asked: string[] = [];
    runtime.smelting = { glass: ["sand"] };
    countReads(runtime, asked);
    await supplyOf(bill, supplyReadsOf(runtime, FROM, NOTHING_HELD, data));
    return asked;
  };
  const first = new FakeRuntime();
  const asked = await check(first);
  assert.ok(asked.some((read) => read.startsWith("drops ")) && asked.some((read) => read.startsWith("smelt ")), asked.join());
  for (const later of [first, new FakeRuntime()]) {
    const again = await check(later);
    assert.ok(again.length > 0, "what is seen is read again");
    assert.deepEqual(again.filter((read) => !read.startsWith("seen ")), []);
  }
});

test("a crafted item is supplied by any of its recipes, read from the recipe itself: a chest from whatever wood is seen", async () => {
  const runtime = new FakeRuntime();
  dropsNothing(runtime, "chest");
  see(runtime, "spruce_log", "overworld", 8, 8);
  assert.deepEqual(await missingOf(runtime, [{ item: "chest", count: 1 }]), { missing: [] });
});

test("a failed or unknown read of the game's data is not kept: the next check asks again", async () => {
  const data = new FixedGameData();
  const runtime = new FakeRuntime();
  runtime.smelting = { glass: ["sand"] };
  dropsNothing(runtime, "glass");
  see(runtime, "sand", "overworld", 8, 8);
  const check = () => supplyOf([{ item: "glass", count: 1 }], supplyReadsOf(runtime, FROM, NOTHING_HELD, data));
  const drops = runtime.blockSources.bind(runtime);
  runtime.blockSources = async () => { throw new Error("no host"); };
  assert.equal(await check(), null);
  runtime.blockSources = drops;
  const smelting = runtime.smeltingRecipes.bind(runtime);
  runtime.smeltingRecipes = async () => ({ status: "unknown", recipes: {}, fuels: {} });
  assert.equal(await check(), null);
  runtime.smeltingRecipes = smelting;
  assert.deepEqual(await check(), { missing: [] });
});

test("planks are supplied from logs seen within the range, and not from a log seen beyond it or in another dimension", async () => {
  const runtime = new FakeRuntime();
  const bill = [{ item: "oak_planks", count: 8 }];
  assert.deepEqual(await missingOf(runtime, bill), { missing: ["oak_planks"] });
  see(runtime, "oak_log", "overworld", 40, 8);
  assert.deepEqual(await missingOf(runtime, bill), { missing: [] });
  see(runtime, "oak_log", "overworld", SUPPLY_RANGE + 44, 0);
  assert.deepEqual(await missingOf(runtime, bill), { missing: ["oak_planks"] });
  see(runtime, "oak_log", "the_nether", 40, 8);
  assert.deepEqual(await missingOf(runtime, bill), { missing: ["oak_planks"] });
});

test("a glass pane is supplied from sand seen: the glass is smelted from it, the pane crafted from the glass (two levels), and not without the sand", async () => {
  const runtime = new FakeRuntime();
  runtime.smelting = { glass: ["sand"] };
  const bill = [{ item: "glass_pane", count: 1 }];
  assert.deepEqual(await missingOf(runtime, bill), { missing: ["glass_pane"] });
  see(runtime, "sand", "overworld", 8, 8);
  assert.deepEqual(await missingOf(runtime, bill), { missing: [] });
});

test("two levels, not three: stone bricks are supplied through stone smelted from cobblestone, a slab of them is not", async () => {
  const runtime = new FakeRuntime();
  dropsNothing(runtime, "stone");
  runtime.smelting = { stone: ["cobblestone"] };
  assert.deepEqual(await missingOf(runtime, [{ item: "stone_bricks", count: 4 }]), { missing: [] });
  assert.deepEqual(await missingOf(runtime, [{ item: "stone_brick_slab", count: 6 }]), { missing: ["stone_brick_slab"] });
});

test("cobblestone is supplied with nothing seen (a routine block), stone is smelted from it, and sand, seen nowhere, is not", async () => {
  const runtime = new FakeRuntime();
  dropsNothing(runtime, "stone");
  runtime.smelting = { stone: ["cobblestone"] };
  assert.deepEqual(await missingOf(runtime, [{ item: "stone", count: 5 }, { item: "cobblestone", count: 9 }]), { missing: [] });
  assert.deepEqual(await missingOf(runtime, [{ item: "sand", count: 4 }]), { missing: ["sand"] });
});

test("an item carried in the count asked needs no source; a count short of it is missing", async () => {
  const runtime = new FakeRuntime();
  const bill = [{ item: "iron_ingot", count: 3 }];
  assert.deepEqual(await supplyOf(bill, readsOf(runtime, heldOf({ iron_ingot: 3 }))), { missing: [] });
  assert.deepEqual(await supplyOf(bill, readsOf(runtime, heldOf({ iron_ingot: 2 }))), { missing: ["iron_ingot"] });
});

/** A runtime on a server that does not know `unknown`: its reads leave that item out and answer "failed" for it. */
function serverWithout(unknown: string): McpBotRuntime {
  const callTool = async ({ name, arguments: input }: { name: string; arguments?: Record<string, unknown> }) => {
    const asked = input?.items as readonly string[];
    const entries = asked.filter((item) => item !== unknown).map((item) => ({ item, sources: [], mobs: [], recipes: [] }));
    const data = name === "view_block_drops" ? { drops: { items: entries, blocks: [] } } : { smelting: { items: entries, fuels: [] } };
    return { structuredContent: { response: { format: "json", data: { result: { status: entries.length === asked.length ? "succeeded" : "failed", ...data } } } } };
  };
  return McpBotRuntime.over({ close: async () => {}, callTool }, "Ayla");
}

// The recipe data is newer than some servers: a part they do not know is one way less, not a failed check (review 2026-12-26).
test("a craft whose first recipe takes a part the server does not know is supplied by another one", async () => {
  const data = new FixedGameData();
  const [first, ...others] = data.craftRecipes("stick").map((recipe) => recipe.parts[0]!);
  const held = others.find((part) => part.item !== first!.item)!;
  const reads = supplyReadsOf(serverWithout(first!.item), FROM, heldOf({ [held.item]: 64 }), data);
  assert.deepEqual(await supplyOf([{ item: "stick", count: 4 }], reads), { missing: [] });
});

test("a planted crop is no source: wheat seen as a block still is not supplied when only a crop drops it", async () => {
  const runtime = new FakeRuntime();
  runtime.dropSources = { ...runtime.dropSources, wheat: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }] };
  see(runtime, "wheat", "overworld", 8, 8);
  assert.deepEqual(await missingOf(runtime, [{ item: "wheat", count: 2 }]), { missing: ["wheat"] });
});

test("a smelting read that answers unknown gives null, never a line saying the item is not seen", async () => {
  const runtime = new FakeRuntime();
  dropsNothing(runtime, "glass");
  runtime.smeltingRecipes = async () => ({ status: "unknown", recipes: {}, fuels: {} });
  assert.equal(await missingOf(runtime, [{ item: "glass", count: 1 }]), null);
});

test("a failed read gives null, never a list: a seen read that returns null, or a read that rejects", async () => {
  const failing: SupplyReads = {
    held: async () => 0,
    dropBlocks: async () => ["oak_log"],
    seenBlocks: async () => null,
    waysOf: async () => [],
  };
  assert.equal(await supplyOf([{ item: "oak_log", count: 1 }], failing), null);
  const rejecting: SupplyReads = { ...failing, seenBlocks: async () => ["oak_log"], held: async () => { throw new Error("no inventory"); } };
  assert.equal(await supplyOf([{ item: "oak_log", count: 1 }], rejecting), null);
});
