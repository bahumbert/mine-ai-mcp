import assert from "node:assert/strict";
import test from "node:test";
import { zip } from "../test-support/zip.js";
import { extractBlockDrops } from "./block-drops-extract.js";

const SILK = { condition: "minecraft:match_tool", predicate: { predicates: { "minecraft:enchantments": [{ enchantments: "minecraft:silk_touch", levels: { min: 1 } }] } } };
const SHEARS = { condition: "minecraft:match_tool", predicate: { items: "minecraft:shears" } };
const table = (block: string, pools: unknown[]) => ({ [`data/minecraft/loot_table/blocks/${block}.json`]: JSON.stringify({ type: "minecraft:block", pools }) });
const item = (name: string, conditions: unknown[] = []) => ({ type: "minecraft:item", name: `minecraft:${name}`, ...(conditions.length > 0 && { conditions }) });
const alternatives = (children: unknown[], conditions: unknown[] = []) => ({ type: "minecraft:alternatives", children, ...(conditions.length > 0 && { conditions }) });

// Trimmed from the 1.21.4 server jar's own loot tables.
const JAR = zip({
  ...table("short_grass", [{ rolls: 1, entries: [alternatives([item("short_grass", [SHEARS]), item("wheat_seeds", [{ condition: "minecraft:random_chance", chance: 0.125 }])])] }]),
  ...table("wheat", [
    { rolls: 1, entries: [alternatives([item("wheat", [{ condition: "minecraft:block_state_property", block: "minecraft:wheat", properties: { age: "7" } }]), item("wheat_seeds")])] },
    { rolls: 1, conditions: [{ condition: "minecraft:block_state_property", block: "minecraft:wheat", properties: { age: "7" } }], entries: [item("wheat_seeds")] },
  ]),
  ...table("stone", [{ rolls: 1, entries: [alternatives([item("stone", [SILK]), item("cobblestone", [{ condition: "minecraft:survives_explosion" }])])] }]),
  ...table("cobweb", [{ rolls: 1, entries: [alternatives([item("cobweb", [{ condition: "minecraft:any_of", terms: [SHEARS, SILK] }]), item("string")])] }]),
  ...table("oak_leaves", [
    { rolls: 1, entries: [alternatives([item("oak_leaves", [{ condition: "minecraft:any_of", terms: [SHEARS, SILK] }]), item("oak_sapling", [{ condition: "minecraft:table_bonus", chances: [0.05, 0.0625] }])])] },
    { rolls: 1, conditions: [{ condition: "minecraft:inverted", term: { condition: "minecraft:any_of", terms: [SHEARS, SILK] } }], entries: [item("stick", [{ condition: "minecraft:table_bonus", chances: [0.02, 0.0222] }])] },
  ]),
  ...table("gravel", [{ rolls: 1, entries: [alternatives([item("gravel", [SILK]), alternatives([item("flint", [{ condition: "minecraft:table_bonus", chances: [0.1, 0.14] }]), item("gravel")], [{ condition: "minecraft:survives_explosion" }])])] }]),
  ...table("air", []),
  "data/minecraft/loot_table/entities/zombie.json": JSON.stringify({ type: "minecraft:entity", pools: [] }),
});

test("block loot tables become each block's drops in loot order, with chance, tool and state", () => {
  const drops = extractBlockDrops(JAR);
  assert.deepEqual(drops.short_grass, [
    { item: "short_grass", chance: 1, tool: "shears" },
    { item: "wheat_seeds", chance: 0.125 },
  ]);
  assert.deepEqual(drops.wheat, [
    { item: "wheat", chance: 1, state: { age: "7" } },
    { item: "wheat_seeds", chance: 1 },
    { item: "wheat_seeds", chance: 1, state: { age: "7" } },
  ]);
  assert.deepEqual(drops.stone, [{ item: "stone", chance: 1, tool: "silk_touch" }, { item: "cobblestone", chance: 1 }]);
  assert.deepEqual(drops.cobweb, [{ item: "cobweb", chance: 1, tool: "shears or silk_touch" }, { item: "string", chance: 1 }]);
});

test("table bonus counts at no fortune, an inverted tool condition is an ordinary break, and nested alternatives flatten", () => {
  const drops = extractBlockDrops(JAR);
  assert.deepEqual(drops.oak_leaves, [
    { item: "oak_leaves", chance: 1, tool: "shears or silk_touch" },
    { item: "oak_sapling", chance: 0.05 },
    { item: "stick", chance: 0.02 },
  ]);
  assert.deepEqual(drops.gravel, [
    { item: "gravel", chance: 1, tool: "silk_touch" },
    { item: "flint", chance: 0.1 },
    { item: "gravel", chance: 1 },
  ]);
});

