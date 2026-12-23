// A cut give-back: the store removed the region and the answer only says it may have; the brain does not go on believing in it.
import assert from "node:assert/strict";
import test from "node:test";
import { unprotectRegionOutcomes } from "../../../src/actions/unprotect-region/contract.ts";
import type { KnownPen } from "../memory.ts";
import type { ProtectedArea } from "../runtime-client.ts";
import { freePen } from "../skills/pen-plot.ts";
import { releaseArea } from "../skills/protect-area.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { protectBuilt, protectPlot, releasePlot } from "./reserve.ts";
import type { LandSurvey } from "./survey.ts";

const DOOR = { x: 0, y: 64, z: 0 };
const HOUSE = { min: { x: -3, y: 64, z: -3 }, max: { x: 3, y: 67, z: 3 } };

/** The `nth` give-back from now is done by the store and answered as `ActionRunner` answers a cut `unprotect_region`. */
function cutGiveBack(runtime: FakeRuntime, nth = 1): void {
  const unprotect = runtime.unprotectRegion.bind(runtime);
  let asked = 0;
  runtime.unprotectRegion = async (regionId) => {
    const answer = await unprotect(regionId);
    asked += 1;
    return asked === nth ? { status: "failed", error: unprotectRegionOutcomes.maybeRemoved } : answer;
  };
}

/** A home plot and the house built on it. */
async function homeWithHouse() {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  const context = contextFor(runtime, { areas, self: "self" });
  const reserved = await protectPlot(context, "home", DOOR, "home", "Keep my own digging out of my home.");
  if ("refused" in reserved) assert.fail(reserved.refused);
  await protectBuilt(context, reserved.plot, HOUSE, "house", "Build my house.");
  assert.equal(areas.length, 2);
  return { runtime, areas, context, plot: reserved.plot };
}

test("release_area sent again after a cut give-back forgets the area the store no longer holds; an id it never held still fails", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  const stale: number[] = [];
  const landSurvey = { invalidate: (regionId?: number) => void stale.push(regionId ?? -1) } as unknown as LandSurvey;
  const context = contextFor(runtime, { areas, landSurvey });
  const stored = await runtime.protectRegion({ ...HOUSE, label: "Tom's home", reason: "Keep it.", owner: "Tom" });
  assert.ok(stored.status === "succeeded");
  areas.push(stored.area);
  cutGiveBack(runtime);

  const cut = await releaseArea(context, stored.area.regionId);
  assert.deepEqual(cut, { status: "failed", detail: unprotectRegionOutcomes.maybeRemoved });
  const again = await releaseArea(context, stored.area.regionId);

  assert.equal(again.status, "done");
  assert.deepEqual(areas, []);
  assert.deepEqual(stale, [stored.area.regionId], "the land survey's counts of it are stale");
  assert.equal((await releaseArea(context, 99)).status, "failed", "an area it never knew is not released");
});

for (const [row, nth] of [["built box", 1], ["plot", 2]] as const) {
  test(`a plot's release sent again after the give-back of its ${row} was cut forgets every area the store no longer holds`, async () => {
    const { runtime, areas, context, plot } = await homeWithHouse();
    cutGiveBack(runtime, nth);

    assert.equal((await releasePlot(context, plot)).status, "failed");
    const again = await releasePlot(context, plot);

    assert.equal(again.status, "done");
    assert.deepEqual(runtime.areas, []);
    assert.deepEqual(areas, []);
  });
}

test("a pen's release sent again after the give-back of its plot was cut forgets the plot", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  const context = contextFor(runtime, { areas, self: "self" });
  const home = await protectPlot(context, "home", DOOR, "home", "Keep my home.", "self");
  if ("refused" in home) assert.fail(home.refused);
  const reserved = await protectPlot(context, "pen", { x: 18, y: 64, z: 0 }, "pen", "Keep my pen.", "self");
  if ("refused" in reserved) assert.fail(reserved.refused);
  const box = { min: { x: 15, y: 64, z: -3 }, max: { x: 21, y: 66, z: 3 } };
  const fence = await protectBuilt(context, reserved.plot, box, "pen", "My pen.", "self");
  assert.ok(fence.status === "succeeded");
  const pen: KnownPen = { gate: { x: 18, y: 64, z: -3 }, facing: "north", size: 5, box, dimension: runtime.snapshot.dimension, regionId: fence.area.regionId, state: "ready", madeAt: "2026-12-22T00:00:00.000Z", homeDoor: DOOR };
  cutGiveBack(runtime, 2); // the fence box first, then the plot

  assert.equal((await freePen(context, pen)).status, "failed");
  assert.equal((await freePen(context, pen)).status, "done");

  assert.deepEqual(areas.map((area) => area.regionId), runtime.areas.map((area) => area.regionId));
});

test("a plot's release forgets nothing on a read of the areas that was cut short", async () => {
  const { runtime, areas, context, plot } = await homeWithHouse();
  runtime.readProtectedRegions = async () => ({ values: [], complete: false });

  await releasePlot(context, plot);

  assert.deepEqual(areas.map((area) => area.regionId), runtime.areas.map((area) => area.regionId));
});

test("a box made before its plot is protected again when the give-back that links it was cut", async () => {
  const runtime = new FakeRuntime();
  const areas: ProtectedArea[] = [];
  const context = contextFor(runtime, { areas });
  const alone = await runtime.protectRegion({ ...HOUSE, label: "house", reason: "Build my house." });
  assert.ok(alone.status === "succeeded");
  areas.push(alone.area);
  const reserved = await protectPlot(context, "home", DOOR, "home", "Keep my own digging out of my home.");
  if ("refused" in reserved) assert.fail(reserved.refused);
  cutGiveBack(runtime);

  const outcome = await protectBuilt(context, reserved.plot, HOUSE, "house", "Build my house.");

  assert.ok(outcome.status === "succeeded", JSON.stringify(outcome));
  const stored = runtime.areas.map((area) => area.regionId).sort();
  assert.ok(stored.includes(outcome.area.regionId), "the box it answers is one the store holds");
  assert.deepEqual(areas.map((area) => area.regionId).sort(), stored);
});
