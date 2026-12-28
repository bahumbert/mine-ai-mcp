// Recovery steps preserve the pickup action's confirmed counts, stops and cancellation.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { pickUpItemsResultSchema } from "#src/actions/pick-up-items/contract.js";
import { createFakeClock } from "#src/test-support/fake-bot/fake-clock.js";
import { cut } from "../prompt-budget.ts";
import { runStep } from "../skills.ts";
import { stepSchema } from "../actions.ts";
import { FailedSteps } from "../agent/failed-steps.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** Pickup receipts follow contract.ts and pick-up-items.ts evidence(), including net gains rather than vanished entities; `observedAt` is the death id of the pile visited (FakeRuntime's `death-N`). */
function pickupReceipt(partial: boolean, observedAt = "death-1") {
  const error = "[PICKUP_INCOMPLETE] Some observed items were not confirmed in inventory.";
  return pickUpItemsResultSchema.parse({
    ...(partial ? { status: "partial", error } : { status: "succeeded" }),
    pickup: { item: null, center: { x: 10, y: 64, z: 20 }, radius: 16,
      observed: 2, collected: partial ? 1 : 2, gainedByItem: { dirt: 3, ...(partial ? {} : { iron_ingot: 2 }) }, emptySlots: 34,
      sightings: [
        { id: 1, item: "dirt", observedCount: 3, position: { x: 10, y: 64, z: 20 }, outcome: "collected", takenBy: null },
        { id: 2, item: "iron_ingot", observedCount: 2, position: { x: 11, y: 64, z: 20 }, outcome: partial ? "unreachable" : "collected", takenBy: null },
      ], recovery: { dimension: "overworld", position: { x: 10, y: 64, z: 20 }, observedAt, cause: null, wallAgeMs: 1_000 } },
  });
}

test("recover_items makes one death-recovery call and preserves success counts or partial gains with the error", async () => {
  for (const partial of [false, true]) {
    const runtime = new FakeRuntime();
    const receipt = pickupReceipt(partial);
    if (receipt.status === "partial") runtime.failNext.pick_up_items = { status: "partial", error: receipt.error, result: receipt };
    else runtime.succeedNext.pick_up_items = { result: receipt };
    const result = await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime));
    const detail = partial
      ? "part done: [PICKUP_INCOMPLETE] Some observed items were not confirmed in inventory.; gained dirt +3; observed 2, collected 1"
      : "recovered dirt +3, iron_ingot +2; observed 2, collected 2";
    // Plan 2026-12-20-goal-met-reads-done Task 5: a partial pickup is part done (it read failed before).
    assert.deepEqual(result, { status: "done", ...(partial && { partly: true }), detail });
    assert.deepEqual(runtime.submitted, [{ tool: "pick_up_items", input: { recover_death_items: true } }]);
  }
});

// RF4b #2 (review r4 #2): a failed trip that began in water and ends on dry land says where it started is in water, no walk back.
test("recover_items begun in water that fails on dry land says where the walk started is in water, and sends no walk back", async () => {
  const runtime = new FakeRuntime();
  runtime.waterCells.add("0,64,0");
  runtime.failNext.pick_up_items = { error: "[RECOVERY_SITE_UNREACHABLE] No route to the death site.", effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 60.5, y: 64, z: 0.5 } }; } };
  const result = await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.ok(result.detail.endsWith("; stayed on dry land: where the walk started is in water"), result.detail);
  assert.doesNotMatch(result.detail, /walks back/u);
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

test("recover_items refused with NOTHING_LOST fails with its text, and the next step still runs", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const error = "[NOTHING_LOST] You lost nothing at your death at 10 64 20 (everything you carried is with you again); there is nothing to recover.";
  runtime.failNext.pick_up_items = { error };
  const context = contextFor(runtime);
  assert.deepEqual(await runStep(stepSchema.parse({ skill: "recover_items" }), context), { status: "failed", detail: error });
  assert.deepEqual(await runStep({ skill: "eat", food: "bread" }, context), { status: "done", detail: "ate bread" });
  assert.deepEqual(runtime.submitted.map(({ tool }) => tool), ["pick_up_items", "eat_food"]);
});

