/**
 * `breed_animals` on the shared fake bot: two grown animals of a kind fed the food the game says they eat, the young seen (contract checks
 * `animal-feed-love`, `animal-breed-young`, `animal-rest-refuses`; facts `animals-breeding.md`). The fake answers a feed with hearts and one
 * food less, and a pair within the pair range with one young (`fake-bot-animals.ts`: the love span, the rest and the birth tick are its
 * conventions). A walk is a navigation double that stands the bot where the test says. Animals stay put unless a test says: the tempt walk is
 * switched off for cows (`temptFoods`), except in the test that names it. Every `farm()` checks, when its test ends, that no listener of the
 * call is left on the bot, its client or its inventory and that no timer is pending (test-writing T6).
 */
import minecraftData from "minecraft-data";
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, type NavigationRuntime } from "../../navigation/index.js";
import { carriedCount } from "../../world/inventory-count.js";
import { observeMobAge } from "../../world/mob-age.js";
import { SERVER_CLOCK_STOPPED_MS, serverPacedWallMs } from "../../world/world-age.js";
import {
  type FakeBotOptions,
  type FakeHarness,
  createFakeBot,
  createFakeClock,
  itemOf,
  listenersAddedSince,
} from "../../test-support/fake-bot/index.js";
import { huntMob } from "../hunt-mob/hunt-mob.js";
import { dependencies, died, huntOf } from "../hunt-mob/hunt-mob-fixtures.test.js";
import { breedAnimalsResultSchema, parseBreedAnimalsRequest, type BreedAnimalsResult } from "./contract.js";
import { breedRestOf, createBreedAnimalsAction, breedAnimals } from "./breed-animals.js";

const COW_TYPE = minecraftData("1.21.4").entitiesByName.cow!.id;
const COW_A = 10;
const COW_B = 11;
const COW_C = 12;
const HOME = new Vec3(0.5, 64, 0.5);
/** Every call is settled within this much fake time: 600 ticks of love at 10 tps is 60 s, with the feeds and the stall bound on top. */
const SETTLE_MS = 400_000;
const LOVE_TICKS = 600;
/** Fake-clock milliseconds of one server tick at 20 tps. */
const TICK_MS_AT_20 = 1_000 / 20;
/** Server ticks the answer to a feed is waited for. */
const ANSWER_TICKS = 40;
/** Where a walk to the second cow ends: 2 blocks from it. */
const BESIDE_B = new Vec3(4.5, 64, 2.5);
/** A fake-clock look takes slack past a stall or wall bound. */
const LOOK_SLACK_MS = 200;
const LOVE_ENDED = "[BREED_LOVE_ENDED] the first cow was no longer in love when the second could be fed; fed 1";
const B_IN_LOVE = "[BREED_NOT_ACCEPTED] the cow at 4 64 0 took no wheat: it rests after breeding, is in love already, or does not take it; fed";

/** A cow `x` blocks from the origin; its type id and kind are what a hunt reads (`hunt-mob.ts` `loadedTargets`). */
const cowAt = (x: number, extra: Record<string, unknown> = {}) => ({ name: "cow", entityType: COW_TYPE, kind: "Passive mobs", position: new Vec3(x, 64, 0.5), ...extra });

/** Two grown cows, the first within reach of the bot and the second 4 blocks off. */
const TWO_COWS: NonNullable<FakeBotOptions["entities"]> = { [COW_A]: cowAt(2.5), [COW_B]: cowAt(4.5) };
/** Two cows 6.5 and 8.5 blocks off: both need a walk. */
const FAR_COWS: NonNullable<FakeBotOptions["entities"]> = { [COW_A]: cowAt(6.5), [COW_B]: cowAt(8.5) };

interface Farm extends Disposable {
  readonly harness: FakeHarness;
  readonly navigation: NavigationRuntime;
  /** Where each walk ends (a position, or "stuck" for a route that stops), in order; none left: the bot stays. */
  readonly stances: (Vec3 | "stuck")[];
  walks(): number;
  /** The `use_entity` targets the client sent, in order. */
  sent(): number[];
  advance(ticks: number): Promise<void>;
  run(input: Record<string, unknown>, signal?: AbortSignal): Promise<BreedAnimalsResult & { readonly error: string }>;
}

interface FarmOptions extends FakeBotOptions {
  readonly tps?: number;
  /** Replace the walk (a route that waits for its abort, or takes game time). */
  readonly navigate?: (farm: Farm, options: Parameters<NavigationRuntime["navigate"]>[0]) => ReturnType<NavigationRuntime["navigate"]>;
}

/** `using f = farm(...)`: the fake clock is installed until the test body ends, then nothing of the calls may be left. */
function farm(options: FarmOptions = {}): Farm {
  const { tps = 20, navigate, ...botOptions } = options;
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const harness = createFakeBot({
    clock,
    position: HOME,
    carried: { wheat: 4 },
    entities: TWO_COWS,
    temptFoods: { cow: [] },
    server: { ticksPerSecond: tps },
    ...botOptions,
  });
  // The navigation's movement policy keeps one `updateSlot` listener for good: it is made before the baseline.
  createMovements(harness.bot);
  const addedOnBot = listenersAddedSince(harness.bot);
  const addedOnClient = listenersAddedSince(harness.bot._client);
  const addedOnInventory = listenersAddedSince(harness.bot.inventory);
  const stances: (Vec3 | "stuck")[] = [];
  let walks = 0;
  const walk: NavigationRuntime["navigate"] = async (walkOptions) => {
    walks += 1;
    if (navigate !== undefined) return navigate(self, walkOptions);
    const stance = stances.shift();
    if (stance === "stuck") return { status: "stopped", reason: "no path", elapsedMs: 0 };
    if (stance) harness.bot.entity.position.set(stance.x, stance.y, stance.z);
    return { status: "completed", elapsedMs: 0 };
  };
  const navigation = { navigate: walk } as unknown as NavigationRuntime;
  const self: Farm = {
    harness, navigation, stances,
    [Symbol.dispose]: () => {
      try {
        for (const event of ["entitySpawn", "entityUpdate", "entityGone", "physicsTick", "time"]) assert.equal(addedOnBot(event), 0, `${event} listeners left`);
        assert.equal(addedOnClient("entity_status"), 0, "entity_status listeners left");
        assert.equal(addedOnInventory("updateSlot"), 0, "updateSlot listeners left");
        assert.equal(clock.pendingGlobalTimers(), 0, "timers left");
      } finally {
        installed[Symbol.dispose]();
      }
    },
    walks: () => walks,
    sent: () => harness.server.packets.filter(({ name }) => name === "use_entity").map(({ data }) => (data as { target: number }).target),
    advance: (ticks) => clock.advance((ticks * 1_000) / tps),
    run: async (input, signal) => {
      const settled: BreedAnimalsResult = await clock.settle(breedAnimals(harness.bot, navigation, parseBreedAnimalsRequest(harness.bot, input), { signal }), SETTLE_MS);
      return { ...settled, error: "error" in settled ? settled.error : "" };
    },
  };
  return self;
}

const entityOf = (f: Farm, id: number) => f.harness.bot.entities[id]!;
const wheatOf = (f: Farm) => carriedCount(f.harness.bot, "wheat");
const youngCows = (f: Farm) => Object.values(f.harness.bot.entities).filter((entity) => entity.name === "cow" && observeMobAge(f.harness.bot, entity) === "baby");
/** The fake clock's now: the walk and stall bounds are measured on it. */
const nowMs = (f: Farm) => f.harness.clock.now();

