// Pure witnesses of the gate-shut scene: a cow against the gate's cell, where it stands against the pen, which pen step is done.
import assert from "node:assert/strict";
import test from "node:test";
import { planPen } from "../../../brain/src/building/pen.ts";
import { cowPlace, overlapsCell, stepOf } from "./pen-witness.ts";

const GATE = { x: 2, y: -60, z: 0 };
const CELL = { x: 2, y: -60, z: 0 };
// The vanilla cow hitbox: 0.9 blocks wide, 1.4 tall; its half width 0.45 sets the cell's reach on x and z.
const COW = { width: 0.9, height: 1.4 };

// The cell spans x 2..3, z 0..1; the body reaches it for feet y in (-61.4, -58.5). Every edge has a case just inside
// and just outside (0.05 blocks off, clear of float noise), on x, z and y.
const OVERLAP_EDGES: readonly { readonly name: string; readonly at: { readonly x: number; readonly y: number; readonly z: number }; readonly reaches: boolean }[] = [
  { name: "centre", at: { x: 2.5, y: -60, z: 0.5 }, reaches: true },
  { name: "west edge, inside", at: { x: 1.6, y: -60, z: 0.5 }, reaches: true },
  { name: "west edge, outside", at: { x: 1.5, y: -60, z: 0.5 }, reaches: false },
  { name: "east edge, inside", at: { x: 3.4, y: -60, z: 0.5 }, reaches: true },
  { name: "east edge, outside", at: { x: 3.5, y: -60, z: 0.5 }, reaches: false },
  { name: "south edge, inside", at: { x: 2.5, y: -60, z: -0.4 }, reaches: true },
  { name: "south edge, outside", at: { x: 2.5, y: -60, z: -0.5 }, reaches: false },
  { name: "north edge, inside", at: { x: 2.5, y: -60, z: 1.4 }, reaches: true },
  { name: "north edge, outside", at: { x: 2.5, y: -60, z: 1.5 }, reaches: false },
  { name: "floor, feet just above the reach", at: { x: 2.5, y: -61.3, z: 0.5 }, reaches: true },
  { name: "floor, feet below the reach", at: { x: 2.5, y: -61.5, z: 0.5 }, reaches: false },
  { name: "top, feet just under the reach", at: { x: 2.5, y: -58.6, z: 0.5 }, reaches: true },
  { name: "top, feet above the reach", at: { x: 2.5, y: -58.4, z: 0.5 }, reaches: false },
];

for (const row of OVERLAP_EDGES) {
  test(`overlapsCell: ${row.name}`, () => {
    assert.equal(overlapsCell({ ...row.at, ...COW }, CELL), row.reaches);
  });
}

test("overlapsCell: a cow one body width beside it does not overlap", () => {
  // Centre in the next cell east; its body's west edge (3.05) is clear of the cell's east edge (3).
  assert.equal(overlapsCell({ x: 3.5, y: -60, z: 0.5, ...COW }, CELL), false);
});

const plan = planPen(GATE, "north", 3);
const { min, max } = plan.inside;

// The cow's centre is read by the cell it stands in: each edge of the pen's inside is a case on each side.
const PLACE_EDGES: readonly { readonly name: string; readonly column: number; readonly row: number; readonly place: "inside" | "outside" }[] = [
  { name: "min x edge, on the edge", column: min.x, row: min.z, place: "inside" },
  { name: "min x edge, one cell past it", column: min.x - 1, row: min.z, place: "outside" },
  { name: "max x edge, on the edge", column: max.x, row: max.z, place: "inside" },
  { name: "max x edge, one cell past it", column: max.x + 1, row: max.z, place: "outside" },
  { name: "min z edge, one cell past it", column: min.x, row: min.z - 1, place: "outside" },
  // The gates sit in the south ring row beside the pen's east column (the second gate is at max.x), so the cell one past
  // the south edge at min.x is a fence, not a gate.
  { name: "max z edge, one cell past it, a fence beside the gates", column: min.x, row: max.z + 1, place: "outside" },
];

for (const row of PLACE_EDGES) {
  test(`cowPlace: ${row.name}`, () => {
    assert.equal(cowPlace({ x: row.column + 0.5, z: row.row + 0.5 }, plan), row.place);
  });
}

test("cowPlace: in the gate cell", () => {
  assert.equal(cowPlace({ x: GATE.x + 0.5, z: GATE.z + 0.5 }, plan), "in the gate cell");
});

test("cowPlace: in the second gate cell of a two-gate pen (plan 2026-12-19 animal-farm-capture-a2 b0)", () => {
  const second = plan.gates[1]!;
  assert.deepEqual([second.x - GATE.x, second.z - GATE.z].map(Math.abs).sort(), [0, 1], "the second gate is the cell beside the first");
  assert.equal(cowPlace({ x: second.x + 0.5, z: second.z + 0.5 }, plan), "in the gate cell");
});

test("cowPlace: outside", () => {
  const cow = { x: max.x + 3.5, z: max.z + 3.5 };
  assert.equal(cowPlace(cow, plan), "outside");
});

test("stepOf: the pen step with outcome done", () => {
  const events = [
    { kind: "step", input: { skill: "pen" }, outcome: "failed" },
    { kind: "step", input: { skill: "pen" }, outcome: "done" },
  ];
  assert.equal(stepOf(events, "pen"), events[1]);
});

test("a step of another skill is not it", () => {
  const events = [{ kind: "step", input: { skill: "craft" }, outcome: "done" }];
  assert.equal(stepOf(events, "pen"), undefined);
});