/** A failed receipt the runtime attaches to every failure (pick-up-items.ts:231-234,283-286): counts and gains, no items. */
function failedReceipt(error: string) {
  return pickUpItemsResultSchema.parse({
    status: "failed", error,
    pickup: { item: null, center: { x: 10, y: 64, z: 20 }, radius: 16, observed: 0, collected: 0, gainedByItem: {}, emptySlots: 36,
      sightings: [], recovery: { dimension: "overworld", position: { x: 10, y: 64, z: 20 }, observedAt: "2026-12-05T00:00:00.000Z", cause: null, wallAgeMs: 1_000 } },
  });
}

test("recover_items failure detail is one line that starts with the error, so a 160-character cut keeps its reason", async () => {
  const cases = [
    "[DEATH_ITEMS_NOT_SEEN] No dropped item is seen after arriving at the death site; dropped items vanish 5 game minutes after a death.",
    "[RECOVERY_SITE_UNREACHABLE] No route to the death site: water lies between, and the route stops at the shore.",
  ];
  for (const error of cases) {
    const runtime = new FakeRuntime();
    runtime.failNext.pick_up_items = { error, result: failedReceipt(error) };
    const result = await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime));
    assert.equal(result.status, "failed");
    assert.ok(result.detail !== undefined && !result.detail.includes("\n"), `one line: ${JSON.stringify(result.detail)}`);
    assert.ok(result.detail?.startsWith(error.slice(0, error.indexOf("]") + 1)), "starts with the error code");
    assert.ok(result.detail?.endsWith("; gained none; observed 0, collected 0"), `empty gains: ${JSON.stringify(result.detail)}`);
    const kept = cut(result.detail ?? "", 160);
    assert.ok(kept.includes(error.includes("game minutes") ? "game minutes" : "water lies between"), `reason kept in cut: ${JSON.stringify(kept)}`);
  }
});

test("recover_items success with no gains says nothing was recovered, and an unparsed success keeps the old text", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.pick_up_items = { result: pickUpItemsResultSchema.parse({ status: "succeeded",
    pickup: { item: null, center: { x: 10, y: 64, z: 20 }, radius: 16, observed: 0, collected: 0, gainedByItem: {}, emptySlots: 36, sightings: [], recovery: null } }) };
  assert.deepEqual(await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime)), { status: "done", detail: "recovered nothing; observed 0, collected 0" });
  const unparsed = new FakeRuntime();
  unparsed.succeedNext.pick_up_items = { result: {} };
  assert.deepEqual(await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(unparsed)), { status: "done", detail: "recovery completed; pickup counts were not reported" });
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

// Plan 2026-12-11-l5-death-trips-a2 Task 4: the trip memory is read before the body acts, and a begun trip is on record at once.
const PILE = { dimension: "overworld", position: { x: 50, y: 64, z: 0 }, observedAt: "2026-12-12T10:00:00Z", minutesAgo: 1, cause: null, worldTicksAgo: null, carried: [{ item: "stone", count: 4 }] };
/** A fake runtime of a bot that just respawned at the origin; `PILE` is the pile to recover. */
function respawned(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, dimension: "overworld", inventory: [], lastDeath: PILE, recentDeaths: [PILE] };
  return runtime;
}
const RECOVER = stepSchema.parse({ skill: "recover_items" });
const UNREACHABLE = "[RECOVERY_SITE_UNREACHABLE] No route to the death site.";

