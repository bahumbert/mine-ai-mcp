/**
 * Tests of `tendPlot` (plan 2026-12-21-farm-grows Task G1a): whether a tend planted its ring, so a growth step can tell
 * a grown tend from one that only left seeds out. `made.remember` is `"if-grown"` in most rows: the farm is remembered
 * only when the tend grew it (spec D2); the default `"always"` remembers any tend that answered, as before.
 *
 * The growth after a tend (plan Task G1b) is tested in `farm-growth-ring.test.ts` (the growth) and
 * `farm-growth-stops.test.ts` (its stops and failures), over the scene of `farm-growth-scene.test.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import type { KnownFarm } from "../memory.ts";
import { FakeRuntime } from "../testing.ts";
import { STONE_HOE, calls, farmScene, farmStep } from "./farm-growth-scene.test.ts";
import { tendPlot } from "./farm-skill.ts";
import { farmPlot } from "./plot.ts";

const CENTRE = { x: 4, y: 63, z: 6 };

/** A 3x3 wheat farm's tend as the fake runtime answers it: `skipped` by reason, `status` of the tend. */
async function tendOf(skipped: Record<string, { x: number; z: number }[]> | null, status: "partial" | "failed", remember?: "always" | "if-grown") {
  const runtime = new FakeRuntime();
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  runtime.tendSkipped = skipped;
  runtime.tendSkippedStatus = status;
  const remembered: KnownFarm[] = [];
  const context = contextFor(runtime, { self: "self", rememberFarm: (farm) => remembered.push(farm) });
  const made = { madeAt: "t0", ...(remember !== undefined && { remember }) };
  const outcome = await tendPlot(context, farmPlot(CENTRE, 3), "wheat_seeds", "wheat_seeds", made, "tended");
  return { outcome, remembered };
}

interface GrowRow {
  readonly title: string;
  readonly skipped: Record<string, { x: number; z: number }[]> | null;
  readonly status: "partial" | "failed";
  readonly remember?: "always" | "if-grown";
  readonly grown: boolean;
  readonly remembered: number;
  readonly result: "done" | "failed";
}

// `skipped: null` makes the fake answer `succeeded` and ignore `status`: the succeeded row.
const ROWS: readonly GrowRow[] = [
  { title: "a partial tend that left only seeds out grew its ring: grown, and remembered when it is asked to remember if grown", skipped: { "no wheat_seeds left": [{ x: 5, z: 5 }] }, status: "partial", remember: "if-grown", grown: true, remembered: 1, result: "done" },
  { title: "a partial tend with a cell it could not till did not grow its ring: not grown, nothing remembered when it is asked to remember if grown", skipped: { "not tillable (stone)": [{ x: 5, z: 5 }] }, status: "partial", remember: "if-grown", grown: false, remembered: 0, result: "done" },
  { title: "a succeeded tend grew its ring: grown, and remembered when it is asked to remember if grown", skipped: null, status: "partial", remember: "if-grown", grown: true, remembered: 1, result: "done" },
  { title: "the default remembers a partial tend that did not grow its ring, as before", skipped: { "not tillable (stone)": [{ x: 5, z: 5 }] }, status: "partial", grown: false, remembered: 1, result: "done" },
  { title: "a partial tend that left growing and watered cells and only seeds out grew its ring: those two reasons do not count against it", skipped: { growing: [{ x: 4, z: 6 }], water: [{ x: 4, z: 5 }], "no wheat_seeds left": [{ x: 5, z: 5 }] }, status: "partial", remember: "if-grown", grown: true, remembered: 1, result: "done" },
  { title: "a partial tend that left seeds out and a cell it could not till did not grow its ring: one other reason is enough", skipped: { "no wheat_seeds left": [{ x: 5, z: 5 }], "not tillable (stone)": [{ x: 6, z: 5 }] }, status: "partial", remember: "if-grown", grown: false, remembered: 0, result: "done" },
  { title: "a failed tend that left only seeds out did not grow its ring: a failure is never grown", skipped: { "no wheat_seeds left": [{ x: 5, z: 5 }] }, status: "failed", remember: "if-grown", grown: false, remembered: 0, result: "failed" },
];

for (const row of ROWS) {
  test(row.title, async () => {
    const { outcome, remembered } = await tendOf(row.skipped, row.status, row.remember);
    assert.equal(outcome.result.status, row.result, JSON.stringify(outcome.result));
    assert.equal(outcome.grown, row.grown);
    assert.equal(outcome.state?.planted, 8);
    assert.equal(remembered.length, row.remembered);
  });
}

/** A dandelion's tags as the game ships them (1.21.4): ground cover, not `replaceable`. */
const DANDELION = { dandelion: ["flowers", "small_flowers"] };

test("a flower on the ring does not stop the growth: the leveling digs it and no new farm is made for the seeds (s11 S1 P2, C2)", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }, { name: "water_bucket", count: 1 }], [["2,64,0", "dandelion"]]);
  runtime.dropSources = { wheat_seeds: [{ block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }] };
  runtime.blockTags = { ...runtime.blockTags, ...DANDELION };
  const { result } = await farmStep(runtime, { ownHouses: undefined });
  assert.match(result.status === "done" ? result.detail : "", /; grew it to 5x5 /u, JSON.stringify(result));
  assert.equal(runtime.plotRequests.length, 0);
  assert.ok(calls(runtime, "build_structure").flatMap((call) => call.input.blocks as { x: number; y: number; z: number; block_name: string }[]).some((cell) => cell.x === 2 && cell.y === 64 && cell.z === 0 && cell.block_name === "air"));
});

test("the farmland the first tend found lost stays in the grown farm's note (s11 S4 C3)", async () => {
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }]);
  runtime.tendBeforeUntilled = 2;
  const { remembered } = await farmStep(runtime);
  assert.deepEqual(remembered.map((farm) => [farm.size, farm.state.lost]), [[3, 2], [5, 2]]);
});

test("a tend that stalled did not grow its ring, though it left no cell with another reason", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.tend_crops = { status: "partial", error: "[TEND_STALLED] No cell changed for 60 s", result: { tended: { after: { crops: { "wheat age 0": 3 }, emptyFarmland: 0, dryFarmland: 0, water: 1 }, skipped: {} } } };
  const remembered: KnownFarm[] = [];
  const context = contextFor(runtime, { self: "self", rememberFarm: (farm) => remembered.push(farm) });
  const outcome = await tendPlot(context, farmPlot(CENTRE, 3), "wheat_seeds", "wheat_seeds", { madeAt: "t0", remember: "if-grown" }, "tended");
  assert.equal(outcome.grown, false);
  assert.equal(remembered.length, 0);
});
