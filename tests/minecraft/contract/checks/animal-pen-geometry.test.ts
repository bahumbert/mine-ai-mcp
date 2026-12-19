import assert from "node:assert/strict";
import test from "node:test";
import { PEN_CENTRE, PEN_GATE, PEN_RING, gatePlaneCrossing, insidePen, insidePenCentreLine, penRing, throughPenGate } from "./animal-pen-geometry.ts";

const centre = { x: 1024, y: -60, z: 1536 };
const at = (x: number, z: number, y = -60) => ({ x: centre.x + x, y, z: centre.z + z });
const gate = { x: centre.x + PEN_GATE[0], y: PEN_GATE[1], z: centre.z + PEN_GATE[2] };

test("the ring is the 16 cells at two from the centre and the gate is one of them", () => {
  assert.equal(PEN_RING.length, 16);
  assert.ok(PEN_RING.some(([x, z]) => x === PEN_GATE[0] && z === PEN_GATE[2]));
  assert.deepEqual(PEN_CENTRE, [0, -60, 0]);
});

test("inside is the fence's centre line in a lane at any offset, a position on the line counts as inside", () => {
  assert.equal(insidePenCentreLine(centre, at(0.5, 0.5)), true);
  for (const [x, z] of [[-1.5, 0.5], [2.5, 0.5], [0.5, -1.5], [0.5, 2.5], [-1.5, -1.5], [2.5, 2.5]] as const) {
    assert.equal(insidePenCentreLine(centre, at(x, z)), true, `on the line ${x},${z}`);
  }
});

test("a step past the centre line on each of the four sides is outside, whatever cell it is in", () => {
  for (const [x, z] of [[-1.5001, 0.5], [2.5001, 0.5], [0.5, -1.5001], [0.5, 2.5001]] as const) {
    assert.equal(insidePenCentreLine(centre, at(x, z)), false, `${x},${z}`);
  }
  // -1.4 is inside the fence cell -2..-1 (a cell test of the 3x3 inside would say outside) and within the line
  assert.equal(insidePenCentreLine(centre, at(-1.4, 0.5)), true);
  // -1.6 is in the cell -2 too, but past the line
  assert.equal(insidePenCentreLine(centre, at(-1.6, 0.5)), false);
});

test("a step through the doorway crosses the gate plane in the aperture, in and out", () => {
  assert.equal(gatePlaneCrossing(gate, at(0.5, -2.5), at(0.5, -0.5)), "in");
  assert.equal(gatePlaneCrossing(gate, at(0.5, -0.5), at(0.5, -2.5)), "out");
  assert.equal(throughPenGate(gate, at(0.5, -2.5), at(0.5, -0.5)), true);
});

test("a step beside the aperture, above it, short of the plane or along it is no passage", () => {
  assert.equal(gatePlaneCrossing(gate, at(-0.01, -2.5), at(-0.01, -0.5)), null, "west of the gate cell");
  assert.equal(gatePlaneCrossing(gate, at(1.01, -2.5), at(1.01, -0.5)), null, "east of the gate cell");
  assert.equal(gatePlaneCrossing(gate, at(0.5, -2.5, -58), at(0.5, -0.5, -58)), null, "above the doorway");
  assert.equal(gatePlaneCrossing(gate, at(0.5, -3.5), at(0.5, -2.5)), null, "stops short of the plane");
  assert.equal(gatePlaneCrossing(gate, at(0.5, -1.5), at(0.5, -1.5)), null, "no movement");
  assert.equal(gatePlaneCrossing(gate, at(0.2, -1.2), at(0.8, -1.2)), null, "walks along the plane");
});

test("a 5x5 ring with two gates has 24 cells, two of them gates, in the gate cell's frame", () => {
  const ring = penRing(2, 2);
  assert.equal(ring.length, 24);
  assert.deepEqual(ring.filter(({ gate }) => gate).map(({ x, z }) => [x, z]), [[0, 0], [1, 0]]);
  assert.equal(penRing(2, 1).filter(({ gate }) => gate).length, 1, "one gate: the other doorway cell is a wall");
  assert.equal(penRing(2, 1).find(({ x, z }) => x === 1 && z === 0)?.gate, false);
});

test("penRing(1, 1) shifted by z -2 equals PEN_RING, cell for cell", () => {
  assert.deepEqual(penRing(1, 1).map(({ x, z }) => [x, z - 2]), PEN_RING);
});

test("insidePen at half 2 counts the far row and not the ring, the centre line at each side", () => {
  assert.equal(insidePen(2, { x: 0.5, y: -60, z: 5.5 }), true, "the far inside row");
  assert.equal(insidePen(2, { x: 0.5, y: -60, z: 0.4 }), false, "north of the centre line, in the north wall");
  assert.equal(insidePen(2, { x: -2.5, y: -60, z: 3.5 }), true, "on the west centre line");
  assert.equal(insidePen(2, { x: -2.6, y: -60, z: 3.5 }), false, "past the west centre line");
  assert.equal(insidePen(2, { x: 3.5, y: -60, z: 3.5 }), true, "on the east centre line");
  assert.equal(insidePen(2, { x: 3.6, y: -60, z: 3.5 }), false, "past the east centre line");
  assert.equal(insidePen(2, { x: 0.5, y: -60, z: 6.5 }), true, "on the south centre line");
  assert.equal(insidePen(2, { x: 0.5, y: -60, z: 6.6 }), false, "past the south centre line");
});
