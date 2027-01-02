import assert from "node:assert/strict";
import test from "node:test";
import { zip } from "../test-support/zip.js";
import { extractBlockDrops, tableDrops } from "./block-drops-extract.js";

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

test("a set_count that can give nothing scales the drop's chance by the share of draws that give one, at no fortune", () => {
  const counted = (count: unknown, add = false) => ({ rolls: 1, entries: [{ ...item("drop"), functions: [{ function: "minecraft:set_count", count, add }] }] });
  const binomial = (n: number, p: number) => ({ type: "minecraft:binomial", n, p });
  const uniform = (min: number, max: number) => ({ type: "minecraft:uniform", min, max });
  const drops = extractBlockDrops(zip({
    ...table("mushroom_block", [counted(uniform(-6, 2))]),
    ...table("dead_bush", [counted(uniform(0, 2))]),
    ...table("chorus_plant", [counted(uniform(0, 1))]),
    ...table("boundary_at_one", [counted(uniform(1, 3))]),
    ...table("above_one", [counted(uniform(2, 4))]),
    ...table("stem", [{ rolls: 1, entries: [{ ...item("drop"), functions: [{ function: "minecraft:set_count", count: binomial(3, 0.06666667), add: false }, { function: "minecraft:set_count", count: binomial(3, 0.53333336), add: false }] }] }]),
    ...table("added", [counted(uniform(-6, 2), true)]),
  }));
  assert.equal(drops.mushroom_block![0]!.chance, 0.222222, "2 of the 9 counts from -6 to 2 give one");
  assert.equal(drops.dead_bush![0]!.chance, 0.666667, "2 of the 3 counts from 0 to 2");
  assert.equal(drops.chorus_plant![0]!.chance, 0.5, "1 of the 2 counts from 0 to 1");
  assert.equal(drops.boundary_at_one![0]!.chance, 1, "a count never under 1 keeps the chance");
  assert.equal(drops.above_one![0]!.chance, 1, "a count from 2 up keeps the chance");
  assert.equal(drops.stem![0]!.chance, 0.89837, "the largest binomial share of its conditional counts: 1 - (1 - 0.53333336)^3");
  assert.equal(drops.added![0]!.chance, 1, "a count added to a drop is no share of draws");
});

test("a mob's loot table keeps the chance of a set_count that can give nothing: the share is the block extractor's option", () => {
  const mob = JSON.stringify({ type: "minecraft:entity", pools: [{ rolls: 1, entries: [{ type: "minecraft:item", name: "minecraft:bone", functions: [{ function: "minecraft:set_count", count: { type: "minecraft:uniform", min: -6, max: 2 } }] }] }] });
  assert.equal(tableDrops(mob)[0]!.chance, 1);
});

test("a block with an empty table drops nothing, and entity tables are not blocks", () => {
  const drops = extractBlockDrops(JAR);
  assert.deepEqual(drops.air, []);
  assert.equal(drops.zombie, undefined);
  assert.deepEqual(Object.keys(drops), Object.keys(drops).toSorted());
});

// Pools of the 1.21.4 server jar's entity loot tables, copied whole; the functions many entries repeat are named once.
const uniform = (min: number, max: number) => ({ type: "minecraft:uniform", max, min });
const SET_UP_TO_TWO = { add: false, count: uniform(0, 2), function: "minecraft:set_count" };
const LOOTING = { count: uniform(0, 1), enchantment: "minecraft:looting", function: "minecraft:enchanted_count_increase" };
const SMELT = { conditions: [{ condition: "minecraft:any_of", terms: [
  { condition: "minecraft:entity_properties", entity: "this", predicate: { flags: { is_on_fire: true } } },
  { condition: "minecraft:entity_properties", entity: "direct_attacker", predicate: { equipment: { mainhand: { predicates: { "minecraft:enchantments": [{ enchantments: "#minecraft:smelts_loot" }] } } } } },
] }], function: "minecraft:furnace_smelt" };
const entry = (name: string, functions: unknown[], weight?: number) => ({ type: "minecraft:item", functions, name: `minecraft:${name}`, ...(weight !== undefined && { weight }) });

