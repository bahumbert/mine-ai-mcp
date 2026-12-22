/**
 * The fake bot's answers to an item used on an animal, as contract check `animal-shear-milk` measured them on the 1.21.4
 * server (facts `animal-shear-and-milk.md` "Shearing and milking (G8)"): shears on a grown sheep drop white wool (separate drops of 1)
 * and shear it, one more damage on the shears, the wool and the slot one tick after the packet and after the drops; the shorn
 * sheep and a young animal give nothing; an empty bucket on a grown cow takes one bucket off the stack and puts a milk bucket
 * in a free slot (the held slot itself for the last bucket), and the cow gives again at once.
 * Not measured, so only the fake's own convention or an extrapolation (named where a test pins it): the reach, the hotbar-first
 * free slot (the water bucket's order, `bucket-pour-and-fill`), the two drops, and a use refused because the fake does not model
 * it (shears at the last point of wear, a full inventory).
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { entityMetadata } from "../../world/end-fight.js";
import { type FakeBotOptions, type FakeHarness, createFakeBot } from "./fake-bot.js";
import { itemOf } from "./fake-inventory.js";
import { stackText } from "./item-variants.js";
import { listenersAddedSince } from "./listener-counts.js";

const SHEEP_ID = 10;
const YOUNG_SHEEP_ID = 11;
const COW_ID = 12;
const YOUNG_COW_ID = 13;
const FAR_SHEEP_ID = 14;
const SHEARS_SLOT = 36;
const BUCKETS_SLOT = 37;
const STICK_SLOT = 38;
/** The first hotbar slot with nothing in it: the fake's allocation convention, which G8 does not measure ("a free slot"). */
const FIRST_FREE_SLOT = 39;
const SHEARED_WOOL = 16;
/** The look ends once the sent yaw caught up: 0.15 radian a physics tick of 50 ms, so a half turn takes 1 050 ms (`fake-bot-physics.ts`). */
const LOOK_MS = 3_000;
/** Server ticks to let a packet's answer land: the answer is on the next tick, one more tick is slack for either phase. */
const ANSWER_TICKS = 2;
const MAIN_HAND = 0;
const OFF_HAND = 1;

/** The tick rate each farm's server runs at. */
const RATES = new WeakMap<FakeHarness, number>();
const DEFAULT_RATE = 20;

function farm(options: FakeBotOptions = {}): FakeHarness {
  const harness = createFakeBot({
    position: new Vec3(0.5, 64, 0.5),
    carried: { shears: 1, bucket: 3, stick: 1 },
    entities: {
      // 4 blocks off: past the reach of a pickup, so the drops stay lying where the test counts them; within the server's reach.
      [SHEEP_ID]: { name: "sheep", position: new Vec3(4.5, 64, 0.5) },
      [YOUNG_SHEEP_ID]: { name: "sheep", position: new Vec3(-3.5, 64, 0.5), baby: true },
      [COW_ID]: { name: "cow", position: new Vec3(0.5, 64, 4.5) },
      [YOUNG_COW_ID]: { name: "cow", position: new Vec3(0.5, 64, -3.5), baby: true },
      [FAR_SHEEP_ID]: { name: "sheep", position: new Vec3(12.5, 64, 0.5) },
    },
    ...options,
  });
  RATES.set(harness, options.server?.ticksPerSecond ?? DEFAULT_RATE);
  return harness;
}

const entityOf = ({ bot }: FakeHarness, id: number): Entity => bot.entities[id]!;
const woolIndexOf = ({ bot }: FakeHarness) => bot.registry.entitiesByName.sheep!.metadataKeys!.indexOf("wool");
const woolOf = ({ bot }: FakeHarness, animal: Entity) => (entityMetadata(bot, animal, "wool") ?? 0) as number;
const stackIn = ({ bot }: FakeHarness, slot: number) => stackText(bot.inventory.slots[slot]);
const damageOf = ({ bot }: FakeHarness, slot: number) => bot.inventory.slots[slot]?.durabilityUsed ?? null;
const itemEntities = ({ bot }: FakeHarness) => Object.values(bot.entities).filter((entity) => entity.name === "item");
const milkSlots = ({ bot }: FakeHarness) => bot.inventory.items().filter((item) => item.name === "milk_bucket").map((item) => item.slot).sort((a, b) => a - b);

/** Every empty slot of the main inventory and the hotbar holds a stick: no free slot is left. */
function fillInventory({ bot, inventory }: FakeHarness): void {
  for (let slot = bot.inventory.inventoryStart; slot < bot.inventory.inventoryEnd; slot++) {
    if (bot.inventory.slots[slot] == null) inventory.updateSlot(slot, itemOf(bot.registry, "stick"));
  }
}