test("recover_items for a pile tried from here with the same things carried fails at once with the text and sends no action", async () => {
  const runtime = respawned();
  const trips = new FailedSteps();
  trips.beginPileTrip(await runtime.status());
  trips.endPileTrip({ status: "failed", detail: UNREACHABLE }, false);
  const result = await runStep(RECOVER, contextFor(runtime, { pileTrips: trips }));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /^\[RECOVERY_TRY_REPEATED\] You tried this pile/u); // the whole text is asserted in failed-steps.test.ts
  assert.deepEqual(runtime.submitted, []);
});

test("recover_items for a first trip: while the action runs the pile is not tried (the trip is on record, a death joins it in failed-steps.test.ts)", async () => {
  const runtime = respawned();
  const trips = new FailedSteps();
  let triedWhileRunning: boolean | null = null;
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (...args) => {
    if (args[0] === "pick_up_items") triedWhileRunning = trips.pileTried(PILE, runtime.snapshot);
    return await submit(...args);
  };
  runtime.failNext.pick_up_items = { error: UNREACHABLE };
  assert.equal((await runStep(RECOVER, contextFor(runtime, { pileTrips: trips }))).status, "failed");
  assert.equal(triedWhileRunning, false);
});

test("recover_items with a sword carried now is tried again, and with no trip memory or an unreadable status it runs as before", async () => {
  const runtime = respawned();
  const trips = new FailedSteps();
  trips.beginPileTrip(await runtime.status());
  trips.endPileTrip({ status: "failed", detail: UNREACHABLE }, false);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_sword", count: 1 }] };
  assert.equal((await runStep(RECOVER, contextFor(runtime, { pileTrips: trips }))).status, "done");
  // An unreadable status leaves no before snapshot, so a piece the pickup gained is not worn (nothing says it was gained).
  const blind = respawned();
  blind.status = async () => { throw new Error("status unavailable"); };
  blind.succeedNext.pick_up_items = { result: chestplateReceipt(false), effect: gainChestplate(blind) };
  assert.equal((await runStep(RECOVER, contextFor(blind, { pileTrips: trips }))).status, "done");
  assert.equal(blind.submitted.filter((call) => call.tool === "equip").length, 0);
  assert.equal((await runStep(RECOVER, contextFor(respawned()))).status, "done");
});

// Task 8b: a step with x and z recovers the retained pile at that point (its own x, y, z go to the pickup); a bare step is unchanged.
// 500 blocks from the origin: inside the 800-block trip limit (`PILE_TRIP_LIMIT_BLOCKS`), so the pile is retained.
const OLDER = { dimension: "overworld", position: { x: 300, y: 64, z: -400 }, observedAt: "2026-12-12T09:00:00Z", minutesAgo: 60, cause: null, worldTicksAgo: null, carried: [{ item: "dirt", count: 2 }] };
/** A bot that respawned at the origin with two piles to recover: `PILE` the newest, `OLDER` far away. */
function respawnedTwice(): FakeRuntime {
  const runtime = respawned();
  runtime.snapshot = { ...runtime.snapshot, recentDeaths: [PILE, OLDER] };
  return runtime;
}
const chosenOlder = () => stepSchema.parse({ skill: "recover_items", x: 300, z: -400 });

test("recover_items with a chosen pile picks up that pile by its x, y, z, not the newest", async () => {
  const runtime = respawnedTwice();
  runtime.succeedNext.pick_up_items = { result: pickupReceipt(false) };
  assert.equal((await runStep(chosenOlder(), contextFor(runtime))).status, "done");
  assert.deepEqual(runtime.submitted, [{ tool: "pick_up_items", input: { recover_death_items: true, x: 300, y: 64, z: -400 } }]);
});

test("recover_items with no chosen point still sends no point, to the newest pile", async () => {
  const runtime = respawnedTwice();
  runtime.succeedNext.pick_up_items = { result: pickupReceipt(false) };
  assert.equal((await runStep(RECOVER, contextFor(runtime))).status, "done");
  assert.deepEqual(runtime.submitted, [{ tool: "pick_up_items", input: { recover_death_items: true } }]);
});