/** The raw `use_entity` of the food held in the hotbar, with no look first: how a test feeds an animal without the action. */
async function feedByHand(f: Farm, id: number): Promise<void> {
  const { bot } = f.harness;
  const slot = bot.inventory.slots.findIndex((item, index) => index >= bot.inventory.hotbarStart && item?.name === "wheat");
  assert.ok(slot >= 0, "no wheat in the hotbar");
  bot.setQuickBarSlot(slot - bot.inventory.hotbarStart);
  bot._client.write("use_entity", { target: id, mouse: 0, sneaking: false, hand: 0, location: new Vec3(0, 0, 0) });
  await f.advance(2);
}

/** The world ages of the hearts the client was told of (status 18), by entity id. */
function listenHearts(f: Farm): { readonly ages: Map<number, number>; stop(): void } {
  const ages = new Map<number, number>();
  const onStatus = (data: { entityId: number; entityStatus: number }) => {
    if (data.entityStatus === 18 && !ages.has(data.entityId)) ages.set(data.entityId, f.harness.server.gameTime);
  };
  f.harness.bot._client.on("entity_status", onStatus as never);
  return { ages, stop: () => f.harness.bot._client.off("entity_status", onStatus as never) };
}

/** A route that ends, stopped, when its signal aborts (at once when it already has). */
function routeEndingWith(signal: AbortSignal | undefined): ReturnType<NavigationRuntime["navigate"]> {
  const stopped = { status: "stopped", reason: "cancelled", elapsedMs: 0 } as const;
  if (signal?.aborted) return Promise.resolve(stopped);
  return new Promise((resolve) => signal?.addEventListener("abort", () => resolve(stopped), { once: true }));
}

/** Wait on the fake clock, one server tick of 20 tps a look, until the world age reaches `age`. */
async function waitForAge(f: Farm, age: number): Promise<void> {
  while (f.harness.server.gameTime < age) await new Promise<void>((resolve) => setTimeout(resolve, TICK_MS_AT_20));
}

/** A cow's feet, as the result and the notes read a position. */
const at = (x: number, y = 64, z = 0.5) => ({ x, y, z });

for (const tps of [20, 10]) {
  const rate = `at ${tps} tps`;

  test(`two cows bred: two wheat spent, the young named with its position and the counts near ${rate}`, async () => {
    using f = farm({ tps });
    f.stances.push(BESIDE_B);
    const result = await f.run({ animal: "cow" });
    assert.equal(result.status, "succeeded");
    assert.equal(wheatOf(f), 2);
    assert.equal(result.fed, 2);
    assert.equal(result.foodUnconfirmed, 0);
    assert.equal(result.food, "wheat");
    assert.equal(result.animal, "cow");
    assert.deepEqual(result.parents, [at(2.5), at(4.5)]);
    assert.deepEqual(f.sent(), [COW_A, COW_B]);
    const [young] = youngCows(f);
    assert.ok(young, "the fake made no young");
    assert.equal(result.young?.entityId, young.id);
    assert.deepEqual(result.young?.position, { x: young.position.x, y: young.position.y, z: young.position.z });
    assert.deepEqual([result.adultsNear, result.youngNear], [2, 1]);
    assert.equal(result.dimension, f.harness.bot.game.dimension);
    assert.equal(createBreedAnimalsAction(f.harness.bot, f.navigation).formatResult(result), "fed 2 cow wheat: a young cow at 2 64 0");
    const { error: _noError, ...schemaResult } = result; // `run` adds an empty `error` to a result that has none
    breedAnimalsResultSchema.parse(schemaResult);
  });

  test(`the young wait ends at the first age packet past the first hearts + ${LOVE_TICKS}, and says so ${rate}`, async () => {
    using f = farm({ tps, animalYoungAfterTicks: null });
    const hearts = listenHearts(f);
    f.stances.push(BESIDE_B);
    const result = await f.run({ animal: "cow" });
    hearts.stop();
    assert.equal(result.status, "failed");
    assert.equal(result.error, "[BREED_NO_YOUNG_SEEN] fed 2 cow, no young seen near them within 30 s; they rest up to 5 min");
    const first = hearts.ages.get(COW_A)!;
    const ended = f.harness.server.gameTime;
    // The budget ends 20 server ticks past its ticks (the packet origin) and the age packets come every 20 ticks: at most 40 past.
    assert.ok(ended >= first + LOVE_TICKS && ended <= first + LOVE_TICKS + 40, `ended at ${ended}, first hearts at ${first}`);
    assert.equal(result.fed, 2);
    assert.equal(breedRestOf(f.harness.bot).size, 0, "a pair with no young seen was kept resting");
  });

  test(`a stopped server ends the young wait on the stall bound of ${SERVER_CLOCK_STOPPED_MS} ms, the world age still ${rate}`, async () => {
    using f = farm({ tps });
    let sends = 0;
    let stoppedAtMs = 0;
    let stoppedAtAge = 0;
    f.harness.server.onPacket("use_entity", () => {
      sends += 1;
      if (sends === 2) f.harness.server.answer(() => { stoppedAtMs = nowMs(f); stoppedAtAge = f.harness.server.gameTime; f.harness.server.stop(); });
    });
    f.stances.push(BESIDE_B);
    const result = await f.run({ animal: "cow" });
    assert.equal(result.status, "failed");
    assert.match(result.error, /^\[BREED_NO_YOUNG_SEEN\]/u);
    assert.equal(result.fed, 2);
    assert.equal(f.harness.server.gameTime, stoppedAtAge, "the world age moved after the stop");
    const waited = nowMs(f) - stoppedAtMs;
    assert.ok(waited >= SERVER_CLOCK_STOPPED_MS - LOOK_SLACK_MS && waited <= SERVER_CLOCK_STOPPED_MS + LOOK_SLACK_MS, `ended ${waited} ms after the stop`);
  });

  test(`a feed the server refuses is waited for ${ANSWER_TICKS} server ticks, then refused: the cow was in love already ${rate}`, async () => {
    // Stopgap: the fake refuses a feed during the love (the span of 600 is the plan's number, unverified: facts `animals-breeding.md`); a contract check would measure it.
    using f = farm({ tps });
    await feedByHand(f, COW_A);
    const sentAt = f.harness.server.gameTime;
    f.stances.push(BESIDE_B);
    const result = await f.run({ animal: "cow" });
    assert.match(result.error, /^\[BREED_NOT_ACCEPTED\] the cow at 2 64 0 took no wheat/u);
    assert.equal(result.fed, 0);
    const waited = f.harness.server.gameTime - sentAt;
    // The send is at the feed's tick or a look past it; the budget ends 40 + up to 20 ticks past its creation, on an age packet.
    assert.ok(waited >= ANSWER_TICKS && waited <= ANSWER_TICKS + 40 + 40, `waited ${waited} server ticks`);
  });
}

