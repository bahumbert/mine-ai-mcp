// protect_area is for another player's home only, and release_area refuses a plot or built box of the bot's own land
// (plan 2026-12-21-land-plots-w2 Task 12). Runs through `runStep`, the dispatch the model's steps reach.
import assert from "node:assert/strict";
import test from "node:test";
import type { ProtectedArea } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";
import { OWN_LAND_REFUSAL } from "./protect-area.ts";

/** The bot (Ayla) stands at the origin; Tom stands at x 10.5, z -3.5 in view. */
function withTomInView(runtime: FakeRuntime): FakeRuntime {
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, players: [{ username: "Tom", position: { x: 10.5, y: 64, z: -3.5 } }] };
  return runtime;
}

const aylaContext = (runtime: FakeRuntime) => contextFor(runtime, { self: "Ayla" });
const box = (x: number) => ({ min: { x, y: 60, z: 0 }, max: { x: x + 2, y: 70, z: 2 } });

test("protect_area for Tom makes one home plot around him, owner Tom", async () => {
  const runtime = withTomInView(new FakeRuntime());
  const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
  assert.equal(result.status, "done");
  assert.equal(runtime.plotRequests.length, 1);
  assert.deepEqual(runtime.plotRequests[0], { kind: "home", centre: { x: 10, y: 64, z: -4 }, label: "Tom's home", reason: "I chose to protect Tom's home.", owner: "Tom" });
  assert.equal(runtime.areas.length, 1);
  assert.equal(runtime.areas[0]?.owner, "Tom");
  assert.ok(runtime.areas[0]?.plot !== undefined, "the stored row is a plot");
});

test("again: protect_area for Tom answers already protected and stores nothing new", async () => {
  const runtime = withTomInView(new FakeRuntime());
  const context = aylaContext(runtime);
  await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, context);
  const again = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, context);
  assert.equal(again.status, "done");
  assert.equal(again.detail, "Tom's home is already protected as #1");
  assert.equal(runtime.plotRequests.length, 1, "no second plot request");
});

test("protect_area for itself is refused with what to do", async () => {
  const runtime = withTomInView(new FakeRuntime());
  const result = await runStep({ skill: "protect_area", player: "Ayla", label: "my place" }, aylaContext(runtime));
  assert.equal(result.status, "failed");
  assert.equal(result.detail, OWN_LAND_REFUSAL);
  assert.equal(runtime.plotRequests.length, 0);
});

// release_area: one row of the table per case; each names the area it releases or refuses, and what the store keeps.
const RELEASE_CASES: ReadonlyArray<{ name: string; area: ProtectedArea; status: "done" | "failed"; detail: string | RegExp; left: number }> = [
  {
    name: "release_area refuses a plot of its own land, and keeps it",
    area: { regionId: 5, label: "home", owner: "Ayla", min: { x: -10, y: 54, z: -10 }, max: { x: 10, y: 74, z: 10 }, plot: { kind: "home", centre: { x: 0, y: 64, z: 0 } }, landId: null },
    status: "failed",
    detail: 'area #5 is part of your land: it is given back with its build (a pen: pen do:"release")',
    left: 1,
  },
  {
    name: "release_area refuses a built box of its own land",
    area: { regionId: 7, label: "house", owner: "Ayla", ...box(0), landId: 5 },
    status: "failed",
    detail: /^area #7 is part of your land/u,
    left: 1,
  },
  {
    name: "release_area still releases Tom's area",
    area: { regionId: 6, label: "Tom's home", owner: "Tom", min: { x: 0, y: 60, z: 0 }, max: { x: 20, y: 80, z: 20 }, plot: { kind: "home", centre: { x: 10, y: 64, z: 10 } }, landId: 6 },
    status: "done",
    detail: "released area #6: I may dig and place blocks there again",
    left: 0,
  },
  {
    name: "release_area releases an own plain box (a farm's, no plot, no land)",
    area: { regionId: 8, label: "farm wheat", owner: "Ayla", ...box(0) },
    status: "done",
    detail: "released area #8: I may dig and place blocks there again",
    left: 0,
  },
];

