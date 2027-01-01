import assert from "node:assert/strict";
import test from "node:test";
import { zip } from "../test-support/zip.js";
import minecraftData from "minecraft-data";
import { dropsOfMob, mobNotItemAnswer, mobSourcesOf, rankedMobSources, unknownItemAnswer } from "./mob-drops.js";
import { extractMobDrops } from "./mob-drops-extract.js";
import { foodTagOf } from "./animal-food.js";
import { itemTagsOf } from "./item-tags.js";
import type { LivingWaysOf } from "./mob-drops.js";

const entity = (path: string, items: readonly string[]) => ({
  [`data/minecraft/loot_table/entities/${path}.json`]: JSON.stringify({
    type: "minecraft:entity",
    pools: items.map((name) => ({ rolls: 1, conditions: [{ condition: "minecraft:killed_by_player" }], entries: [{ type: "minecraft:item", name: `minecraft:${name}` }] })),
  }),
});

test("entity loot tables become each mob's drops; a variant's own table (a sheep's wool) counts for its mob", () => {
  const mobs = extractMobDrops(zip({
    ...entity("cow", ["beef", "leather"]),
    ...entity("sheep", ["mutton"]),
    ...entity("sheep/white", ["white_wool"]),
    ...entity("allay", []),
    "data/minecraft/loot_table/blocks/stone.json": JSON.stringify({ type: "minecraft:block", pools: [] }),
  }));
  assert.deepEqual(mobs, {
    cow: [{ item: "beef", chance: 1 }, { item: "leather", chance: 1 }],
    sheep: [{ item: "mutton", chance: 1 }, { item: "white_wool", chance: 1 }],
  });
});

test("an item only some variant tables of a mob hold is marked variant; one every variant holds, or the base table gives, is not", () => {
  // Live 2026-12-28 (run vg7): 8 sheep killed, none gave gray_wool, and `always drops` was said: a sheep's colour decides its wool.
  const mobs = extractMobDrops(zip({
    ...entity("cow", ["beef"]),
    ...entity("sheep", ["mutton"]),
    ...entity("sheep/white", ["white_wool", "feather"]),
    ...entity("sheep/gray", ["gray_wool", "feather"]),
    ...entity("sheep/black", ["black_wool", "feather"]),
  }));
  assert.deepEqual(mobs, {
    cow: [{ item: "beef", chance: 1 }],
    sheep: [
      { item: "black_wool", chance: 1, variant: true },
      { item: "feather", chance: 1 },
      { item: "gray_wool", chance: 1, variant: true },
      { item: "mutton", chance: 1 },
      { item: "white_wool", chance: 1, variant: true },
    ],
  });
});

test("dropsOfMob lists a shipped mob's drops; an unknown mob, an inherited key or a version with no data gives none", () => {
  assert.deepEqual(dropsOfMob("cow", "1.21.4"), [{ item: "beef", chance: 1 }, { item: "leather", chance: 1 }]);
  assert.deepEqual(dropsOfMob("no_such_mob", "1.21.4"), []);
  assert.deepEqual(dropsOfMob("constructor", "1.21.4"), []);
  assert.deepEqual(dropsOfMob("cow", "1.0.0"), []);
});

test("the shipped data names the mobs an item is hunted from, likeliest first", () => {
  assert.deepEqual(mobSourcesOf("white_wool", "1.21.4"), [{ mob: "sheep", chance: 1, variant: true }]);
  assert.ok(mobSourcesOf("beef", "1.21.4").some((source) => source.mob === "cow"));
  assert.deepEqual(mobSourcesOf("oak_log", "1.21.4"), []);
});

test("the shipped sheep marks its wool colours as variant drops and leaves its mutton unmarked", () => {
  assert.deepEqual(mobSourcesOf("gray_wool", "1.21.4"), [{ mob: "sheep", chance: 1, variant: true }]);
  assert.deepEqual(mobSourcesOf("mutton", "1.21.4"), [{ mob: "sheep", chance: 1 }]);
  assert.deepEqual(dropsOfMob("cow", "1.21.4").some((drop) => "variant" in drop), false);
});

