/**
 * The rest record of `breed_animals` (spec `2026-12-21-ranching-r3-fixes` D2): an animal the game refused is marked resting until now + 600 ticks,
 * the parent a call fed with hearts is marked until its hearts + 600 when the call ends without a young, and `use_on_animals` marks the animal it
 * fed with hearts the same way. A mark never shortens a longer one. The fixtures are `breed-fixtures.test.ts`; the rates are T4 (20 and 10 tps).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { parseUseOnAnimalsRequest, type UseOnAnimalsResult } from "../use-on-animals/contract.js";
import { useOnAnimals } from "../use-on-animals/use-on-animals.js";
import { breedRestOf } from "./breed-animals.js";
import { restAtLeast, restKeyOf } from "./breed-run.js";
import {
  COW_A,
  COW_B,
  COW_C,
  HOME,
  LOVE_TICKS,
  SETTLE_MS,
  at,
  cowAt,
  entityOf,
  farm,
  feedByHand,
  heartsAtBotAge,
  type Farm,
} from "./breed-fixtures.test.js";

/** The fourth cow of the first case, 8.5 blocks off (the ids of the fixtures are 10 to 12). */
const COW_D = 13;
/** Where the bot stands to feed the cow at 4.5 blocks (2 blocks from it). */
const BESIDE_4_5 = new Vec3(4.5, 64, 2.5);
/** Where the bot stands to feed the cow at 6.5 blocks (within reach of the cows at 6.5 and 8.5). */
const BESIDE_7_5 = new Vec3(7.5, 64, 2.5);
/** Where the bot stands to feed the cow at 4.5 blocks in the `use_on_animals` case (within reach of the cows at 4.5 and 6.5). */
const BESIDE_5_5 = new Vec3(5.5, 64, 2.5);

/** `use_on_animals` on the farm's bot, settled on the farm's fake clock; `error` is "" when the result carries none. */
async function useOn(f: Farm, input: Record<string, unknown>): Promise<UseOnAnimalsResult & { readonly error: string }> {
  const settled: UseOnAnimalsResult = await f.harness.clock.settle(useOnAnimals(f.harness.bot, f.navigation, parseUseOnAnimalsRequest(input), {}), SETTLE_MS);
  return { ...settled, error: "error" in settled ? settled.error : "" };
}

