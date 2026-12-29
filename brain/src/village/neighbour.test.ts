// Tests of a neighbour: a player with a signed house on the land and no yes, whose rows are marked and give no member.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox, type PlotKind } from "../../../src/world/plots.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { isVillagePlot, landBoxes, markNeighbours, villageLand, villageMembers } from "./land.ts";

const DIM = "minecraft:overworld";
const HOST_DOOR: Position = { x: 0, y: 64, z: 0 };

/** A stored row for a plot of `kind` at `centre` (box from the rule), owned by `owner`. */
function plotRow(regionId: number, kind: PlotKind, centre: Position, owner: string, extra: { readonly village?: true } = {}): ProtectedArea {
  const box = plotBox(kind, centre);
  return { regionId, label: kind, owner, min: box.min, max: box.max, plot: { kind, centre }, landId: regionId, dimension: DIM, ...extra };
}

/** Self's home, Bo's and Tester's village homes on its two sides, and a village farm of Bo that touches Tester's home only. */
function neighbourRows(): { readonly areas: ProtectedArea[]; readonly tester: ProtectedArea } {
  const tester = plotRow(3, "home", { x: -21, y: 64, z: 0 }, "Tester", { village: true });
  const areas = [
    plotRow(1, "home", HOST_DOOR, "self"), plotRow(2, "home", { x: 21, y: 64, z: 0 }, "Bo", { village: true }),
    tester, plotRow(4, "farm", { x: -36, y: 64, z: 0 }, "Bo", { village: true }),
  ];
  return { areas, tester };
}

const isTester = (owner: string): boolean => owner === "Tester";
const landIds = (areas: readonly ProtectedArea[]): number[] => villageLand(areas, "self", DIM, HOST_DOOR).map((plot) => plot.regionId);

test("markNeighbours: a neighbour's village home gives no member, no plot of the land, no wall box and no way to a plot beyond it", () => {
  const { areas } = neighbourRows();
  assert.deepEqual(villageMembers(areas, "self"), ["Bo", "Tester"]);
  assert.deepEqual(landIds(areas), [1, 2, 3, 4]);
  const testerPlot = villageLand(areas, "self", DIM, HOST_DOOR).find((plot) => plot.regionId === 3)!;
  const marked = markNeighbours(areas, isTester);
  assert.deepEqual(villageMembers(marked, "self"), ["Bo"]);
  assert.deepEqual(landIds(marked), [1, 2], "the farm touches the neighbour only");
  assert.deepEqual(landBoxes(marked, "self", DIM, HOST_DOOR).map((box) => box.min.x), [-10, 11]);
  assert.equal(isVillagePlot(marked, testerPlot), false);
});

test("markNeighbours: a neighbour's seen row and its plain house box are skipped too", () => {
  const home = plotRow(1, "home", HOST_DOOR, "self");
  const seen: ProtectedArea = { ...plotRow(2, "home", { x: 21, y: 64, z: 0 }, "Tester", { village: true }), seen: true };
  const box: ProtectedArea = { regionId: 3, label: "house of Tester", owner: "Tester", min: { x: -14, y: 64, z: -2 }, max: { x: -10, y: 70, z: 2 }, dimension: DIM, village: true };
  assert.deepEqual(villageMembers([home, seen, box], "self"), ["Tester"]);
  const marked = markNeighbours([home, seen, box], isTester);
  assert.deepEqual(villageMembers(marked, "self"), []);
  assert.deepEqual(landBoxes(marked, "self", DIM, HOST_DOOR).map((one) => one.house), [false]);
});

test("markNeighbours: only a row whose mark changes is a new object, and a name no longer a neighbour loses it", () => {
  const { areas, tester } = neighbourRows();
  const marked = markNeighbours(areas, isTester);
  assert.deepEqual(marked.map((area) => area.neighbour), [undefined, undefined, true, undefined]);
  assert.equal(marked[1], areas[1]);
  assert.equal(markNeighbours(marked, isTester)[2], marked[2], "marked already");
  assert.deepEqual(markNeighbours(marked, () => false), areas);
  assert.equal(tester.neighbour, undefined, "the row given is not written on");
});
