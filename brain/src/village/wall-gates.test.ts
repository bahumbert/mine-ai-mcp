import assert from "node:assert/strict";
import test from "node:test";
import type { PlotBox } from "../../../src/world/plots.ts";
import { columnKey, type EdgeSide, stretches, wallLine, type Column } from "./wall-line.ts";
import { type Gate, gateColumns, type GateInput, sealedParts } from "./wall-gates.ts";
import { box, home, HOST, keys } from "./wall-fixtures.test.ts";

/** The input of gateColumns over `boxes`, every line column level, no doors, no farms, no standing gates, no barriers. */
function gateInput(boxes: readonly PlotBox[], overrides: Partial<GateInput> = {}): GateInput {
  const line = wallLine(boxes);
  return {
    boxes,
    line,
    doors: [],
    wanting: [],
    levels: new Set(line.map((column) => `${column.x},${column.z}`)),
    standing: [],
    barriers: new Set(),
    homeDoor: { x: 0, z: 0 },
    ...overrides,
  };
}

/** The gate columns of gateColumns, for the tests that compare places only. */
function gateCells(input: GateInput): Column[] {
  return gateColumns(input).map(({ x, z }) => ({ x, z }));
}

test("gateColumns: a gate has its id, its side and its column", () => {
  const gates = gateColumns(gateInput([home(HOST)], { doors: [{ x: -3, z: -8 }] }));
  assert.deepEqual(gates, [{ id: "gate north -3,-10", side: "north", x: -3, z: -10 }]);
});

test("gateColumns: two doors on one side give the same gate in either order", () => {
  const doors = [{ x: 4, z: -9 }, { x: -3, z: -9 }];
  for (const order of [doors, [...doors].reverse()]) {
    assert.deepEqual(gateCells(gateInput([home(HOST)], { doors: order })), [{ x: -3, z: -10 }]);
  }
});

test("gateColumns: a standing gate on a side gives no new gate, also after a second door", () => {
  const standing = [{ x: -5, z: -10 }];
  assert.deepEqual(gateCells(gateInput([home(HOST)], { doors: [{ x: 0, z: -8 }], standing })), []);
  assert.deepEqual(gateCells(gateInput([home(HOST)], { doors: [{ x: 0, z: -8 }, { x: 6, z: -9 }], standing })), []);
});

test("gateColumns: a standing gate with nothing wanted gives no gate", () => {
  assert.deepEqual(gateCells(gateInput([home(HOST)], { standing: [{ x: 0, z: -10 }] })), []);
});

test("gateColumns: no level column gives no gate", () => {
  assert.deepEqual(gateCells(gateInput([home(HOST)], { doors: [{ x: 0, z: -8 }], levels: new Set() })), []);
});

test("gateColumns: nothing wanted gives one gate at the level column nearest the home door", () => {
  const gates = gateCells(gateInput([home(HOST)], { homeDoor: { x: -8, z: 0 } }));
  assert.deepEqual(gates, [{ x: -10, z: 0 }]);
});

test("gateColumns: a corner column is no gate, it leads to no outside cell", () => {
  // The only level column is the corner at -10,-10: both its land neighbours are wall, so no gate may take it.
  const gates = gateCells(gateInput([home(HOST)], { levels: new Set(["-10,-10"]), homeDoor: { x: -8, z: 0 } }));
  assert.deepEqual(gates, []);
});

test("gateColumns: a concave corner of an L shape is no gate; the fallback takes a column that opens", () => {
  const shape = [box(0, 0, 10, 4), box(0, 5, 4, 10)];
  const gates = gateCells(gateInput(shape, { homeDoor: { x: 3, z: 3 } }));
  assert.equal(gates.length, 1);
  assert.notDeepEqual(gates[0], { x: 4, z: 4 });
});

test("gateColumns: a side gate is the level column nearest its door, by the land's real sides", () => {
  // The farm's north edge is the land's north side, so the door at -3,-8 wants the wall at -3,-10 (not the farm's corner).
  const farm = box(11, -11, 23, 1);
  const boxes = [home(HOST), farm];
  assert.deepEqual(gateCells(gateInput(boxes, { doors: [{ x: -3, z: -8 }] })), [{ x: -3, z: -10 }]);
  assert.deepEqual(gateCells(gateInput(boxes, { doors: [{ x: -3, z: -8 }], standing: [{ x: -3, z: -10 }] })), []);
});

