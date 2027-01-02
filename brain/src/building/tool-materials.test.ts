// What a stone tool can be made of, read from the game's recipes.
import assert from "node:assert/strict";
import test from "node:test";
import { headMaterials } from "./tool-materials.ts";

const byItem = (toolClass: string) => [...headMaterials(toolClass)].sort((left, right) => left.item.localeCompare(right.item));

test("a stone tool takes any one of the three stones its recipes name, as many as its own recipe, and the stick is not one of them", () => {
  for (const [toolClass, count] of [["pickaxe", 3], ["shovel", 1], ["hoe", 2]] as const) {
    assert.deepEqual(byItem(toolClass), ["blackstone", "cobbled_deepslate", "cobblestone"].map((item) => ({ item, count })), toolClass);
  }
});

test("a class with no stone tool has no material", () => {
  assert.deepEqual(headMaterials("shears"), []);
});
