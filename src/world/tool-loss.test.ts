import assert from "node:assert/strict";
import test from "node:test";
import type { Item } from "prismarine-item";
import { type FakeBot, createFakeBot } from "../test-support/fake-bot/index.js";
import { WELL_FED, flatWorld, planningStart } from "../test-support/navigation.js";
import { createMovementCatalogue } from "../navigation/movements/catalogue.js";
import { createMovementPolicy } from "../navigation/movements/policy.js";
import { observeToolTierLoss, toolLossPasses } from "./tool-loss.js";
import { watchServerTags } from "./server-tags.js";

function select(bot: FakeBot, guard: ReturnType<typeof observeToolTierLoss>, item: string) {
  guard.select(bot.registry.itemsByName[item]!.id);
}

/** The server emptying a window slot, as a set_slot with no item does. */
function clearSlot(bot: FakeBot, slot: number): void {
  (bot.inventory.updateSlot as (slot: number, item: Item | null) => void).call(bot.inventory, slot, null);
}

test("stops only when a relevant best harvest capability drops", async () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "diamond_pickaxe" }, 9: { name: "stone_pickaxe" }, 10: { name: "wooden_axe" } } });
  bot.inventory.slots[36]!.durabilityUsed = 1559;
  const guard = observeToolTierLoss(bot);
  select(bot, guard, "diamond_pickaxe");
  clearSlot(bot, 10); // unrelated axe loss
  await Promise.resolve();
  assert.equal(guard.loss(), null);
  clearSlot(bot, 36); // packet can skip the final one-durability observation
  await Promise.resolve();
  assert.equal(guard.signal.aborted, true);
  assert.equal(guard.loss()?.now.item, "stone_pickaxe");
  assert.match(guard.loss()?.reason ?? "", /diamond_pickaxe was lost.*stone_pickaxe remains/);
  guard.close();
  assert.equal(bot.registry.itemsByName.diamond_pickaxe?.maxDurability, 1561);
});

test("the loss failure names the lost family in a fixed field, and the item that remains", async () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "iron_axe" }, 9: { name: "wooden_axe" } } });
  const guard = observeToolTierLoss(bot);
  select(bot, guard, "iron_axe");
  clearSlot(bot, 36);
  await Promise.resolve();
  assert.match(guard.loss()?.reason ?? "", /^\[TOOL_TIER_LOST\] iron_axe was lost at -?\d+,-?\d+,-?\d+; family: axe; wooden_axe remains(; it had \d+ of \d+ uses left when last seen)?\.$/);
  assert.equal(guard.loss()?.class, "axe");
  guard.close();
});

test("a stone pickaxe breaking while a netherite one is carried is no loss", async () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "netherite_pickaxe" }, 9: { name: "stone_pickaxe" } } });
  const guard = observeToolTierLoss(bot);
  select(bot, guard, "netherite_pickaxe");
  clearSlot(bot, 9);
  await Promise.resolve();
  assert.equal(guard.loss(), null);
  guard.close();
});

test("an item a datapack adds to swords is a tool whose loss stops the call; in swords and hoes it is watched as the sword the snapshot files it under", async () => {
  for (const extraTag of [null, "minecraft:hoes"] as const) {
    const harness = createFakeBot({ slots: { 36: { name: "stick" } } });
    watchServerTags(harness.bot);
    const entries = [harness.bot.registry.itemsByName.stick!.id];
    harness.emitTags([{ tagType: "minecraft:item", tags: [{ tagName: "minecraft:swords", entries }, ...(extraTag ? [{ tagName: extraTag, entries }] : [])] }]);
    const guard = observeToolTierLoss(harness.bot);
    select(harness.bot, guard, "stick");
    clearSlot(harness.bot, 36);
    await Promise.resolve();
    assert.match(guard.loss()?.reason ?? "", /stick was lost.*family: sword; no sword remains/, String(extraTag));
    guard.close();
  }
});

test("a wooden pickaxe breaking while a golden one is carried is a loss (B1: golden ranks below wooden)", async () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "wooden_pickaxe" }, 9: { name: "golden_pickaxe" } } });
  const guard = observeToolTierLoss(bot);
  select(bot, guard, "wooden_pickaxe");
  clearSlot(bot, 36);
  await Promise.resolve();
  assert.match(guard.loss()?.reason ?? "", /wooden_pickaxe was lost.*family: pickaxe; golden_pickaxe remains/);
  guard.close();
});

test("material downgrade and loss of the last selected tool stop independently of harvest rank, and name what is left: the carried spare, or null", async () => {
  for (const [selected, replacement] of [["netherite_pickaxe", "diamond_pickaxe"], ["netherite_pickaxe", null], ["stone_pickaxe", "wooden_pickaxe"], ["stone_pickaxe", "golden_pickaxe"]] as const) {
    const { bot } = createFakeBot({ slots: { 36: { name: selected }, 9: replacement && { name: replacement } } });
    const guard = observeToolTierLoss(bot);
    select(bot, guard, selected);
    clearSlot(bot, 36);
    await Promise.resolve();
    assert.equal(guard.signal.aborted, true);
    assert.equal(guard.loss()?.now.item, replacement);
    assert.equal(guard.loss()?.remaining, replacement);
    guard.close();
  }
});