test("gateColumns: a side gate is the level column nearest its door, also when the side has a step", () => {
  // The north side has two edges: z 0 over x 0..10 and z 20 over x 11..30. The door at 9,22 is 3 blocks from 11,20 and 22 from 9,0.
  const step = [box(0, 0, 10, 30), box(11, 20, 30, 30)];
  assert.deepEqual(gateCells(gateInput(step, { doors: [{ x: 9, z: 22 }] })), [{ x: 11, z: 20 }]);
  // A C shape: two north edges at z 0 and z 22 over the same x.
  const cShape = [box(0, 0, 30, 8), box(0, 9, 8, 21), box(0, 22, 30, 30)];
  assert.deepEqual(gateCells(gateInput(cShape, { doors: [{ x: 20, z: 24 }] })), [{ x: 20, z: 22 }]);
});

test("gateColumns: a door's side is the wall it is nearest, not the bounding box's side", () => {
  // The land is an L of three plots: the bounding box's east side is 16 away from the door at 15,8, but the wall at z 10
  // is 2 away, so the south gate is the level column near x 15.
  const boxes = [home(HOST), box(11, -10, 31, 10), box(-10, 11, 10, 31)];
  assert.deepEqual(gateCells(gateInput(boxes, { doors: [{ x: 15, z: 8 }] })), [{ x: 15, z: 10 }]);
});

test("gateColumns: the gates of two farms do not depend on the order of the wanting boxes", () => {
  const f1 = box(11, -10, 23, 2);
  const f2 = box(11, 3, 23, 15);
  const boxes = [home(HOST), f1, f2];
  const forward = gateCells(gateInput(boxes, { wanting: [f1, f2] }));
  const backward = gateCells(gateInput(boxes, { wanting: [f2, f1] }));
  assert.deepEqual(backward, forward);
  // Each farm takes one gate on its own edge: f1 at its north-west corner column, f2 on its west edge nearest the home's walk.
  assert.deepEqual(forward, [{ x: 11, z: -10 }, { x: 11, z: 11 }]);
});

test("gateColumns: a farm wanting a way out is served by a standing gate that leads out or a door's gate in its box; else it takes one gate on its own edge at the shortest walk from any door, and with no open column no farm gate (the fallback applies)", () => {
  const farm = box(11, -6, 23, 6);
  const boxes = [home(HOST), farm];
  const levels = new Set(wallLine(boxes).filter((c) => !(c.z === -6 && c.x > 10)).map(columnKey));
  const noFarmColumn = new Set(wallLine(boxes).filter((c) => c.x <= 10).map(columnKey));
  const farmWest = new Set<string>();
  for (let z = -5; z <= 5; z++) farmWest.add(`11,${z}`);
  const eastShut = new Set<string>();
  for (let z = -3; z <= 3; z++) eastShut.add(`21,${z}`);
  const westGap = new Set<string>();
  for (let z = -5; z <= 3; z++) westGap.add(`11,${z}`);
  const cases: ReadonlyArray<readonly [string, GateInput, Column[]]> = [
    ["a standing gate that leads out", gateInput(boxes, { wanting: [farm], standing: [{ x: 23, z: 0 }] }), []],
    ["no door: one gate on the farm's own edge", gateInput(boxes, { wanting: [farm] }), [{ x: 11, z: -6 }]],
    ["a door's gate in the box serves it", gateInput(boxes, { wanting: [farm], doors: [{ x: 18, z: 0 }], barriers: eastShut }), [{ x: 23, z: 0 }]],
    ["a door's gate on the north side", gateInput(boxes, { wanting: [farm], doors: [{ x: -3, z: -8 }] }), [{ x: -3, z: -10 }, { x: 11, z: -6 }]],
    ["a door's gate on the south side", gateInput(boxes, { wanting: [farm], doors: [{ x: 0, z: 8 }] }), [{ x: 11, z: 6 }, { x: 0, z: 10 }]],
    ["the walk goes round an old wall", gateInput(boxes, { wanting: [farm], doors: [{ x: -3, z: -8 }], barriers: westGap }), [{ x: -3, z: -10 }, { x: 11, z: 6 }]],
    ["the walk starts at every door", gateInput(boxes, { wanting: [farm], doors: [{ x: -3, z: -8 }, { x: 0, z: 8 }] }), [{ x: -3, z: -10 }, { x: 11, z: 6 }, { x: 0, z: 10 }]],
    ["no level column on the north edge", gateInput(boxes, { wanting: [farm], levels }), [{ x: 11, z: 6 }]],
    ["no open column in the box: the fallback gate at the home door", gateInput(boxes, { wanting: [farm], levels: noFarmColumn }), [{ x: 0, z: -10 }]],
    ["no walk reaches the farm (barriers on its west edge)", gateInput(boxes, { wanting: [farm], doors: [{ x: -8, z: 0 }], barriers: farmWest }), [{ x: 12, z: -6 }, { x: -10, z: 0 }]],
  ];
  for (const [label, input, expected] of cases) assert.deepEqual(gateCells(input), expected, label);
});

