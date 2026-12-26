import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { itemOf } from "../test-support/fake-bot/fake-inventory.js";
import { createMinecraftRuntime } from "../runtime/minecraft-runtime.js";
import { attachPickupTotals, pickupTotalsOf, type PickedUp } from "./pickup-totals.js";

const DROP = { x: 2.5, y: 64, z: 0.5 };

/** The totals without their session id, which only has to differ between connections. */
const withoutSession = (picked: PickedUp) => {
  const { session: _session, ...rest } = picked;
  return rest;
};

test("a whole stack of 3 cobblestone the bot takes reads as cobblestone 3", () => {
  const { bot, entities } = createFakeBot();
  const totals = attachPickupTotals(bot);
  const drop = entities.spawn({ name: "item", position: DROP, item: { name: "cobblestone", count: 3 } });
  entities.takenBy(bot.entity, drop, 3);
  assert.deepEqual(withoutSession(totals.read()), { complete: true, items: { cobblestone: 3 } });
});

test("a pickup by another collector leaves the bot's totals unchanged", () => {
  const { bot, entities } = createFakeBot();
  const totals = attachPickupTotals(bot);
  const drop = entities.spawn({ name: "item", position: DROP, item: { name: "cobblestone", count: 3 } });
  const zombie = entities.spawn({ name: "zombie", position: { x: 4.5, y: 64, z: 0.5 } });
  entities.takenBy(zombie, drop, 1);
  assert.deepEqual(withoutSession(totals.read()), { complete: true, items: {} });
});

test("two pickups of separate stacks add up per item", () => {
  const { bot, entities } = createFakeBot();
  const totals = attachPickupTotals(bot);
  const first = entities.spawn({ name: "item", position: DROP, item: { name: "cobblestone", count: 1 } });
  const second = entities.spawn({ name: "item", position: DROP, item: { name: "cobblestone", count: 2 } });
  entities.takenBy(bot.entity, first, 1);
  entities.takenBy(bot.entity, second, 2);
  assert.deepEqual(withoutSession(totals.read()), { complete: true, items: { cobblestone: 3 } });
});

test("a stack already on the ground when the observer attaches is counted by its name", () => {
  const { bot, entities } = createFakeBot();
  const drop = entities.spawn({ name: "item", position: DROP, item: { name: "dirt", count: 1 } });
  const totals = attachPickupTotals(bot);
  entities.takenBy(bot.entity, drop, 1);
  assert.deepEqual(withoutSession(totals.read()), { complete: true, items: { dirt: 1 } });
});

test("a pickup of an item whose name the observer never read leaves complete false", () => {
  const { bot } = createFakeBot();
  const totals = attachPickupTotals(bot);
  bot._client.emit("collect", { collectedEntityId: 999, collectorEntityId: bot.entity.id, pickupItemCount: 1 });
  assert.equal(totals.read().complete, false);
  assert.deepEqual(totals.read().items, {});
});

test("picking up an experience orb adds no item and leaves complete true", () => {
  const { bot, entities } = createFakeBot();
  const totals = attachPickupTotals(bot);
  const orb = entities.spawn({ name: "experience_orb", position: DROP });
  bot._client.emit("collect", { collectedEntityId: orb.id, collectorEntityId: bot.entity.id, pickupItemCount: 1 });
  assert.deepEqual(withoutSession(totals.read()), { complete: true, items: {} });
});

test("a collect with no count the bot took is ignored", () => {
  const { bot, entities } = createFakeBot();
  const totals = attachPickupTotals(bot);
  const drop = entities.spawn({ name: "item", position: DROP, item: { name: "cobblestone", count: 3 } });
  bot._client.emit("collect", { collectedEntityId: drop.id, collectorEntityId: bot.entity.id, pickupItemCount: 0 });
  assert.deepEqual(withoutSession(totals.read()), { complete: true, items: {} });
});

test("a bag with no empty slot leaves complete false for good, even once a slot frees", () => {
  const { bot } = createFakeBot({ carried: { dirt: 35 * 64 } });
  const totals = attachPickupTotals(bot);
  assert.equal(totals.read().complete, true);
  const emptySlot = Array.from({ length: bot.inventory.inventoryEnd - bot.inventory.inventoryStart }, (_, index) => bot.inventory.inventoryStart + index)
    .find((slot) => bot.inventory.slots[slot] === null)!;
  bot.inventory.updateSlot(emptySlot, itemOf(bot.registry, "dirt", 1));
  assert.equal(totals.read().complete, false);
  bot.inventory.updateSlot(emptySlot, null as never);
  assert.equal(totals.read().complete, false);
});

test("a new connection starts a new session with no items and complete true", () => {
  const { bot, entities } = createFakeBot();
  const totals = attachPickupTotals(bot);
  const drop = entities.spawn({ name: "item", position: DROP, item: { name: "cobblestone", count: 3 } });
  entities.takenBy(bot.entity, drop, 3);
  const before = totals.read();
  bot.emit("login");
  const after = totals.read();
  assert.notEqual(after.session, before.session);
  assert.deepEqual(withoutSession(after), { complete: true, items: {} });
});

test("a new connection forgets the item names of the last one", () => {
  const { bot, entities } = createFakeBot();
  const totals = attachPickupTotals(bot);
  const drop = entities.spawn({ name: "item", position: DROP, item: { name: "cobblestone", count: 3 } });
  bot.emit("login");
  entities.takenBy(bot.entity, drop, 3);
  assert.equal(totals.read().complete, false);
  assert.deepEqual(totals.read().items, {});
});

test("dispose removes every listener the observer added and forgets the bot", () => {
  const { bot } = createFakeBot();
  const counts = () => [
    bot.listenerCount("itemDrop"),
    bot.listenerCount("entityGone"),
    bot.listenerCount("login"),
    bot.inventory.listenerCount("updateSlot"),
    bot._client.listenerCount("collect"),
  ];
  const before = counts();
  const totals = attachPickupTotals(bot);
  assert.equal(pickupTotalsOf(bot), totals);
  totals.dispose();
  assert.deepEqual(counts(), before);
  assert.equal(pickupTotalsOf(bot), undefined);
});

test("the runtime attaches the pickup observer to its bot and closes it with the runtime", async () => {
  const { bot } = createFakeBot();
  const options = { botData: { storage: { kind: "temporary" as const }, identity: { worldId: "pickups", scope: { kind: "bot" as const, botId: "bot" } } } };
  const runtime = await createMinecraftRuntime(bot, options);
  try {
    assert.notEqual(pickupTotalsOf(bot), undefined);
  } finally {
    await runtime.close();
  }
  assert.equal(pickupTotalsOf(bot), undefined);
});
