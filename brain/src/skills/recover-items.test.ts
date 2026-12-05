// Recovery steps preserve the pickup action's confirmed counts, stops and cancellation.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { pickUpItemsResultSchema } from "#src/actions/pick-up-items/contract.js";
import { createFakeClock } from "#src/test-support/fake-bot/fake-clock.js";
import { runStep } from "../skills.ts";
import { stepSchema } from "../actions.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** Pickup receipts follow contract.ts and pick-up-items.ts evidence(), including net gains rather than vanished entities. */
function pickupReceipt(partial: boolean) {
  const error = "[PICKUP_INCOMPLETE] Some observed items were not confirmed in inventory.";
  return pickUpItemsResultSchema.parse({
    ...(partial ? { status: "partial", error } : { status: "succeeded" }),
    pickup: { item: null, center: { x: 10, y: 64, z: 20 }, radius: 16,
      observed: 2, collected: partial ? 1 : 2, gainedByItem: { dirt: 3, ...(partial ? {} : { iron_ingot: 2 }) }, emptySlots: 34,
      sightings: [
        { id: 1, item: "dirt", observedCount: 3, position: { x: 10, y: 64, z: 20 }, outcome: "collected", takenBy: null },
        { id: 2, item: "iron_ingot", observedCount: 2, position: { x: 11, y: 64, z: 20 }, outcome: partial ? "unreachable" : "collected", takenBy: null },
      ], recovery: { dimension: "overworld", position: { x: 10, y: 64, z: 20 }, observedAt: "2026-12-05T00:00:00.000Z", cause: null, wallAgeMs: 1_000 } },
  });
}

test("recover_items makes one death-recovery call and preserves success counts or partial gains with the error", async () => {
  for (const partial of [false, true]) {
    const runtime = new FakeRuntime();
    const receipt = pickupReceipt(partial);
    if (receipt.status === "partial") runtime.failNext.pick_up_items = { status: "partial", error: receipt.error, result: receipt };
    else runtime.succeedNext.pick_up_items = { result: receipt };
    const result = await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime));
    assert.deepEqual(result, { status: partial ? "failed" : "done", detail: [
      "- Matching entities observed: 2", `- Confirmed pickups: ${partial ? 1 : 2}`,
      `- Inventory gains: ${partial ? "dirt +3" : "dirt +3, iron_ingot +2"}`, "- Empty inventory slots: 34",
      ...(partial ? ["\n**Observed stop:** [PICKUP_INCOMPLETE] Some observed items were not confirmed in inventory."] : []),
    ].join("\n") });
    assert.deepEqual(runtime.submitted, [{ tool: "pick_up_items", input: { recover_death_items: true } }]);
  }
});

test("recover_items keeps runtime failures and does not invent gains when pickup evidence is absent", async () => {
  for (const error of [
    "[DEATH_ITEMS_NOT_SEEN] No dropped item is seen after arriving.",
    "[RECOVERY_SITE_UNREACHABLE] No route to the death site.",
    "[DEATH_DIMENSION_MISMATCH] Your things are in the_nether.",
    "[NO_RECORDED_DEATH] No retained death is recorded.",
  ]) {
    const runtime = new FakeRuntime();
    runtime.failNext.pick_up_items = { error };
    assert.deepEqual(await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime)), { status: "failed", detail: error });
  }
});

test("recover_items aborted during its pending call cancels it and releases the body for the next step", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.durations.pick_up_items = 1;
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (...args) => {
    const state = await submit(...args);
    if (args[0] === "pick_up_items") controller.abort();
    return state;
  };
  const context = contextFor(runtime, { signal: controller.signal });
  const result = await clock.settle(runStep(stepSchema.parse({ skill: "recover_items" }), context), 10);
  assert.deepEqual(result, { status: "stopped" });
  assert.deepEqual(runtime.cancelled, ["action-1"]);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.deepEqual(await runStep({ skill: "eat", food: "bread" }, { ...context, signal: new AbortController().signal }), { status: "done", detail: "ate bread" });
  await clock.advance(1_001);
  assert.equal(clock.pendingGlobalTimers(), 0);
  assert.deepEqual(runtime.submitted.map(({ tool }) => tool), ["pick_up_items", "eat_food"]);
});
