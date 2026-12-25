// The way out of a refused old home plot (plan 2026-12-22-level6-d-fixes-brain Task B5b, S4): an own plot beside it is built away from,
// another owner's row is released when it is no longer theirs.
import assert from "node:assert/strict";
import test from "node:test";
import type { ProtectedArea } from "../runtime-client.ts";
import { homeWayOut } from "./way-out.ts";

const plotRow = (regionId: number, owner: string): ProtectedArea => ({
  regionId,
  label: "home",
  owner,
  min: { x: -10, y: 54, z: -10 },
  max: { x: 10, y: 74, z: 10 },
  plot: { kind: "home", centre: { x: 0, y: 64, z: 0 } },
  landId: null,
});

// Each row: the blocking row (or none), the bot, and the way out the answer names.
const WAY_OUT_CASES = [
  { name: "an own plot beside an old home: build at least 21 blocks from it, never release it", row: plotRow(3, "Ayla"), self: "Ayla", way: "improve or build your home at least 21 blocks from #3" },
  { name: "another owner's row beside an old home: release it, if it is no longer theirs", row: plotRow(9, "Tom"), self: "Ayla", way: "release_area #9 if it is no longer theirs" },
  { name: "no blocking row: no way out to name", row: undefined, self: "Ayla", way: null },
];

test("homeWayOut names the way out for an own row, another owner's row, and no row", () => {
  for (const row of WAY_OUT_CASES) assert.equal(homeWayOut(row.row, row.self), row.way, row.name);
});

/** A small home's 9 x 9 plot row at the origin, as the store keeps it. */
const smallPlotRow = (regionId: number, owner: string): ProtectedArea => ({
  regionId,
  label: "home",
  owner,
  min: { x: -4, y: 54, z: -4 },
  max: { x: 4, y: 74, z: 4 },
  plot: { kind: "home", centre: { x: 0, y: 64, z: 0 } },
  landId: null,
});

/** An own farm's 13 x 13 plot row at the origin, as the store keeps it. */
const farmPlotRow = (regionId: number, owner: string): ProtectedArea => ({
  regionId,
  label: "farm",
  owner,
  min: { x: -6, y: 54, z: -6 },
  max: { x: 6, y: 74, z: 6 },
  plot: { kind: "farm", centre: { x: 0, y: 64, z: 0 } },
  landId: null,
});

// The clearance the way out names: the clashing plot's half, the new plot's half and one block between (a farm's half 6
// beside a normal home's 10: 17; a small plot beside a normal one: 15; small beside small: 9). A row that is a starter's
// 9 x 9 plot is only built away from: improving a starter makes no room for a second house (spec D7).
const CLEARANCE_CASES = [
  { name: "a normal old home beside an own farm: 17", row: farmPlotRow(3, "Ayla"), small: undefined, way: "improve or build your home at least 17 blocks from #3" },
  { name: "a small starter home beside an own normal plot: 15", row: plotRow(3, "Ayla"), small: true as const, way: "improve or build your home at least 15 blocks from #3" },
  { name: "a normal old home beside an own small plot: 15", row: smallPlotRow(3, "Ayla"), small: undefined, way: "build your home at least 15 blocks from #3" },
  { name: "a small starter home beside an own small plot: 9", row: smallPlotRow(3, "Ayla"), small: true as const, way: "build your home at least 9 blocks from #3" },
];

test("the way out names the clearance of the two plots: 17 beside an own farm, 15 with a small plot, 9 small beside small", () => {
  for (const row of CLEARANCE_CASES) assert.equal(homeWayOut(row.row, "Ayla", row.small), row.way, row.name);
});
