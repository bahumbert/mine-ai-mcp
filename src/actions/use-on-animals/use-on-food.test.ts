/** `use_on_animals` with a food item: the food is put away when the call ends, and a food that could not be put away is told as `foodHeld` (plan 2026-12-22-level6-d-fixes-brain B3a, R:s6 B2). */
import assert from "node:assert/strict";
import test from "node:test";
import { carriedCount } from "../../world/inventory-count.js";
import { farm, type Farm } from "./use-on-fixtures.test.js";

const heldName = (f: Farm) => f.harness.bot.heldItem?.name ?? null;

for (const tps of [20, 10]) {
  const at = `at ${tps} tps`;

  test(`wheat used on a cow: the call succeeds, one wheat is spent, the hand holds no wheat and foodHeld is false ${at}`, async () => {
    using f = farm({ tps, carried: { wheat: 4 } });
    const result = await f.run({ animal: "cow", item: "wheat", count: 1 });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.used, 1);
    assert.equal(carriedCount(f.harness.bot, "wheat"), 3);
    assert.notEqual(heldName(f), "wheat");
    assert.equal(result.foodHeld, false);
  });

  test(`wheat used on a cow with every hotbar slot holding wheat: the call succeeds, the hand still holds wheat and foodHeld is true ${at}`, async () => {
    using f = farm({ tps, carried: { wheat: 64 * 9 } });
    const result = await f.run({ animal: "cow", item: "wheat", count: 1 });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.used, 1);
    assert.equal(carriedCount(f.harness.bot, "wheat"), 64 * 9 - 1);
    assert.equal(heldName(f), "wheat");
    assert.equal(result.foodHeld, true);
  });

  test(`a cancel after wheat was sent to a cow: the wheat still leaves the hand, and the next use on a cow runs ${at}`, async () => {
    using f = farm({ tps, carried: { wheat: 4 } });
    const cancel = new AbortController();
    let sends = 0;
    f.harness.server.onPacket("use_entity", () => {
      sends += 1;
      if (sends === 1) cancel.abort(new Error("cancelled by the model"));
    });
    const cancelled = await f.run({ animal: "cow", item: "wheat", count: 1 }, cancel.signal);
    assert.equal(cancelled.status, "cancelled", JSON.stringify(cancelled));
    assert.notEqual(heldName(f), "wheat");
    assert.equal(cancelled.foodHeld, false);
    const next = await f.run({ animal: "cow", item: "wheat", count: 1 });
    assert.equal(next.status, "succeeded", JSON.stringify(next));
    assert.notEqual(heldName(f), "wheat");
  });

  test(`shears used on a sheep: nothing is stowed and foodHeld is not said ${at}`, async () => {
    using f = farm({ tps });
    const result = await f.run({ animal: "sheep", item: "shears", count: 1 });
    assert.equal(heldName(f), "shears");
    assert.equal("foodHeld" in result, false);
  });
}
