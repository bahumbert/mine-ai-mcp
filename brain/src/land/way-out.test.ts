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
