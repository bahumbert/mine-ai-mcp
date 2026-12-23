// What the batch text says of an item a deposit or withdrawal did not move whole: its own error, and a worn item as worn.
import assert from "node:assert/strict";
import test from "node:test";
import { scene } from "../../test-support/use-container-scene.js";

const WORN_CHESTPLATE =
  "[CONTAINER_ITEM_WORN] iron_chestplate is worn in the torso slot, and a worn item is never stored: leave it out of this call.";

test("a deposit of a chestplate the bot wears says it is worn, in the batch text's brackets", async (t) => {
  const { use, bot, settled } = scene(t, { block: "barrel", carried: { iron_chestplate: 1 } });
  await settled(bot.equip(bot.inventory.items().find(({ name }) => name === "iron_chestplate")!, "torso"));
  const result = await use({ operation: "deposit", x: 1, y: 64, z: 1, items: [{ itemName: "iron_chestplate", count: 1 }] });

  assert.equal(result.status, "failed");
  if (!("error" in result)) assert.fail("expected a refusal with an error");
  assert.equal(result.error, `[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: iron_chestplate 0/1 (${WORN_CHESTPLATE}).`);
});

test("a deposit beside a worn chestplate stores the cobblestone, which carries no bracket", async (t) => {
  const { use, bot, settled } = scene(t, { block: "barrel", carried: { iron_chestplate: 1, cobblestone: 64 } });
  await settled(bot.equip(bot.inventory.items().find(({ name }) => name === "iron_chestplate")!, "torso"));
  const result = await use({
    operation: "deposit",
    x: 1,
    y: 64,
    z: 1,
    items: [
      { itemName: "iron_chestplate", count: 1 },
      { itemName: "cobblestone", count: 64 },
    ],
  });

  assert.equal(result.status, "partial");
  if (!("error" in result)) assert.fail("expected a partial result with an error");
  assert.equal(result.error, `[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: iron_chestplate 0/1 (${WORN_CHESTPLATE}), cobblestone 64/64.`);
});

test("a deposit of an item the bot does not carry puts its shortage text in the batch brackets", async (t) => {
  const { use } = scene(t, { block: "barrel", carried: { cobblestone: 10 } });
  const result = await use({ operation: "deposit", x: 1, y: 64, z: 1, items: [{ itemName: "iron_helmet", count: 1 }] });

  assert.equal(result.status, "failed");
  if (!("error" in result)) assert.fail("expected a refusal with an error");
  assert.equal(
    result.error,
    "[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: iron_helmet 0/1 ([CONTAINER_DEPOSIT_SHORTAGE] Only iron_helmet x0 was available; requested x1.).",
  );
});

test("a deposit of a worn chestplate with a spare stores the spare, and the shortage is not called worn", async (t) => {
  const { use, bot, settled } = scene(t, { block: "barrel", carried: { iron_chestplate: 2 } });
  await settled(bot.equip(bot.inventory.items().find(({ name }) => name === "iron_chestplate")!, "torso"));
  const result = await use({ operation: "deposit", x: 1, y: 64, z: 1, items: [{ itemName: "iron_chestplate", count: 2 }] });

  assert.equal(result.status, "partial");
  if (!("error" in result)) assert.fail("expected a partial result with an error");
  assert.equal(
    result.error,
    "[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: iron_chestplate 1/2 ([CONTAINER_DEPOSIT_SHORTAGE] Only iron_chestplate x1 was available; requested x2.).",
  );
});

test("a withdrawal of a chestplate the bot wears and the barrel lacks is a withdrawal shortage, not a worn refusal", async (t) => {
  const { use, bot, settled } = scene(t, { block: "barrel", carried: { iron_chestplate: 1 } });
  await settled(bot.equip(bot.inventory.items().find(({ name }) => name === "iron_chestplate")!, "torso"));
  const result = await use({ operation: "withdraw", x: 1, y: 64, z: 1, items: [{ itemName: "iron_chestplate", count: 1 }] });

  assert.equal(result.status, "failed");
  if (!("error" in result)) assert.fail("expected a refusal with an error");
  assert.equal(
    result.error,
    "[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: iron_chestplate 0/1 ([CONTAINER_WITHDRAW_SHORTAGE] Only iron_chestplate x0 was available; requested x1.).",
  );
});