const ZOMBIE_RARE = {
  bonus_rolls: 0,
  conditions: [{ condition: "minecraft:killed_by_player" }, { condition: "minecraft:random_chance_with_enchanted_bonus", enchanted_chance: { type: "minecraft:linear", base: 0.035, per_level_above_first: 0.01 }, enchantment: "minecraft:looting", unenchanted_chance: 0.025 }],
  entries: [item("iron_ingot"), item("carrot"), entry("potato", [SMELT])],
  rolls: 1,
};
const GUARDIAN_FISH = { bonus_rolls: 0, entries: [entry("cod", [LOOTING, SMELT], 2), entry("prismarine_crystals", [LOOTING], 2), { type: "minecraft:empty" }], rolls: 1 };
const ELDER_TEMPLATE = { bonus_rolls: 0, entries: [{ type: "minecraft:empty", weight: 4 }, item("tide_armor_trim_smithing_template")], rolls: 1 };
const WITCH_FIRST = {
  bonus_rolls: 0,
  entries: [...["glowstone_dust", "sugar", "spider_eye", "glass_bottle", "gunpowder"].map((name) => entry(name, [SET_UP_TO_TWO, LOOTING])), entry("stick", [SET_UP_TO_TWO, LOOTING], 2)],
  rolls: uniform(1, 3),
};
const byFrog = (variant: string) => ({ condition: "minecraft:damage_source_properties", predicate: { source_entity: { type: "minecraft:frog", type_specific: { type: "minecraft:frog", variant: `minecraft:${variant}` } } } });
const froglight = (name: string, variant: string) => ({ ...entry(name, [{ add: false, count: 1, function: "minecraft:set_count" }]), conditions: [byFrog(variant)] });
const MAGMA_CUBE = {
  bonus_rolls: 0,
  entries: [
    { ...entry("magma_cream", [{ add: false, count: uniform(-2, 1), function: "minecraft:set_count" }, LOOTING]), conditions: [
      { condition: "minecraft:inverted", term: { condition: "minecraft:damage_source_properties", predicate: { source_entity: { type: "minecraft:frog" } } } },
      { condition: "minecraft:entity_properties", entity: "this", predicate: { type_specific: { type: "minecraft:slime", size: { min: 2 } } } },
    ] },
    froglight("pearlescent_froglight", "warm"),
    froglight("verdant_froglight", "cold"),
    froglight("ochre_froglight", "temperate"),
  ],
  rolls: 1,
};

const chancesOf = (...pools: unknown[]) => Object.fromEntries(tableDrops(JSON.stringify({ type: "minecraft:entity", pools })).map((drop) => [drop.item, drop.chance]));

test("a pool of several entries draws one by weight: each item's chance is the pool's chance times its share", () => {
  assert.deepEqual(chancesOf(ZOMBIE_RARE), { iron_ingot: 0.008333, carrot: 0.008333, potato: 0.008333 });
  assert.deepEqual(chancesOf(GUARDIAN_FISH), { cod: 0.4, prismarine_crystals: 0.4 }, "the empty entry counts");
  assert.deepEqual(chancesOf(ELDER_TEMPLATE), { tide_armor_trim_smithing_template: 0.2 }, "an empty entry's weight counts");
});

test("a pool rolled a range of times gives an item in at least one roll: the mean over the range", () => {
  assert.deepEqual(chancesOf(WITCH_FIRST), { glowstone_dust: 0.259475, sugar: 0.259475, spider_eye: 0.259475, glass_bottle: 0.259475, gunpowder: 0.259475, stick: 0.47036 });
});

test("entries with their own condition do not share with each other, and a pool of one entry is drawn whatever its rolls", () => {
  assert.deepEqual(chancesOf(MAGMA_CUBE), { magma_cream: 1, pearlescent_froglight: 1, verdant_froglight: 1, ochre_froglight: 1 });
  assert.deepEqual(chancesOf({ rolls: 2, entries: [item("bone", [{ condition: "minecraft:random_chance", chance: 0.5 }])] }), { bone: 0.5 });
  assert.deepEqual(chancesOf({ rolls: uniform(0, 2), entries: [item("bone", [{ condition: "minecraft:random_chance", chance: 0.5 }])] }), { bone: 0.5 }, "a roll count from 0 is no share of one entry");
});

test("a fixed number of rolls gives n draws at a share, and an alternative's children take the share of the entry they are in", () => {
  assert.deepEqual(chancesOf({ rolls: 2, entries: [item("bone"), item("string")] }), { bone: 0.75, string: 0.75 });
  const either = alternatives([item("flint", [{ condition: "minecraft:random_chance", chance: 0.5 }]), item("gravel")]);
  assert.deepEqual(chancesOf({ rolls: 1, entries: [either, { type: "minecraft:empty", weight: 3 }] }), { flint: 0.125, gravel: 0.25 });
});
