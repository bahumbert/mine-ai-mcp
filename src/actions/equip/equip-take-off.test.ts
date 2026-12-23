import assert from "node:assert/strict";
import test from "node:test";
import { type FakeBot, createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { Vec3 } from "vec3";
import { createDiscardedItems } from "../../world/discarded-items.js";
import { familyIndexOf } from "../../world/item-families.js";
import { parseDropItemRequest } from "../drop-item/contract.js";
import { dropItem, type DropItemDependencies } from "../drop-item/drop-item.js";
import { beginEquip, equip } from "./equip.js";
import { EQUIP_DESCRIPTION, parseEquipRequest } from "./contract.js";

const CHESTPLATE_SLOT = 6;
const OFF_HAND = 45;
const MAIN_FIRST = 9;
const MAIN_LAST = 44;
const HOTBAR_FIRST = 36;
const TAKE_OFF_REQUEST = (item: string, slot: number) => ({ items: [{ item_name: item, source_slot: slot, destination: "hand" }] });

/** A request parsed with the bot's own family index, as the action does. */
const parseFor = (bot: FakeBot, input: unknown) => parseEquipRequest(input, familyIndexOf(bot));

/** Every inventory slot from the first main slot to the last hotbar slot, each holding cobblestone. */
function fullInventory(): Record<number, { name: string }> {
  return Object.fromEntries(Array.from({ length: MAIN_LAST - MAIN_FIRST + 1 }, (_, index) => [MAIN_FIRST + index, { name: "cobblestone" }]));
}

/** The cobblestone stacks left in the inventory, to show that a refusal or a take-off tossed nothing. */
function cobblestoneCount(bot: FakeBot): number {
  return bot.inventory.items().filter((item) => item.name === "cobblestone").length;
}

/**
 * One equip at a server rate, run to its answer: the server applies and answers every click sent, so the state read
 * after it is the server's, not the client's prediction. The held hotbar slot holds cobblestone, which a swap would move.
 */
async function equipAtRate(ticksPerSecond: number, slots: Record<number, { name: string }>, items: readonly object[]) {
  const { bot, clock, server } = createFakeBot({ slots, server: { ticksPerSecond, startAge: 0 }, lagMs: 200 });
  const result = await clock.settle(equip(bot, parseFor(bot, { items }), {}), 1_000);
  await clock.settle(new Promise<void>((resolve) => server.answer(resolve)), 1_000);
  return { bot, result };
}

/** The dependencies drop_item takes when nothing is walked or dug: the toss at the bot's feet needs no more. */
function dropDeps(): DropItemDependencies {
  return {
    navigate: async () => ({ status: "completed", elapsedMs: 10 }) as never,
    breakInPlace: async () => ({ status: "broken" }),
    placeInto: async () => ({ kind: "failed", error: "not placed in this test" }),
    createMovements: (() => ({})) as never,
    holeLandingMs: 50,
    pickupWaitMs: 150,
  };
}

const ARMOUR = [
  ["iron_helmet", 5, "head"],
  ["iron_chestplate", 6, "torso"],
  ["iron_leggings", 7, "legs"],
  ["iron_boots", 8, "feet"],
] as const;

for (const ticksPerSecond of [20, 10]) {
  for (const [item, slot, place] of ARMOUR) {
    test(`a worn ${item} in slot ${slot} is taken off into an empty slot and held, its place emptied (${ticksPerSecond} tps)`, async () => {
      const { bot, result } = await equipAtRate(ticksPerSecond, { [HOTBAR_FIRST]: { name: "cobblestone" }, [slot]: { name: item } }, TAKE_OFF_REQUEST(item, slot).items);

      assert.equal(result.status, "succeeded", result.equip.equipped[0]?.error ?? "");
      assert.equal(bot.heldItem?.name, item);
      assert.equal(result.equip.equipment[place], null, `the ${place} place is empty`);
      assert.equal(bot.inventory.slots[slot], null, "the slot the piece was worn in is empty");
      assert.equal(cobblestoneCount(bot), 1, "the cobblestone was kept in the inventory");
    });
  }
}

test("a take-off with every inventory slot full stays worn: EQUIP_NO_ROOM, nothing tossed", async () => {
  const { bot } = createFakeBot({ slots: { ...fullInventory(), [CHESTPLATE_SLOT]: { name: "iron_chestplate" } } });
  const carried = cobblestoneCount(bot);

  const result = await equip(bot, parseFor(bot, TAKE_OFF_REQUEST("iron_chestplate", CHESTPLATE_SLOT)), {});

  assert.equal(result.status, "failed");
  assert.match(result.equip.equipped[0]!.error!, /^\[EQUIP_NO_ROOM\] iron_chestplate stays worn: no empty inventory slot to take it off into; drop or store something first\.$/);
  assert.equal(bot.inventory.slots[CHESTPLATE_SLOT]?.name, "iron_chestplate", "the piece is still worn");
  assert.notEqual(bot.heldItem?.name, "iron_chestplate", "the piece was not held");
  assert.equal(cobblestoneCount(bot), carried, "nothing was tossed");
});

test("an off-hand item with source_slot 45 and a full inventory is swapped into the hand, as before", async () => {
  const { bot, result } = await equipAtRate(20, { ...fullInventory(), [OFF_HAND]: { name: "shield" } }, [{ item_name: "shield", source_slot: OFF_HAND, destination: "hand" }]);

  assert.equal(result.status, "succeeded", result.equip.equipped[0]?.error ?? "");
  assert.equal(bot.heldItem?.name, "shield");
  assert.equal(result.equip.equipment.offHand, "cobblestone", "the held item went to the off-hand by the swap");
});

for (const ticksPerSecond of [20, 10]) {
  test(`a reflex between the take-off and the hold resumes holding the piece, with one take-off (${ticksPerSecond} tps)`, async () => {
    const { bot, clock, server } = createFakeBot({
      slots: { [CHESTPLATE_SLOT]: { name: "iron_chestplate" } },
      server: { ticksPerSecond, startAge: 0 }, lagMs: 200,
    });
    const owner = new AbortController();
    const unequipOwn = bot.unequip.bind(bot);
    const takeOffs: string[] = [];
    bot.unequip = async (destination) => {
      takeOffs.push(String(destination));
      await unequipOwn(destination);
      await new Promise<void>((resolve) => server.answer(resolve));
      owner.abort(new Error("fight reflex"));
    };
    const run = beginEquip(bot, parseFor(bot, TAKE_OFF_REQUEST("iron_chestplate", CHESTPLATE_SLOT)), () => {});
    await assert.rejects(clock.settle(run({ signal: owner.signal }), 1_000), /fight reflex/);
    const result = await clock.settle(run({}), 1_000);

    assert.equal(result.status, "succeeded", result.equip.equipped[0]?.error ?? "");
    assert.equal(bot.heldItem?.name, "iron_chestplate");
    assert.deepEqual(takeOffs, ["torso"], "the piece was taken off once");
  });

  test(`a cancel after the take-off leaves the piece carried, and a name-only hand request then holds it (${ticksPerSecond} tps)`, async () => {
    const { bot, clock, server } = createFakeBot({
      slots: { [CHESTPLATE_SLOT]: { name: "iron_chestplate" } },
      server: { ticksPerSecond, startAge: 0 }, lagMs: 200,
    });
    const owner = new AbortController();
    const unequipOwn = bot.unequip.bind(bot);
    bot.unequip = async (destination) => {
      await unequipOwn(destination);
      owner.abort(new Error("cancelled by request"));
    };
    const run = beginEquip(bot, parseFor(bot, TAKE_OFF_REQUEST("iron_chestplate", CHESTPLATE_SLOT)), () => {});
    await assert.rejects(clock.settle(run({ signal: owner.signal }), 1_000), /cancelled by request/);

    const next = await clock.settle(equip(bot, parseFor(bot, { items: [{ item_name: "iron_chestplate", destination: "hand" }] }), {}), 1_000);
    await clock.settle(new Promise<void>((resolve) => server.answer(resolve)), 1_000);

    assert.equal(next.status, "succeeded", next.equip.equipped[0]?.error ?? "");
    assert.equal(bot.heldItem?.name, "iron_chestplate");
    assert.equal(bot.inventory.slots[CHESTPLATE_SLOT], null);
  });
}

test("a worn piece named without source_slot, held in hand, says where it is worn and how to take it off", async () => {
  const { bot } = createFakeBot({ slots: { [CHESTPLATE_SLOT]: { name: "iron_chestplate" } } });

  const result = await equip(bot, parseFor(bot, { items: [{ item_name: "iron_chestplate", destination: "hand" }] }), {});

  assert.equal(result.status, "failed");
  assert.equal(
    result.equip.equipped[0]!.error,
    "[EQUIP_WORN] iron_chestplate is worn in the torso slot: to take it off, give source_slot 6 and destination hand.",
  );
  assert.equal(bot.inventory.slots[CHESTPLATE_SLOT]?.name, "iron_chestplate", "nothing was taken off");
});

test("a worn shield named without source_slot says it is worn in the off-hand and gives source_slot 45", async () => {
  const { bot } = createFakeBot({ slots: { [OFF_HAND]: { name: "shield" } } });

  const result = await equip(bot, parseFor(bot, { items: [{ item_name: "shield", destination: "hand" }] }), {});

  assert.equal(result.status, "failed");
  assert.equal(
    result.equip.equipped[0]!.error,
    "[EQUIP_WORN] shield is worn in the off-hand slot: to take it off, give source_slot 45 and destination hand.",
  );
  assert.equal(bot.inventory.slots[OFF_HAND]?.name, "shield", "nothing was taken off");
});

test("a source_slot holding another worn piece is refused, and that piece stays worn", async () => {
  const { bot } = createFakeBot({ slots: { [CHESTPLATE_SLOT]: { name: "iron_chestplate" } } });

  const result = await equip(bot, parseFor(bot, TAKE_OFF_REQUEST("iron_helmet", CHESTPLATE_SLOT)), {});

  assert.equal(result.status, "failed");
  assert.equal(result.equip.equipped[0]!.error, "[EQUIP_SOURCE_MISMATCH] Slot 6 contains iron_chestplate, not iron_helmet.");
  assert.equal(bot.inventory.slots[CHESTPLATE_SLOT]?.name, "iron_chestplate", "the chestplate was not taken off");
});

test("the description says a worn armour piece is taken off by its source_slot with destination hand", () => {
  assert.match(EQUIP_DESCRIPTION, /worn armour[^.]*source_slot[^.]*destination hand/);
});

test("drop_item drops the chestplate the take-off held: the next action from that state finishes", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, server } = createFakeBot({
    clock,
    slots: { [HOTBAR_FIRST]: { name: "cobblestone" }, [CHESTPLATE_SLOT]: { name: "iron_chestplate" } },
    position: new Vec3(0.5, 64, 0.5),
  });
  const taken = await clock.settle(equip(bot, parseFor(bot, TAKE_OFF_REQUEST("iron_chestplate", CHESTPLATE_SLOT)), {}), 10_000);
  await clock.settle(new Promise<void>((resolve) => server.answer(resolve)), 10_000);
  assert.equal(taken.status, "succeeded", taken.equip.equipped[0]?.error ?? "");
  assert.equal(taken.equip.equipment.torso, null, "the torso is empty: the piece is carried, not worn");
  assert.equal(bot.inventory.slots[CHESTPLATE_SLOT], null, "the server's slot 6 is empty");

  const dropped = await clock.settle(
    dropItem(bot, parseDropItemRequest({ items: [{ item_name: "iron_chestplate" }], allow_equipped: true }), {}, dropDeps(), createDiscardedItems()),
    60_000,
  );

  assert.equal(dropped.status, "succeeded", dropped.drop.dropped[0]?.error ?? "");
  assert.equal(bot.heldItem, null);
  assert.equal(bot.inventory.items().filter((item) => item.name === "iron_chestplate").length, 0);
});