for (const tps of [20, 10]) {
  test(`a cow the game refused and the cow fed before it are not picked again: the next call breeds the other two at ${tps} tps`, async () => {
    using f = farm({
      tps,
      carried: { wheat: 8 },
      entities: { [COW_B]: cowAt(2.5), [COW_A]: cowAt(4.5), [COW_C]: cowAt(6.5), [COW_D]: cowAt(8.5) },
    });
    // A is in love from a feed by hand: the call's own feed of it is then refused.
    f.harness.bot.entity.position.set(3.5, 64, 0.5);
    await feedByHand(f, COW_A);
    f.harness.bot.entity.position.set(HOME.x, HOME.y, HOME.z);
    const sendAges: number[] = [];
    f.harness.server.onPacket("use_entity", () => sendAges.push(f.harness.bot.time.age));
    const hearts = heartsAtBotAge(f);
    f.stances.push(BESIDE_4_5);
    const refused = await f.run({ animal: "cow" });
    hearts.stop();
    assert.equal(refused.status, "failed");
    assert.match(refused.error, /^\[BREED_NOT_ACCEPTED\] the cow at 4 64 0 took no wheat/u);
    assert.equal(refused.fed, 1);
    // The refused cow (A) rests until the second send's world age + 40 at the earliest, and no later than the result's world age, + 600.
    const restA = breedRestOf(f.harness.bot).get(restKeyOf(entityOf(f, COW_A)))!;
    assert.ok(restA - LOVE_TICKS >= sendAges[1]! + 40 && restA - LOVE_TICKS <= f.harness.bot.time.age, `A rests until ${restA}, sent at ${sendAges[1]}`);
    // The fed cow (B) with hearts is marked from its hearts' age.
    assert.equal(breedRestOf(f.harness.bot).get(restKeyOf(entityOf(f, COW_B))), hearts.ages.get(COW_B)! + LOVE_TICKS);
    f.stances.push(BESIDE_7_5);
    const sentBefore = f.sent().length;
    const next = await f.run({ animal: "cow" });
    assert.equal(next.status, "succeeded", next.error);
    assert.deepEqual(next.parents, [at(6.5), at(8.5)]);
    assert.equal(f.sent().length - sentBefore, 2);
  });

  test(`a feed nobody answered marks nothing: a stopped server, or a cancel after the send and before the hearts, at ${tps} tps`, async () => {
    {
      using f = farm({ tps });
      f.harness.server.stop();
      const result = await f.run({ animal: "cow" });
      assert.equal(result.status, "failed");
      assert.match(result.error, /^\[BREED_NO_ANSWER\]/u);
      assert.equal(breedRestOf(f.harness.bot).size, 0, "a stopped server marked a rest");
    }
    {
      using f = farm({ tps });
      const stop = new AbortController();
      f.harness.server.onPacket("use_entity", () => stop.abort(new Error("reflex takeover")));
      const result = await f.run({ animal: "cow" }, stop.signal);
      assert.equal(result.status, "cancelled");
      assert.equal(result.fed, 1);
      assert.equal(breedRestOf(f.harness.bot).size, 0, "a cancel before the hearts marked a rest");
    }
  });

  test(`a cancel after the first hearts marks the fed cow until its hearts + ${LOVE_TICKS} at ${tps} tps`, async () => {
    using f = farm({ tps });
    const stop = new AbortController();
    const hearts = heartsAtBotAge(f);
    f.stances.push(BESIDE_4_5);
    const pending = f.run({ animal: "cow" }, stop.signal);
    for (let tick = 0; tick < 100 && !hearts.ages.has(COW_A); tick += 1) await f.advance(1);
    assert.ok(hearts.ages.has(COW_A), "no hearts within 100 ticks");
    stop.abort(new Error("reflex takeover"));
    const result = await pending;
    hearts.stop();
    assert.equal(result.status, "cancelled", result.error);
    assert.equal(breedRestOf(f.harness.bot).size, 1);
    assert.equal(breedRestOf(f.harness.bot).get(restKeyOf(entityOf(f, COW_A))), hearts.ages.get(COW_A)! + LOVE_TICKS);
  });

  test(`use_on_animals that brings hearts marks the cow it fed; the next breed takes the other two at ${tps} tps`, async () => {
    using f = farm({
      tps,
      carried: { wheat: 8 },
      entities: { [COW_A]: cowAt(2.5), [COW_B]: cowAt(4.5), [COW_C]: cowAt(6.5) },
    });
    const hearts = heartsAtBotAge(f);
    const used = await useOn(f, { animal: "cow", item: "wheat", count: 1 });
    hearts.stop();
    assert.equal(used.status, "succeeded", used.error);
    assert.equal(f.harness.bot.inventory.items().find((item) => item.name === "wheat")?.count, 7);
    assert.equal(breedRestOf(f.harness.bot).get(restKeyOf(entityOf(f, COW_A))), hearts.ages.get(COW_A)! + LOVE_TICKS);
    f.stances.push(BESIDE_5_5);
    const bred = await f.run({ animal: "cow" });
    assert.equal(bred.status, "succeeded", bred.error);
    assert.deepEqual(bred.parents, [at(4.5), at(6.5)]);
  });

  test(`use_on_animals with an item that brings no hearts marks nothing at ${tps} tps`, async () => {
    using f = farm({ tps, carried: { bucket: 1 } });
    const used = await useOn(f, { animal: "cow", item: "bucket", count: 1 });
    assert.equal(used.status, "succeeded", used.error);
    assert.equal(breedRestOf(f.harness.bot).size, 0);
  });

  test(`use_on_animals on a stopped server marks nothing at ${tps} tps`, async () => {
    using f = farm({ tps });
    f.harness.server.onPacket("use_entity", () => f.harness.server.stop());
    const used = await useOn(f, { animal: "cow", item: "wheat", count: 1 });
    assert.match(used.error, /^\[USE_NO_ANSWER\]/u);
    assert.equal(breedRestOf(f.harness.bot).size, 0);
  });
}

test("a mark never shortens a longer rest: a later tick stays, an earlier one is ignored, a later one extends", () => {
  using f = farm();
  const { bot } = f.harness;
  restAtLeast(bot, "entity:1", 9_000);
  restAtLeast(bot, "entity:1", 700);
  assert.equal(breedRestOf(bot).get("entity:1"), 9_000);
  restAtLeast(bot, "entity:1", 9_500);
  assert.equal(breedRestOf(bot).get("entity:1"), 9_500);
});
