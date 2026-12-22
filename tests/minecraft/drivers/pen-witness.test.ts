// Pure witnesses of the pen scenes: a cow against the gate's cell, where it stands against the pen, which pen step is done,
// the pen's plot beside the home's, the pen's ground, and the blocks changed outside its plot.
import assert from "node:assert/strict";
import test from "node:test";
import { planPen, planPenAround } from "../../../brain/src/building/pen.ts";
import type { ProtectedArea } from "../../../brain/src/runtime-client.ts";
import { plotBox } from "../../../src/world/plots.ts";
import { changedOutside, cowPlace, overlapsCell, penPlotFault, stepOf, unevenCells } from "./pen-witness.ts";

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

// A home plot on its door and a pen plot north of it, the pen facing north (its gates on its south side, toward home).
const DOOR = { x: 0, y: -60, z: 2 };
const MIDDLE = { x: 0, y: -60, z: -16 };
const beside = planPenAround(MIDDLE, "north", 5);
const HOME: ProtectedArea = { regionId: 1, label: "home", owner: "bot", ...plotBox("home", DOOR), plot: { kind: "home", centre: DOOR }, landId: null };
const PEN: ProtectedArea = { regionId: 2, label: "pen", owner: "bot", ...plotBox("pen", MIDDLE), plot: { kind: "pen", centre: MIDDLE }, landId: 1 };
const FENCES: ProtectedArea = { regionId: 3, label: "pen", owner: "bot", ...beside.box, landId: 1 };

test("penPlotFault: a home plot, a pen plot touching it, the fence box in it and the gates toward home is no fault", () => {
  assert.equal(penPlotFault([HOME, PEN, FENCES], beside), null);
});

