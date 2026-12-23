/**
 * Tests of the stops and failures of a growth (plan 2026-12-21-farm-grows Task G1b, the O-cases): a part-done ring, an
 * abort, a runtime cancel, a refused box or leveling, and the next action from each of them. The scene and its helpers
 * are in `farm-growth-scene.test.ts`; the growth itself is in `farm-growth-ring.test.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { KnownFarm } from "../memory.ts";
import type { FakeRuntime } from "../testing.ts";
import { farmBox, farmPlot } from "./plot.ts";
import { LEVELING_LABEL } from "../skills/protected-areas.ts";
import { FARM_CENTRE, STONE_HOE, beforeSubmit, calls, digs, farmScene, farmStep, landUntouched, ownBoxes, plotRows, releasedIds, tends } from "./farm-growth-scene.test.ts";

/** The `nth` call of `tool` settles as `cancelled` by the runtime (the caller did not abort: no signal of the step). */
function cancelledAt(runtime: FakeRuntime, tool: string, nth: number): void {
  const submit = runtime.submit.bind(runtime);
  let seen = 0;
  runtime.submit = async (name, input) => {
    if (name === tool) {
      seen += 1;
      if (seen === nth) return { state: "settled", actionId: `cancelled-${nth}`, status: "cancelled", error: "cancelled by the runtime" };
    }
    return submit(name, input);
  };
}

/** A growth's grow tend (the second `tend_crops`) answers partial with one cell it could not till. */
function growTendPartlyTilled(runtime: FakeRuntime): void {
  beforeSubmit(runtime, "tend_crops", 2, () => {
    runtime.tendSkipped = { "not tillable (stone)": [{ x: 1, z: 1 }] };
    runtime.tendSkippedStatus = "partial";
  });
}

test("g6 a grow tend that could not till one cell stays 3x3 for now: the 5x5 box stays protected, the 3x3 box is kept, nothing is remembered at 5", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const plots = plotRows(runtime);
  growTendPartlyTilled(runtime);
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /it stays 3x3 for now: the new ring was tended part done/u);
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /grew it/u, "the failed ring is not reported as grown");
  assert.equal(remembered.some((farm) => farm.size === 5), false);
  assert.equal(releasedIds(runtime).includes(3), false, "the 3x3 box is kept");
  assert.deepEqual(ownBoxes(runtime).map((area) => area.regionId).sort(), [3, 4], "the 3x3 and the 5x5 boxes stay");
  assert.equal(runtime.areas.some((area) => area.label.startsWith(LEVELING_LABEL)), false, "the leveling margin is released");
  landUntouched(runtime, plots);
});

/**
 * g6's scene after its run: the 5x5 box and the leveled ring are there, the grow tend failed for one cell. `known` is
 * the farm as that step last remembered it, so the next step starts from the note the run left.
 */
async function afterG6(): Promise<{ readonly runtime: FakeRuntime; readonly known: KnownFarm }> {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  growTendPartlyTilled(runtime);
  const { remembered } = await farmStep(runtime);
  runtime.submitted.length = 0;
  runtime.tendSkipped = null;
  return { runtime, known: remembered.at(-1)! };
}

test("g6b the next action after g6 with 16 seeds carried grows the 5x5: its farmland and wheat are not dug, nor the 3x3 or its water", async () => {
  const { runtime, known } = await afterG6();
  // The ring's own farmland and crops, as a part-done ring holds them: the growth keeps them.
  for (const cell of ["2,63,0", "-2,63,0"]) runtime.world.set(cell, "farmland");
  for (const cell of ["2,64,0", "-2,64,0"]) runtime.world.set(cell, "wheat");
  runtime.snapshot = { ...runtime.snapshot, inventory: [STONE_HOE, { name: "wheat_seeds", count: 24 }] };
  const { result, remembered } = await farmStep(runtime, {}, [known]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(remembered.at(-1)?.size, 5);
  assert.equal(digs(runtime).some((cell) => Math.abs(cell.x) <= 1 && Math.abs(cell.z) <= 1), false, "the 3x3 and its water are not dug");
  assert.equal(digs(runtime).some((cell) => Math.abs(cell.x) === 2 && cell.z === 0), false, "the ring's farmland and crops are not dug");
});

test("g6b0 the next action after g6 with no seeds carried tends the 3x3 only, from the note g6 left: one tend over -1..1", async () => {
  const { runtime, known } = await afterG6();
  runtime.snapshot = { ...runtime.snapshot, inventory: [STONE_HOE] };
  const { result } = await farmStep(runtime, {}, [known]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(tends(runtime).length, 1);
  assert.deepEqual([tends(runtime)[0]!.input.x1, tends(runtime)[0]!.input.z1, tends(runtime)[0]!.input.x2, tends(runtime)[0]!.input.z2], [-1, -1, 1, 1]);
  assert.equal(calls(runtime, "build_structure").length, 0);
});

test("g6c a grow tend that left only seeds out grew its ring, though it answered partial: the 5x5 is remembered and the 3x3 box released", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  beforeSubmit(runtime, "tend_crops", 2, () => {
    runtime.tendSkipped = { "no wheat_seeds left": [{ x: 2, z: 2 }] };
    runtime.tendSkippedStatus = "partial";
  });
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /; grew it to 5x5 \(tended the new ring, partly: /u);
  assert.equal(remembered.at(-1)?.size, 5);
  assert.equal(releasedIds(runtime).includes(3), true, "the 3x3 box goes once the 5x5 is grown");
});

test("g7 an abort at the leveling's first dig stops the growth: the note says so, nothing is remembered at 5, the margin is released once, both boxes stay", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const controller = new AbortController();
  beforeSubmit(runtime, "build_structure", 1, () => controller.abort());
  const { result, remembered } = await farmStep(runtime, { signal: controller.signal });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /growing it stopped/u);
  assert.equal(remembered.some((farm) => farm.size === 5), false);
  assert.equal(releasedIds(runtime).length, 1, "only the leveling margin is released");
  assert.equal(releasedIds(runtime).includes(3), false);
  assert.equal(runtime.areas.some((area) => area.label.startsWith(LEVELING_LABEL)), false);
  assert.deepEqual(ownBoxes(runtime).map((area) => area.regionId).sort(), [3, 4], "the 3x3 and the new 5x5 boxes both stay");
});