test("a mooshroom has no food tag: fed with the wheat the model names", async () => {
  using f = farm({
    entities: { [COW_A]: { name: "mooshroom", position: new Vec3(2.5, 64, 0.5) }, [COW_B]: { name: "mooshroom", position: new Vec3(4.5, 64, 0.5) } },
    animalFoods: { mooshroom: ["wheat"] },
    temptFoods: { mooshroom: [] },
  });
  f.stances.push(BESIDE_B);
  const done = await f.run({ animal: "mooshroom", food: "wheat" });
  assert.equal(done.status, "succeeded");
  assert.equal(done.food, "wheat");
  assert.equal(wheatOf(f), 2);
});

interface FoodRefusal {
  readonly name: string;
  readonly animal: string;
  readonly carried: Record<string, number>;
  readonly food?: string;
  readonly error: string;
}

const FOOD_REFUSALS: readonly FoodRefusal[] = [
  { name: "no food tag", animal: "mooshroom", carried: { wheat: 4 }, error: '[BREED_NO_FOOD_TAG] no item tag says what mooshroom eats; name the food with "food"' },
  { name: "no food carried", animal: "cow", carried: { stick: 3 }, error: "[BREED_NO_FOOD] cow eats wheat; you carry fewer than 2" },
  { name: "one food carried", animal: "cow", carried: { wheat: 1 }, error: "[BREED_NO_FOOD] cow eats wheat; you carry fewer than 2" },
  { name: "a named food not carried", animal: "cow", carried: { wheat: 4 }, food: "carrot", error: "[BREED_NO_FOOD] cow eats carrot; you carry fewer than 2" },
];

for (const row of FOOD_REFUSALS) test(`refused before any walk: ${row.name}`, async () => {
  using f = farm({ carried: row.carried, entities: { ...TWO_COWS, 13: { name: "mooshroom", position: new Vec3(2.5, 64, 2.5) } } });
  const result = await f.run({ animal: row.animal, ...("food" in row ? { food: row.food } : {}) });
  assert.equal(result.status, "failed");
  assert.equal(result.error, row.error);
  assert.equal(result.fed, 0);
  assert.deepEqual(result.parents, []);
  assert.equal(f.walks(), 0);
  assert.deepEqual(f.sent(), []);
});

test("a pig with one carrot is told every food its kind eats", async () => {
  using f = farm({ carried: { carrot: 1 }, entities: { 20: { name: "pig", position: new Vec3(2.5, 64, 0.5) } } });
  const result = await f.run({ animal: "pig" });
  assert.match(result.error, /^\[BREED_NO_FOOD\] pig eats .*; you carry fewer than 2$/u);
  for (const food of ["carrot", "potato", "beetroot"]) assert.match(result.error, new RegExp(food, "u"));
});

test("no pair: the grown and young counts within 16 blocks, and the pair rule in the text", async () => {
  using f = farm({
    entities: { [COW_A]: cowAt(2.5), 13: cowAt(3.5, { baby: true }), 14: cowAt(30.5), [COW_B]: cowAt(2.5 + 8 + 1) },
  });
  const result = await f.run({ animal: "cow" });
  assert.equal(result.status, "failed");
  assert.equal(
    result.error,
    "[BREED_NO_PAIR] 2 grown and 1 young cow within 16 blocks; two grown ones within 8 blocks of each other that have not just bred are needed",
  );
  assert.deepEqual(f.sent(), []);
  assert.equal(f.walks(), 0);
});

interface UnreachableRow {
  readonly name: string;
  readonly stances: readonly (Vec3 | "stuck")[];
  readonly entities: NonNullable<FakeBotOptions["entities"]>;
  readonly error: string;
  readonly fed: number;
}

const UNREACHABLE: readonly UnreachableRow[] = [
  { name: "the route to the first cow stops", entities: FAR_COWS, stances: ["stuck"], error: "[BREED_UNREACHABLE] could not reach the cow at 6 64 0: no path; fed 0", fed: 0 },
  { name: "the route to the second cow stops: the first stays fed", entities: TWO_COWS, stances: ["stuck"], error: "[BREED_UNREACHABLE] could not reach the cow at 4 64 0: no path; fed 1", fed: 1 },
  { name: "the route ends 3 blocks from the cow", entities: FAR_COWS, stances: [new Vec3(3.5, 64, 0.5)], error: "[BREED_UNREACHABLE] could not reach the cow at 6 64 0: out of reach; fed 0", fed: 0 },
  { name: "the route ends 2.6 blocks from the cow, past the accepted 2.5", entities: FAR_COWS, stances: [new Vec3(3.9, 64, 0.5)], error: "[BREED_UNREACHABLE] could not reach the cow at 6 64 0: out of reach; fed 0", fed: 0 },
];

for (const row of UNREACHABLE) test(`unreachable sends no packet past the fed ones: ${row.name}`, async () => {
  using f = farm({ entities: row.entities });
  f.stances.push(...row.stances);
  const result = await f.run({ animal: "cow" });
  assert.equal(result.status, "failed");
  assert.equal(result.error, row.error);
  assert.equal(result.fed, row.fed);
  assert.equal(result.parents.length, row.fed);
  assert.equal(f.sent().length, row.fed);
  assert.equal(wheatOf(f), 4 - row.fed);
});

test("a cow 2.5 blocks from the bot is within reach, one 2.6 blocks off is not (the edge of BREED_REACH)", async () => {
  using f = farm({ entities: FAR_COWS });
  f.stances.push(new Vec3(4.0, 64, 0.5), new Vec3(6.0, 64, 0.5)); // 2.5 blocks from each cow
  const result = await f.run({ animal: "cow" });
  assert.equal(result.status, "succeeded", result.error);
});

test("a cow that comes to the held food and stops 2.11 blocks from the bot (animal-tempt-follow) is within reach", async () => {
  // The tempt walk is on: the second cow walks to the bot while the first is fed, and the route to it takes the 40 ticks it needs.
  using f = farm({
    temptFoods: undefined,
    entities: { [COW_A]: cowAt(2.5), [COW_B]: cowAt(5.5) },
    navigate: async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, ANSWER_TICKS * TICK_MS_AT_20));
      return { status: "completed", elapsedMs: 0 };
    },
  });
  const result = await f.run({ animal: "cow" });
  assert.equal(result.status, "succeeded", result.error);
  assert.deepEqual(f.sent(), [COW_A, COW_B]);
  const stoodAt = entityOf(f, COW_B).position.distanceTo(f.harness.bot.entity.position);
  assert.ok(stoodAt > 2 && stoodAt <= 2.5, `the tempted cow stood ${stoodAt} blocks off`);
});

test("a resting parent refuses: the second cow took no food, the first stays fed", async () => {
  // Stopgap: the fake keeps a parent resting 125 ticks after its birth (the measured refusal is within 39 ticks, the rest of 6000 is unverified:
  // facts `animals-breeding.md`). B and C breed by hand, so the action's own rest map knows nothing of them; A is free.
  using f = farm({ carried: { wheat: 6 }, entities: { [COW_A]: cowAt(2.5), [COW_B]: cowAt(4.5), [COW_C]: cowAt(6.5) } });
  f.harness.bot.entity.position.set(3.5, 64, 0.5);
  await feedByHand(f, COW_B);
  await feedByHand(f, COW_C);
  await f.advance(260);
  assert.equal(youngCows(f).length, 1, "the hand-fed pair made no young");
  entityOf(f, COW_C).position.set(15.5, 64, 0.5); // apart from B: only A and B can pair now
  f.harness.bot.entity.position.set(HOME.x, HOME.y, HOME.z);
  f.harness.bot.setQuickBarSlot(8);
  f.stances.push(BESIDE_B);
  const spent = wheatOf(f);
  const result = await f.run({ animal: "cow" });
  assert.equal(result.status, "failed");
  assert.equal(result.error, `${B_IN_LOVE} 1`);
  assert.equal(result.fed, 1);
  assert.equal(wheatOf(f), spent - 1);
  assert.equal(result.parents.length, 1);
});