/** The raw `use_entity` the client writes: no look, so the server's answer is the only thing that moves. */
function send(harness: FakeHarness, target: number, hand = MAIN_HAND): void {
  harness.bot._client.write("use_entity", { target, mouse: 0, sneaking: false, hand, location: new Vec3(0, 0, 0) });
}

const advanceTicks = (harness: FakeHarness, ticks: number) => harness.clock.advance((ticks * 1_000) / RATES.get(harness)!);

/** What the client heard of the animal and the slots, in order, with the world age of each. */
interface Heard {
  readonly events: string[];
  readonly ticks: number[];
  readonly drops: string[];
}

/** Listen to `animal` and the slots until `stop` (the listeners of a use are removed, T6). */
function listen(harness: FakeHarness, animal: Entity): { heard: Heard; stop: () => void } {
  const { bot, server } = harness;
  const heard: Heard = { events: [], ticks: [], drops: [] };
  const record = (event: string) => {
    heard.events.push(event);
    heard.ticks.push(server.gameTime);
  };
  const onSpawn = (entity: Entity) => {
    if (entity.name !== "item") return;
    record("drop");
    heard.drops.push(entity.position.distanceTo(animal.position) <= 3 ? "near" : "far");
  };
  const onUpdate = (entity: Entity) => {
    if (entity.id === animal.id) record(`animal:wool ${woolOf(harness, animal)}`);
  };
  const onSlot = (slot: number, before: { name: string; count: number; durabilityUsed: number } | null, after: { name: string; count: number; durabilityUsed: number } | null) => {
    if (before?.name !== after?.name || before?.count !== after?.count || before?.durabilityUsed !== after?.durabilityUsed) record(`slot:${slot}`);
  };
  bot.on("entitySpawn", onSpawn);
  bot.on("entityUpdate", onUpdate);
  bot.inventory.on("updateSlot", onSlot as never);
  return {
    heard,
    stop() {
      bot.off("entitySpawn", onSpawn);
      bot.off("entityUpdate", onUpdate);
      bot.inventory.off("updateSlot", onSlot as never);
    },
  };
}

/** Select `slot`, use the held item on the animal through Mineflayer's `activateEntity` and let the server answer. */
async function useOn(harness: FakeHarness, slot: number, animal: Entity): Promise<Heard> {
  const { bot, clock } = harness;
  bot.setQuickBarSlot(slot - SHEARS_SLOT);
  const { heard, stop } = listen(harness, animal);
  try {
    await clock.settle(bot.activateEntity(animal), LOOK_MS);
    await advanceTicks(harness, ANSWER_TICKS);
  } finally {
    stop();
  }
  return heard;
}

/** The raw packet at once, the answer let land; what was heard. */
async function sendAndHear(harness: FakeHarness, animal: Entity, hand = MAIN_HAND): Promise<Heard> {
  const { heard, stop } = listen(harness, animal);
  try {
    send(harness, animal.id, hand);
    await advanceTicks(harness, ANSWER_TICKS);
  } finally {
    stop();
  }
  return heard;
}

const SHEARED_EVENTS = ["drop", "drop", `animal:wool ${SHEARED_WOOL}`, `slot:${SHEARS_SLOT}`];