test("gateColumns: a barrier with a new gate in the far part: the far part's gate is on its line", () => {
  // Two plots with a wall at x 10 between them; the door's gate serves the home, the farm gets its own gate on its line.
  const barriers = new Set<string>();
  for (let z = -9; z <= 9; z++) barriers.add(`10,${z}`);
  const boxes = [home(HOST), box(11, -10, 31, 10)];
  const gates = gateCells(gateInput(boxes, { doors: [{ x: -8, z: 0 }], barriers }));
  assert.equal(gates.length, 2, `gates: ${JSON.stringify(gates)}`);
  assert.ok(gates.some((gate) => gate.x > 10), "no gate in the far part");
});

test("gateColumns: a standing gate on a barrier opens that part to the door's part: no new gate", () => {
  const barriers = new Set<string>();
  for (let z = -9; z <= 9; z++) barriers.add(`10,${z}`);
  const boxes = [home(HOST), box(11, -10, 31, 10)];
  const gates = gateCells(gateInput(boxes, { doors: [{ x: -8, z: 0 }], barriers, standing: [{ x: 10, z: 0 }] }));
  assert.deepEqual(gates, [{ x: -10, z: 0 }]);
});

test("gateColumns: a standing gate serves its own side only", () => {
  // The door at 0,8 wants the south side; the standing gate at 0,-10 serves the north side only, so the south gets its gate.
  const gates = gateCells(gateInput([home(HOST)], { doors: [{ x: 0, z: 8 }], standing: [{ x: 0, z: -10 }] }));
  assert.deepEqual(gates, [{ x: 0, z: 10 }]);
});

/** An old wall at column x, over z -9..9. */
function oldWallAt(x: number): Set<string> {
  return new Set(Array.from({ length: 19 }, (_, i) => `${x},${i - 9}`));
}

test("gateColumns: a standing gate that leads nowhere out (no outside cell, into an old wall, off the line) is no exit: the village gets a gate that is one", () => {
  // Two homes touching on 4 columns (x 7..10): the home's old north gate 7,-10 now has wall north (7,-11) and west (6,-10).
  const boxes = [home(HOST), home({ x: 17, y: 64, z: -21 })];
  const standing = [{ x: 7, z: -10 }];
  // A home and a farm side by side, the old wall between them.
  const two = [home(HOST), box(11, -10, 31, 10)];
  const cases: ReadonlyArray<readonly [string, GateInput, Column[]]> = [
    ["no outside cell, its side wanted", gateInput(boxes, { doors: [{ x: 0, z: -8 }], standing }), [{ x: 0, z: -10 }]],
    ["no outside cell, nothing wanted", gateInput(boxes, { homeDoor: { x: 0, z: -8 }, standing }), [{ x: 0, z: -10 }]],
    // The old wall at x 0 is the inward cell of the standing gate 0,-10: the door's part and the other get their own gates.
    ["into an old wall", gateInput([home(HOST)], { doors: [{ x: 1, z: -8 }], standing: [{ x: 0, z: -10 }], barriers: oldWallAt(0) }), [{ x: 1, z: -10 }, { x: -10, z: 0 }]],
    // The gate 10,0 opens the old wall but is not on the line: the fallback takes the level column nearest the home door.
    ["off the line, between two parts", gateInput(two, { barriers: oldWallAt(10), standing: [{ x: 10, z: 0 }] }), [{ x: 0, z: -10 }]],
    // The gate 20,0 stands inside the cut-off part: that part still needs its own gate on the line.
    ["off the line, inside a cut-off part", gateInput(two, { doors: [{ x: -8, z: 0 }], barriers: oldWallAt(10), standing: [{ x: 20, z: 0 }] }), [{ x: 20, z: -10 }, { x: -10, z: 0 }]],
  ];
  for (const [label, input, expected] of cases) assert.deepEqual(gateCells(input), expected, label);
});

