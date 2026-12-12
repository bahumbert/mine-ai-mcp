import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, itemOf } from "../../test-support/fake-bot/index.js";
import { planCraftingFromInventory } from "../../utils/craft-plan.js";
import { armourNext } from "./armour-next.js";

const armourOut = (bot: ReturnType<typeof createFakeBot>["bot"]) => armourNext(bot).map(({ slot, item, table, missing }) => ({ slot, item, table, missing }));

test("empty bag: the cheapest leather piece, the count read from the registry recipe, a table needed", () => {
  const { bot } = createFakeBot({ carried: {} });
  assert.deepEqual(armourOut(bot), [{ slot: "feet", item: "leather_boots", table: true, missing: [{ item: "leather", count: 4 }] }]);
});

test("3 leather carried: the piece that is 1 leather short", () => {
  const { bot } = createFakeBot({ carried: { leather: 3 } });
  assert.deepEqual(armourOut(bot), [{ slot: "feet", item: "leather_boots", table: true, missing: [{ item: "leather", count: 1 }] }]);
});

test("3 leather and a crafting table carried: the same piece, no table needed (table false)", () => {
  const { bot } = createFakeBot({ carried: { leather: 3, crafting_table: 1 } });
  assert.deepEqual(armourOut(bot), [{ slot: "feet", item: "leather_boots", table: false, missing: [{ item: "leather", count: 1 }] }]);
});

test("2 iron ingots carried and no leather: the iron piece 2 short", () => {
  const { bot } = createFakeBot({ carried: { iron_ingot: 2 } });
  assert.deepEqual(armourOut(bot), [{ slot: "feet", item: "iron_boots", table: true, missing: [{ item: "iron_ingot", count: 2 }] }]);
});

test("a ready piece: empty", () => {
  const { bot } = createFakeBot({ carried: { leather: 4, crafting_table: 1 } });
  assert.deepEqual(armourNext(bot), []);
});

test("every slot worn: empty", () => {
  const { bot } = createFakeBot({ slots: { 5: { name: "iron_helmet" }, 6: { name: "iron_chestplate" }, 7: { name: "iron_leggings" }, 8: { name: "iron_boots" } }, carried: { iron_ingot: 9 } });
  assert.deepEqual(armourNext(bot), []);
});

// Review 2026-12-12 hide F2: the prompt shows the piece only with no armour worn (`armourSegments`), so a bot with any piece worn
// gets the empty answer before any craft plan is asked.
test("any piece worn: the empty answer and no craft plan is asked; none worn: the piece, planned as before", () => {
  const asked = (slots: Record<number, { name: string }>) => {
    const { bot } = createFakeBot({ slots, carried: { leather: 3 } });
    let calls = 0;
    const planner: typeof planCraftingFromInventory = (...args) => { calls += 1; return planCraftingFromInventory(...args); };
    return { answer: armourNext(bot, planner), calls };
  };
  for (const [name, slots] of [["head", { 5: { name: "iron_helmet" } }], ["torso", { 6: { name: "iron_chestplate" } }], ["legs", { 7: { name: "iron_leggings" } }], ["feet", { 8: { name: "iron_boots" } }]] as const) {
    assert.deepEqual(asked(slots), { answer: [], calls: 0 }, `${name} worn`);
  }
  const none = asked({});
  assert.deepEqual(none.answer.map(({ slot, item, table, missing }) => ({ slot, item, table, missing })), [{ slot: "feet", item: "leather_boots", table: true, missing: [{ item: "leather", count: 1 }] }]);
  assert.ok(none.calls > 0, "none worn: the planner is asked");
  // A piece put on after the answer was memoised ends the answer on the next read (the early return sits before the memo).
  const { bot } = createFakeBot({ carried: { leather: 3 } });
  assert.equal(armourNext(bot).length, 1);
  bot.inventory.updateSlot(bot.getEquipmentDestSlot("head"), itemOf(bot.registry, "iron_helmet", 1));
  assert.deepEqual(armourNext(bot), []);
});

test("the memo key follows the inventory", () => {
  const { bot } = createFakeBot({ carried: { leather: 3 } });
  let calls = 0;
  const planner: typeof planCraftingFromInventory = (...args) => { calls += 1; return planCraftingFromInventory(...args); };
  armourNext(bot, planner);
  assert.ok(calls > 0);
  calls = 0;
  armourNext(bot, planner);
  assert.equal(calls, 0, "unchanged bag reuses the answer");
  bot.inventory.updateSlot(9, itemOf(bot.registry, "leather", 3));
  armourNext(bot, planner);
  assert.ok(calls > 0, "a changed stack recomputes");
  calls = 0;
  bot.inventory.updateSlot(9, itemOf(bot.registry, "leather", 4));
  assert.deepEqual(armourNext(bot, planner), [], "four leather: the boots are ready now, so nothing is short");
  assert.ok(calls > 0, "the new count recomputes");
});

test("a planner that throws: empty, and the call still answers", () => {
  const { bot } = createFakeBot({ carried: { leather: 3 } });
  const throwing: typeof planCraftingFromInventory = () => { throw new Error("planner down"); };
  assert.deepEqual(armourNext(bot, throwing), []);
});
