import assert from "node:assert/strict";
import test from "node:test";
import type { BlockKind } from "../runtime-blocks.ts";
import { areaKey, type BlockArea } from "../runtime-client.ts";
import type { Facing, Position } from "./blueprint.ts";
import { penState, planPen, type PenPlan } from "./pen.ts";

const GATE: Position = { x: 0, y: 64, z: 0 };
const FAR_GATE: Position = { x: 10, y: 70, z: -5 };

function ringKeys(plan: PenPlan): Set<string> {
  return new Set(plan.ring.map((cell) => `${cell.x},${cell.z}`));
}

test("size 3 facing south: the inside, the ring, the fences and the box", () => {
  const plan = planPen(GATE, "south", 3);
  assert.deepEqual(plan.inside, { min: { x: -1, y: 64, z: 1 }, max: { x: 1, y: 64, z: 3 } });
  assert.equal(plan.ring.length, 16);
  assert.equal(plan.fences, 15);
  assert.deepEqual(plan.box, { min: { x: -2, y: 63, z: 0 }, max: { x: 2, y: 65, z: 4 } });
  assert.deepEqual(plan.gate, GATE);
  assert.equal(plan.facing, "south");
});

test("size 9 has 40 ring cells and 39 fences", () => {
  const plan = planPen(GATE, "north", 9);
  assert.equal(plan.ring.length, 40);
  assert.equal(plan.fences, 39);
});

test("each facing puts the inside beyond the gate, and the ordered ring and box round it at the gate's height", () => {
  const cases: [Facing, PenPlan["inside"]][] = [
    ["north", { min: { x: 9, y: 70, z: -8 }, max: { x: 11, y: 70, z: -6 } }],
    ["south", { min: { x: 9, y: 70, z: -4 }, max: { x: 11, y: 70, z: -2 } }],
    ["east", { min: { x: 11, y: 70, z: -6 }, max: { x: 13, y: 70, z: -4 } }],
    ["west", { min: { x: 7, y: 70, z: -6 }, max: { x: 9, y: 70, z: -4 } }],
  ];
  for (const [facing, inside] of cases) {
    const plan = planPen(FAR_GATE, facing, 3);
    assert.deepEqual(plan.inside, inside, facing);
    const minX = inside.min.x - 1;
    const maxX = inside.max.x + 1;
    const minZ = inside.min.z - 1;
    const maxZ = inside.max.z + 1;
    const expected: Position[] = [];
    for (let x = minX; x <= maxX; x++) {
      for (let z = minZ; z <= maxZ; z++) {
        if (x === minX || x === maxX || z === minZ || z === maxZ) expected.push({ x, y: FAR_GATE.y, z });
      }
    }
    assert.deepEqual(plan.ring, expected, facing);
    assert.deepEqual(plan.box, { min: { x: minX, y: 69, z: minZ }, max: { x: maxX, y: 71, z: maxZ } }, facing);
  }
});

test("the ring closes: every ring cell has two ring neighbours in the four directions", () => {
  for (const size of [3, 9]) {
    const plan = planPen(GATE, "west", size);
    const keys = ringKeys(plan);
    assert.equal(keys.size, 4 * size + 4, `size ${size} ring has no repeated cell`);
    assert.equal(keys.size, plan.ring.length, `size ${size} ring has no repeated cell`);
    for (const cell of plan.ring) {
      const neighbours = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => keys.has(`${cell.x + dx!},${cell.z + dz!}`));
      assert.equal(neighbours.length, 2, `size ${size} cell ${cell.x},${cell.z}`);
    }
  }
});

test("a size outside 3 to 9, or not a whole number, throws PEN_SIZE", () => {
  for (const size of [2, 10, 3.5, Number.NaN]) assert.throws(() => planPen(GATE, "north", size), /\[PEN_SIZE\]/, `size ${size}`);
});

// `penState` reads a box as `blocksIn` gives it: a name per cell, a kind per name (tags from the game; `known` false for an unloaded cell).
const KIND = (tags: string[], known?: boolean): BlockKind => ({ tool: null, solid: tags.length > 0, harvest: null, tags, ...(known !== undefined && { known }) });
const KINDS: Record<string, BlockKind> = {
  oak_fence: KIND(["fences"]),
  oak_fence_gate: KIND(["fence_gates"]),
  air: KIND([]),
  stone: KIND(["stone"]),
  unloaded: KIND([], false),
};

/** A box read with every ring cell named `oak_fence` (the gate's `oak_fence_gate`), then `changes` (by `areaKey`) overriding some; `undefined` leaves a cell out of the read. */
function ringArea(plan: PenPlan, changes: Record<string, string | undefined> = {}): BlockArea {
  const blocks = new Map<string, string>();
  for (const cell of plan.ring) {
    const key = areaKey(cell.x, cell.y, cell.z);
    const name = key === areaKey(plan.gate.x, plan.gate.y, plan.gate.z) ? "oak_fence_gate" : "oak_fence";
    if (key in changes) {
      const changed = changes[key];
      if (changed !== undefined) blocks.set(key, changed);
    } else blocks.set(key, name);
  }
  return { blocks, kinds: KINDS };
}
const keyAt = (cell: Position): string => areaKey(cell.x, cell.y, cell.z);
const PLAN = planPen(GATE, "north", 3);

test("penState whole: no cell gone, the gate in place, its open state passed through (false, true, or null: never open by a guess)", () => {
  for (const gateOpen of [false, true, null]) {
    assert.deepEqual(penState(ringArea(PLAN), PLAN, gateOpen), { gone: [], gateMissing: false, gateOpen, unread: [] }, `gateOpen ${gateOpen}`);
  }
});

test("penState two gone: the two fence cells named, the gate still in place", () => {
  const [a, b] = [PLAN.ring[1]!, PLAN.ring[5]!];
  const state = penState(ringArea(PLAN, { [keyAt(a)]: "air", [keyAt(b)]: "air" }), PLAN, null);
  assert.deepEqual(state.gone, [a, b]);
  assert.equal(state.gateMissing, false);
});

test("penState missing gate: the gate cell air is gateMissing, not a gone fence", () => {
  const state = penState(ringArea(PLAN, { [keyAt(PLAN.gate)]: "air" }), PLAN, null);
  assert.equal(state.gateMissing, true);
  assert.deepEqual(state.gone, []);
});

test("penState stone reported: a ring cell holding stone is gone (the skill reports it, never digs it)", () => {
  const stone = PLAN.ring[3]!;
  const state = penState(ringArea(PLAN, { [keyAt(stone)]: "stone" }), PLAN, null);
  assert.deepEqual(state.gone, [stone]);
});

test("penState unloaded ring read: a cell not in the box, or read unknown, is unread and never gone", () => {
  const absent = PLAN.ring[2]!;
  const unknown = PLAN.ring[7]!;
  const state = penState(ringArea(PLAN, { [keyAt(absent)]: undefined, [keyAt(unknown)]: "unloaded" }), PLAN, null);
  assert.deepEqual(state.unread, [absent, unknown]);
  assert.deepEqual(state.gone, []);
});