test("gateColumns: a door as far from two walls takes the first of north, south, west, east", () => {
  const narrow = box(-5, -10, 5, 10);
  const cases: ReadonlyArray<readonly [string, PlotBox, Column, Column]> = [
    ["all four as far", home(HOST), { x: 0, z: 0 }, { x: 0, z: -10 }],
    ["south and west", home(HOST), { x: -3, z: 3 }, { x: -3, z: 10 }],
    ["west and east", narrow, { x: 0, z: 0 }, { x: -5, z: 0 }],
  ];
  for (const [label, plot, door, expected] of cases) {
    assert.deepEqual(gateCells(gateInput([plot], { doors: [door] })), [expected], label);
  }
});

test("gateColumns: a gate whose inward cell is a barrier is not taken; the next column along the side is", () => {
  // The old wall at x 0 holds the inward cell 0,-9 of the north gate at 0,-10: the gate takes -1,-10 instead, and the
  // east part, cut off by the wall, gets its own gate on its line at 10,0.
  const barriers = new Set<string>();
  for (let z = -9; z <= 9; z++) barriers.add(`0,${z}`);
  assert.deepEqual(gateCells(gateInput([home(HOST)], { doors: [{ x: 0, z: -8 }], barriers })), [{ x: -1, z: -10 }, { x: 10, z: 0 }]);
});

/** The home and a farm east of its old wall at x 10 (oldWallAt(10)); the farm's line columns are the only levels. */
function breachInput(overrides: Partial<GateInput> = {}): GateInput {
  const boxes = [home(HOST), box(11, -10, 31, 10)];
  const eastLine = wallLine(boxes).filter((c) => c.x > 10).map(columnKey);
  return gateInput(boxes, { barriers: oldWallAt(10), levels: new Set(eastLine), ...overrides });
}

const plainGate = (x: number, z: number, side: EdgeSide): Gate => ({ id: `gate ${side} ${x},${z}`, side, x, z });
const cutGate = (x: number, z: number, side: EdgeSide): Gate => ({ ...plainGate(x, z, side), cut: true });

test("gateColumns: a sealed part opens through the bot's own old wall: a line column first, else an inner one beside a served part", () => {
  const line = new Map([["0,-10", new Set(["0,-9", "0,-11"])]]);
  const inner = new Map([["10,0", new Set(["9,0", "11,0"])]]);
  const cases: ReadonlyArray<readonly [string, GateInput, Gate[]]> = [
    ["not this bot's wall (no openable)", breachInput(), [plainGate(11, -10, "north")]],
    ["a line breach", breachInput({ openable: line }), [cutGate(0, -10, "north"), plainGate(11, -10, "north")]],
    ["an inner breach", breachInput({ openable: inner }), [plainGate(11, -10, "north"), cutGate(10, 0, "east")]],
    ["both: the line one", breachInput({ openable: new Map([...line, ...inner]) }), [cutGate(0, -10, "north"), plainGate(11, -10, "north")]],
    ["a house's room", breachInput({ openable: line, houses: [box(-9, -9, 9, 9)] }), [plainGate(11, -10, "north")]],
  ];
  for (const [label, input, expected] of cases) assert.deepEqual(gateColumns(input), expected, label);
});

const open = (key: string, ...to: string[]) => [key, new Set(to)] as const;

test("gateColumns: a breach is a line column before an inner one, the line column nearest the part's middle, ties byZThenX", () => {
  const cases: ReadonlyArray<readonly [string, GateInput, Gate[]]> = [
    ["a line column before a nearer inner one", breachInput({ openable: new Map([open("5,-10", "5,-9", "5,-11"), open("10,0", "9,0", "11,0")]) }), [cutGate(5, -10, "north"), plainGate(11, -10, "north")]],
    ["the line column nearest the middle", breachInput({ openable: new Map([open("5,-10", "5,-9", "5,-11"), open("0,10", "0,9", "0,11")]) }), [plainGate(11, -10, "north"), cutGate(0, 10, "south")]],
    ["a tie goes byZThenX", breachInput({ openable: new Map([open("0,10", "0,9", "0,11"), open("-10,0", "-9,0", "-11,0")]) }), [plainGate(11, -10, "north"), cutGate(-10, 0, "west")]],
  ];
  for (const [label, input, expected] of cases) assert.deepEqual(gateColumns(input), expected, label);
});

