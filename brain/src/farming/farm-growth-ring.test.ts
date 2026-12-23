/**
 * Tests of `growFarm` and the growth after a tend (plan 2026-12-21-farm-grows Task G1b): the ring grown, its box, its
 * leveling, the second tend, the old box released, and the cases where the farm stays as it was. The scene and its
 * helpers are in `farm-growth-scene.test.ts`; the stops and failures are in `farm-growth-stops.test.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { LEVELING_LABEL } from "../skills/protected-areas.ts";
import { BodyStopped } from "../runtime-stopped.ts";
import { growFarm } from "./farm-growth.ts";
import { farmBox, farmPlot } from "./plot.ts";
import { FARM_CENTRE, KNOWN, SICKLE, STONE_HOE, beforeSubmit, calls, farmScene, farmStep, landUntouched, ownBoxes, plotRows, releasedIds, tends } from "./farm-growth-scene.test.ts";

test("g1 with 16 seeds carried after the tend, a 3x3 farm grows to 5x5: its box, the leveling, the second tend, then the old box released", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const plots = plotRows(runtime);
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /; grew it to 5x5 \(tended the new ring/u);
  // The 5x5's box is protected once, before the leveling digs anything; it is the box of the 5x5 farm plot.
  const grownBox = calls(runtime, "protect_region").filter((call) => call.input.land === 2);
  assert.equal(grownBox.length, 1);
  assert.deepEqual([grownBox[0]!.input.min, grownBox[0]!.input.max], [{ x: -3, y: 62, z: -3 }, { x: 3, y: 65, z: 3 }]);
  assert.ok(runtime.submitted.indexOf(grownBox[0]!) < runtime.submitted.findIndex((call) => call.tool === "build_structure"));
  // The leveling is the 5x5's zone (-2..2) at level 64, its margin labelled for the 5x5.
  const margin = calls(runtime, "protect_region").find((call) => String(call.input.label).startsWith(LEVELING_LABEL));
  assert.equal(margin?.input.label, `${LEVELING_LABEL}5x5`);
  // The margin is the zone widened by 4, from 8 under the level to the top of the leveling box: -2..2 at 64.
  assert.deepEqual([margin?.input.min, margin?.input.max], [{ x: -6, y: 56, z: -6 }, { x: 6, y: 79, z: 6 }]);
  // Two tends: the first over the 3x3, the second over the 5x5's zone.
  assert.equal(tends(runtime).length, 2);
  assert.deepEqual([tends(runtime)[1]!.input.x1, tends(runtime)[1]!.input.z1, tends(runtime)[1]!.input.x2, tends(runtime)[1]!.input.z2], [-2, -2, 2, 2]);
  assert.equal(remembered.at(-1)?.size, 5);
  // The old 3x3 box is released once, after the grown tend; the margin is released once too; no other region is.
  assert.deepEqual(releasedIds(runtime).filter((id) => id === 3).length, 1);
  assert.ok(runtime.submitted.indexOf(calls(runtime, "unprotect_region").find((call) => call.input.region_id === 3)!) > runtime.submitted.lastIndexOf(tends(runtime)[1]!));
  assert.equal(releasedIds(runtime).length, 2, "the old box and the leveling margin, nothing else");
  assert.deepEqual(ownBoxes(runtime).map((area) => [area.min, area.max]), [[{ x: -3, y: 62, z: -3 }, { x: 3, y: 65, z: 3 }]]);
  assert.equal(runtime.areas.some((area) => area.label.startsWith(LEVELING_LABEL)), false, "the margin is gone");
  landUntouched(runtime, plots);
});

test("g2 with 48 seeds carried after the tend, a torch in the 7x7's ring: the growth falls back to 5x5", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 48 }], [["3,64,0", "torch"]]);
  const plots = plotRows(runtime);
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(remembered.at(-1)?.size, 5);
  assert.deepEqual(calls(runtime, "protect_region").filter((call) => call.input.land === 2).map((call) => call.input.max), [{ x: 3, y: 65, z: 3 }]);
  landUntouched(runtime, plots);
});

test("g2b with 48 seeds carried, a torch in the 7x7's ring and water in the 5x5's: the 3x3 stays, nothing is leveled, nothing is remembered at 5 or 7", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 48 }], [["3,64,0", "torch"], ["2,63,0", "water"]]);
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  // The refusal named is the one of the size asked for (7x7), not of the last one tried (5x5: water only).
  assert.match(result.status === "done" ? result.detail : "", /; it stays 3x3: the ring there is 1 water, 1 occupied \(torch\); it cannot grow, /u);
  assert.equal(calls(runtime, "build_structure").length, 0);
  assert.ok(remembered.every((farm) => farm.size === 3));
});

test("g3 with a water cell in the 5x5's ring: no leveling, one tend, the 3x3 kept and says why", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }], [["2,63,0", "water"]]);
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /; it stays 3x3: the ring there is 1 water/u);
  assert.equal(tends(runtime).length, 1);
  assert.equal(calls(runtime, "build_structure").length, 0);
  assert.ok(remembered.every((farm) => farm.size === 3));
});

test("g5b with 15 seeds after the tend, not enough for the 5x5's ring: one tend, nothing protected after it, the farm remembered at 3", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 23 }]);
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(tends(runtime).length, 1);
  assert.equal(calls(runtime, "protect_region").length, 0);
  assert.equal(remembered.at(-1)?.size, 3);
});

test("g15 a farm already 9x9 has no ring to grow: its growth is full", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const outcome = await growFarm(contextFor(runtime, { self: "self" }), await runtime.status(), { ...KNOWN, size: 9 }, undefined);
  assert.equal(outcome.kind, "full");
});

test("g28 size 9 asked with no seed left after the tend: no ring is protected or leveled, the farm stays 3x3", async () => {
  const runtime = await farmScene([STONE_HOE]);
  const { result, remembered } = await farmStep(runtime, {}, [KNOWN], { skill: "farm", size: 9 });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(tends(runtime).length, 1);
  assert.equal(calls(runtime, "protect_region").length, 0);
  assert.equal(remembered.at(-1)?.size, 3);
});

test("g29 a box larger than the ring grown is held already: none is protected, and it is kept after the grown tend", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const larger = farmBox(farmPlot(FARM_CENTRE, 7));
  await runtime.protectRegion({ min: larger.min, max: larger.max, label: "farm wheat_seeds", reason: "x", land: 2 });
  runtime.submitted.length = 0;
  const { remembered } = await farmStep(runtime);
  assert.equal(remembered.at(-1)?.size, 5);
  assert.equal(calls(runtime, "protect_region").filter((call) => call.input.land !== undefined).length, 0);
  assert.deepEqual(ownBoxes(runtime).map((area) => area.max), [larger.max]);
});

test("g30 a hoe is what the hoe family holds, whatever its name: the farm grows with it", async () => {
  const runtime = await farmScene([SICKLE, { name: "wheat_seeds", count: 24 }]);
  const { remembered } = await farmStep(runtime);
  assert.equal(remembered.at(-1)?.size, 5);
});

test("g20 with no hoe carried, the growth is named as a get_items step to take; nothing is leveled and no new farm is made", async () => {
  const runtime = await farmScene([{ name: "wheat_seeds", count: 24 }, { name: "water_bucket", count: 1 }]);
  // A house of its own, so only the growth's outcome keeps a new farm from being made (plan row n11).
  const { result, remembered } = await farmStep(runtime, { ownHouses: undefined });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /; it could grow to 5x5 with a hoe: get_items wooden_hoe 1; no new farm was made[^;]*$/u);
  assert.equal(runtime.plotRequests.length, 0);
  assert.equal(tends(runtime).length, 1);
  assert.equal(calls(runtime, "build_structure").length, 0);
  assert.equal(calls(runtime, "protect_region").length, 0);
  assert.equal(remembered.at(-1)?.size, 3);
});

test("g24 a bot with no self (no owner to plot for) tends its farm only: one tend, no leveling", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const { result } = await farmStep(runtime, { self: undefined });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(tends(runtime).length, 1);
  assert.equal(calls(runtime, "build_structure").length, 0);
  assert.equal(calls(runtime, "protect_region").length, 0);
});

test("g25 an own box around the whole farm plot does not stop the growth: the farm grows to 5x5", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  await runtime.protectRegion({ min: { x: -7, y: 60, z: -7 }, max: { x: 7, y: 70, z: 7 }, label: "my box", reason: "x" });
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(remembered.at(-1)?.size, 5, JSON.stringify(result));
});

test("g4 a first tend that answers partial with one cell it could not till: one tend, and no growth is named", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  runtime.tendSkipped = { "not tillable (stone)": [{ x: 1, z: 1 }] };
  runtime.tendSkippedStatus = "partial";
  const { result } = await farmStep(runtime);
  assert.equal(tends(runtime).length, 1);
  assert.equal(calls(runtime, "build_structure").length, 0);
  assert.equal(calls(runtime, "protect_region").length, 0);
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /grew it|stays|could not/u);
});

test("g9 a farm with no plot in the land: one tend, no leveling, and the detail names no growth", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  runtime.areas = runtime.areas.filter((area) => area.regionId !== 2);
  const { result } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(tends(runtime).length, 1);
  assert.equal(calls(runtime, "build_structure").length, 0);
  assert.equal(calls(runtime, "protect_region").length, 0);
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /grew it|stays|could not/u);
});

test("g12 a step that asks for potatoes on the wheat farm does not grow it: no protect, no leveling", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }, { name: "potato", count: 10 }]);
  // The drop data of a potato, planted as itself (farm-skill.ts plantingItem); the fake keeps only wheat's.
  const sources = runtime.blockSources.bind(runtime);
  runtime.blockSources = async (items) => ({ ...(await sources(items)), potato: [{ block: "potatoes", chance: 1, planted: true, seed: "potato" }] });
  const { result } = await farmStep(runtime, {}, [KNOWN], { skill: "farm", size: 3, crop: "potato" });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(calls(runtime, "protect_region").length, 0);
  assert.equal(calls(runtime, "build_structure").length, 0);
});

test("g13 a step that asks size 9 with 1 seed carried: a grow tend over 9x9 that left only seeds out is remembered at 9", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 9 }]);
  beforeSubmit(runtime, "tend_crops", 2, () => {
    runtime.tendSkipped = { "no wheat_seeds left": [{ x: 4, z: 4 }] };
    runtime.tendSkippedStatus = "partial";
  });
  const { result, remembered } = await farmStep(runtime, {}, [KNOWN], { skill: "farm", size: 9 });
  assert.equal(result.status, "done", JSON.stringify(result));
  const grow = tends(runtime)[1]!.input;
  assert.deepEqual([grow.x1, grow.z1, grow.x2, grow.z2], [-4, -4, 4, 4]);
  assert.equal(remembered.at(-1)?.size, 9);
});

test("g14 the next action from g1 (the farm now 5x5, as g1 remembered it) with 0 seeds tends the 5x5 only: one tend over -2..2", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const first = await farmStep(runtime);
  const grownFarm = first.remembered.at(-1)!;
  assert.equal(grownFarm.size, 5);
  runtime.submitted.length = 0;
  runtime.tendSkipped = null;
  runtime.snapshot = { ...runtime.snapshot, inventory: [STONE_HOE] };
  const { result } = await farmStep(runtime, {}, [grownFarm]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(tends(runtime).length, 1);
  assert.deepEqual([tends(runtime)[0]!.input.x1, tends(runtime)[0]!.input.z1, tends(runtime)[0]!.input.x2, tends(runtime)[0]!.input.z2], [-2, -2, 2, 2]);
  assert.equal(calls(runtime, "build_structure").length, 0);
});

test("g18 a first tend that succeeded with a farmland cell still empty: one tend, the ring not grown though the seeds allow it", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 1, dryFarmland: 0, water: 1 };
  const { result } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(tends(runtime).length, 1);
  assert.equal(calls(runtime, "protect_region").length, 0);
});

test("g21 a step with grow false, 16 seeds carried: one tend, the detail is the tend's own", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const { result } = await farmStep(runtime, {}, [KNOWN], { skill: "farm", size: 3, grow: false });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(tends(runtime).length, 1);
  assert.equal(calls(runtime, "protect_region").length, 0);
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /grew it|stays|could not|with a hoe/u);
});

test("g21b a tend whose last protected-regions read fails is done with its own answer: the read only adds a note, so the failure does not end the tend", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const read = runtime.protectedRegions.bind(runtime);
  runtime.protectedRegions = () => {
    if (tends(runtime).length === 1) throw new Error("runtime connection lost");
    return read();
  };
  const { result } = await farmStep(runtime, {}, [KNOWN], { skill: "farm", size: 3, grow: false });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(tends(runtime).length, 1);
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /no new farm was made/u);
});

test("g21c a tend whose last protected-regions read finds the body stopped still ends as stopped: the body's stop is not swallowed by the note", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  const read = runtime.protectedRegions.bind(runtime);
  runtime.protectedRegions = () => {
    if (tends(runtime).length === 1) throw new BodyStopped("[RUNTIME_STOPPED] the body is gone");
    return read();
  };
  // Control: the stop reaches the caller as it is, the way every stopped body's does.
  await assert.rejects(farmStep(runtime, {}, [KNOWN], { skill: "farm", size: 3, grow: false }), BodyStopped);
});

test("g22 no seeds before the first tend and 20 after it (the tend brings them): the farm grows to 5x5 from the seeds it has then", async () => {
  const runtime = await farmScene([STONE_HOE]);
  let brought = false;
  runtime.succeedEffects.tend_crops = () => {
    if (brought) return;
    brought = true;
    runtime.addItem("wheat_seeds", 20);
  };
  const { result, remembered } = await farmStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(remembered.at(-1)?.size, 5);
});