test("recover_items with a chosen point no retained pile lies within 16 blocks of fails with NOTHING_LOST and sends no action", async () => {
  const runtime = respawnedTwice();
  const result = await runStep(stepSchema.parse({ skill: "recover_items", x: 9000, z: 9000 }), contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /^\[NOTHING_LOST\] No pile of yours that can still be recovered lies within 16 blocks of 9000 9000; name one of the piles offered, or omit x and z\.$/u);
  assert.deepEqual(runtime.submitted, []);
  runtime.succeedNext.pick_up_items = { result: pickupReceipt(false) };
  assert.equal((await runStep(RECOVER, contextFor(runtime))).status, "done", "the next recovery runs");
});

test("recover_items with a chosen point and a status that cannot be read fails with a true text, not NOTHING_LOST, and sends no action", async () => {
  const runtime = respawnedTwice();
  runtime.status = async () => { throw new Error("status unavailable"); };
  const result = await runStep(chosenOlder(), contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /^Your status could not be read, so the pile at 300 -400 was not looked up; send the same step again\.$/u);
  assert.deepEqual(runtime.submitted, []);
});

test("recover_items with one pile and a chosen point picks up that pile by its x, y, z", async () => {
  const runtime = respawned();
  runtime.succeedNext.pick_up_items = { result: pickupReceipt(false) };
  assert.equal((await runStep(stepSchema.parse({ skill: "recover_items", x: 50, z: 0 }), contextFor(runtime))).status, "done");
  assert.deepEqual(runtime.submitted, [{ tool: "pick_up_items", input: { recover_death_items: true, x: 50, y: 64, z: 0 } }]);
});

test("recover_items: a chosen point reaches a pile 16 blocks off and not 17 (the scan radius)", async () => {
  for (const [dx, found] of [[16, true], [17, false]] as const) {
    const runtime = respawnedTwice();
    runtime.succeedNext.pick_up_items = { result: pickupReceipt(false) };
    const result = await runStep(stepSchema.parse({ skill: "recover_items", x: 300 + dx, z: -400 }), contextFor(runtime));
    assert.equal(result.status, found ? "done" : "failed", `${dx} blocks off`);
    assert.equal(runtime.submitted.length, found ? 1 : 0, `${dx} blocks off`);
  }
});

test("recover_items: of two piles within reach of the chosen point, the nearer one is picked up, not the newer", async () => {
  const runtime = respawned();
  const near = { ...OLDER, position: { x: 320, y: 64, z: -400 } };
  runtime.snapshot = { ...runtime.snapshot, recentDeaths: [PILE, { ...OLDER, observedAt: "2026-12-12T09:30:00Z" }, near] };
  runtime.succeedNext.pick_up_items = { result: pickupReceipt(false) };
  await runStep(stepSchema.parse({ skill: "recover_items", x: 312, z: -400 }), contextFor(runtime));
  assert.deepEqual(runtime.submitted[0]?.input, { recover_death_items: true, x: 320, y: 64, z: -400 });
});

test("recover_items: a chosen pile's pickup cut by a reflex credits the items to that pile's death, not the newest", async () => {
  const runtime = respawnedTwice();
  runtime.failNext.pick_up_items = { status: "cancelled", error: "cut by a reflex", effect: () => runtime.addItem("dirt", 2) };
  const told: string[] = [];
  await runStep(chosenOlder(), contextFor(runtime, { recoveredPile: (_taken, deathAt) => { if (deathAt !== undefined) told.push(deathAt); } }));
  assert.deepEqual(told, [OLDER.observedAt]);
});