for (const ticksPerSecond of [20, 10]) {
  const at = `at ${ticksPerSecond} tps`;
  const rate: FakeBotOptions = { server: { ticksPerSecond } };

  test(`shears give wool once: white wool drops beside the sheep, then the shorn wool and the worn shears, and nobody is seated ${at}`, async () => {
    const harness = farm(rate);
    assert.equal(damageOf(harness, SHEARS_SLOT), 0);
    const heard = await useOn(harness, SHEARS_SLOT, entityOf(harness, SHEEP_ID));
    assert.deepEqual(heard.events, SHEARED_EVENTS);
    assert.deepEqual(heard.drops, ["near", "near"]);
    assert.deepEqual(itemEntities(harness).map((entity) => stackText(entity.getDroppedItem())), ["white_wool x1", "white_wool x1"]);
    assert.equal(woolOf(harness, entityOf(harness, SHEEP_ID)), SHEARED_WOOL);
    assert.equal(damageOf(harness, SHEARS_SLOT), 1);
    assert.equal(stackIn(harness, SHEARS_SLOT), "shears x1");
    assert.equal(harness.bot.vehicle, null);
    assert.deepEqual(harness.server.ridersOf(SHEEP_ID), []);
  });

  for (const phase of [0, 0.5]) {
    test(`the reply comes within one server tick of the packet, the drops first, whatever the phase of the tick (${phase}) ${at}`, async () => {
      const harness = farm(rate);
      await harness.clock.advance((phase * 1_000) / ticksPerSecond);
      const { heard, stop } = listen(harness, entityOf(harness, SHEEP_ID));
      const sent = harness.server.gameTime;
      send(harness, SHEEP_ID);
      await advanceTicks(harness, ANSWER_TICKS);
      stop();
      assert.deepEqual(heard.events, SHEARED_EVENTS);
      // The fake server reads a packet in the next slice of its clock, at a tick or between two (at 10 tps): the world age then is the packet's or the next one's, never the one after (the measured 0 to 1 tick).
      assert.ok(heard.ticks[0]! === sent || heard.ticks[0]! === sent + 1, `answered at ${heard.ticks[0]}, sent at ${sent}`);
      assert.deepEqual(heard.ticks, SHEARED_EVENTS.map(() => heard.ticks[0]));
    });
  }

  test(`a use asked twice before the first answer shears once ${at}`, async () => {
    const harness = farm(rate);
    send(harness, SHEEP_ID);
    send(harness, SHEEP_ID);
    await advanceTicks(harness, ANSWER_TICKS);
    assert.equal(itemEntities(harness).length, 2);
    assert.equal(damageOf(harness, SHEARS_SLOT), 1);
  });

  const refusals: readonly [string, (harness: FakeHarness) => Entity, number][] = [
    ["a young sheep", (harness) => entityOf(harness, YOUNG_SHEEP_ID), SHEARS_SLOT],
    ["a young cow", (harness) => entityOf(harness, YOUNG_COW_ID), BUCKETS_SLOT],
    ["a cow with shears", (harness) => entityOf(harness, COW_ID), SHEARS_SLOT],
    ["a sheep with buckets", (harness) => entityOf(harness, SHEEP_ID), BUCKETS_SLOT],
    ["a sheep with a stick", (harness) => entityOf(harness, SHEEP_ID), STICK_SLOT],
    ["a sheep out of the server's reach", (harness) => entityOf(harness, FAR_SHEEP_ID), SHEARS_SLOT],
    ["a sheep whose wool is already shorn", (harness) => {
      const sheep = entityOf(harness, SHEEP_ID);
      Reflect.set(sheep.metadata, woolIndexOf(harness), SHEARED_WOOL);
      return sheep;
    }, SHEARS_SLOT],
  ];
  test(`a refused use changes nothing: young animals, another item, out of reach, a sheep already shorn ${at}`, async () => {
    for (const [what, animalOf, slot] of refusals) {
      const harness = farm(rate);
      const animal = animalOf(harness);
      harness.bot.setQuickBarSlot(slot - SHEARS_SLOT);
      const heard = await sendAndHear(harness, animal);
      assert.deepEqual(heard.events, [], what);
      assert.equal(itemEntities(harness).length, 0, what);
      assert.equal(damageOf(harness, SHEARS_SLOT), 0, what);
      assert.equal(stackIn(harness, BUCKETS_SLOT), "bucket x3", what);
    }
  });

  test(`the reach edge: a sheep whose box is 5.95 blocks from the eye is used, one 6.05 blocks off is not (as a boat: unmeasured for animals) ${at}`, async () => {
    const harness = farm(rate);
    const near = harness.entities.spawn({ name: "sheep", position: new Vec3(6.9, 64, 0.5) });
    const far = harness.entities.spawn({ name: "sheep", position: new Vec3(7, 64, 0.5) });
    assert.deepEqual((await sendAndHear(harness, far)).events, []);
    assert.deepEqual((await sendAndHear(harness, near)).events, SHEARED_EVENTS);
  });

  test(`a baby that appears after the start is no more shorn than one of the start ${at}`, async () => {
    const harness = farm(rate);
    const young = harness.entities.spawn({ name: "sheep", position: new Vec3(4.5, 64, 2.5), baby: true });
    assert.deepEqual((await sendAndHear(harness, young)).events, []);
    assert.equal(damageOf(harness, SHEARS_SLOT), 0);
  });

  test(`another animal with the same id, after the first was shorn, is shorn too ${at}`, async () => {
    const harness = farm(rate);
    await sendAndHear(harness, entityOf(harness, SHEEP_ID));
    harness.entities.remove(SHEEP_ID);
    const fresh = harness.entities.spawn({ id: SHEEP_ID, name: "sheep", position: new Vec3(4.5, 64, 0.5) });
    assert.deepEqual((await sendAndHear(harness, fresh)).events, SHEARED_EVENTS);
    assert.equal(damageOf(harness, SHEARS_SLOT), 2);
  });

  test(`the off hand is not the hand the measured answers were given to ${at}`, async () => {
    const harness = farm(rate);
    assert.deepEqual((await sendAndHear(harness, entityOf(harness, SHEEP_ID), OFF_HAND)).events, []);
  });

  test(`wear keeps what the shears carry (a custom name) and the slot they are in ${at}`, async () => {
    const harness = farm(rate);
    const named = { type: "custom_name", data: { type: "string", value: "marked" } };
    Reflect.set(harness.inventory.heldItem!, "components", [named]);
    await sendAndHear(harness, entityOf(harness, SHEEP_ID));
    assert.equal(damageOf(harness, SHEARS_SLOT), 1);
    assert.equal(stackText(harness.inventory.heldItem), 'shears x1 "marked"');
  });

  test(`a bucket on a cow swaps one bucket for milk in a free slot, keeps what was there, and drops nothing ${at}`, async () => {
    const harness = farm(rate);
    const heard = await useOn(harness, BUCKETS_SLOT, entityOf(harness, COW_ID));
    assert.equal(stackIn(harness, BUCKETS_SLOT), "bucket x2");
    assert.equal(stackIn(harness, STICK_SLOT), "stick x1");
    assert.equal(stackIn(harness, FIRST_FREE_SLOT), "milk_bucket x1");
    assert.deepEqual(heard.events.sort(), [`slot:${BUCKETS_SLOT}`, `slot:${FIRST_FREE_SLOT}`]);
    assert.equal(harness.bot.vehicle, null);
    assert.deepEqual(harness.server.ridersOf(COW_ID), []);
  });

  test(`the cow gives milk again at once, and the last bucket of the stack becomes the milk in its own slot ${at}`, async () => {
    const harness = farm(rate);
    const cow = entityOf(harness, COW_ID);
    for (let used = 0; used < 3; used++) await useOn(harness, BUCKETS_SLOT, cow);
    assert.deepEqual(milkSlots(harness), [BUCKETS_SLOT, FIRST_FREE_SLOT, FIRST_FREE_SLOT + 1]);
    assert.equal(harness.bot.inventory.items().filter((item) => item.name === "bucket").length, 0);
  });

  test(`two milk uses asked before the first answer give two milks ${at}`, async () => {
    const harness = farm(rate);
    harness.bot.setQuickBarSlot(BUCKETS_SLOT - SHEARS_SLOT);
    send(harness, COW_ID);
    send(harness, COW_ID);
    await advanceTicks(harness, ANSWER_TICKS);
    assert.equal(stackIn(harness, BUCKETS_SLOT), "bucket x1");
    assert.equal(milkSlots(harness).length, 2);
  });

  test(`what the client does between the packet and the answer is read at the answer: a slot replaced, a death, a new selection ${at}`, async () => {
    const replaced = farm(rate);
    send(replaced, SHEEP_ID);
    replaced.inventory.updateSlot(SHEARS_SLOT, itemOf(replaced.bot.registry, "stick"));
    await advanceTicks(replaced, ANSWER_TICKS);
    assert.equal(stackIn(replaced, SHEARS_SLOT), "stick x1");
    assert.equal(itemEntities(replaced).length, 0);

    const died = farm(rate);
    send(died, SHEEP_ID);
    died.combat.hurtBot(100, null);
    assert.equal(stackIn(died, SHEARS_SLOT), null);
    await advanceTicks(died, ANSWER_TICKS);
    assert.equal(stackIn(died, SHEARS_SLOT), null);

    const reselected = farm(rate);
    send(reselected, SHEEP_ID);
    reselected.bot.setQuickBarSlot(STICK_SLOT - SHEARS_SLOT);
    await advanceTicks(reselected, ANSWER_TICKS);
    assert.equal(damageOf(reselected, SHEARS_SLOT), 1);
    assert.equal(stackIn(reselected, STICK_SLOT), "stick x1");
  });

  test(`shears at their last point of wear and a stack of buckets with no free slot are refused before anything happens ${at}`, async () => {
    const worn = farm(rate);
    const shears = worn.inventory.heldItem!;
    shears.durabilityUsed = shears.maxDurability! - 1;
    const wornPackets = () => worn.server.packets.filter(({ name }) => name === "use_entity").length;
    await assert.rejects(useOn(worn, SHEARS_SLOT, entityOf(worn, SHEEP_ID)), /not modelled/);
    assert.equal(wornPackets(), 0);
    assert.equal(itemEntities(worn).length, 0);
    await advanceTicks(worn, ANSWER_TICKS);
    assert.equal(itemEntities(worn).length, 0);

    const full = farm(rate);
    fillInventory(full);
    await assert.rejects(useOn(full, BUCKETS_SLOT, entityOf(full, COW_ID)), /not modelled/);
    assert.equal(stackIn(full, BUCKETS_SLOT), "bucket x3");
    assert.deepEqual(milkSlots(full), []);
  });

  test(`the last bucket becomes milk in its own slot even with no free slot ${at}`, async () => {
    const harness = farm({ ...rate, carried: { shears: 1, bucket: 1 } });
    fillInventory(harness);
    await useOn(harness, BUCKETS_SLOT, entityOf(harness, COW_ID));
    assert.equal(stackIn(harness, BUCKETS_SLOT), "milk_bucket x1");
  });

  test(`the test can let a sheep grow its wool back: the wool is as it was before the shearing, and it is shorn again ${at}`, async () => {
    const harness = farm(rate);
    const sheep = entityOf(harness, SHEEP_ID);
    assert.equal(sheep.metadata[woolIndexOf(harness)], undefined);
    await sendAndHear(harness, sheep);
    harness.animalUse.regrow(sheep);
    assert.equal(sheep.metadata[woolIndexOf(harness)], undefined);
    await advanceTicks(harness, ANSWER_TICKS);
    assert.equal(woolOf(harness, sheep), 0);
    assert.deepEqual((await sendAndHear(harness, sheep)).events, SHEARED_EVENTS);
    assert.equal(damageOf(harness, SHEARS_SLOT), 2);
  });

  test(`the uses a test gives replace the measured ones, and a use without a metadata effect repeats ${at}`, async () => {
    const harness = farm({ ...rate, animalUses: { sheep: [{ item: "stick", gives: { item: "dirt", count: 3 } }] } });
    harness.bot.setQuickBarSlot(0);
    assert.deepEqual((await sendAndHear(harness, entityOf(harness, SHEEP_ID))).events, []);
    harness.bot.setQuickBarSlot(STICK_SLOT - SHEARS_SLOT);
    await sendAndHear(harness, entityOf(harness, SHEEP_ID));
    const again = await sendAndHear(harness, entityOf(harness, SHEEP_ID));
    assert.deepEqual(again.events, ["drop", "drop", "drop"]);
    assert.deepEqual(itemEntities(harness).map((entity) => entity.getDroppedItem()!.name), Array(6).fill("dirt"));
    assert.equal(woolOf(harness, entityOf(harness, SHEEP_ID)), 0);
  });

  test(`a stopped server answers nothing while the world age stands still, and the use lands when it runs again ${at}`, async () => {
    const harness = farm(rate);
    const { heard, stop } = listen(harness, entityOf(harness, SHEEP_ID));
    try {
      send(harness, SHEEP_ID);
      harness.server.stop();
      const age = harness.server.gameTime;
      await advanceTicks(harness, ANSWER_TICKS * 10);
      assert.equal(harness.server.gameTime, age);
      assert.deepEqual(heard.events, []);
      harness.server.resume();
      await advanceTicks(harness, ANSWER_TICKS);
      assert.deepEqual(heard.events, SHEARED_EVENTS);
    } finally {
      stop();
    }
  });

  test(`a use leaves no listener behind, answered or refused ${at}`, async () => {
    const harness = farm(rate);
    const botAdded = listenersAddedSince(harness.bot);
    const slotsAdded = listenersAddedSince(harness.bot.inventory);
    await useOn(harness, SHEARS_SLOT, entityOf(harness, SHEEP_ID));
    await useOn(harness, SHEARS_SLOT, entityOf(harness, SHEEP_ID));
    for (const event of ["entitySpawn", "entityUpdate"]) assert.equal(botAdded(event), 0, event);
    assert.equal(slotsAdded("updateSlot"), 0);
  });
}

test("only a boat seats the bot on a use of an entity: a boat of the version's name does, a sheep does not", async () => {
  for (const [version, name] of [["1.21.4", "oak_boat"], ["1.20.4", "boat"]] as const) {
    const harness = createFakeBot({ version, entities: { 10: { name, position: new Vec3(2.5, 64, 0.5) } } });
    harness.bot.mount(harness.bot.entities[10]!);
    await harness.clock.advance(200);
    assert.equal(harness.bot.vehicle?.id, 10, `${name} at ${version}`);
  }
  const sheep = farm();
  sheep.bot.mount(entityOf(sheep, SHEEP_ID));
  await sheep.clock.advance(200);
  assert.equal(sheep.bot.vehicle, null);
});
