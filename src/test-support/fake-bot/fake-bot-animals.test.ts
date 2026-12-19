/**
 * The fake bot's answers to food held out for an animal, and to the young it makes (contract checks `animal-feed-love`,
 * `animal-breed-young`, `animal-rest-refuses`, `animal-young-loot`; facts `animals-breeding.md`, Mine Labs 2026-12-14, 1.21.4).
 * The measured answers are cited in `fake-bot-animals.ts`; the cases here pin the fake's conventions, labelled there as unverified,
 * and run at 20 and 10 server ticks a second (the world age counts the ticks, so both rates give the same ticks).
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { entityMetadata } from "../../world/end-fight.js";
import { type FakeBotOptions, type FakeHarness, createFakeBot } from "./fake-bot.js";

const COW_ID = 10;
const SECOND_COW_ID = 11;
const BOT_SPOT = new Vec3(0.5, 64, 0.5);
const RATES = [20, 10] as const;
/** The server's answer to a use: the next tick, one more for slack (as `fake-bot-animal-use.test.ts`). */
const ANSWER_TICKS = 2;
/** The look at the animal ends once its yaw caught up (`fake-bot-physics.ts`). */
const LOOK_MS = 3_000;
const LOVE_TICKS = 600;
const YOUNG_AFTER_TICKS = 177;
const HEARTS = 18;

type Spec = NonNullable<FakeBotOptions["entities"]>[number];

/** The server rate of each farm: the fake's server type does not expose it, so the test keeps it. */
const rateOf = new WeakMap<FakeHarness, number>();

/** A fake bot standing at the spot on a server of `ticksPerSecond`, with the animals given and the carried items in its inventory. */
function farm(ticksPerSecond: number, entities: Record<number, Spec>, carried: Record<string, number> = { wheat: 3 }, options: Partial<FakeBotOptions> = {}): FakeHarness {
  const harness = createFakeBot({ position: BOT_SPOT, carried, entities, server: { ticksPerSecond }, ...options });
  rateOf.set(harness, ticksPerSecond);
  return harness;
}

/** A grown cow `x` blocks from the origin on its x axis. */
const cowAt = (x: number): Spec => ({ name: "cow", position: new Vec3(x, 64, 0.5) });

/** Advance the clock by `ticks` server ticks: the farm's server rate turns ticks into milliseconds. */
const advance = (harness: FakeHarness, ticks: number) => {
  const rate = rateOf.get(harness);
  assert.ok(rate !== undefined, "a harness made by farm");
  return harness.clock.advance((ticks * 1_000) / rate);
};

/** Advance until the server's world age is `tick`. */
async function advanceTo(harness: FakeHarness, tick: number): Promise<void> {
  while (harness.server.gameTime < tick) await advance(harness, 1);
}

/** Put the bot where it can reach `animal`, two blocks off on its x side, holding nothing (so no tempt walk starts). */
function standBy(harness: FakeHarness, animal: Entity): void {
  harness.bot.setQuickBarSlot(emptyHotbarSlot(harness));
  harness.bot.entity.position.set(animal.position.x - 2, 64, 0.5);
}

/** An empty hotbar slot of the bot, 8 when none is free. */
function emptyHotbarSlot({ bot }: FakeHarness): number {
  const free = [0, 1, 2, 3, 4, 5, 6, 7, 8].find((slot) => bot.inventory.slots[bot.inventory.hotbarStart + slot] == null);
  return free ?? 8;
}

/** How many of `name` the bot carries, in all its slots (the hand is empty between feeds). */
const foodCount = ({ bot }: FakeHarness, name: string): number => bot.inventory.items().filter((item) => item.name === name).reduce((sum, item) => sum + item.count, 0);

/** Hold `food` in the hotbar, then use it on the animal through Mineflayer's `activateEntity` and let the server answer. */
async function feed(harness: FakeHarness, animal: Entity, food = "wheat"): Promise<void> {
  const { bot, clock } = harness;
  const slot = heldSlot(harness, food);
  bot.setQuickBarSlot(slot - bot.inventory.hotbarStart);
  await clock.settle(bot.activateEntity(animal), LOOK_MS);
  // The hand is empty once the packet is out: an empty hand gives the tempt walk nothing to follow while the server answers.
  bot.setQuickBarSlot(emptyHotbarSlot(harness));
  await advance(harness, ANSWER_TICKS);
}

/** The raw `use_entity` of the held food, with no look first: the packet goes out on the tick the caller is at. */
async function sendFeed(harness: FakeHarness, animal: Entity, food = "wheat"): Promise<void> {
  const { bot } = harness;
  bot.setQuickBarSlot(heldSlot(harness, food) - bot.inventory.hotbarStart);
  bot._client.write("use_entity", { target: animal.id, mouse: 0, sneaking: false, hand: 0, location: new Vec3(0, 0, 0) });
  bot.setQuickBarSlot(emptyHotbarSlot(harness));
  await advance(harness, ANSWER_TICKS);
}