test("gateColumns: each bound of a breach has a case on each side of it", () => {
  const cases: ReadonlyArray<readonly [string, GateInput, Gate[]]> = [
    ["a line column whose outside neighbour is no opening", breachInput({ openable: new Map([open("0,-10", "0,-9")]) }), [plainGate(11, -10, "north")]],
    ["a line column opening only outside the part", breachInput({ openable: new Map([open("0,-10", "0,-11")]) }), [plainGate(11, -10, "north")]],
    ["an inner column whose served neighbour is no opening", breachInput({ openable: new Map([open("10,0", "9,0")]) }), [plainGate(11, -10, "north")]],
    ["an inner column beside no served part", breachInput({ openable: new Map([open("10,0", "9,0", "11,0")]), levels: new Set() }), []],
    ["a part partly in a house is still sealed", breachInput({ openable: new Map([open("0,-10", "0,-9", "0,-11")]), houses: [box(-9, -9, 9, 8)] }), [cutGate(0, -10, "north"), plainGate(11, -10, "north")]],
  ];
  for (const [label, input, expected] of cases) assert.deepEqual(gateColumns(input), expected, label);
  assert.deepEqual(sealedParts(breachInput(), gateColumns(breachInput()), new Set()), []);
});

test("gateColumns: a second sealed part opens onto the first once the first is cut (the parts are judged again)", () => {
  const input = breachInput({
    barriers: new Set([...oldWallAt(10), ...oldWallAt(0)]),
    openable: new Map([open("0,0", "-1,0", "1,0"), open("10,0", "9,0", "11,0")]),
  });
  assert.deepEqual(gateColumns(input), [plainGate(11, -10, "north"), cutGate(0, 0, "east"), cutGate(10, 0, "east")]);
});

test("gateColumns: with every part already served, no breach is cut even when the bot's wall could open", () => {
  const every = new Set(wallLine([home(HOST), box(11, -10, 31, 10)]).map(columnKey));
  const gates = gateColumns(breachInput({ openable: new Map([["10,0", new Set(["9,0", "11,0"])]]), levels: every }));
  assert.ok(gates.length > 0, "the parts still get their gates");
  assert.deepEqual(gates.filter((gate) => gate.cut), []);
});

test("sealedParts: the first column of each sealed part beside the bot's old wall; a house's room is no part", () => {
  const walls = oldWallAt(10);
  assert.deepEqual(sealedParts(breachInput(), gateColumns(breachInput()), walls), [{ x: -9, z: -9 }]);
  const inHouse = breachInput({ houses: [box(-9, -9, 9, 9)] });
  assert.deepEqual(sealedParts(inHouse, gateColumns(inHouse), walls), []);
});

test("gateColumns: two stores with the same rows give equal gates", () => {
  const boxes = [home(HOST), home({ x: 21, y: 64, z: 0 })];
  const doors = [{ x: 15, z: -9 }, { x: -4, z: 9 }];
  const first = gateCells(gateInput(boxes, { doors, homeDoor: { x: 2, z: 2 } }));
  const reversed = gateCells(gateInput([...boxes].reverse(), { doors: [...doors].reverse(), homeDoor: { x: 2, z: 2 } }));
  assert.deepEqual(reversed, first);
});

const FOUR_STEPS: readonly (readonly [number, number])[] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const EIGHT_STEPS: readonly (readonly [number, number])[] = [...FOUR_STEPS, [1, 1], [1, -1], [-1, 1], [-1, -1]];
const PLOT_SIDE = 5;

/** Whether two plot origins touch, from their distance on each axis. */
type Touch = (dx: number, dz: number) => boolean;
/** Plots 4 apart overlap: their origins are at most 4 apart on both axes. */
const OVERLAP: Touch = (dx, dz) => Math.abs(dx) <= 4 && Math.abs(dz) <= 4;
/** Plots 5 apart share a side: one axis 5 apart, the other at most 5 apart. */
const SIDE_BY_SIDE: Touch = (dx, dz) => Math.abs(dx) <= 5 && Math.abs(dz) <= 5 && (Math.abs(dx) < 5 || Math.abs(dz) < 5);

/** The origins of a 3 x 3 grid of plots, `step` apart. */
function gridOrigins(step: number): Column[] {
  return [0, step, 2 * step].flatMap((x) => [0, step, 2 * step].map((z) => ({ x, z })));
}

