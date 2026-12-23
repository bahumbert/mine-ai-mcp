// The food an animal kind takes from its item tags, and the server's tags that replace the shipped ones.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import minecraftData from "minecraft-data";
import { type CarriedFood, carriedFood, foodsOfAnimal, foodTagOf, isFoodOf, tagsOfItemFor, temptsOfAnimal, temptTagOf } from "./animal-food.js";
import { itemTagsOf } from "./item-tags.js";
import { watchServerTags } from "./server-tags.js";

const VERSION = "1.21.4";
const tagsOf = (item: string): readonly string[] => itemTagsOf(item, VERSION);
const ITEMS = [
  "beetroot", "beetroot_seeds", "carrot", "dirt", "melon_seeds", "pitcher_pod", "potato",
  "pumpkin_seeds", "torchflower_seeds", "wheat", "wheat_seeds",
];
/** Every item of the 1.21.4 registry, in registry order (the lists `view_block_drops` passes). */
const REGISTRY_ITEMS = Object.keys(minecraftData(VERSION).itemsByName);

test("carriedFood: the first carried food counted over its stacks; a named food replaces the tag; none carried lists the foods", () => {
  const cases: readonly { what: string; animal: string; carried: readonly { name: string; count: number }[]; named?: string; expected: CarriedFood }[] = [
    { what: "chicken, seeds in two stacks", animal: "chicken", carried: [{ name: "wheat_seeds", count: 3 }, { name: "dirt", count: 3 }, { name: "wheat_seeds", count: 2 }], expected: { kind: "food", item: "wheat_seeds", count: 5 } },
    { what: "cow, seeds carried", animal: "cow", carried: [{ name: "wheat_seeds", count: 3 }], expected: { kind: "none_carried", foods: ["wheat"] } },
    { what: "cow, nothing carried", animal: "cow", carried: [], expected: { kind: "none_carried", foods: ["wheat"] } },
    { what: "mooshroom, no food tag", animal: "mooshroom", carried: [{ name: "wheat", count: 2 }], expected: { kind: "no_tag" } },
    { what: "mooshroom, wheat named", animal: "mooshroom", carried: [{ name: "wheat", count: 2 }], named: "wheat", expected: { kind: "food", item: "wheat", count: 2 } },
    { what: "cow, dirt carried, wheat named", animal: "cow", carried: [{ name: "dirt", count: 3 }], named: "wheat", expected: { kind: "none_carried", foods: ["wheat"] } },
    { what: "pig carrying carrot, potato named", animal: "pig", carried: [{ name: "carrot", count: 4 }], named: "potato", expected: { kind: "none_carried", foods: ["potato"] } },
    { what: "pig, potato carried first", animal: "pig", carried: [{ name: "potato", count: 1 }, { name: "carrot", count: 4 }], expected: { kind: "food", item: "potato", count: 1 } },
    { what: "pig, carrot carried first", animal: "pig", carried: [{ name: "carrot", count: 4 }, { name: "potato", count: 1 }], expected: { kind: "food", item: "carrot", count: 4 } },
    { what: "pig, zero-count potato first", animal: "pig", carried: [{ name: "potato", count: 0 }, { name: "carrot", count: 4 }], expected: { kind: "food", item: "carrot", count: 4 } },
  ];
  for (const { what, animal, carried, named, expected } of cases) {
    assert.deepEqual(carriedFood(animal, carried, ITEMS, tagsOf, named), expected, what);
  }
});

test("foodTagOf names the kind's food tag when an item carries it, and isFoodOf asks that tag of an item", () => {
  assert.equal(foodTagOf("cow", ITEMS, tagsOf), "cow_food");
  assert.equal(foodTagOf("mooshroom", ITEMS, tagsOf), null);
  assert.equal(isFoodOf("cow", "wheat", ITEMS, tagsOf), true);
  assert.equal(isFoodOf("cow", "dirt", ITEMS, tagsOf), false);
});

test("tagsOfItemFor reads the shipped tags until the server sends its own, then the server's answer, empty ones included", () => {
  const harness = createFakeBot({ version: VERSION });
  watchServerTags(harness.bot);
  const tagsOfItem = tagsOfItemFor(harness.bot);
  assert.ok(tagsOfItem("wheat_seeds").includes("chicken_food"));

  harness.emitTags([{ tagType: "minecraft:item", tags: [
    { tagName: "minecraft:cow_food", entries: [harness.bot.registry.itemsByName.wheat_seeds!.id] },
    { tagName: "minecraft:mooshroom_food", entries: [harness.bot.registry.itemsByName.wheat!.id] },
  ] }]);
  assert.deepEqual(tagsOfItem("wheat_seeds"), ["cow_food"]);
  // Shipped chicken food, but the server's packet does not list it: the server's empty answer stands.
  assert.deepEqual(tagsOfItem("beetroot_seeds"), []);
  assert.equal(isFoodOf("cow", "wheat_seeds", ITEMS, tagsOfItem), true);
  assert.deepEqual(carriedFood("mooshroom", [{ name: "wheat", count: 2 }], ITEMS, tagsOfItem), { kind: "food", item: "wheat", count: 2 });
});

test("temptTagOf names the kind's tempt tag when a registry item carries it, else null", () => {
  assert.equal(temptTagOf("horse", REGISTRY_ITEMS, tagsOf), "horse_tempt_items");
  assert.equal(temptTagOf("cow", REGISTRY_ITEMS, tagsOf), null, "the game ships no cow tempt tag");
  assert.equal(temptTagOf("horse", ITEMS, tagsOf), null, "no registry item of this list carries the horse's tag");
});

test("temptsOfAnimal: a kind with a tempt tag follows that tag's items, which are not its food list; without one, its food list; neither, null", () => {
  const tempts = temptsOfAnimal("horse", REGISTRY_ITEMS, tagsOf);
  assert.deepEqual(tempts, REGISTRY_ITEMS.filter((item) => tagsOf(item).includes("horse_tempt_items")), "the items the tag data gives, in registry order");
  assert.notDeepEqual(tempts, foodsOfAnimal("horse", REGISTRY_ITEMS, tagsOf), "a horse follows fewer items than it eats");
  assert.deepEqual(temptsOfAnimal("cow", REGISTRY_ITEMS, tagsOf), foodsOfAnimal("cow", REGISTRY_ITEMS, tagsOf), "no tempt tag: the food list");
  assert.equal(temptsOfAnimal("mooshroom", REGISTRY_ITEMS, tagsOf), null, "no tempt tag and no food tag");
});

test("temptsOfAnimal: a tempt tag with no food tag still gives its items, and foods are null", () => {
  const tagsWithTempt = (item: string): readonly string[] => (item === "wheat" ? ["pig_tempt_items"] : []);
  assert.deepEqual(temptsOfAnimal("pig", ["wheat", "dirt"], tagsWithTempt), ["wheat"]);
  assert.equal(foodsOfAnimal("pig", ["wheat", "dirt"], tagsWithTempt), null);
});