/** The hotbar slot index of the first `food` in the hotbar. */
function heldSlot({ bot }: FakeHarness, food: string): number {
  const slot = bot.inventory.slots.findIndex((item, index) => index >= bot.inventory.hotbarStart && item?.name === food);
  assert.ok(slot >= 0, `no ${food} in the hotbar`);
  return slot;
}

/** The hearts the client was told of, by entity id, with the server tick of each. */
function listenHearts(harness: FakeHarness): { hearts: number[]; ticks: number[]; stop: () => void } {
  const hearts: number[] = [], ticks: number[] = [];
  const onStatus = (data: { entityId: number; entityStatus: number }) => {
    if (data.entityStatus !== HEARTS) return;
    hearts.push(data.entityId);
    ticks.push(harness.server.gameTime);
  };
  harness.bot._client.on("entity_status", onStatus as never);
  return { hearts, ticks, stop: () => harness.bot._client.off("entity_status", onStatus as never) };
}

/** The cows that were not there before the test: the young the server made. */
const newCows = ({ bot }: FakeHarness, known: readonly number[]) => Object.values(bot.entities).filter((entity) => entity.name === "cow" && !known.includes(entity.id));

for (const rate of RATES) {
  test(`a fed adult hearts and spends one, at ${rate} tps`, async () => {
    const harness = farm(rate, { [COW_ID]: cowAt(2.5) });
    const { hearts, stop } = listenHearts(harness);
    try {
      await feed(harness, harness.bot.entities[COW_ID]!);
      await advance(harness, 20);
      assert.deepEqual(hearts, [COW_ID]);
      assert.equal(foodCount(harness, "wheat"), 2, "one wheat spent of three");
    } finally {
      stop();
    }
  });

  test(`a food listed for a kind feeds it, with no tag needed, at ${rate} tps`, async () => {
    const harness = farm(rate, { [COW_ID]: cowAt(2.5) }, { stick: 2 }, { animalFoods: { cow: ["stick"] } });
    const { hearts, stop } = listenHearts(harness);
    try {
      await feed(harness, harness.bot.entities[COW_ID]!, "stick");
      await advance(harness, 20);
      assert.deepEqual(hearts, [COW_ID]);
      assert.equal(foodCount(harness, "stick"), 1, "the listed food was not spent");
    } finally {
      stop();
    }
  });

  test(`love ends after 600, at ${rate} tps`, async () => {
    const harness = farm(rate, { [COW_ID]: cowAt(2.5) });
    const cow = harness.bot.entities[COW_ID]!;
    const { hearts, ticks, stop } = listenHearts(harness);
    try {
      await feed(harness, cow);
      const lovedAt = ticks[0]!;
      // The packet is answered one tick later: the last refused answer is at love end minus 1, the first accepted at love end.
      await advanceTo(harness, lovedAt + LOVE_TICKS - 2);
      await sendFeed(harness, cow);
      assert.deepEqual(hearts, [COW_ID], "a feed while in love was answered");
      await advanceTo(harness, lovedAt + LOVE_TICKS);
      await sendFeed(harness, cow);
      assert.deepEqual(hearts, [COW_ID, COW_ID], "a feed after the love ended was refused");
    } finally {
      stop();
    }
  });

  // The pair range edge: 8 blocks makes the young, 9 blocks none (the fake's convention, the range is unverified past 8).
  for (const { gap, young } of [{ gap: 2, young: 1 }, { gap: 8, young: 1 }, { gap: 9, young: 0 }]) {
    test(`two cows ${gap} blocks apart make ${young} young, at ${rate} tps`, async () => {
      const harness = farm(rate, { [COW_ID]: cowAt(2.5), [SECOND_COW_ID]: cowAt(2.5 + gap) }, { wheat: 4 });
      const first = harness.bot.entities[COW_ID]!, second = harness.bot.entities[SECOND_COW_ID]!;
      await feed(harness, first);
      const firstFedAt = harness.server.gameTime;
      standBy(harness, second);
      await feed(harness, second);
      await advanceTo(harness, firstFedAt + YOUNG_AFTER_TICKS - 40);
      assert.equal(newCows(harness, [COW_ID, SECOND_COW_ID]).length, 0, `a young came before ${YOUNG_AFTER_TICKS - 40} ticks`);
      await advanceTo(harness, firstFedAt + YOUNG_AFTER_TICKS + 10);
      const born = newCows(harness, [COW_ID, SECOND_COW_ID]);
      assert.equal(born.length, young, `${born.length} young`);
      await advanceTo(harness, firstFedAt + 400);
      assert.equal(newCows(harness, [COW_ID, SECOND_COW_ID]).length, young, "the pair made more young than one");
      if (young === 1) {
        assert.equal(entityMetadata(harness.bot, born[0]!, "baby"), true, "the young is not a baby");
        assert.ok(born[0]!.position.distanceTo(first.position) < 0.01, "the young is not at the first parent");
      }
    });
  }

  test(`the young appears where the first parent stands at its birth, at ${rate} tps`, async () => {
    const harness = farm(rate, { [COW_ID]: cowAt(2.5), [SECOND_COW_ID]: cowAt(4.5) }, { wheat: 4 });
    const first = harness.bot.entities[COW_ID]!, second = harness.bot.entities[SECOND_COW_ID]!;
    await feed(harness, first);
    const firstFedAt = harness.server.gameTime;
    standBy(harness, second);
    await feed(harness, second);
    await advanceTo(harness, firstFedAt + YOUNG_AFTER_TICKS - 20);
    first.position.set(3.5, 64, 0.5); // the first parent walks on before the birth
    await advanceTo(harness, firstFedAt + YOUNG_AFTER_TICKS + 10);
    const born = newCows(harness, [COW_ID, SECOND_COW_ID]);
    assert.equal(born.length, 1, "no young");
    assert.ok(born[0]!.position.distanceTo(new Vec3(3.5, 64, 0.5)) < 0.01, "the young is not where the first parent stands at the birth");
  });

  test(`a parent killed before its young makes none, at ${rate} tps`, async () => {
    const harness = farm(rate, { [COW_ID]: cowAt(2.5), [SECOND_COW_ID]: cowAt(4.5) }, { wheat: 4 });
    const first = harness.bot.entities[COW_ID]!, second = harness.bot.entities[SECOND_COW_ID]!;
    await feed(harness, first);
    const firstFedAt = harness.server.gameTime;
    standBy(harness, second);
    await feed(harness, second);
    harness.combat.kill(first.id);
    await advanceTo(harness, firstFedAt + YOUNG_AFTER_TICKS + 10);
    assert.equal(newCows(harness, [COW_ID, SECOND_COW_ID]).length, 0, "a young came from a dead parent");
  });

  test(`a resting parent refuses, at ${rate} tps`, async () => {
    const harness = farm(rate, { [COW_ID]: cowAt(2.5), [SECOND_COW_ID]: cowAt(4.5) }, { wheat: 5 });
    const first = harness.bot.entities[COW_ID]!, second = harness.bot.entities[SECOND_COW_ID]!;
    const { hearts, stop } = listenHearts(harness);
    try {
      await feed(harness, first);
      const firstFedAt = harness.server.gameTime;
      standBy(harness, second);
      await feed(harness, second);
      await advanceTo(harness, firstFedAt + YOUNG_AFTER_TICKS + 10);
      const birth = harness.server.gameTime;
      const heldBefore = foodCount(harness, "wheat");
      // The hearts of the feed and of the birth are counted before the probe; the probe itself must add none.
      const heartsBeforeProbe = hearts.filter((id) => id === COW_ID).length;
      standBy(harness, first);
      await feed(harness, first);
      assert.ok(harness.server.gameTime - birth < 40, "the probe came too late");
      assert.equal(hearts.filter((id) => id === COW_ID).length, heartsBeforeProbe, "a resting parent got hearts");
      assert.equal(foodCount(harness, "wheat"), heldBefore, "a resting parent took the food");
    } finally {
      stop();
    }
  });

  // Unverified: no measurement says what a young does with its food, or that the game refuses it for every kind.
  for (const { what, entity, food, carried } of [
    { what: "a grown cow given wheat seeds", entity: cowAt(2.5), food: "wheat_seeds", carried: { wheat_seeds: 2 } },
    { what: "a young cow given wheat (unverified: a young is not fed)", entity: { ...cowAt(2.5), baby: true }, food: "wheat", carried: { wheat: 3 } },
  ]) {
    test(`a food the animal does not take is refused: ${what}, at ${rate} tps`, async () => {
      const harness = farm(rate, { [COW_ID]: entity }, carried);
      const { hearts, stop } = listenHearts(harness);
      try {
        await feed(harness, harness.bot.entities[COW_ID]!, food);
        await advance(harness, 20);
        assert.deepEqual(hearts, []);
        assert.equal(foodCount(harness, food), carried[food], "the food was spent");
      } finally {
        stop();
      }
    });
  }

  test(`a killed young drops nothing and a killed grown cow gives its loot, at ${rate} tps`, async () => {
    const harness = farm(rate, { [COW_ID]: cowAt(2.5) }, {});
    // Spawned, not a fixture: the young's no-drop rule is set when the server spawns it (`animalDrops`), as the fake's spawn does.
    const young = harness.entities.spawn({ name: "cow", position: new Vec3(4.5, 64, 0.5), baby: true });
    const itemsOnGround = () => Object.values(harness.bot.entities).filter((entity) => entity.name === "item").length;
    const before = itemsOnGround();
    harness.combat.kill(young.id);
    await advance(harness, 20);
    assert.equal(itemsOnGround(), before, "a killed young left an item on the ground");
    harness.combat.kill(COW_ID);
    await advance(harness, 20);
    assert.equal(itemsOnGround(), before + 1, "a killed grown cow gave no beef");
  });

  test(`the birth sends hearts for the first parent at its tick, and no young sends none, at ${rate} tps`, async () => {
    const pairOf = (): Record<number, Spec> => ({ [COW_ID]: cowAt(2.5), [SECOND_COW_ID]: cowAt(4.5) });
    const harness = farm(rate, pairOf(), { wheat: 4 });
    const quiet = farm(rate, pairOf(), { wheat: 4 }, { animalYoungAfterTicks: null });
    const listened = listenHearts(harness), quietHearts = listenHearts(quiet);
    try {
      for (const world of [harness, quiet]) {
        await feed(world, world.bot.entities[COW_ID]!);
        standBy(world, world.bot.entities[SECOND_COW_ID]!);
        await feed(world, world.bot.entities[SECOND_COW_ID]!);
      }
      let birthTick: number | undefined;
      const giveUpAt = harness.server.gameTime + 1_000;
      while (birthTick === undefined && harness.server.gameTime < giveUpAt) {
        await advance(harness, 1);
        if (newCows(harness, [COW_ID, SECOND_COW_ID]).length > 0) birthTick = harness.server.gameTime;
      }
      assert.ok(birthTick !== undefined, "a young came");
      const atBirth = listened.hearts.filter((_, index) => listened.ticks[index] === birthTick);
      assert.deepEqual(atBirth, [COW_ID], "one heart for the first parent at the birth");
      await advanceTo(quiet, quiet.server.gameTime + YOUNG_AFTER_TICKS + 10);
      assert.equal(quietHearts.hearts.length, 2, "without a young only the two feeds sent hearts");
    } finally {
      listened.stop();
      quietHearts.stop();
    }
  });

  test(`the birth hearts come before the young's spawn, at ${rate} tps`, async () => {
    // `animal-breed-young`'s `ownedNewborns` reads the young only after the parent's status: the order is the test's point.
    const harness = farm(rate, { [COW_ID]: cowAt(2.5), [SECOND_COW_ID]: cowAt(4.5) }, { wheat: 4 });
    await feed(harness, harness.bot.entities[COW_ID]!);
    standBy(harness, harness.bot.entities[SECOND_COW_ID]!);
    await feed(harness, harness.bot.entities[SECOND_COW_ID]!);
    const order: string[] = [];
    harness.bot._client.on("entity_status", (packet: { entityId: number }) => {
      if (packet.entityId === COW_ID) order.push("hearts");
    });
    harness.bot.on("entitySpawn", (entity: Entity) => {
      if (entity.id !== COW_ID && entity.id !== SECOND_COW_ID) order.push("spawn");
    });
    const giveUpAt = harness.server.gameTime + 1_000;
    while (!order.includes("spawn") && harness.server.gameTime < giveUpAt) await advance(harness, 1);
    assert.deepEqual(order, ["hearts", "spawn"], "the parent's hearts come first, then the young");
  });

  test(`the love reader counts down from 600, at ${rate} tps`, async () => {
    const harness = farm(rate, { [COW_ID]: cowAt(2.5) });
    const cow = harness.bot.entities[COW_ID]!;
    const { ticks, stop } = listenHearts(harness);
    try {
      assert.equal(harness.animals.loveTicksLeft(cow), 0, "an animal never fed is not in love");
      await feed(harness, cow);
      const lovedAt = ticks[0]!;
      assert.equal(harness.animals.loveTicksLeft(cow), LOVE_TICKS - (harness.server.gameTime - lovedAt), "600 ticks from the feed, less the ticks since");
      await advanceTo(harness, lovedAt + LOVE_TICKS - 1);
      assert.equal(harness.animals.loveTicksLeft(cow), 1, "one tick of love is left one tick before the end");
      await advanceTo(harness, lovedAt + LOVE_TICKS);
      assert.equal(harness.animals.loveTicksLeft(cow), 0, "the love is over after 600 ticks");
      await advanceTo(harness, lovedAt + LOVE_TICKS + 10);
      assert.equal(harness.animals.loveTicksLeft(cow), 0, "the love stays over after its end, never negative");
    } finally {
      stop();
    }
  });
}