test("recover_items: a repeat of a chosen pile tried from here is refused naming it, and another chosen pile is still tried", async () => {
  const runtime = respawnedTwice();
  const trips = new FailedSteps();
  runtime.failNext.pick_up_items = { error: UNREACHABLE };
  assert.equal((await runStep(chosenOlder(), contextFor(runtime, { pileTrips: trips }))).status, "failed");
  trips.endPileTrip({ status: "failed", detail: UNREACHABLE }, false); // the step runner ends the trip; a bare runStep does not
  const repeat = await runStep(chosenOlder(), contextFor(runtime, { pileTrips: trips }));
  assert.match(repeat.status === "failed" ? repeat.detail : "", /^\[RECOVERY_TRY_REPEATED\] You tried this pile, 2 items at 300 64 -400, /u);
  assert.equal(runtime.submitted.length, 1, "the refused repeat sends no action");
  runtime.succeedNext.pick_up_items = { result: pickupReceipt(false) };
  assert.equal((await runStep(RECOVER, contextFor(runtime, { pileTrips: trips }))).status, "done", "the newest pile, not tried, is picked up");
  assert.equal(runtime.submitted.length, 2);
});

// Plan 2026-12-13-l6fix-armour T4: a piece the pickup gained is worn, after a clean pickup and after a PICKUP_INCOMPLETE one.
const INCOMPLETE = "[PICKUP_INCOMPLETE] Some observed items were not confirmed in inventory.";
/** A pickup receipt that gained one chestplate (pick-up-items.ts evidence); `partial` leaves it unconfirmed. */
function chestplateReceipt(partial: boolean) {
  return pickUpItemsResultSchema.parse({
    ...(partial ? { status: "partial", error: INCOMPLETE } : { status: "succeeded" }),
    pickup: { item: null, center: { x: 10, y: 64, z: 20 }, radius: 16, observed: 1, collected: partial ? 0 : 1, gainedByItem: { iron_chestplate: 1 }, emptySlots: 35,
      sightings: [{ id: 1, item: "iron_chestplate", observedCount: 1, position: { x: 10, y: 64, z: 20 }, outcome: partial ? "unreachable" : "collected", takenBy: null }],
      recovery: { dimension: "overworld", position: { x: 10, y: 64, z: 20 }, observedAt: "death-1", cause: null, wallAgeMs: 1_000 } },
  });
}
/** The pickup's effect: the chestplate is carried, and the status names it as better than the empty torso. */
function gainChestplate(runtime: FakeRuntime): () => void {
  return () => {
    runtime.addItem("iron_chestplate", 1);
    runtime.snapshot = { ...runtime.snapshot, gearBetter: [{ slot: "torso", item: "iron_chestplate", sourceSlot: 12 }] };
  };
}

test("recover_items wears a picked-up piece of gear after a clean pickup and after a PICKUP_INCOMPLETE one", async () => {
  for (const partial of [false, true]) {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, inventory: [] };
    const receipt = chestplateReceipt(partial);
    if (partial) runtime.failNext.pick_up_items = { status: "partial", error: INCOMPLETE, result: receipt, effect: gainChestplate(runtime) };
    else runtime.succeedNext.pick_up_items = { result: receipt, effect: gainChestplate(runtime) };
    const result = await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime));
    assert.deepEqual(result, partial
      ? { status: "done", partly: true, detail: `part done: ${INCOMPLETE}; gained iron_chestplate +1; observed 1, collected 0; wore iron_chestplate` }
      : { status: "done", detail: "recovered iron_chestplate +1; observed 1, collected 1; wore iron_chestplate" }, String(partial));
    assert.deepEqual(runtime.submitted.filter((call) => call.tool === "equip").map((call) => call.input), [{ items: [{ item_name: "iron_chestplate", source_slot: 12 }] }], String(partial));
  }
});