test("a drop that can be several items says how many at most, at no fortune; a drop of one says nothing", () => {
  const several = (name: string, functions: unknown[]) => [{ rolls: 1, entries: [{ ...item(name), functions }] }];
  const set = (count: unknown, add = false) => ({ function: "minecraft:set_count", count, add });
  const drops = extractBlockDrops(zip({
    ...table("copper_ore", several("raw_copper", [set({ type: "minecraft:uniform", min: 2, max: 5 }), { function: "minecraft:apply_bonus", formula: "minecraft:ore_drops" }])),
    ...table("clay", several("clay_ball", [set(4), { function: "minecraft:explosion_decay" }])),
    ...table("potatoes", several("potato", [{ function: "minecraft:apply_bonus", formula: "minecraft:binomial_with_bonus_count", parameters: { extra: 3, probability: 0.57 } }])),
    ...table("candle", several("candle", [set(2), set(3), set(4)])),
    ...table("pumpkin_stem", several("pumpkin_seeds", [set({ type: "minecraft:binomial", n: 3, p: 0.07 })])),
    ...table("glow_lichen", several("glow_lichen", [set(1, true), set(1, true), set(-1, true)])),
    ...table("melon", several("melon_slice", [set({ type: "minecraft:uniform", min: 3, max: 12 }), { function: "minecraft:limit_count", limit: { max: 9 } }])),
    ...table("coal_ore", several("coal", [{ function: "minecraft:apply_bonus", formula: "minecraft:ore_drops" }])),
  }));
  assert.deepEqual(Object.fromEntries(Object.entries(drops).map(([block, [drop]]) => [block, drop!.most])), {
    candle: 4, clay: 4, coal_ore: undefined, copper_ore: 5, glow_lichen: 2, melon: 9, potatoes: 4, pumpkin_stem: 3,
  });
});

test("the most of an item is over the whole table: pools add up in one state of the block, a pool's own functions count", () => {
  const aged = (age: string) => ({ condition: "minecraft:block_state_property", properties: { age } });
  const seeds = { function: "minecraft:apply_bonus", formula: "minecraft:binomial_with_bonus_count", parameters: { extra: 3, probability: 0.57 } };
  const berries = (age: string, most: number) => ({ rolls: 1, conditions: [aged(age)], entries: [item("sweet_berries")], functions: [{ function: "minecraft:set_count", count: { type: "minecraft:uniform", min: 1, max: most } }] });
  const drops = extractBlockDrops(zip({
    ...table("carrots", [{ rolls: 1, entries: [item("carrot")] }, { rolls: 1, conditions: [aged("7")], entries: [{ ...item("carrot"), functions: [seeds] }] }]),
    ...table("wheat", [
      { rolls: 1, entries: [alternatives([item("wheat", [aged("7")]), item("wheat_seeds")])] },
      { rolls: 1, conditions: [aged("7")], entries: [{ ...item("wheat_seeds"), functions: [seeds] }] },
    ]),
    ...table("sweet_berry_bush", [berries("3", 3), berries("2", 2)]),
    ...table("sack", [{ rolls: { type: "minecraft:uniform", min: 1, max: 3 }, entries: [{ ...item("nugget"), functions: [{ function: "minecraft:set_count", count: 2 }] }] }]),
  }));
  const most = (block: string) => Object.fromEntries(drops[block]!.map((drop) => [drop.item, drop.most ?? 1]));
  assert.deepEqual(most("carrots"), { carrot: 5 }, "one always, one to four when ripe");
  assert.deepEqual(most("wheat"), { wheat: 1, wheat_seeds: 4 }, "the lone seed is what an unripe one gives instead of wheat");
  assert.deepEqual(most("sweet_berry_bush"), { sweet_berries: 3 }, "one bush is of one age");
  assert.deepEqual(most("sack"), { nugget: 6 });
});

test("a block with an empty table drops nothing, and entity tables are not blocks", () => {
  const drops = extractBlockDrops(JAR);
  assert.deepEqual(drops.air, []);
  assert.equal(drops.zombie, undefined);
  assert.deepEqual(Object.keys(drops), Object.keys(drops).toSorted());
});