interface LoveRow {
  /** The walk to the second cow ends when the world age is this many ticks past the first hearts. */
  readonly walkUntil: number;
  readonly accepted: boolean;
}

// The bound: the second feed is sent only while the world age is within 600 ticks of the first hearts, read again after the aim (1 to 3 ticks).
const LOVE_BOUND: readonly LoveRow[] = [
  { walkUntil: 560, accepted: true },
  { walkUntil: LOVE_TICKS - 1, accepted: false },
  { walkUntil: 700, accepted: false },
];

for (const row of LOVE_BOUND) test(`the second feed after a walk ending ${row.walkUntil} ticks past the first hearts is ${row.accepted ? "sent" : "refused: the love is over"}`, async () => {
  const hearts: { current?: ReturnType<typeof listenHearts> } = {};
  using f = farm({
    navigate: async (self) => {
      await waitForAge(self, hearts.current!.ages.get(COW_A)! + row.walkUntil);
      self.harness.bot.entity.position.set(BESIDE_B.x, BESIDE_B.y, BESIDE_B.z);
      return { status: "completed", elapsedMs: 0 };
    },
  });
  hearts.current = listenHearts(f);
  const result = await f.run({ animal: "cow" });
  hearts.current.stop();
  if (row.accepted) {
    assert.equal(result.status, "succeeded", result.error);
    assert.deepEqual(f.sent(), [COW_A, COW_B]);
    assert.equal(wheatOf(f), 2);
  } else {
    assert.equal(result.error, LOVE_ENDED);
    assert.deepEqual(f.sent(), [COW_A]);
    assert.equal(wheatOf(f), 3);
  }
});

test("a young that comes in the tick of the second hearts is seen: done", async () => {
  using f = farm({ animalYoungAfterTicks: 0 });
  f.stances.push(BESIDE_B);
  const result = await f.run({ animal: "cow" });
  assert.equal(result.status, "succeeded", result.error);
  assert.equal(youngCows(f).length, 1);
});

test("late baby metadata: a cow that spawns grown and is flagged baby 20 ticks later is the young", async () => {
  using f = farm({ animalYoungAfterTicks: null });
  const babyIndex = f.harness.bot.registry.entitiesByName.cow!.metadataKeys!.indexOf("baby");
  let sends = 0;
  f.harness.server.onPacket("use_entity", () => {
    sends += 1;
    if (sends !== 2) return;
    f.harness.server.answer(() => {
      const born = f.harness.entities.spawn({ name: "cow", position: new Vec3(3.5, 64, 0.5) });
      assert.equal(observeMobAge(f.harness.bot, born), "adult", "the spawn already carried the flag");
      setTimeout(() => {
        Reflect.set(born.metadata, babyIndex, true);
        f.harness.bot.emit("entityUpdate", born);
      }, 20 * TICK_MS_AT_20);
    });
  });
  f.stances.push(BESIDE_B);
  const result = await f.run({ animal: "cow" });
  assert.equal(result.status, "succeeded", result.error);
  assert.deepEqual(result.young?.position, { x: 3.5, y: 64, z: 0.5 });
});

test("a pre-existing young is not counted: only a young that appears after the first feed is", async () => {
  using f = farm({ animalYoungAfterTicks: null, entities: { ...TWO_COWS, 13: cowAt(3.5, { baby: true }) } });
  f.stances.push(BESIDE_B);
  const result = await f.run({ animal: "cow" });
  assert.equal(result.status, "failed");
  assert.match(result.error, /^\[BREED_NO_YOUNG_SEEN\]/u);
  assert.equal(result.young, null);
});

test("a young that loads during the walk to the first cow, before the first send, is baseline too", async () => {
  using f = farm({
    animalYoungAfterTicks: null,
    entities: FAR_COWS,
    navigate: async (self) => {
      self.harness.bot.entity.position.set(7.5, 64, 2.0); // within reach of both cows
      self.harness.entities.spawn({ name: "cow", position: new Vec3(7.5, 64, 0.5), baby: true }); // a chunk's young comes into view
      return { status: "completed", elapsedMs: 0 };
    },
  });
  const result = await f.run({ animal: "cow" });
  assert.match(result.error, /^\[BREED_NO_YOUNG_SEEN\]/u);
  assert.equal(result.young, null);
});

// The young is looked for within 8 blocks of a parent (PAIR_RANGE): the second cow stands at 4.5.
for (const row of [{ gap: 7.9, seen: true }, { gap: 8.1, seen: false }]) {
  test(`a young born ${row.gap} blocks from the nearer parent is ${row.seen ? "this pair's" : "not seen"}`, async () => {
    using f = farm({ animalYoungAfterTicks: null });
    let sends = 0;
    f.harness.server.onPacket("use_entity", () => {
      sends += 1;
      if (sends === 2) f.harness.server.answer(() => void f.harness.entities.spawn({ name: "cow", position: new Vec3(4.5 + row.gap, 64, 0.5), baby: true }));
    });
    f.stances.push(BESIDE_B);
    const result = await f.run({ animal: "cow" });
    if (row.seen) assert.equal(result.status, "succeeded", result.error);
    else assert.match(result.error, /^\[BREED_NO_YOUNG_SEEN\]/u);
  });
}

test("food use unconfirmed: hearts came and the count did not move, done with the clause", async () => {
  using f = farm();
  const { bot, inventory, server } = f.harness;
  let sends = 0;
  server.onPacket("use_entity", () => {
    sends += 1;
    if (sends !== 1) return;
    const before = wheatOf(f);
    // The count is back where it was when the server's answer has run (another player's pickup can move a count the same way).
    server.answer(() => {
      const slot = bot.inventory.slots.findIndex((item) => item?.name === "wheat");
      inventory.updateSlot(slot, itemOf(bot.registry, "wheat", before));
    });
  });
  f.stances.push(BESIDE_B);
  const result = await f.run({ animal: "cow" });
  assert.equal(result.status, "succeeded");
  assert.equal(result.foodUnconfirmed, 1);
  assert.equal(createBreedAnimalsAction(bot, f.navigation).formatResult(result), "fed 2 cow wheat: a young cow at 2 64 0; food use of 1 unconfirmed");
});

test("the rest map skips the parents: a second call finds no pair, and the rest map names both", async () => {
  using f = farm({ carried: { wheat: 8 } });
  // Real entities carry their uuid; the fake's carry none until its own task gives them one, so each gets its own here.
  Reflect.set(entityOf(f, COW_A), "uuid", "00000000-0000-4000-8000-00000000000a");
  Reflect.set(entityOf(f, COW_B), "uuid", "00000000-0000-4000-8000-00000000000b");
  f.stances.push(BESIDE_B);
  const first = await f.run({ animal: "cow" });
  assert.equal(first.status, "succeeded");
  assert.deepEqual([...breedRestOf(f.harness.bot).keys()].sort(), ["00000000-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000b"]);
  const sentBefore = f.sent().length;
  const second = await f.run({ animal: "cow" });
  assert.match(second.error, /^\[BREED_NO_PAIR\] 2 grown and 1 young cow/u);
  assert.equal(f.sent().length, sentBefore, "the second call sent a packet");
  // The rest ends at the young's world age + 6000: the same bot's map answers `now` against it.
  for (const until of breedRestOf(f.harness.bot).values()) assert.ok(until > f.harness.server.gameTime);
});