const APART = { x: 0, y: -60, z: -40 };
const FAULTS: readonly { readonly name: string; readonly areas: readonly ProtectedArea[]; readonly plan?: typeof beside; readonly fault: RegExp }[] = [
  { name: "no home plot", areas: [PEN, FENCES], fault: /0 home plots and 1 pen plots/u },
  { name: "no pen plot", areas: [HOME, FENCES], fault: /1 home plots and 0 pen plots/u },
  { name: "a second home plot", areas: [HOME, { ...HOME, regionId: 4 }, PEN, FENCES], fault: /2 home plots/u },
  { name: "a second pen plot", areas: [HOME, PEN, { ...PEN, regionId: 4 }, FENCES], fault: /2 pen plots/u },
  { name: "a pen plot apart from the home", areas: [HOME, { ...PEN, ...plotBox("pen", APART), plot: { kind: "pen", centre: APART } }, FENCES], fault: /does not touch/u },
  { name: "a pen plot of another land", areas: [HOME, { ...PEN, landId: 9 }, FENCES], fault: /not in the home's land/u },
  { name: "no fence box", areas: [HOME, PEN], fault: /no region holds the fence box/u },
  { name: "a fence box of another land", areas: [HOME, PEN, { ...FENCES, landId: 9 }], fault: /no region holds the fence box/u },
  { name: "a fence box past the pen plot", areas: [HOME, { ...PEN, max: { ...PEN.max, x: beside.box.max.x - 1 } }, FENCES], fault: /outside the pen plot/u },
  { name: "gates away from home", areas: [HOME, PEN, FENCES], plan: planPenAround(MIDDLE, "south", 5), fault: /not on the side of the home/u },
  { name: "gates on a side across from the home's", areas: [HOME, PEN, FENCES], plan: planPenAround(MIDDLE, "east", 5), fault: /not on the side of the home/u },
];

for (const row of FAULTS) {
  test(`penPlotFault: ${row.name}`, () => {
    assert.match(penPlotFault(row.areas, row.plan ?? beside) ?? "", row.fault);
  });
}

// A pen plot on each other side of the home: its gates on the side toward the door pass, on the far side they do not.
const SIDES: readonly { readonly side: string; readonly middle: typeof MIDDLE; readonly facing: "west" | "east" | "south"; readonly away: "west" | "east" | "north" }[] = [
  { side: "west", middle: { x: -18, y: -60, z: 2 }, facing: "west", away: "east" },
  { side: "east", middle: { x: 18, y: -60, z: 2 }, facing: "east", away: "west" },
  { side: "south", middle: { x: 0, y: -60, z: 20 }, facing: "south", away: "north" },
];

/** The home, a pen plot on `middle` and the fence box of the pen facing `facing` there, as areas and that pen's plan. */
function penOn(middle: typeof MIDDLE, facing: "north" | "south" | "east" | "west"): { readonly areas: ProtectedArea[]; readonly plan: typeof beside } {
  const plan = planPenAround(middle, facing, 5);
  return { plan, areas: [HOME, { ...PEN, ...plotBox("pen", middle), plot: { kind: "pen", centre: middle } }, { ...FENCES, ...plan.box }] };
}

for (const row of SIDES) {
  test(`penPlotFault: a pen ${row.side} of the home has its gates toward the door`, () => {
    const toward = penOn(row.middle, row.facing);
    assert.equal(penPlotFault(toward.areas, toward.plan), null);
    const away = penOn(row.middle, row.away);
    assert.match(penPlotFault(away.areas, away.plan) ?? "", /not on the side of the home/u);
  });
}

// The home plot's columns end at x 10 and a pen plot's start 7 west of its middle: a middle at x 14 shares 4 blocks of a
// side (PLOT_CONTACT), at x 15 only 3.
for (const row of [{ x: 14, fault: null }, { x: 15, fault: /does not touch/u }]) {
  test(`penPlotFault: a pen plot sharing ${18 - row.x} blocks of a side`, () => {
    const pen = penOn({ x: row.x, y: -60, z: -16 }, "north");
    const fault = penPlotFault(pen.areas, pen.plan);
    if (row.fault === null) assert.equal(fault, null);
    else assert.match(fault ?? "", row.fault);
  });
}

const ROWS: readonly { readonly name: string; readonly min: number; readonly max: number; readonly inside: boolean }[] = [
  { name: "the pen plot's rows are the fence box's", min: 0, max: 0, inside: true },
  { name: "the fence box goes one row under the pen plot", min: 1, max: 0, inside: false },
  { name: "the fence box goes one row over the pen plot", min: 0, max: -1, inside: false },
];

for (const row of ROWS) {
  test(`penPlotFault: ${row.name}`, () => {
    const pen = { ...PEN, min: { ...PEN.min, y: FENCES.min.y + row.min }, max: { ...PEN.max, y: FENCES.max.y + row.max } };
    const fault = penPlotFault([HOME, pen, FENCES], beside);
    if (row.inside) assert.equal(fault, null);
    else assert.match(fault ?? "", /outside the pen plot/u);
  });
}

/** The ground of `beside`: grass under the row, air on and over it; `overrides` puts other blocks in cells. */
function ground(overrides: Readonly<Record<string, string>> = {}): (cell: { x: number; y: number; z: number }) => string {
  return ({ x, y, z }) => overrides[`${x} ${y} ${z}`] ?? (y < MIDDLE.y ? "grass_block" : "air");
}

test("unevenCells: flat ground has none", () => {
  assert.deepEqual(unevenCells(beside, ground(), false), []);
});

const [firstGate, secondGate] = beside.gates;
const corner = beside.box.min;
const far = beside.box.max;
const UNEVEN: readonly { readonly name: string; readonly cell: string; readonly block: string }[] = [
  { name: "a hole inside", cell: "0 -61 -16", block: "air" },
  { name: "a bump inside", cell: "0 -60 -16", block: "dirt" },
  { name: "a hole under a ring corner", cell: `${corner.x} -61 ${corner.z}`, block: "air" },
  { name: "a hole under the far x side", cell: `${far.x} -61 ${MIDDLE.z}`, block: "air" },
  { name: "a hole under the far z side", cell: `${MIDDLE.x} -61 ${far.z}`, block: "air" },
  { name: "a hole outside a gate", cell: `${firstGate!.x} -61 ${firstGate!.z + 1}`, block: "air" },
  { name: "a hole outside the second gate", cell: `${secondGate!.x} -61 ${secondGate!.z + 1}`, block: "air" },
  { name: "a bump at head height outside a gate", cell: `${firstGate!.x} -59 ${firstGate!.z + 1}`, block: "dirt" },
];

for (const row of UNEVEN) {
  test(`unevenCells: ${row.name}`, () => {
    assert.deepEqual(unevenCells(beside, ground({ [row.cell]: row.block }), true), [`${row.cell} ${row.block}`]);
  });
}

test("unevenCells: a fence on the ring is the pen once built, and a bump before it", () => {
  const read = ground({ [`${corner.x} -60 ${corner.z}`]: "oak_fence" });
  assert.deepEqual(unevenCells(beside, read, true), []);
  assert.deepEqual(unevenCells(beside, read, false), [`${corner.x} -60 ${corner.z} oak_fence`]);
});

const columns = plotBox("pen", MIDDLE);
const EDGES: readonly { readonly name: string; readonly x: number; readonly z: number; readonly listed: boolean }[] = [
  { name: "on the west edge", x: columns.min.x, z: MIDDLE.z, listed: false },
  { name: "one west of it", x: columns.min.x - 1, z: MIDDLE.z, listed: true },
  { name: "on the east edge", x: columns.max.x, z: MIDDLE.z, listed: false },
  { name: "one east of it", x: columns.max.x + 1, z: MIDDLE.z, listed: true },
  { name: "on the north edge", x: MIDDLE.x, z: columns.min.z, listed: false },
  { name: "one north of it", x: MIDDLE.x, z: columns.min.z - 1, listed: true },
  { name: "on the south edge", x: MIDDLE.x, z: columns.max.z, listed: false },
  { name: "one south of it", x: MIDDLE.x, z: columns.max.z + 1, listed: true },
];

for (const row of EDGES) {
  test(`changedOutside: a changed block ${row.name}`, () => {
    const before = [{ x: row.x, y: -61, z: row.z, name: "grass_block" }];
    assert.deepEqual(changedOutside(before, () => "air", columns), row.listed ? [`${row.x} -61 ${row.z} grass_block to air`] : []);
  });
}

test("changedOutside: a block still the same is not listed", () => {
  assert.deepEqual(changedOutside([{ x: 90, y: -61, z: 90, name: "dirt" }], () => "dirt", columns), []);
});
