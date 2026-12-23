// Verdict tests for the flint-from-gravel exhausted lottery: the receipt comes from the runtime's own settle.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { parseCollectBlockRequest, type CollectBlockResult } from "../../../src/actions/collect-block/index.js";
import { breakBudget, collectionChance, settle } from "../../../src/actions/collect-block/collect-block.js";
import { createFakeBot } from "../../../src/test-support/fake-bot/index.js";
import { exhaustedLotteryHolds } from "./flint-lottery.ts";

/** The exhausted-lottery receipt of the scenario's request (count 1, flint from gravel), built by the runtime's settle. */
function exhaustedReceipt(): { result: CollectBlockResult; budget: number } {
  const { bot } = createFakeBot();
  const request = parseCollectBlockRequest({ block_name: "gravel", drop: "flint", count: 1, scaffold: false, max_distance: 16 });
  const budget = breakBudget(request.requested, collectionChance(bot, ["gravel"], new Set(["flint"])), null);
  const broken = Array.from({ length: budget }, (_, index) => new Vec3(index, 63, 1));
  const result = settle(bot, request, {}, new Set(["gravel"]), new Vec3(0, 64, 0),
    { status: "exhausted", broken, reason: null });
  return { result, budget };
}

test("an exhausted lottery with zero gain and the whole budget is the honest unsuccessful run", () => {
  const { result, budget } = exhaustedReceipt();
  assert.equal(result.status, "failed");
  assert.equal(exhaustedLotteryHolds(result, 0, budget), null);
});

test("the exhausted lottery is refused when any of its facts is not the honest one", () => {
  const { result, budget } = exhaustedReceipt();
  assert.match(exhaustedLotteryHolds(result, 1, budget) ?? "", /carried 1/u);
  const withGain = { ...result, collected: { ...result.collected, gained: 1 } } as CollectBlockResult;
  assert.match(exhaustedLotteryHolds(withGain, 0, budget) ?? "", /reported gain 1/u);
  assert.match(exhaustedLotteryHolds(result, 0, budget + 1) ?? "", /budget/u);
  const otherError = { ...result, error: "[COLLECTION_INCOMPLETE] stopped early" } as CollectBlockResult;
  assert.match(exhaustedLotteryHolds(otherError, 0, budget) ?? "", /DROP_RECOVERY_EXHAUSTED/u);
  const partial = { ...result, status: "partial" } as CollectBlockResult;
  assert.match(exhaustedLotteryHolds(partial, 0, budget) ?? "", /status is partial/u);
});