test("no rest without a young: the second call picks the same pair again", async () => {
  // Stopgap: the fake refuses a feed during the love (unverified span, facts `animals-breeding.md`).
  using f = farm({ carried: { wheat: 8 }, animalYoungAfterTicks: null });
  f.stances.push(BESIDE_B);
  const first = await f.run({ animal: "cow" });
  assert.match(first.error, /^\[BREED_NO_YOUNG_SEEN\]/u);
  f.stances.push(BESIDE_B);
  const second = await f.run({ animal: "cow" });
  // The same pair is picked (no rest was kept); the bot now stands by the second cow, so that one is fed first, and its love, which began
  // later than the first's, is still on: the game's own refusal answers (`BREED_NOT_ACCEPTED`), nothing is spent.
  assert.equal(second.error, `${B_IN_LOVE} 0`);
  assert.deepEqual(f.sent(), [COW_A, COW_B, COW_B]);
  assert.equal(wheatOf(f), 6);
});

test("a feed the stopped server never answers is not counted: no answer, said so, within the wall bound of the 40 ticks", async () => {
  using f = farm();
  f.harness.server.stop();
  const startedMs = nowMs(f);
  const result = await f.run({ animal: "cow" });
  assert.equal(result.status, "failed");
  assert.equal(result.error, "[BREED_NO_ANSWER] the server gave no sign of an answer to the wheat fed to the cow within 40 ticks; it may have taken it: look at your inventory; fed 0");
  assert.equal(result.fed, 0);
  assert.ok(nowMs(f) - startedMs <= serverPacedWallMs(ANSWER_TICKS) + LOOK_SLACK_MS + 1_500, `ended ${nowMs(f) - startedMs} ms after the start`);
});

interface DuringAimRow {
  readonly name: string;
  /** What happens to the second cow, or the food, a tick after the route to it ends: inside the look at it. */
  readonly happens: (f: Farm) => void;
  readonly error: string;
}

const DURING_AIM: readonly DuringAimRow[] = [
  { name: "the cow is gone", happens: (f) => f.harness.entities.remove(COW_B), error: "[BREED_UNREACHABLE] could not reach the cow at 4 64 0: it moved off or is not grown any more; fed 1" },
  {
    name: "the cow is a baby again",
    happens: (f) => void Reflect.set(entityOf(f, COW_B).metadata, f.harness.bot.registry.entitiesByName.cow!.metadataKeys!.indexOf("baby"), true),
    error: "[BREED_UNREACHABLE] could not reach the cow at 4 64 0: it moved off or is not grown any more; fed 1",
  },
  { name: "the cow walks 5 blocks off", happens: (f) => entityOf(f, COW_B).position.set(9.5, 64, 0.5), error: "[BREED_UNREACHABLE] could not reach the cow at 4 64 0: out of reach after the aim; fed 1" },
];

for (const row of DURING_AIM) test(`a check fails inside the aim at the second cow: ${row.name}; no second packet`, async () => {
  using f = farm({
    navigate: async (self) => {
      self.harness.bot.entity.position.set(BESIDE_B.x, BESIDE_B.y, BESIDE_B.z);
      setTimeout(() => row.happens(self), TICK_MS_AT_20);
      return { status: "completed", elapsedMs: 0 };
    },
  });
  const result = await f.run({ animal: "cow" });
  assert.equal(result.error, row.error);
  assert.equal(result.fed, 1);
  assert.deepEqual(f.sent(), [COW_A]);
});

test("the food is gone after the first feed: refused before the walk to the second cow, nothing sent", async () => {
  using f = farm();
  let sends = 0;
  f.harness.server.onPacket("use_entity", () => {
    sends += 1;
    if (sends !== 1) return;
    // After the server's answer to the first feed the last wheat is taken (another player, a chest, a drop).
    f.harness.server.answer(() => f.harness.server.answer(() => {
      for (let slot = 0; slot < f.harness.bot.inventory.slots.length; slot += 1)
        if (f.harness.bot.inventory.slots[slot]?.name === "wheat") f.harness.inventory.updateSlot(slot, null as never);
    }));
  });
  f.stances.push(BESIDE_B);
  const result = await f.run({ animal: "cow" });
  assert.equal(result.error, "[BREED_NO_FOOD] the wheat left your inventory before the cow could be fed; fed 1");
  assert.deepEqual(f.sent(), [COW_A]);
});

test("cancel during the walk: nothing fed, no packet, the body free, nothing left; the next call works", async () => {
  let routes = 0;
  using f = farm({
    entities: FAR_COWS,
    navigate: (self, { signal }) => {
      routes += 1;
      if (routes > 1) {
        self.harness.bot.entity.position.set(7.5, 64, 2.0); // within reach of both cows
        return Promise.resolve({ status: "completed", elapsedMs: 0 });
      }
      return routeEndingWith(signal);
    },
  });
  const cancel = new AbortController();
  const pending = f.run({ animal: "cow" }, cancel.signal);
  await new Promise((resolve) => setImmediate(resolve)); // let the call reach its route
  assert.equal(routes, 1, "the call never reached its walk");
  cancel.abort(new Error("cancelled by the model"));
  const result = await pending;
  assert.equal(result.status, "cancelled");
  assert.equal(result.fed, 0);
  assert.match(result.error, /cancelled by the model/u);
  assert.deepEqual(f.sent(), []);
  assert.equal(wheatOf(f), 4);
  // The next action from here: the same call again finishes (the cancelled one fed nothing and rests nothing).
  const next = await f.run({ animal: "cow" });
  assert.equal(next.status, "succeeded", next.error);
});

test("a reflex takes the body during the walk to the second cow: fed 1 in the receipt, no second use_entity, and the next call picks the pair again", async () => {
  const stop = new AbortController();
  let routes = 0;
  using f = farm({
    navigate: (_self, { signal }) => {
      routes += 1;
      if (routes === 1) {
        stop.abort(new Error("reflex takeover"));
        return routeEndingWith(signal);
      }
      return Promise.resolve({ status: "completed", elapsedMs: 0 });
    },
  });
  const result = await f.run({ animal: "cow" }, stop.signal);
  assert.equal(result.status, "cancelled");
  assert.equal(result.fed, 1);
  assert.deepEqual(result.parents, [at(2.5)]);
  assert.match(result.error, /reflex takeover; fed 1/u);
  assert.deepEqual(f.sent(), [COW_A]);
  assert.equal(wheatOf(f), 3);
  assert.equal(breedRestOf(f.harness.bot).size, 0);
  // The next call: the cow fed first is still in love, the game refuses it, nothing is spent, the call ends at its answer bound.
  const next = await f.run({ animal: "cow" });
  assert.match(next.error, /^\[BREED_NOT_ACCEPTED\] the cow at 2 64 0 took no wheat/u);
  assert.equal(wheatOf(f), 3);
});