/** Whether the origins form one group: a walk of touching plots from the first reaches every other. */
function linked(origins: readonly Column[], touch: Touch): boolean {
  const seen = new Set<number>([0]);
  const stack = [0];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const from = origins[next];
    if (from === undefined) continue;
    origins.forEach((to, j) => {
      if (!seen.has(j) && touch(to.x - from.x, to.z - from.z)) {
        seen.add(j);
        stack.push(j);
      }
    });
  }
  return seen.size === origins.length;
}

/** The boxes of every village of 1 to 4 plots on the grid whose plots are linked by `touch`, in mask order. */
function villagesOnGrid(origins: readonly Column[], touch: Touch): PlotBox[][] {
  const villages: PlotBox[][] = [];
  for (let mask = 1; mask < 1 << origins.length; mask++) {
    const picked = origins.filter((_, i) => ((mask >> i) & 1) === 1);
    if (picked.length > 4 || !linked(picked, touch)) continue;
    villages.push(picked.map((o) => box(o.x, o.z, o.x + PLOT_SIDE - 1, o.z + PLOT_SIDE - 1)));
  }
  return villages;
}

/** The middle column of a box, the door a village's member would have. */
function centreOf(b: PlotBox): Column {
  return { x: Math.floor((b.min.x + b.max.x) / 2), z: Math.floor((b.min.z + b.max.z) / 2) };
}

/** The keys of the outside, by the test's own walk: from one column beyond the land's box, 4 steps over non-land (a hole is not outside). */
function outsideOf(cells: ReadonlyMap<string, Column>): Set<string> {
  const land = new Set(cells.keys());
  const values = [...cells.values()];
  const low = { x: Math.min(...values.map((c) => c.x)) - 1, z: Math.min(...values.map((c) => c.z)) - 1 };
  const high = { x: Math.max(...values.map((c) => c.x)) + 1, z: Math.max(...values.map((c) => c.z)) + 1 };
  const outside = new Set<string>([columnKey(low)]);
  const walk: Column[] = [low];
  for (let cell = walk.pop(); cell !== undefined; cell = walk.pop()) {
    for (const [dx, dz] of FOUR_STEPS) {
      const next = { x: cell.x + dx, z: cell.z + dz };
      const nextKey = columnKey(next);
      if (next.x < low.x || next.x > high.x || next.z < low.z || next.z > high.z) continue;
      if (land.has(nextKey) || outside.has(nextKey)) continue;
      outside.add(nextKey);
      walk.push(next);
    }
  }
  return outside;
}

/** The keys of the interior part that holds `start`: the columns reached from it by 4 steps over interior columns. */
function partOf(start: Column, interior: ReadonlySet<string>): Set<string> {
  const part = new Set<string>([columnKey(start)]);
  const stack: Column[] = [start];
  for (let cell = stack.pop(); cell !== undefined; cell = stack.pop()) {
    for (const [dx, dz] of FOUR_STEPS) {
      const next = { x: cell.x + dx, z: cell.z + dz };
      const nextKey = columnKey(next);
      if (!interior.has(nextKey) || part.has(nextKey)) continue;
      part.add(nextKey);
      stack.push(next);
    }
  }
  return part;
}

/** What already stands on a village: its fence gates and the columns of its old walls. */
type Laid = { standing: readonly Column[]; barriers: ReadonlySet<string> };
const NOTHING_LAID: Laid = { standing: [], barriers: new Set() };

/** The keys of the columns 4 steps from a column. */
function besideKeys(c: Column): string[] {
  return FOUR_STEPS.map(([dx, dz]) => columnKey({ x: c.x + dx, z: c.z + dz }));
}

/** Every column of the boxes, by key. */
function landOf(boxes: readonly PlotBox[]): Map<string, Column> {
  const cells = new Map<string, Column>();
  for (const b of boxes) for (let x = b.min.x; x <= b.max.x; x++) for (let z = b.min.z; z <= b.max.z; z++) cells.set(columnKey({ x, z }), { x, z });
  return cells;
}

/** No column off the line touches the outside: the line is closed. */
function assertLineClosed(label: string, cells: ReadonlyMap<string, Column>, line: ReadonlySet<string>, outside: ReadonlySet<string>): void {
  for (const [key, c] of cells) {
    const open = !line.has(key) && EIGHT_STEPS.some(([dx, dz]) => outside.has(columnKey({ x: c.x + dx, z: c.z + dz })));
    assert.ok(!open, `${label}: the interior column ${key} touches the outside`);
  }
}

