// The living ways of a mob name, for this bot's registry: a farm animal is alive by use, one with a food tag also by food.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { livingWaysOf } from "./protected-animals.js";

test("livingWaysOf: a farm animal with a food tag is alive by food and by use; a donkey (no food tag) by use alone; a hostile hoglin, a zombie, an allay and an unknown name neither", () => {
  const { bot } = createFakeBot({ version: "1.21.4" });
  const living = livingWaysOf(bot);
  assert.deepEqual(living("cow"), { use: true, food: true });
  assert.deepEqual(living("donkey"), { use: true, food: false });
  assert.deepEqual(living("hoglin"), { use: false, food: false });
  assert.deepEqual(living("zombie"), { use: false, food: false });
  assert.deepEqual(living("allay"), { use: false, food: false });
  assert.deepEqual(living("no_such_mob"), { use: false, food: false });
});