test("a cancel inside the look at the second cow ends the call: fed 1, no second packet", async () => {
  const stop = new AbortController();
  using f = farm({
    navigate: async (self) => {
      self.harness.bot.entity.position.set(BESIDE_B.x, BESIDE_B.y, BESIDE_B.z);
      setTimeout(() => stop.abort(new Error("reflex takeover")), TICK_MS_AT_20);
      return { status: "completed", elapsedMs: 0 };
    },
  });
  const result = await f.run({ animal: "cow" }, stop.signal);
  assert.equal(result.status, "cancelled");
  assert.equal(result.fed, 1);
  assert.deepEqual(f.sent(), [COW_A]);
});

test("a cancel after the send, before the answer, still counts the fed one", async () => {
  using f = farm();
  const stop = new AbortController();
  f.harness.server.onPacket("use_entity", () => stop.abort(new Error("reflex takeover")));
  const result = await f.run({ animal: "cow" }, stop.signal);
  assert.equal(result.status, "cancelled");
  assert.equal(result.fed, 1);
  assert.deepEqual(f.sent(), [COW_A]);
});

test("a stopped server does not hold a cancel: the abort ends the answer wait at once", async () => {
  using f = farm();
  f.harness.server.onPacket("use_entity", () => f.harness.server.stop());
  const stop = new AbortController();
  const pending = f.run({ animal: "cow" }, stop.signal);
  await f.harness.clock.advance(1_000);
  stop.abort(new Error("reflex takeover"));
  const result = await pending;
  assert.equal(result.status, "cancelled");
});

test("a cancel during the young wait: both fed, no young, no rest kept, and the next call picks the pair again", async () => {
  const stop = new AbortController();
  using f = farm({ animalYoungAfterTicks: null });
  let sends = 0;
  f.harness.server.onPacket("use_entity", () => {
    sends += 1;
    if (sends === 2) setTimeout(() => stop.abort(new Error("reflex takeover")), 100 * TICK_MS_AT_20);
  });
  f.stances.push(BESIDE_B);
  const result = await f.run({ animal: "cow" }, stop.signal);
  assert.equal(result.status, "cancelled");
  assert.equal(result.fed, 2);
  assert.equal(result.young, null);
  assert.equal(breedRestOf(f.harness.bot).size, 0);
  const next = await f.run({ animal: "cow" });
  assert.match(next.error, /^\[BREED_NOT_ACCEPTED\]/u);
});

test("unknown input is refused before the body: an unknown key, an unknown animal, an unknown food, a non-animal", () => {
  using f = farm();
  const { bot } = f.harness;
  assert.throws(() => parseBreedAnimalsRequest(bot, { animal: "cow", count: 2 }));
  assert.throws(() => parseBreedAnimalsRequest(bot, { animal: "gryphon" }), /gryphon/u);
  assert.throws(() => parseBreedAnimalsRequest(bot, { animal: "cow", food: "moonrock" }), /moonrock/u);
  assert.throws(() => parseBreedAnimalsRequest(bot, { animal: "zombie" }), /zombie/u);
  assert.throws(() => parseBreedAnimalsRequest(bot, {}));
  assert.deepEqual(parseBreedAnimalsRequest(bot, { animal: " Minecraft:Cow ", food: "Wheat" }), { animal: "cow", food: "wheat" });
});

test("the next action from a done breed: a hunt of a cow runs to its end and takes a parent, never the young", async () => {
  using f = farm();
  f.stances.push(BESIDE_B);
  const bred = await f.run({ animal: "cow" });
  assert.equal(bred.status, "succeeded");
  assert.equal(f.harness.bot.heldItem?.name, "wheat", "the food is still in the hand (the next action equips its own)");
  // Stopgap: the fake's spawn gives no entity type, which the hunt reads: the young gets its kind's here (a fake gap, reported), and the hunt must still leave it.
  const [young] = youngCows(f);
  Reflect.set(young!, "entityType", COW_TYPE);
  // The young stands nearest of all (born at the first parent's feet).
  young!.position.set(0.5, 64, 1.5);
  const engaged: number[] = [];
  const inventory = { count: 0 };
  const result = await f.harness.clock.settle(
    huntMob(f.harness.bot, huntOf("cow", "beef"), {}, {
      ...dependencies(f.harness.bot, inventory, []),
      engageTarget: async (target) => { engaged.push(target.id); return died(1, target.position.x); },
    }),
    60_000,
  );
  // The engagement double takes no beef into the inventory, so the hunt goes on past each parent and ends when only the young is left.
  assert.deepEqual([...engaged].sort(), [COW_A, COW_B], `engaged ${engaged.join(", ")}; the young is #${young!.id}`);
  assert.equal(result.termination, "no_loaded_targets");
  assert.match(result.status === "succeeded" ? "" : result.error, /^\[HUNT_TARGET_NOT_LOADED\] Only young cow loaded \(they drop nothing\)/u);
});

// Breeding inside a pen (plan 2026-12-14-animal-breeding Task 15): `within` is the pen's inside box, whole cells, corners included.
/** A box round the two default cows (x 2.5 and 4.5): cells 0 to 6 on x, 64 to 65 on y, -2 to 2 on z. */
const PEN = { min: { x: 0, y: 64, z: -2 }, max: { x: 6, y: 65, z: 2 } };
/** The same box from x 3 on: its fence line is 2.5 (inclusive), so a cow at 1.5 or 2.0 stands outside it. */
const PEN_FROM_3 = { min: { x: 3, y: 64, z: -2 }, max: { x: 6, y: 65, z: 2 } };
const OUTSIDE_NOTE = "it is outside the box you named";
const heldName = (f: Farm) => f.harness.bot.heldItem?.name ?? null;

test("within picks the pair inside: a closer grown cow outside the box is not fed", async () => {
  using f = farm({ entities: { [COW_C]: cowAt(1.5), [COW_A]: cowAt(4.5), [COW_B]: cowAt(6.5) } });
  f.stances.push(new Vec3(2.5, 64, 0.5), new Vec3(5.0, 64, 0.5));
  const result = await f.run({ animal: "cow", within: PEN_FROM_3 });
  assert.equal(result.status, "succeeded", result.error);
  assert.deepEqual(f.sent(), [COW_A, COW_B]);
  assert.deepEqual(result.parents, [at(4.5), at(6.5)]);
});

test("within counts the box: the grown and young counts and the pair rule name it", async () => {
  using f = farm({ entities: { [COW_A]: cowAt(4.5), 13: cowAt(4.5, { baby: true }), 14: cowAt(1.5), 15: cowAt(2.0) } });
  const result = await f.run({ animal: "cow", within: PEN_FROM_3 });
  assert.equal(result.status, "failed");
  assert.equal(
    result.error,
    "[BREED_NO_PAIR] 1 grown and 1 young cow inside the box 3 64 -2 to 6 65 2, within 16 blocks of you; two grown ones inside it within 8 blocks of each other that have not just bred are needed",
  );
  assert.deepEqual(f.sent(), []);
});