test("the ranked sources of a variant drop carry no variant mark", () => {
  const [source] = rankedMobSources("gray_wool", "1.21.4", "overworld", nothingLoaded);
  assert.deepEqual(source, { mob: "sheep", chance: 1, spawnsInDimension: true, loaded: 0 });
  assert.equal("variant" in source!, false);
});

test("the shipped data tells a drop's share of its pool, not the pool's chance", () => {
  // Every 1.21.4 table that gives a carrot draws it from a pool of three.
  assert.deepEqual([...new Set(mobSourcesOf("carrot", "1.21.4").map((source) => source.chance))], [0.008333]);
  assert.equal(dropsOfMob("guardian", "1.21.4").find((drop) => drop.item === "cod")?.chance, 0.4);
});

const names = (sources: readonly { readonly mob: string }[]) => sources.map((source) => source.mob);
const nothingLoaded = () => 0;

test("sources are ranked by loaded nearby, then spawning in the bot's dimension, then chance, then name", () => {
  // Live run 15: porkchop was hunted from hoglin (a Nether mob) before pig, salmon from polar_bear.
  assert.equal(rankedMobSources("porkchop", "1.21.4", "overworld", nothingLoaded)[0]?.mob, "pig");
  assert.equal(rankedMobSources("porkchop", "1.21.4", "the_nether", nothingLoaded)[0]?.mob, "hoglin");
  const overworld = rankedMobSources("porkchop", "1.21.4", "overworld", nothingLoaded);
  assert.deepEqual(overworld.find((source) => source.mob === "hoglin"), { mob: "hoglin", chance: overworld.find((source) => source.mob === "hoglin")!.chance, spawnsInDimension: false, loaded: 0 });
  assert.equal(overworld.find((source) => source.mob === "pig")?.spawnsInDimension, true);
});

test("a loaded mob beats a likelier one; with none loaded, spawning here, then chance, then name decide", () => {
  const salmon = (loaded: (mob: string) => number) => names(rankedMobSources("salmon", "1.21.4", "overworld", loaded));
  assert.deepEqual(salmon((mob) => (mob === "salmon" ? 2 : 0)).slice(0, 1), ["salmon"]);
  assert.ok(salmon((mob) => (mob === "polar_bear" ? 1 : 0))[0] === "polar_bear");
  const none = rankedMobSources("salmon", "1.21.4", "overworld", nothingLoaded);
  // A polar bear gives salmon one kill in four, a salmon every time: chance decides before the name.
  assert.deepEqual(names(none), ["salmon", "polar_bear"]);
  assert.deepEqual(none.map((source) => source.loaded), [0, 0]);
  assert.deepEqual(names(rankedMobSources("rotten_flesh", "1.21.4", "overworld", nothingLoaded)).slice(0, 4), ["drowned", "husk", "zombie", "zombie_villager"], "equal chances go by name");
});

test("no dimension known ranks by loaded, then chance, then name", () => {
  assert.deepEqual(names(rankedMobSources("white_wool", "1.21.4", undefined, nothingLoaded)), ["sheep"]);
});

const registry = minecraftData("1.21.4");

/** The living-way stubs of `mobNotItemAnswer`: a farm animal with its food tag, one with none, and a mob that is no farm animal. */
const FARM_WITH_FOOD = () => ({ use: true, food: true });
const FARM_NO_FOOD = () => ({ use: true, food: false });
const NOT_FARM = () => ({ use: false, food: false });