test("a tool considered only by speculative search is not relevant", async () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "diamond_pickaxe" }, 9: { name: "diamond_axe" } } });
  const guard = observeToolTierLoss(bot);
  const axe = bot.registry.itemsByName.diamond_axe!.id;
  const world = flatWorld();
  world.load({ x: 1, y: 63, z: 0 }, { stateId: 1, traits: { empty: false, safeToBreak: true } });
  const candidates = createMovementCatalogue().generate(planningStart({ x: 0, y: 63, z: 0 }, 0), {
    world,
    policy: createMovementPolicy({ priceBreak: () => ({ decision: { kind: "allowed" }, tool: { itemType: axe, expectedTicks: 1 } }) }),
    player: WELL_FED,
    stepField: null,
  }, { submergedAtEyes: false, onGround: true, aquaAffinity: false, effects: {}, breathesUnderWater: false, eyesWetStanding: false }).toArray();
  assert.equal(candidates.some((candidate) => candidate.step.operations.some(
    (operation) => operation.kind === "break" && operation.toolType === axe,
  )), true, "candidate generation must really consider the unused axe dig");
  // Only the route executor callback for its selected physical effect reaches the guard.
  guard.select(bot.registry.itemsByName.diamond_pickaxe!.id);
  clearSlot(bot, 9);
  await Promise.resolve();
  assert.equal(guard.loss(), null);
  guard.close();
});

test("continue mode: a later break of the carried spare leaves the first loss and what remained at it unchanged", async () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "stone_pickaxe" }, 9: { name: "wooden_pickaxe" } } });
  const guard = observeToolTierLoss(bot);
  select(bot, guard, "stone_pickaxe");
  clearSlot(bot, 36);
  await Promise.resolve();
  const first = guard.loss();
  clearSlot(bot, 9);
  await Promise.resolve();
  assert.equal(guard.loss(), first, "the observer keeps its first loss");
  assert.equal(guard.loss()?.remaining, "wooden_pickaxe", "remaining is the snapshot at the first loss");
  guard.close();
});

test("a continuing observer records successive losses of selected classes without aborting", async () => {
  const { bot } = createFakeBot({ slots: {
    36: { name: "stone_pickaxe" }, 9: { name: "wooden_pickaxe" }, 10: { name: "iron_axe" },
  } });
  const guard = observeToolTierLoss(bot, { continuing: true });
  try {
    select(bot, guard, "stone_pickaxe");
    select(bot, guard, "iron_axe");
    for (const slot of [36, 9, 10]) {
      clearSlot(bot, slot);
      await Promise.resolve();
      assert.equal(guard.signal.aborted, false);
    }
    assert.deepEqual(guard.losses().map(({ before, remaining }) => [before.item, remaining]), [
      ["stone_pickaxe", "wooden_pickaxe"], ["wooden_pickaxe", null], ["iron_axe", null],
    ]);
    assert.equal(guard.loss(), guard.losses()[0]);
    assert.equal(guard.loss()?.remaining, "wooden_pickaxe", "each loss keeps its own observation");
  } finally { guard.close(); }
});

test("a selected tool moving through Mineflayer's inventory cursor is not lost", async () => {
  const { bot } = createFakeBot({ slots: { 9: { name: "diamond_pickaxe" } } });
  const window = bot.inventory;
  const diamond = window.slots[9]!;
  const guard = observeToolTierLoss(bot);
  guard.select(bot.registry.itemsByName.diamond_pickaxe!.id);

  // Exercise the pinned prismarine-windows implementation: swapSelectedItem
  // emits updateSlot before it assigns selectedItem.
  const swapSelectedItem = Reflect.get(window, "swapSelectedItem") as (...args: unknown[]) => void;
  Reflect.apply(swapSelectedItem, window, [9, diamond]);
  await Promise.resolve();
  assert.equal(guard.loss(), null, "source-slot removal while the item is on the cursor is a transfer");

  Reflect.apply(swapSelectedItem, window, [36, null]);
  await Promise.resolve();
  assert.equal(guard.loss(), null, "destination-slot placement completes the normal equip");
  guard.close();
});