/** (a) Each new gate is on the line, with an inward cell that is no old wall and an outside cell beside it (no wall column, in no plot). */
function assertGatesOpen(label: string, gates: readonly Column[], line: ReadonlySet<string>, inward: ReadonlySet<string>, outside: ReadonlySet<string>): void {
  for (const gate of gates) {
    const key = columnKey(gate);
    assert.ok(line.has(key), `${label}: the gate ${key} is not on the line`);
    assert.ok(besideKeys(gate).some((n) => inward.has(n)), `${label}: the gate ${key} has no inward cell in the land`);
    assert.ok(besideKeys(gate).some((n) => outside.has(n)), `${label}: the gate ${key} has no outside cell beside it`);
  }
}

/** Each part of the land off the line has a gate beside it (for a village with nothing laid). */
function assertPartsReached(label: string, cells: ReadonlyMap<string, Column>, interior: ReadonlySet<string>, gates: readonly Column[]): void {
  const seen = new Set<string>();
  for (const key of interior) {
    const start = cells.get(key);
    if (start === undefined || seen.has(key)) continue;
    const part = partOf(start, interior);
    for (const member of part) seen.add(member);
    assert.ok(gates.some((gate) => besideKeys(gate).some((n) => part.has(n))), `${label}: the part from ${key} reaches no gate`);
  }
}

/** (b) From every door a walk of 4 steps leaves the village: wall columns and old walls are closed, a fence gate is open. */
function assertDoorsOut(label: string, doors: readonly Column[], cells: ReadonlyMap<string, Column>, outside: ReadonlySet<string>, walls: ReadonlySet<string>): void {
  const open = new Set([...cells.keys(), ...outside].filter((key) => !walls.has(key)));
  for (const door of doors) {
    const out = [...partOf(door, open)].some((key) => outside.has(key));
    assert.ok(out, `${label}: the door ${columnKey(door)} has no way out`);
  }
}

/** (c) The stretches and the gates on the line cover the line, no column twice. */
function assertLineCovered(label: string, boxes: readonly PlotBox[], gates: readonly Column[]): void {
  const line = wallLine(boxes);
  const onLine = new Set(line.map(columnKey));
  const stretched = stretches(boxes, line, gates).flatMap((stretch) => stretch.columns);
  const covered = [...stretched, ...gates.filter((gate) => onLine.has(columnKey(gate)))];
  assert.deepEqual(keys(covered), keys(line), `${label}: the stretches and gates do not cover the line once each`);
}

/**
 * Asserts a village's wall is sound with the gates gateColumns gives for these doors over what is laid: its line is
 * closed, each new gate opens outward, each plot's centre has a way out, the stretches and gates make up the line.
 */
function assertSound(label: string, boxes: readonly PlotBox[], doors: readonly Column[], laid: Laid = NOTHING_LAID): void {
  const cells = landOf(boxes);
  const line = new Set(wallLine(boxes).map(columnKey));
  const outside = outsideOf(cells);
  const gates = gateCells(gateInput(boxes, { doors, standing: laid.standing, barriers: laid.barriers }));
  const openings = [...laid.standing, ...gates];
  // What a walker cannot cross: the wall line and the old walls, but for the fence gates in them.
  const walls = new Set([...line, ...laid.barriers]);
  for (const gate of openings) walls.delete(columnKey(gate));
  const inward = new Set([...cells.keys()].filter((key) => !line.has(key) && !walls.has(key)));
  assertLineClosed(label, cells, line, outside);
  assertGatesOpen(label, gates, line, inward, outside);
  if (laid.standing.length === 0 && laid.barriers.size === 0) assertPartsReached(label, cells, inward, gates);
  assertDoorsOut(label, boxes.map(centreOf), cells, outside, walls);
  assertLineCovered(label, boxes, openings);
}

/** Checks a village over what is laid, both with no doors and with the plot-centre doors; returns the number of checks. */
function checkBothDoorSets(label: string, boxes: readonly PlotBox[], laid: Laid = NOTHING_LAID): number {
  const doorSets: Column[][] = [[], boxes.map(centreOf)];
  for (const doors of doorSets) assertSound(`${label}, ${doors.length} doors`, boxes, doors, laid);
  return doorSets.length;
}

function villageLabel(boxes: readonly PlotBox[]): string {
  return `village ${boxes.map((b) => `${b.min.x},${b.min.z}`).join(" ")}`;
}