test("g8 the step again after g7's stop: no new box, the leveling digs nothing in the 3x3, the 5x5 is grown and the 3x3 box released", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const stopped = new AbortController();
  beforeSubmit(runtime, "build_structure", 1, () => stopped.abort());
  const before = await farmStep(runtime, { signal: stopped.signal });
  runtime.submitted.length = 0;
  runtime.snapshot = { ...runtime.snapshot, inventory: [STONE_HOE, { name: "wheat_seeds", count: 24 }] };
  const { result, remembered } = await farmStep(runtime, {}, [before.remembered.at(-1)!]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(calls(runtime, "protect_region").filter((call) => call.input.land === 2).length, 0, "the 5x5 box is already there");
  assert.equal(remembered.at(-1)?.size, 5);
  assert.equal(digs(runtime).some((cell) => Math.abs(cell.x) <= 1 && Math.abs(cell.z) <= 1), false);
  assert.deepEqual(releasedIds(runtime).filter((id) => id === 3), [3]);
});

test("g8b a 5x5 box already on the bot's land: with 48 seeds carried the growth goes on to 7x7, then the 3x3 and the 5x5 boxes are released once each, the 7x7 box kept", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 48 }]);
  const older = farmBox(farmPlot(FARM_CENTRE, 5));
  const olderBox = await runtime.protectRegion({ min: older.min, max: older.max, label: "farm wheat_seeds", reason: "Keep my own digging out of the ring my farm grows into.", land: 2 });
  assert.equal(olderBox.status, "succeeded", JSON.stringify(olderBox));
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(remembered.at(-1)?.size, 7);
  assert.deepEqual(releasedIds(runtime).filter((id) => id === 3 || id === 4).sort(), [3, 4]);
  assert.equal(releasedIds(runtime).includes(5), false, "the 7x7 box is kept");
  assert.deepEqual(ownBoxes(runtime).map((area) => area.regionId).sort(), [5], "only the 7x7 box stays");
});

test("g8c a new ring's box the land refuses: the growth says why, levels nothing, and keeps the 3x3 box", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const protectRegion = runtime.protectRegion.bind(runtime);
  runtime.protectRegion = (request) =>
    request.land === undefined ? protectRegion(request) : Promise.resolve({ status: "failed", error: "[BUILT_BOX_OUTSIDE_PLOT] the box is not in its plot" });
  const { result } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /could not protect the new ring: \[BUILT_BOX_OUTSIDE_PLOT\]/u);
  assert.equal(calls(runtime, "build_structure").length, 0);
  assert.equal(releasedIds(runtime).includes(3), false, "the 3x3 box is kept");
});

test("g8d a leveling the runtime cancels (no abort of the step): the note says the leveling stopped, nothing is remembered at 5, the 3x3 box is kept", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  cancelledAt(runtime, "build_structure", 1);
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /could not level the new ring: leveling stopped at 1\/1: cancelled/u);
  assert.equal(remembered.some((farm) => farm.size === 5), false);
  assert.equal(releasedIds(runtime).includes(3), false, "the 3x3 box is kept");
});

test("g16 an abort during the grow tend, before its answer: the note says the growth stopped, nothing is remembered at 5", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  runtime.durations.tend_crops = 1;
  const controller = new AbortController();
  beforeSubmit(runtime, "tend_crops", 2, () => controller.abort());
  const { result, remembered } = await farmStep(runtime, { signal: controller.signal });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /growing it stopped/u);
  assert.equal(remembered.some((farm) => farm.size === 5), false);
});

