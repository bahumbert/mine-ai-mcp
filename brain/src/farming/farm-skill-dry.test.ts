// A farm with water is not reported dry (plan 2026-12-20-ranching-r1-fixes-a3 Task a3-7).
import assert from "node:assert/strict";
import test from "node:test";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import type { KnownFarm } from "../memory.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";

const FARM_DROP_SOURCES = {
  wheat_seeds: [{ block: "short_grass", chance: 0.125, planted: false }, { block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }],
  wheat: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }],
};

/** A runtime on flat ground with a known 3x3 wheat farm at 4 63 6 and a hoe; the tend answers `after`. */
function dryRuntime(after: Record<string, unknown>): { runtime: FakeRuntime; farms: KnownFarm[]; remembered: KnownFarm[] } {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.dropSources = FARM_DROP_SOURCES;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "wooden_hoe", count: 1 }] };
  runtime.seedLand({ home: { x: 0, y: 64, z: -13 } });
  runtime.tendAfter = after;
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 3, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 9, ripe: 0, empty: 0 } }];
  return { runtime, farms, remembered: [] };
}

interface DryRow {
  readonly title: string;
  readonly after: Record<string, unknown>;
  readonly dry: number;
  readonly says: RegExp;
  readonly silent: boolean;
}

const ROWS: readonly DryRow[] = [
  // The tend saw water: the farmland it counts dry is hydrated by that water, so no dry count is given.
  { title: "a tend that saw water reports no dry farmland, even when the runtime counts some", after: { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 2, ripeAge: { wheat: 7 }, water: 1 }, dry: 0, says: /dry farmland/u, silent: true },
  // A runtime that sends no water keeps its count.
  { title: "a runtime that reports no water keeps its count of dry farmland", after: { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 2, ripeAge: { wheat: 7 } }, dry: 2, says: /2 dry farmland/u, silent: false },
];

for (const row of ROWS) {
  test(row.title, async () => {
    const { runtime, farms, remembered } = dryRuntime(row.after);
    const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { self: "self", farms, rememberFarm: (farm) => remembered.push(farm) }));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.equal(remembered[0]!.state.dry, row.dry);
    const detail = result.status === "done" ? result.detail : "";
    if (row.silent) assert.doesNotMatch(detail, row.says);
    else assert.match(detail, row.says);
  });
}