/** Checks every village of the grid with nothing laid; returns the counts. */
function checkGrid(origins: readonly Column[], touch: Touch): { villages: number; checked: number } {
  const villages = villagesOnGrid(origins, touch);
  let checked = 0;
  for (const boxes of villages) checked += checkBothDoorSets(villageLabel(boxes), boxes);
  assert.ok(villages.length > 0, "the grid yields at least one village");
  return { villages: villages.length, checked };
}

/**
 * Two 7 x 7 plots touching on 4 columns, the second north, south, west or east: the two-home shape whose old gate has no
 * outside cell beside it. The first pair alone fails on each planted fault (the old standing-gate rule, an exit with no
 * outside cell, stretches that keep the gate columns); full sides of contact are among the grid villages.
 */
function touchingPairs(): PlotBox[][] {
  return ([[-3, -7], [-3, 7], [-7, -3], [7, -3]] as const).map(([x, z]) => [box(0, 0, 6, 6), box(x, z, x + 6, z + 6)]);
}

/** The columns of the wall line and those 4 steps beside it: the places a standing fence gate is tried at. */
function onAndBesideLine(boxes: readonly PlotBox[]): Column[] {
  const near = new Map<string, Column>();
  for (const c of wallLine(boxes)) {
    for (const [dx, dz] of [[0, 0] as const, ...FOUR_STEPS]) near.set(columnKey({ x: c.x + dx, z: c.z + dz }), { x: c.x + dx, z: c.z + dz });
  }
  return [...near.values()];
}

/**
 * Checks a two-plot village with a standing gate at one column, the first plot's old wall gone or standing. Every line
 * column is level here, an old wall's too: a part whose only way out is through standing wall is not covered.
 */
function checkStandingGate(boxes: readonly PlotBox[], gate: Column): number {
  const oldWall = new Set(wallLine(boxes.slice(0, 1)).map(columnKey));
  const label = `${villageLabel(boxes)}, standing ${columnKey(gate)}`;
  return checkBothDoorSets(label, boxes, { standing: [gate], barriers: new Set() })
    + checkBothDoorSets(`${label}, old wall`, boxes, { standing: [gate], barriers: oldWall });
}

test("village shapes: every village of 1 to 4 linked plots on a 3 x 3 grid, plots 4 apart (overlapping), with no barriers, is sound (closed line, gates inward, every part reached)", () => {
  const { villages, checked } = checkGrid(gridOrigins(4), OVERLAP);
  console.log(`property shapes (4 apart): ${villages} villages, ${checked} wall checks`);
});

test("village shapes: every village of 1 to 4 linked plots on a 3 x 3 grid, plots side by side (5 apart), with no barriers, is sound", () => {
  const { villages, checked } = checkGrid(gridOrigins(5), SIDE_BY_SIDE);
  console.log(`property shapes (side by side, 5 apart): ${villages} villages, ${checked} wall checks`);
});

test("village shapes: two touching plots with a standing gate on or beside the line, with and without the first plot's old wall, are sound", () => {
  const pairs = touchingPairs();
  let checked = 0;
  for (const boxes of pairs) for (const gate of onAndBesideLine(boxes)) checked += checkStandingGate(boxes, gate);
  // The review's village: two homes touching on 4 columns, the first home's old north gate at 7,-10.
  checked += checkStandingGate([home(HOST), home({ x: 17, y: 64, z: -21 })], { x: 7, z: -10 });
  console.log(`property shapes (standing gates): ${pairs.length + 1} villages, ${checked} wall checks`);
});

test("village shapes: every grid village whose last plot joined a walled one, the old gates standing or gone, is sound", () => {
  const all = [...villagesOnGrid(gridOrigins(4), OVERLAP), ...villagesOnGrid(gridOrigins(5), SIDE_BY_SIDE)];
  const grown = all.filter((boxes) => boxes.length > 1);
  let checked = 0;
  for (const boxes of grown) {
    const old = boxes.slice(0, -1);
    const barriers = new Set(wallLine(old).map(columnKey));
    const oldGates = gateCells(gateInput(old, { doors: old.map(centreOf) }));
    for (const standing of [oldGates, []]) checked += checkBothDoorSets(`${villageLabel(boxes)}, old wall, ${standing.length} old gates`, boxes, { standing, barriers });
  }
  console.log(`property shapes (a plot added to a walled village): ${grown.length} villages, ${checked} wall checks`);
});