test("g16b a grow tend the runtime cancels (no abort of the step): the note says the growth stopped, nothing is remembered at 5", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  cancelledAt(runtime, "tend_crops", 2);
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /growing it stopped/u);
  assert.equal(remembered.some((farm) => farm.size === 5), false);
});

test("g17 a grow tend that answered partial and was then aborted keeps its answer: it stays 3x3 for now, nothing is remembered at 5", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const controller = new AbortController();
  beforeSubmit(runtime, "tend_crops", 2, () => {
    runtime.tendSkipped = { "not tillable (stone)": [{ x: 1, z: 1 }] };
    runtime.tendSkippedStatus = "partial";
    controller.abort();
  });
  const { result, remembered } = await farmStep(runtime, { signal: controller.signal });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /it stays 3x3 for now: the new ring was tended part done/u);
  assert.equal(remembered.some((farm) => farm.size === 5), false);
});

test("g19 an abort as the first tend answers: no leveling, and no status read after that tend", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const controller = new AbortController();
  let statusReads = 0;
  const status = runtime.status.bind(runtime);
  runtime.status = () => {
    statusReads += 1;
    return status();
  };
  let readsAtTend = -1;
  beforeSubmit(runtime, "tend_crops", 1, () => {
    readsAtTend = statusReads;
    controller.abort();
  });
  await farmStep(runtime, { signal: controller.signal });
  assert.equal(tends(runtime).length, 1);
  assert.equal(calls(runtime, "build_structure").length, 0);
  assert.equal(calls(runtime, "protect_region").length, 0);
  // tendPlot reads the status once after every tend (the farm's dimension); the growth's own read does not happen.
  assert.equal(statusReads - readsAtTend, 1, "no growth read of the status after the first tend");
});

/** Aborts the step at the growth's own read of the protected areas, the first one after the first tend. */
function abortAtGrowthRead(runtime: FakeRuntime, controller: AbortController): void {
  const read = runtime.protectedRegions.bind(runtime);
  runtime.protectedRegions = () => {
    if (tends(runtime).length === 1) controller.abort();
    return read();
  };
}

// The same stop over a clear ring and over a ring with water in it: neither a box nor a "stays" answer comes after it.
for (const [title, cells] of [
  ["g26 an abort while the growth reads the land stops it before the new box is protected", []],
  ["g26b an abort while the growth reads a ring that does not fit is a stopped growth, not a refused ring", [["2,63,0", "water"]]],
] as const) {
  test(title, async () => {
    const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }], cells);
    const controller = new AbortController();
    abortAtGrowthRead(runtime, controller);
    const { result } = await farmStep(runtime, { signal: controller.signal });
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.match(result.status === "done" ? result.detail : "", /; growing it stopped$/u);
    assert.equal(calls(runtime, "protect_region").length, 0);
    assert.equal(calls(runtime, "build_structure").length, 0);
  });
}

test("g27 an old box whose release fails is named and the farm stays grown; the next growth releases it with the others", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const release = runtime.unprotectRegion.bind(runtime);
  // A release that fails this once, the 3x3 box's row kept: the text is the contract's refusal
  // (src/actions/unprotect-region/contract.ts), standing for any failed release.
  runtime.unprotectRegion = (id) => (id === 3 ? Promise.resolve({ status: "failed", error: "[REGION_NOT_FOUND] There is no protected region #3." }) : release(id));
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /grew it to 5x5 .*; could not release the old ring: \[REGION_NOT_FOUND\]/u);
  assert.equal(remembered.at(-1)?.size, 5);
  runtime.unprotectRegion = release;
  runtime.submitted.length = 0;
  // The 5x5's tend replants 24 cells, and the 7x7's ring takes 24 more.
  runtime.snapshot = { ...runtime.snapshot, inventory: [STONE_HOE, { name: "wheat_seeds", count: 48 }] };
  const next = await farmStep(runtime, {}, [remembered.at(-1)!]);
  assert.equal(next.remembered.at(-1)?.size, 7, JSON.stringify(next.result));
  assert.deepEqual(releasedIds(runtime).filter((id) => id === 3 || id === 4).sort(), [3, 4]);
  assert.equal(ownBoxes(runtime).length, 1, "only the 7x7 box stays");
});

test("g23 a leveling the land refuses (another owner's house on the 5x5's ring): the growth says the ring could not be leveled, not to pick another zone; nothing is remembered at 5", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  runtime.areas.push({ regionId: 90, label: "house", owner: "Tom", min: { x: 2, y: 60, z: -1 }, max: { x: 5, y: 70, z: 1 } });
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /could not level the new ring: the new ring of your farm overlaps protected area #90 'house' \(owned by Tom\)/u);
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /choose another zone/u);
  assert.equal(remembered.some((farm) => farm.size === 5), false);
});
