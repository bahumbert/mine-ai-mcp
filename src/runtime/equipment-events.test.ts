import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, itemOf } from "../test-support/fake-bot/index.js";
import { SqlBotData, readNotificationSummary } from "../bot-data/index.js";
import { readRecentEvents } from "../actions/read-recent-events/read-recent-events.js";
import { captureStderr, settleWrites } from "../test-support/stderr.js";
import { observeEquipmentEvents } from "./equipment-events.js";

function fixture() {
  const { bot, inventory } = createFakeBot();
  const data = SqlBotData.create({ storage: { kind: "temporary" },
    identity: { worldId: "equipment-events", scope: { kind: "bot", botId: bot.username } } });
  /** Put `name` in `slot` with `usedPercent` of its durability used (the version's maximum: 336 for a shield), or empty it. */
  const put = (slot: number, usedPercent: number | null, name = "shield") => {
    // Prismarine's typings forget that a slot the server empties takes null.
    if (usedPercent === null) return inventory.updateSlot(slot, null as never);
    const item = itemOf(bot.registry, name);
    item.durabilityUsed = Math.round((item.maxDurability * usedPercent) / 100);
    inventory.updateSlot(slot, item);
  };
  return { bot, data, put, read: async () => (await readRecentEvents(data, bot.username, 50)).events };
}

test("low durability notifies once, follows moves, and rearms after repair", async () => {
  const { bot, data, put, read } = fixture();
  put(45, 74);
  const stop = observeEquipmentEvents(bot, data);
  try {
    assert.equal((await read()).length, 0);
    put(45, 75); await Promise.resolve();
    assert.equal((await readNotificationSummary(data, bot.username)).unreadCount, 1);
    const [event] = await read();
    assert.equal(event?.type, "equipment_low_durability");
    // A quarter of a shield's 336 left.
    assert.equal(event?.payload && "remaining" in event.payload && event.payload.remaining, 84);
    put(45, 76); await Promise.resolve();
    put(10, 76); put(45, null); await Promise.resolve();
    put(45, 76); put(10, null); await Promise.resolve();
    assert.equal((await read()).length, 0, "damage and inventory transfers are not new warnings");
    put(45, 20); await Promise.resolve();
    put(45, 75); await Promise.resolve();
    assert.equal((await read()).length, 1, "a repaired item can cross the threshold again");
  } finally { stop(); data.close(); }
});

test("already worn equipment warns once; swapping two identical tools preserves warnings", async () => {
  const { bot, data, put, read } = fixture();
  put(36, 80, "iron_sword"); put(10, 0, "iron_sword");
  const stop = observeEquipmentEvents(bot, data);
  try {
    assert.equal((await read()).length, 1);
    put(36, 0, "iron_sword"); put(10, 80, "iron_sword"); await Promise.resolve();
    assert.equal((await read()).length, 0);
  } finally { stop(); data.close(); }
});

test("only our native break statuses create break notices, including after slot removal", async () => {
  const { bot, data, put, read } = fixture();
  put(45, 99);
  const stop = observeEquipmentEvents(bot, data);
  try {
    await read();
    put(45, null); await Promise.resolve();
    assert.equal((await read()).length, 0, "removal alone is not a break");
    bot._client.emit("entity_status", { entityId: bot.entity.id + 1, entityStatus: 48 });
    bot._client.emit("entity_status", { entityId: bot.entity.id, entityStatus: 29 });
    assert.equal((await read()).length, 0);
    bot._client.emit("entity_status", { entityId: bot.entity.id, entityStatus: 48 });
    const [event] = await read();
    assert.equal(event?.type, "equipment_broken");
    assert.equal(event?.summary, "shield broke.");
    for (const [status, slot, name] of [[47, 36, "iron_sword"], [49, 5, "iron_helmet"],
      [50, 6, "iron_chestplate"], [51, 7, "iron_leggings"], [52, 8, "iron_boots"]] as const) {
      put(slot, 99, name); await Promise.resolve(); await read();
      bot._client.emit("entity_status", { entityId: bot.entity.id, entityStatus: status });
      assert.equal((await read())[0]?.summary, `${name} broke.`);
    }
  } finally { stop(); data.close(); }
});

test("disposal detaches listeners and prevents queued database writes", async () => {
  const { bot, data, put, read } = fixture();
  const slots = bot.inventory.listenerCount("updateSlot");
  const statuses = bot._client.listenerCount("entity_status");
  const stop = observeEquipmentEvents(bot, data);
  put(45, 90);
  stop(); stop();
  await Promise.resolve();
  assert.equal((await read()).length, 0);
  assert.equal(bot.inventory.listenerCount("updateSlot"), slots);
  assert.equal(bot._client.listenerCount("entity_status"), statuses);
  data.close();
});

// A post runs through the store's `run`, so the failure is a rejected run, as a full disk gives it.
const diskFull = () => Promise.reject(new Error("database or disk is full"));

test("a failing low-durability write inside the queued scan does not throw", async (t) => {
  const { bot, data, put, read } = fixture();
  const stderr = captureStderr(t);
  const stop = observeEquipmentEvents(bot, data);
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => void uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  try {
    const failing = t.mock.method(data, "run", diskFull);
    put(45, 75);
    await settleWrites();
    assert.deepEqual(uncaught, [], "the microtask scan does not end the host");
    assert.equal(failing.mock.callCount(), 1);
    assert.equal(stderr.length, 1, "the lost write leaves one line");
    assert.match(stderr[0] ?? "", /^\[minecraft-bot-data\] recordEvent failed: /);
    failing.mock.restore();
    put(45, 20);
    await settleWrites();
    put(45, 76);
    await settleWrites();
    assert.equal((await read()).length, 1, "the next scan still records once the store works again");
  } finally {
    process.off("uncaughtException", onUncaught);
    stop();
    data.close();
  }
});

test("an entity_status packet with a failing write does not throw out of the packet listener", async (t) => {
  const { bot, data, put } = fixture();
  const stderr = captureStderr(t);
  put(45, 99);
  const stop = observeEquipmentEvents(bot, data);
  try {
    t.mock.method(data, "run", diskFull);
    assert.doesNotThrow(() => bot._client.emit("entity_status", { entityId: bot.entity.id, entityStatus: 48 }));
    await settleWrites();
    assert.equal(stderr.length, 1, "the lost write leaves one line");
    assert.match(stderr[0] ?? "", /^\[minecraft-bot-data\] recordEvent failed: /);
  } finally { stop(); data.close(); }
});

test("a low-durability item already worn at attach, with a failing write, does not throw out of the attach", async (t) => {
  const { bot, data, put } = fixture();
  captureStderr(t);
  put(45, 80);
  t.mock.method(data, "run", diskFull);
  let stop = () => {};
  assert.doesNotThrow(() => { stop = observeEquipmentEvents(bot, data); });
  stop(); data.close();
});