// Plan 2026-12-19-pf1-live-fixes Task 4: a refusal with no grown animal within 16 blocks names the nearest grown one loaded.
const NO_PAIR_HEAD = "[BREED_NO_PAIR] 0 grown and 0 young cow within 16 blocks; two grown ones within 8 blocks of each other that have not just bred are needed";
const NO_PAIR_BOX_HEAD = "[BREED_NO_PAIR] 0 grown and 0 young cow inside the box 3 64 -2 to 6 65 2, within 16 blocks of you; two grown ones inside it within 8 blocks of each other that have not just bred are needed";

test("no grown cow within 16: the nearest grown one loaded is named by its distance and cell", async () => {
  using f = farm({ entities: { [COW_A]: cowAt(40.5) } });
  const result = await f.run({ animal: "cow" });
  assert.equal(result.status, "failed");
  assert.equal(result.error, `${NO_PAIR_HEAD}; the nearest grown cow loaded is 40 blocks away at 40 64 0`);
  assert.deepEqual(f.sent(), []);
  assert.equal(f.walks(), 0);
});

test("no grown cow within 16 and none loaded: the clause says none loaded", async () => {
  using f = farm({ entities: {} });
  const result = await f.run({ animal: "cow" });
  assert.equal(result.error, `${NO_PAIR_HEAD}; none loaded`);
});

test("one grown cow in range with no partner: today's text, no clause", async () => {
  using f = farm({ entities: { [COW_A]: cowAt(2.5) } });
  const result = await f.run({ animal: "cow" });
  assert.equal(
    result.error,
    "[BREED_NO_PAIR] 1 grown and 0 young cow within 16 blocks; two grown ones within 8 blocks of each other that have not just bred are needed",
  );
});

test("within: a grown cow outside the box is counted as refused, not named", async () => {
  using f = farm({ entities: { [COW_A]: cowAt(1.5) } });
  const result = await f.run({ animal: "cow", within: PEN_FROM_3 });
  assert.equal(result.error, `${NO_PAIR_BOX_HEAD}; 1 grown cow loaded, none that this call may use`);
  assert.deepEqual(f.sent(), []);
});

test("within: a grown cow inside the box beyond 16 blocks is named as inside the box", async () => {
  using f = farm({ entities: { [COW_A]: cowAt(40.5) } });
  const result = await f.run({ animal: "cow", within: { min: { x: 30, y: 64, z: -2 }, max: { x: 45, y: 65, z: 2 } } });
  assert.equal(
    result.error,
    "[BREED_NO_PAIR] 0 grown and 0 young cow inside the box 30 64 -2 to 45 65 2, within 16 blocks of you; two grown ones inside it within 8 blocks of each other that have not just bred are needed; the nearest grown cow loaded inside the box is 40 blocks away at 40 64 0",
  );
});

test("the named cell: the bot moved to the named cow's cell beside a second grown cow, the next call breeds", async () => {
  using f = farm({ entities: { [COW_A]: cowAt(40.5), [COW_B]: cowAt(41.5) } });
  const first = await f.run({ animal: "cow" });
  assert.match(first.error, /the nearest grown cow loaded is 40 blocks away at 40 64 0$/u);
  f.harness.bot.entity.position.set(38.5, 64, 0.5);
  f.stances.push(new Vec3(40.5, 64, 0.5)); // the walk to the named cell 40 64 0
  const walksBefore = f.walks();
  const second = await f.run({ animal: "cow" });
  assert.equal(f.walks(), walksBefore + 1);
  assert.equal(second.status, "succeeded", second.error);
  assert.deepEqual(f.sent(), [COW_A, COW_B]);
});

test("within is whole cells, min at or below max: a fractional corner and an upside-down box are refused before the body", () => {
  using f = farm();
  const { bot } = f.harness;
  assert.throws(() => parseBreedAnimalsRequest(bot, { animal: "cow", within: { min: { x: 0.5, y: 64, z: 0 }, max: PEN.max } }));
  assert.throws(() => parseBreedAnimalsRequest(bot, { animal: "cow", within: { min: PEN.max, max: PEN.min } }), /within needs min at or below max/u);
  assert.throws(() => parseBreedAnimalsRequest(bot, { animal: "cow", within: { min: PEN.min } }));
  assert.deepEqual(parseBreedAnimalsRequest(bot, { animal: "cow", within: PEN }).within, PEN);
  assert.equal(parseBreedAnimalsRequest(bot, { animal: "cow" }).within, undefined);
});

for (const tps of [20, 10]) {
  test(`the food is put away after a done breed: the hand holds no wheat and the summary is the plain one at ${tps} tps`, async () => {
    using f = farm({ tps });
    f.stances.push(BESIDE_B);
    const result = await f.run({ animal: "cow", within: PEN });
    assert.equal(result.status, "succeeded", result.error);
    assert.equal(wheatOf(f), 2);
    assert.notEqual(heldName(f), "wheat");
    assert.equal(result.foodHeld, false);
    assert.equal(createBreedAnimalsAction(f.harness.bot, f.navigation).formatResult(result), "fed 2 cow wheat: a young cow at 2 64 0");
  });
}

test("the hand goes back to the item it held before the call, when that is not the food", async () => {
  using f = farm({ slots: { 37: { name: "iron_sword" } } });
  f.harness.bot.setQuickBarSlot(1);
  assert.equal(heldName(f), "iron_sword");
  f.stances.push(BESIDE_B);
  const result = await f.run({ animal: "cow", within: PEN });
  assert.equal(result.status, "succeeded", result.error);
  assert.equal(heldName(f), "iron_sword");
});

test("put away after a cancel after the first feed", async () => {
  const stop = new AbortController();
  let routes = 0;
  using f = farm({
    navigate: (_self, { signal }) => {
      routes += 1;
      stop.abort(new Error("reflex takeover"));
      return routeEndingWith(signal);
    },
  });
  const result = await f.run({ animal: "cow", within: PEN }, stop.signal);
  assert.equal(routes, 1, "the call never reached the walk to the second cow");
  assert.equal(result.status, "cancelled");
  assert.equal(result.fed, 1);
  assert.notEqual(heldName(f), "wheat");
  assert.match(result.error, /^reflex takeover; fed 1$/u);
});

test("within counts the box on a done call too: grown and young cows outside it are not in the receipt", async () => {
  using f = farm({ entities: { ...TWO_COWS, 13: cowAt(10.5), 14: cowAt(11.5, { baby: true }) } });
  f.stances.push(BESIDE_B);
  const inBox = await f.run({ animal: "cow", within: PEN });
  assert.equal(inBox.status, "succeeded", inBox.error);
  assert.deepEqual([inBox.adultsNear, inBox.youngNear], [2, 1], "the two parents and the one young born in the box");
});

test("without within a done call counts every cow within 16 blocks of the first parent, the box's or not", async () => {
  using f = farm({ entities: { ...TWO_COWS, 13: cowAt(10.5), 14: cowAt(11.5, { baby: true }) } });
  f.stances.push(BESIDE_B);
  const wild = await f.run({ animal: "cow" });
  assert.deepEqual([wild.adultsNear, wild.youngNear], [3, 2]);
});

test("a reflex that put another item in the hand keeps it: only food is put away", async () => {
  const stop = new AbortController();
  using f = farm({
    slots: { 37: { name: "iron_sword" } },
    navigate: (self, { signal }) => {
      self.harness.bot.setQuickBarSlot(1); // the reflex's own hand
      stop.abort(new Error("reflex takeover"));
      return routeEndingWith(signal);
    },
  });
  const result = await f.run({ animal: "cow", within: PEN }, stop.signal);
  assert.equal(result.status, "cancelled");
  assert.equal(heldName(f), "iron_sword");
  assert.equal(f.harness.bot.quickBarSlot, 1);
});