for (const row of RELEASE_CASES) {
  test(row.name, async () => {
    const runtime = new FakeRuntime();
    runtime.areas.push(row.area);
    const result = await runStep({ skill: "release_area", area: row.area.regionId }, aylaContext(runtime));
    assert.equal(result.status, row.status);
    if (typeof row.detail === "string") assert.equal(result.detail, row.detail);
    else assert.match(result.detail ?? "", row.detail);
    assert.equal(runtime.areas.length, row.left, "the store keeps or drops the area as the case says");
  });
}

test("release_area of an unknown area answers REGION_NOT_FOUND", async () => {
  const result = await runStep({ skill: "release_area", area: 99 }, aylaContext(new FakeRuntime()));
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /REGION_NOT_FOUND/u);
});

test("protect_area for a player not in view answers why, and makes no plot", async () => {
  const runtime = new FakeRuntime();
  const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /^cannot see Tom to protect the area around them:/u);
  assert.equal(runtime.plotRequests.length, 0);
});

// Tom's row over his cell that does not protect him here: a plot in another dimension, a plain box (no plot, no land) in this one.
const NOT_PROTECTING_ROWS: ReadonlyArray<{ name: string; area: ProtectedArea }> = [
  {
    name: "protect_area for Tom is not already protected by a plot of his in another dimension",
    area: { regionId: 1, label: "Tom's home", owner: "Tom", min: { x: 0, y: 54, z: -14 }, max: { x: 20, y: 74, z: 6 }, plot: { kind: "home", centre: { x: 10, y: 64, z: -4 } }, landId: null, dimension: "the_nether" },
  },
  {
    name: "protect_area for Tom is not already protected by a plain box of his (no plot) over his cell",
    area: { regionId: 1, label: "Tom's home", owner: "Tom", min: { x: 0, y: 54, z: -14 }, max: { x: 20, y: 74, z: 6 } },
  },
];

for (const row of NOT_PROTECTING_ROWS) {
  test(row.name, async () => {
    const runtime = withTomInView(new FakeRuntime());
    runtime.areas.push(row.area);
    const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
    assert.equal(result.status, "done");
    assert.equal(runtime.plotRequests.length, 1, "a new home plot is asked for: the row is no plot of his here");
  });
}

test("protect_area for Tom with his own plot beside where he stands answers already protected", async () => {
  const runtime = withTomInView(new FakeRuntime());
  runtime.areas.push({ regionId: 1, label: "Tom's home", owner: "Tom", min: { x: 12, y: 54, z: -10 }, max: { x: 30, y: 74, z: 10 }, plot: { kind: "home", centre: { x: 21, y: 64, z: 0 } }, landId: null });
  const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
  assert.equal(result.status, "done");
  assert.equal(result.detail, "Tom's home is already protected as #1");
  assert.equal(runtime.areas.length, 1, "no plot is made");
});

test("protect_area for Tom inside another owner's plot, or refused as an overlap, asks Tom to stand in their home, away from the blocking plot #1", async () => {
  const blocking = { regionId: 1, label: "Ayla's home", owner: "Ayla", min: { x: -10, y: 54, z: -10 }, max: { x: 10, y: 74, z: 10 }, plot: { kind: "home" as const, centre: { x: 0, y: 64, z: 0 } }, landId: null };
  const inside = withTomInView(new FakeRuntime());
  inside.areas.push(blocking);
  const overlap = withTomInView(new FakeRuntime());
  overlap.areas.push(blocking);
  // The stub's text is not a store text: the blocking plot is read from its row (#1), never from this refusal.
  overlap.protectPlot = async () => ({ status: "failed", error: "[PLOT_OVERLAP] the box touches a plot of another player" });
  for (const runtime of [inside, overlap]) {
    const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
    assert.equal(result.status, "failed");
    assert.equal(result.detail, "ask Tom to stand in their home, away from #1");
    assert.equal(runtime.areas.length, 1);
  }
});

test("protect_area for Tom refused by the land limit names the store's refusal", async () => {
  const runtime = withTomInView(new FakeRuntime());
  runtime.refuseNextPlot("LAND_LIMIT_REACHED");
  const result = await runStep({ skill: "protect_area", player: "Tom", label: "Tom's home" }, aylaContext(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /^\[LAND_LIMIT_REACHED\]/u);
  assert.equal(runtime.areas.length, 0);
});