test("a passed loss is recorded and watching goes on against the new best tool; the first loss that does not pass aborts", async () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "stone_pickaxe" }, 9: { name: "wooden_pickaxe" }, 10: { name: "wooden_axe" } } });
  const guard = observeToolTierLoss(bot, { passes: (loss) => loss.remaining !== null });
  select(bot, guard, "stone_pickaxe");
  clearSlot(bot, 36);
  await Promise.resolve();
  assert.equal(guard.signal.aborted, false, "a passed loss does not abort");
  assert.equal(guard.loss()?.remaining, "wooden_pickaxe");
  clearSlot(bot, 10);
  await Promise.resolve();
  assert.equal(guard.signal.aborted, false, "a loss of another class is not relevant");
  clearSlot(bot, 9);
  await Promise.resolve();
  assert.equal(guard.signal.aborted, true, "the loss that does not pass aborts");
  assert.deepEqual(guard.losses().map(({ before, remaining }) => [before.item, remaining]), [
    ["stone_pickaxe", "wooden_pickaxe"], ["wooden_pickaxe", null],
  ]);
  guard.close();
});

test("a loss passes only when the request's blocks need no tool, and never under continue", async () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "stone_pickaxe" }, 9: { name: "wooden_pickaxe" } } });
  const guard = observeToolTierLoss(bot);
  select(bot, guard, "stone_pickaxe");
  clearSlot(bot, 36);
  await Promise.resolve();
  const loss = guard.loss()!;
  guard.close();
  assert.equal(toolLossPasses(bot, "stop", ["dirt"])(loss), true);
  assert.equal(toolLossPasses(bot, "stop", ["dirt", "stone"])(loss), false, "one target that needs a tool stops the run");
  assert.equal(toolLossPasses(bot, "continue", ["dirt"])(loss), false);
});

/** The server sending a window slot's item again, as a set_slot does when its durability changes. */
function setSlot(bot: FakeBot, slot: number): void {
  (bot.inventory.updateSlot as (slot: number, item: Item | null) => void).call(bot.inventory, slot, bot.inventory.slots[slot] ?? null);
}

test("a loss names the uses left on the lost tool when it was last seen: 1 of 131 left", async () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "stone_pickaxe" } } });
  bot.inventory.slots[36]!.durabilityUsed = 130;
  const guard = observeToolTierLoss(bot);
  select(bot, guard, "stone_pickaxe");
  setSlot(bot, 36);
  await Promise.resolve();
  clearSlot(bot, 36);
  await Promise.resolve();
  assert.match(guard.loss()?.reason ?? "",
    /^\[TOOL_TIER_LOST\] stone_pickaxe was lost at -?\d+,-?\d+,-?\d+; family: pickaxe; no pickaxe remains; it had 1 of 131 uses left when last seen\.$/);
  assert.equal(guard.loss()?.cause, "it had 1 of 131 uses left when last seen");
  guard.close();
});

test("a loss names the last uses seen, not the count at the start: 100 of 131 wears down to 40 of 131", async () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "stone_pickaxe" } } });
  bot.inventory.slots[36]!.durabilityUsed = 31;
  const guard = observeToolTierLoss(bot);
  select(bot, guard, "stone_pickaxe");
  bot.inventory.slots[36]!.durabilityUsed = 91;
  setSlot(bot, 36);
  await Promise.resolve();
  clearSlot(bot, 36);
  await Promise.resolve();
  assert.equal(guard.loss()?.cause, "it had 40 of 131 uses left when last seen");
  assert.match(guard.loss()?.reason ?? "", /; no pickaxe remains; it had 40 of 131 uses left when last seen\.$/);
  guard.close();
});

test("a death in the measured order names the death as the cause of the loss", async () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "stone_pickaxe" } } });
  const guard = observeToolTierLoss(bot);
  select(bot, guard, "stone_pickaxe");
  // `fake-bot-combat.ts:110-122`: entity_status 3 (entityDead), then the inventory clear, then the health packet.
  bot.emit("entityDead", bot.entity);
  clearSlot(bot, 36);
  await Promise.resolve(); // the inspection runs before the health packet is read
  bot.health = 0;
  assert.match(guard.loss()?.reason ?? "", /^\[TOOL_TIER_LOST\] stone_pickaxe was lost at .*; family: pickaxe; no pickaxe remains; you died\.$/);
  assert.equal(guard.loss()?.cause, "you died");
  guard.close();
});

test("a respawn after a death leaves the death out of a later loss, which names the uses left", async () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "stone_pickaxe" } } });
  bot.inventory.slots[36]!.durabilityUsed = 130;
  const guard = observeToolTierLoss(bot);
  select(bot, guard, "stone_pickaxe");
  bot.emit("entityDead", bot.entity);
  bot.emit("respawn");
  setSlot(bot, 36);
  await Promise.resolve();
  clearSlot(bot, 36);
  await Promise.resolve();
  assert.equal(guard.loss()?.cause, "it had 1 of 131 uses left when last seen");
  guard.close();
});

test("after close() the observer leaves no entityDead or respawn listener on the bot", () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "stone_pickaxe" } } });
  const deadBefore = bot.listenerCount("entityDead");
  const respawnBefore = bot.listenerCount("respawn");
  const guard = observeToolTierLoss(bot);
  guard.close();
  assert.equal(bot.listenerCount("entityDead"), deadBefore);
  assert.equal(bot.listenerCount("respawn"), respawnBefore);
});