test("an unknown item that is a mob answers with its drops; any other unknown name gets its closest item ids", () => {
  // Live run 15: `get 1 cow` was answered `closest: cow_spawn_egg, bow, cod`.
  assert.equal(mobNotItemAnswer("cow", registry.entitiesByName, "1.21.4", FARM_WITH_FOOD), "cow is a mob, not an item: alive: lead_animals or breed_animals with its food, use_on_animals; killed it drops beef, leather (get_items beef hunts it)");
  assert.equal(mobNotItemAnswer("moon_rock", registry.entitiesByName, "1.21.4", FARM_WITH_FOOD), null);
  assert.equal(mobNotItemAnswer("allay", registry.entitiesByName, "1.21.4", NOT_FARM), "allay is a mob, not an item");
  const names = Object.keys(registry.itemsByName);
  assert.match(unknownItemAnswer("cow", names, registry.entitiesByName, "1.21.4", FARM_WITH_FOOD), /^cow is a mob, not an item: alive: lead_animals/u);
  assert.equal(unknownItemAnswer("raw_beef", names, registry.entitiesByName, "1.21.4", FARM_WITH_FOOD), "raw_beef (closest: beef, cooked_beef)");
});

test("a mob that is no farm animal keeps the old text; a farm animal the living test says is not alive-usable (cow) keeps it too", () => {
  assert.equal(mobNotItemAnswer("zombie", registry.entitiesByName, "1.21.4", NOT_FARM), "zombie is a mob, not an item: it drops rotten_flesh, carrot, iron_ingot, potato (get_items rotten_flesh hunts it)");
  assert.equal(mobNotItemAnswer("cow", registry.entitiesByName, "1.21.4", NOT_FARM), "cow is a mob, not an item: it drops beef, leather (get_items beef hunts it)");
});

test("a farm animal's refusal names the living way first (its food, or use_on_animals alone), then its killed drops in chance order", () => {
  // rabbit drops rabbit (1), rabbit_hide (1), rabbit_foot (0.1): chance first, then by name. sheep: its food form, the drops
  // start with its wool. donkey has no food tag in the data, so the use form alone.
  const cases: readonly { mob: string; living: LivingWaysOf; answer: string | RegExp }[] = [
    { mob: "rabbit", living: FARM_WITH_FOOD, answer: "rabbit is a mob, not an item: alive: lead_animals or breed_animals with its food, use_on_animals; killed it drops rabbit, rabbit_hide, rabbit_foot (get_items rabbit hunts it)" },
    { mob: "sheep", living: FARM_WITH_FOOD, answer: /^sheep is a mob, not an item: alive: lead_animals or breed_animals with its food, use_on_animals; killed it drops black_wool, /u },
    { mob: "donkey", living: FARM_NO_FOOD, answer: "donkey is a mob, not an item: alive: use_on_animals; killed it drops leather (get_items leather hunts it)" },
  ];
  for (const { mob, living, answer } of cases) {
    const text = mobNotItemAnswer(mob, registry.entitiesByName, "1.21.4", living) ?? "";
    if (typeof answer === "string") assert.equal(text, answer, mob);
    else assert.match(text, answer, mob);
  }
});

test("the alive clause of every farm animal with a food tag ends within 160 characters after the 61-character unknown-item prefix", () => {
  const prefix = "[UNKNOWN_CRAFT_ITEMS] Minecraft has no registry items named: ";
  const items = Object.keys(registry.itemsByName);
  const tagsOfItem = (item: string) => itemTagsOf(item, "1.21.4");
  // Farm animals only: a hostile animal (a hoglin is registry `animal`, category "Hostile mobs" as `isHostileSpecies` reads it)
  // gets no alive clause, so it is not in this set.
  const withFood = Object.values(registry.entitiesByName)
    .filter((entity) => entity.type === "animal" && entity.category !== "Hostile mobs" && foodTagOf(entity.name, items, tagsOfItem) !== null)
    .map((entity) => entity.name);
  assert.ok(withFood.length > 0);
  for (const name of withFood) {
    const answer = mobNotItemAnswer(name, registry.entitiesByName, "1.21.4", FARM_WITH_FOOD) ?? "";
    assert.notEqual(answer.indexOf("use_on_animals"), -1, `${name}: no alive clause`);
    const clauseEnd = prefix.length + answer.indexOf("use_on_animals") + "use_on_animals".length;
    // The bound is inclusive: the longest clause may end exactly at 160.
    assert.ok(clauseEnd <= 160, `${name}: its alive clause ends at ${clauseEnd}`);
  }
});