// Plan 2026-12-20-goal-met-reads-done Task 5: the pickup answered before the stop, so the step is done (it read stopped before); the wear is still not sent.
// The next step after it is the next-action check; a stop before the pickup answered stays `stopped` (single-action.test.ts).
test("recover_items aborted after its pickup answered is done, wears nothing, and the next step still finishes", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  const controller = new AbortController();
  const gain = gainChestplate(runtime);
  runtime.succeedNext.pick_up_items = { result: chestplateReceipt(false), effect: () => { gain(); controller.abort(); } };
  assert.deepEqual(await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime, { signal: controller.signal })), { status: "done", detail: "recovered iron_chestplate +1; observed 1, collected 1" });
  assert.equal(runtime.submitted.filter((call) => call.tool === "equip").length, 0);
  // The next action: the piece stays carried and unworn (the armour offer of T1-T3 owns wearing it); the next recover finishes.
  assert.equal((await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime))).status, "done");
});

// Stock reports (plan 2026-12-23-relation-score-range-a2 Task 4): what a pile brings back is told once, with the death it came from.
test("recover_items that brings 4 back reports them once with the pile's death, and a receipt that brings nothing reports nothing", async () => {
  const runtime = new FakeRuntime();
  runtime.die("zombie");
  const piles: { deathAt: unknown; taken: { item: string; count: number }[] }[] = [];
  const context = () => contextFor(runtime, { recoveredPile: (taken, deathAt) => piles.push({ deathAt, taken: [...taken] }) });
  runtime.succeedNext.pick_up_items = { result: pickupReceipt(false), effect: () => { runtime.addItem("dirt", 4); runtime.addItem("iron_ingot", 2); } };
  await runStep(stepSchema.parse({ skill: "recover_items" }), context());
  assert.deepEqual(piles, [{ deathAt: "death-1", taken: [{ item: "dirt", count: 4 }, { item: "iron_ingot", count: 2 }] }]);
  runtime.succeedNext.pick_up_items = { result: pickupReceipt(false) };
  await runStep(stepSchema.parse({ skill: "recover_items" }), context());
  assert.equal(piles.length, 1, "a pickup that brings nothing adds no report");
});

test("recover_items tagged with the pile it visited: two deaths, the receipt names the earlier one, not the last", async () => {
  const runtime = new FakeRuntime();
  runtime.die("zombie"); // death-1: the pile the runtime walks to
  runtime.die("zombie"); // death-2: the last death
  const piles: { deathAt: unknown; taken: { item: string; count: number }[] }[] = [];
  runtime.succeedNext.pick_up_items = { result: pickupReceipt(false, "death-1"), effect: () => runtime.addItem("dirt", 4) };
  await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime, { recoveredPile: (taken, deathAt) => piles.push({ deathAt, taken: [...taken] }) }));
  assert.deepEqual(piles, [{ deathAt: "death-1", taken: [{ item: "dirt", count: 4 }] }]);
});

test("recover_items with an unreadable status reports what its receipt says it gained, tagged with the receipt's death", async () => {
  const runtime = new FakeRuntime();
  runtime.die("zombie");
  runtime.status = async () => { throw new Error("status unavailable"); };
  const piles: { deathAt: unknown; taken: { item: string; count: number }[] }[] = [];
  runtime.succeedNext.pick_up_items = { result: pickupReceipt(false, "death-1") };
  await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime, { recoveredPile: (taken, deathAt) => piles.push({ deathAt, taken: [...taken] }) }));
  assert.deepEqual(piles, [{ deathAt: "death-1", taken: [{ item: "dirt", count: 3 }, { item: "iron_ingot", count: 2 }] }]);
});

test("recover_items aborted after its items arrived still reports them", async () => {
  const runtime = new FakeRuntime();
  runtime.die("zombie");
  const controller = new AbortController();
  const piles: { deathAt: unknown; taken: { item: string; count: number }[] }[] = [];
  runtime.succeedNext.pick_up_items = { result: pickupReceipt(false), effect: () => { runtime.addItem("dirt", 4); controller.abort(); } };
  await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime, { signal: controller.signal, recoveredPile: (taken, deathAt) => piles.push({ deathAt, taken: [...taken] }) }));
  assert.deepEqual(piles, [{ deathAt: "death-1", taken: [{ item: "dirt", count: 4 }] }]);
});
