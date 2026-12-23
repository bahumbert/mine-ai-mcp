import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { foodFacts } from "./foods.js";

test("foodFacts lists each food the automatic eaters may choose with its points and the cooked form it smelts into", () => {
  const { bot } = createFakeBot({ version: "1.21.4" });
  const foods = new Map(foodFacts(bot).map((food) => [food.name, food]));
  assert.deepEqual(foods.get("beef"), { name: "beef", points: 3, cooksInto: { name: "cooked_beef", points: 8 } });
  assert.deepEqual(foods.get("bread"), { name: "bread", points: 5, cooksInto: null });
  assert.deepEqual(foods.get("cooked_beef"), { name: "cooked_beef", points: 8, cooksInto: null }, "a cooked food cooks into nothing");
});

test("foodFacts leaves out the foods the automatic eaters avoid, such as rotten flesh", () => {
  const { bot } = createFakeBot({ version: "1.21.4" });
  const names = foodFacts(bot).map((food) => food.name);
  assert.equal(names.includes("rotten_flesh"), false, "avoided_food is not auto-edible");
  assert.equal(names.includes("beef"), true, "a food no family excludes is listed");
});

test("foodFacts sorts the foods by points, best first, then by name", () => {
  const { bot } = createFakeBot({ version: "1.21.4" });
  const foods = foodFacts(bot);
  assert.ok(foods.length > 2);
  for (let index = 1; index < foods.length; index++) {
    const [before, after] = [foods[index - 1]!, foods[index]!];
    const inOrder = before.points > after.points || (before.points === after.points && before.name.localeCompare(after.name) < 0);
    assert.ok(inOrder, `${before.name} (${before.points}) comes before ${after.name} (${after.points})`);
  }
});
