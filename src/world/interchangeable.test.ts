// Interchangeable needs: which kind of an ingredient the bot names, and the tag that says they are one need.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../test-support/fake-bot/fake-bot.js";
import { setCarriedCount } from "../test-support/carried-counts.js";
import { interchangeableNeed } from "./interchangeable.js";

/** A bot with the named items carried (one count each) and any cells placed in the world. */
function scene(carried: Record<string, number>, cells: Record<string, string> = {}) {
  const harness = createFakeBot({ cells });
  for (const [name, total] of Object.entries(carried)) {
    setCarriedCount(harness.inventory, harness.bot.registry, harness.bot.registry.itemsByName[name]!.id, total);
  }
  return harness.bot;
}

test("one carried kind of planks is named, and the planks share the tag planks", () => {
  const bot = scene({ oak_planks: 1 });
  const need = interchangeableNeed(bot, "oak_planks", "shield");
  assert.equal(need.name, "oak_planks");
  assert.equal(need.note, " (any planks do)");
  assert.ok(need.kinds.includes("birch_planks"));
});

test("a kind with no other kind for its result has no note and names itself", () => {
  const bot = scene({ iron_ingot: 1 });
  assert.deepEqual(interchangeableNeed(bot, "iron_ingot", "shield"), { name: "iron_ingot", note: "", kinds: ["iron_ingot"] });
});

test("a shared tag with no planks in it names the other kinds, not a tag", () => {
  const bot = scene({ quartz_block: 1 });
  assert.deepEqual(interchangeableNeed(bot, "quartz_block", "quartz_slab"), {
    name: "quartz_block",
    note: " (or chiseled_quartz_block, quartz_pillar)",
    kinds: ["chiseled_quartz_block", "quartz_block", "quartz_pillar"],
  });
});

// Each row flips one line of the naming order or the 64-block bound: a flipped step turns its row red.
const naming: readonly { readonly why: string; readonly carried: Record<string, number>; readonly cells?: Record<string, string>; readonly ingredient: string; readonly named: string }[] = [
  { why: "the most carried kind beats the one the recipe lists first", carried: { oak_planks: 2, birch_planks: 1 }, ingredient: "birch_planks", named: "oak_planks" },
  { why: "a carried planks kind beats the planks made from a carried log", carried: { oak_planks: 1, spruce_log: 1 }, ingredient: "oak_planks", named: "oak_planks" },
  { why: "a carried log names the planks made from it", carried: { spruce_log: 1 }, ingredient: "oak_planks", named: "spruce_planks" },
  { why: "with nothing carried, the nearest loaded log names its planks", carried: {}, cells: { "4,64,0": "birch_log" }, ingredient: "oak_planks", named: "birch_planks" },
  { why: "the nearer of two loaded logs wins over registry order", carried: {}, cells: { "4,64,0": "birch_log", "10,64,0": "spruce_log" }, ingredient: "oak_planks", named: "birch_planks" },
  { why: "a log beyond 64 blocks is not near: the first kind in registry order is named", carried: {}, cells: { "70,64,0": "birch_log" }, ingredient: "pale_oak_planks", named: "oak_planks" },
  { why: "with nothing carried and no log near, the first kind in registry order is named, never pale oak", carried: {}, ingredient: "pale_oak_planks", named: "oak_planks" },
  { why: "a kind nobody carries is never named while another planks kind is carried", carried: { birch_planks: 3 }, ingredient: "pale_oak_planks", named: "birch_planks" },
];

for (const row of naming) {
  test(`the naming order: ${row.why}`, () => {
    const bot = scene(row.carried, row.cells);
    assert.equal(interchangeableNeed(bot, row.ingredient, "shield").name, row.named);
  });
}