test("only food in the hotbar: kept in the hand and said in the done summary", async () => {
  using f = farm({ carried: { wheat: 64 * 9 } });
  f.stances.push(BESIDE_B);
  const result = await f.run({ animal: "cow", within: PEN });
  assert.equal(result.status, "succeeded", result.error);
  assert.equal(heldName(f), "wheat");
  assert.equal(result.foodHeld, true);
  assert.equal(createBreedAnimalsAction(f.harness.bot, f.navigation).formatResult(result), "fed 2 cow wheat: a young cow at 2 64 0; food still held");
});

test("only food in the hotbar: kept in the hand and said in a failure's text", async () => {
  using f = farm({ carried: { wheat: 64 * 9 }, animalYoungAfterTicks: null });
  f.stances.push(BESIDE_B);
  const failed = await f.run({ animal: "cow", within: PEN });
  assert.equal(failed.error, "[BREED_NO_YOUNG_SEEN] fed 2 cow, no young seen near them within 30 s; they rest up to 5 min; food still held");
  assert.equal(heldName(f), "wheat");
});

test("a non-food hotbar item is taken when no hotbar slot is empty", async () => {
  using f = farm({ carried: { wheat: 64 * 8 }, slots: { 44: { name: "iron_sword" } } });
  f.stances.push(BESIDE_B);
  const result = await f.run({ animal: "cow", within: PEN });
  assert.equal(result.status, "succeeded", result.error);
  assert.equal(heldName(f), "iron_sword");
  assert.equal(result.foodHeld, false);
});

test("without within the food stays in the hand and nothing is said of it", async () => {
  using f = farm();
  f.stances.push(BESIDE_B);
  const result = await f.run({ animal: "cow" });
  assert.equal(heldName(f), "wheat");
  assert.equal(createBreedAnimalsAction(f.harness.bot, f.navigation).formatResult(result), "fed 2 cow wheat: a young cow at 2 64 0");
});

test("within is read again before each feed: the second cow steps out of the box inside the look at it; no second packet", async () => {
  using f = farm({
    navigate: async (self) => {
      self.harness.bot.entity.position.set(BESIDE_B.x, BESIDE_B.y, BESIDE_B.z);
      setTimeout(() => entityOf(self, COW_B).position.set(7.6, 64, 0.5), TICK_MS_AT_20);
      return { status: "completed", elapsedMs: 0 };
    },
  });
  const result = await f.run({ animal: "cow", within: PEN });
  assert.equal(result.error, `[BREED_UNREACHABLE] could not reach the cow at 4 64 0: ${OUTSIDE_NOTE}; fed 1`);
  assert.equal(result.fed, 1);
  assert.deepEqual(f.sent(), [COW_A]);
  assert.notEqual(heldName(f), "wheat");
});

test("within is read again before the second feed for the first cow too: it left the box after its feed", async () => {
  using f = farm();
  let sends = 0;
  f.harness.server.onPacket("use_entity", () => {
    sends += 1;
    if (sends === 1) f.harness.server.answer(() => entityOf(f, COW_A).position.set(-3.5, 64, 0.5));
  });
  f.stances.push(BESIDE_B);
  const result = await f.run({ animal: "cow", within: PEN });
  assert.equal(result.error, `[BREED_UNREACHABLE] could not reach the cow at -4 64 0: ${OUTSIDE_NOTE}; fed 1`);
  assert.deepEqual(f.sent(), [COW_A]);
  assert.equal(f.walks(), 0, "the check before the walk to the second cow did not refuse it");
  assert.notEqual(heldName(f), "wheat");
});

test("within is read again after the look at the second cow for the first cow: it left the box during the aim; no second packet", async () => {
  using f = farm({
    navigate: async (self) => {
      self.harness.bot.entity.position.set(BESIDE_B.x, BESIDE_B.y, BESIDE_B.z);
      setTimeout(() => entityOf(self, COW_A).position.set(-3.5, 64, 0.5), TICK_MS_AT_20);
      return { status: "completed", elapsedMs: 0 };
    },
  });
  const result = await f.run({ animal: "cow", within: PEN });
  assert.equal(result.error, `[BREED_UNREACHABLE] could not reach the cow at -4 64 0: ${OUTSIDE_NOTE}; fed 1`);
  assert.equal(f.walks(), 1, "the walk to the second cow was made, so the refusal came after the look");
  assert.deepEqual(f.sent(), [COW_A]);
});

test("within is read again before the second feed: the bot changed dimension after the first", async () => {
  using f = farm();
  let sends = 0;
  f.harness.server.onPacket("use_entity", () => {
    sends += 1;
    if (sends === 1) f.harness.server.answer(() => void Reflect.set(f.harness.bot.game, "dimension", "minecraft:the_nether"));
  });
  f.stances.push(BESIDE_B);
  const result = await f.run({ animal: "cow", within: PEN });
  assert.equal(result.error, "[BREED_UNREACHABLE] could not reach the cow at 4 64 0: you are in another dimension now; fed 1");
  assert.deepEqual(f.sent(), [COW_A]);
  assert.equal(f.walks(), 0, "the check before the walk to the second cow did not refuse it");
});

test("the next action from a done breed in a pen: the bot walks out and the herd does not follow", async () => {
  // The tempt answers are on (`animal-tempt-follow`): a cow, grown or young, walks to wheat held in the main hand, so the hand decides who follows.
  using f = farm({
    temptFoods: undefined,
    entities: { [COW_A]: cowAt(2.5), [COW_B]: cowAt(5.5) },
    navigate: async (self) => {
      await new Promise<void>((resolve) => setTimeout(resolve, ANSWER_TICKS * TICK_MS_AT_20));
      self.harness.bot.entity.position.set(4.0, 64, 0.5);
      return { status: "completed", elapsedMs: 0 };
    },
  });
  const result = await f.run({ animal: "cow", within: PEN });
  assert.equal(result.status, "succeeded", result.error);
  const herd = Object.values(f.harness.bot.entities).filter((entity) => entity.name === "cow");
  assert.equal(herd.length, 3);
  const before = herd.map((entity) => entity.position.clone());
  // The way out of the gate: the bot ends 6.5 blocks further east, inside the tempt range of every cow.
  f.harness.bot.entity.position.set(10.5, 64, 0.5);
  await f.advance(300);
  herd.forEach((entity, index) => assert.ok(entity.position.distanceTo(before[index]!) < 0.3, `cow #${entity.id} followed ${entity.position.distanceTo(before[index]!)} blocks`));
  assert.equal(heldName(f), null);
  // The next action from here: a second pair in the box is bred from the same hand, and the food leaves it again.
  f.harness.entities.spawn({ name: "cow", position: new Vec3(1.5, 64, 1.5) });
  f.harness.entities.spawn({ name: "cow", position: new Vec3(3.5, 64, 1.5) });
  f.harness.bot.entity.position.set(2.5, 64, 2.5);
  const again = await f.run({ animal: "cow", within: PEN });
  assert.equal(again.status, "succeeded", again.error);
  assert.equal(heldName(f), null);
  assert.equal(wheatOf(f), 0);
});
