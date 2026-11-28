import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, itemOf } from "../../test-support/fake-bot/index.js";
import { familyIndexOf } from "../../world/item-families.js";
import { compareUpgradePriority, toolUpgrade } from "./tool-upgrade.js";

test("tool upgrades follow carried tiers and registry harvest capability", () => {
  const rows = [
    [{ stone_pickaxe: 1, iron_axe: 1, iron_shovel: 1 }, "pickaxe", "stone_pickaxe", "iron_pickaxe", "lags", 12],
    [{ stone_pickaxe: 1, stone_axe: 1, stone_shovel: 1 }, "pickaxe", "stone_pickaxe", "iron_pickaxe", "same", 12],
    [{ golden_axe: 1, stone_pickaxe: 1 }, "axe", "golden_axe", "wooden_axe", "lags", 0],
    [{ stone_axe: 1, stone_pickaxe: 1 }, "pickaxe", "stone_pickaxe", "iron_pickaxe", "same", 12],
    [{ netherite_pickaxe: 1, iron_axe: 1 }, "axe", "iron_axe", "diamond_axe", "unknown", 0],
    [{ stone_pickaxe: 1 }, "pickaxe", "stone_pickaxe", "iron_pickaxe", "unknown", 12],
    [{ wooden_pickaxe: 1 }, "pickaxe", "wooden_pickaxe", "stone_pickaxe", "unknown", 75],
    [{ wooden_axe: 1, stone_pickaxe: 1, iron_shovel: 1 }, "axe", "wooden_axe", "stone_axe", "lags", 0],
    [{ stone_pickaxe: 1, stone_shovel: 1, iron_axe: 1 }, "pickaxe", "stone_pickaxe", "iron_pickaxe", "lags", 12],
  ] as const;
  for (const [carried, kind, item, next, tier, harvestGain] of rows) {
    const { bot } = createFakeBot({ carried });
    const result = toolUpgrade(bot) as { class: string; item: string; next: string; tier: string; harvestGain: number; ingredients: string[] };
    assert.deepEqual([result?.class, result?.item, result?.next, result?.tier, result?.harvestGain], [kind, item, next, tier, harvestGain]);
    assert.ok(result.ingredients.length > 0);
    if (next === "iron_pickaxe") assert.ok(result.ingredients.includes("iron_ingot") && result.ingredients.includes("stick"));
    if (item === "golden_axe") assert.deepEqual(result.ingredients, ["pale_oak_planks", "stick"]);
  }
});

test("ties use registry durability and id, while absent upgrades return null", () => {
  const { bot } = createFakeBot({ carried: { stone_axe: 1, stone_shovel: 1 } });
  const result = toolUpgrade(bot) as { class: string; harvestGain: number };
  assert.equal(result.class, "shovel");
  assert.equal(result.harvestGain, 0);
  const index = familyIndexOf(bot);
  assert.deepEqual(["pickaxe", "axe", "shovel"].map((kind) =>
    index.harvestCapability(`iron_${kind}`) - index.harvestCapability(`stone_${kind}`)), [12, 0, 0]);
  assert.ok(index.compareRank({ name: "wooden_pickaxe" }, { name: "golden_pickaxe" }, "pickaxe") < 0);
  assert.equal(toolUpgrade(createFakeBot({ carried: { diamond_pickaxe: 1 } }).bot), null);
  assert.equal(toolUpgrade(createFakeBot().bot), null);
});

test("inventory changes invalidate the memo", () => {
  const { bot } = createFakeBot({ carried: { stone_pickaxe: 1 } });
  const first = toolUpgrade(bot);
  assert.strictEqual(toolUpgrade(bot), first);
  bot.inventory.updateSlot(10, itemOf(bot.registry, "iron_axe"));
  assert.notStrictEqual(toolUpgrade(bot), first);
});

test("equal tier and harvest gain prefer durability, then registry id", () => {
  const base = { gap: 0, gain: 0, durability: 10, id: 2 };
  assert.ok(compareUpgradePriority({ ...base, durability: 20 }, base) < 0);
  assert.ok(compareUpgradePriority(base, { ...base, durability: 20 }) > 0);
  assert.ok(compareUpgradePriority({ ...base, id: 1 }, base) < 0);
  assert.ok(compareUpgradePriority(base, { ...base, id: 1 }) > 0);
});
