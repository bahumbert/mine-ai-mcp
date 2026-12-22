/**
 * `breed_animals` without `within`: the food leaves the hand on every exit once the run has started, as it does with `within` (spec
 * R:s6 B2, plan `2026-12-22-level6-d-fixes-brain.md` Task B3a). The shared fixtures are `breed-fixtures.test.ts`; the `within` cases
 * stay in `breed-animals.test.ts`. Every case runs at 20 and at 10 server ticks a second (test-writing T4).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createBreedAnimalsAction } from "./breed-animals.js";
import { BESIDE_B, COW_A, farm, feedByHand, routeEndingWith, wheatOf, type Farm } from "./breed-fixtures.test.js";
import type { BreedAnimalsResult } from "./contract.js";

const heldName = (f: Farm) => f.harness.bot.heldItem?.name ?? null;
const plainSummary = "fed 2 cow wheat: a young cow at 2 64 0";
const summaryOf = (f: Farm, result: BreedAnimalsResult) => createBreedAnimalsAction(f.harness.bot, f.navigation).formatResult(result);

for (const tps of [20, 10]) {
  test(`without within, a done breed puts the food away: the hand holds no wheat, foodHeld false, the plain summary at ${tps} tps`, async () => {
    using f = farm({ tps });
    f.stances.push(BESIDE_B);
    const result = await f.run({ animal: "cow" });
    assert.equal(result.status, "succeeded", result.error);
    assert.equal(wheatOf(f), 2, "the two wheat fed are spent, the other two stay in the inventory");
    assert.notEqual(heldName(f), "wheat");
    assert.equal(result.foodHeld, false);
    assert.equal(summaryOf(f, result), plainSummary);
  });

  test(`without within, a refused feed puts the food away: BREED_NOT_ACCEPTED, the hand holds no wheat, foodHeld false at ${tps} tps`, async () => {
    using f = farm({ tps });
    // Stopgap: the fake refuses a feed during the love (the span of 600 is the plan's number, unverified: facts `animals-breeding.md`).
    await feedByHand(f, COW_A);
    f.stances.push(BESIDE_B);
    const result = await f.run({ animal: "cow" });
    assert.match(result.error, /^\[BREED_NOT_ACCEPTED\] the cow at 2 64 0 took no wheat/u);
    assert.equal(result.fed, 0);
    assert.notEqual(heldName(f), "wheat");
    assert.equal(result.foodHeld, false);
    assert.doesNotMatch(result.error, /food still held/u);
  });

  test(`without within, an unreachable second cow puts the food away: fed 1, the hand holds no wheat, foodHeld false at ${tps} tps`, async () => {
    using f = farm({ tps });
    // The first cow is in reach and fed; the walk to the second one stops.
    f.stances.push("stuck");
    const result = await f.run({ animal: "cow" });
    assert.equal(result.status, "failed");
    assert.match(result.error, /^\[BREED_UNREACHABLE\] could not reach the cow at 4 64 0: .+; fed 1$/u);
    assert.equal(result.fed, 1);
    assert.notEqual(heldName(f), "wheat");
    assert.equal(result.foodHeld, false);
  });

  test(`without within, a cancel after the first feed puts the food away: cancelled, the hand holds no wheat, foodHeld false at ${tps} tps`, async () => {
    const stop = new AbortController();
    using f = farm({
      tps,
      navigate: (_self, { signal }) => {
        stop.abort(new Error("reflex takeover"));
        return routeEndingWith(signal);
      },
    });
    const result = await f.run({ animal: "cow" }, stop.signal);
    assert.equal(result.status, "cancelled");
    assert.equal(result.fed, 1);
    assert.notEqual(heldName(f), "wheat");
    assert.equal(result.foodHeld, false);
    assert.match(result.error, /^reflex takeover; fed 1$/u);
  });

  test(`without within, food that fills the hotbar stays in the hand: foodHeld true and the summary says it at ${tps} tps`, async () => {
    using f = farm({ tps, carried: { wheat: 64 * 9 } });
    f.stances.push(BESIDE_B);
    const result = await f.run({ animal: "cow" });
    assert.equal(result.status, "succeeded", result.error);
    assert.equal(heldName(f), "wheat");
    assert.equal(result.foodHeld, true);
    assert.equal(summaryOf(f, result), `${plainSummary}; food still held`);
  });
}
