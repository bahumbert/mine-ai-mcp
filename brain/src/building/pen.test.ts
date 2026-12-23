import assert from "node:assert/strict";
import test from "node:test";
import { PEN_MIN_INSIDE, leadAnimalsOutcomes, penAdmission } from "#src/actions/lead-animals/contract.js";
import { LEAD_PEN_MAX_INSIDE } from "#src/actions/lead-animals/lead-constants.js";
import type { BlockKind } from "../runtime-blocks.ts";
import { areaKey, type BlockArea } from "../runtime-client.ts";
import type { Facing, Position } from "./blueprint.ts";
import { PEN_SIZES, penState, planPen, planPenAround, type PenPlan } from "./pen.ts";

const GATE: Position = { x: 0, y: 64, z: 0 };
const FAR_GATE: Position = { x: 10, y: 70, z: -5 };
const FACINGS: readonly Facing[] = ["north", "south", "east", "west"];

function ringKeys(plan: PenPlan): Set<string> {
  return new Set(plan.ring.map((cell) => `${cell.x},${cell.z}`));
}

test("size 3 facing south with one gate by request: the inside, the ring, the fences and the box", () => {
  const plan = planPen(GATE, "south", 3, 1);
  assert.deepEqual(plan.inside, { min: { x: -1, y: 64, z: 1 }, max: { x: 1, y: 64, z: 3 } });
  assert.equal(plan.ring.length, 16);
  assert.equal(plan.fences, 15);
  assert.deepEqual(plan.box, { min: { x: -2, y: 63, z: 0 }, max: { x: 2, y: 65, z: 4 } });
  assert.deepEqual(plan.gate, GATE);
  assert.deepEqual(plan.gates, [GATE]);
  assert.equal(plan.facing, "south");
});

test("size 9 with one gate by request has 40 ring cells and 39 fences", () => {
  const plan = planPen(GATE, "north", 9, 1);
  assert.equal(plan.ring.length, 40);
  assert.equal(plan.fences, 39);
});

test("size 3 facing south with two gates by default: the gate and the ring cell beside it, 14 fences", () => {
  const plan = planPen(GATE, "south", 3);
  assert.deepEqual(plan.gates, [GATE, { x: 1, y: 64, z: 0 }]);
  assert.equal(plan.ring.length, 16);
  assert.equal(plan.fences, 14);
  assert.deepEqual(plan.gate, GATE);
});

test("size 4's second gate is not a corner: the cell beside the gate, one step toward the high side", () => {
  const plan = planPen(GATE, "north", 4, 2);
  assert.deepEqual(plan.gates, [GATE, { x: 1, y: 64, z: 0 }]);
  const row = plan.ring.filter((cell) => cell.z === GATE.z).map((cell) => cell.x);
  assert.deepEqual([Math.min(...row), Math.max(...row)], [-3, 2], "the row's corners are at x -3 and 2");
  assert.ok(!plan.gates.some((gate) => gate.x === -3 || gate.x === 2), "neither gate is a corner");
});

test("size 9 with two gates: 40 ring cells and 38 fences", () => {
  const plan = planPen(GATE, "north", 9, 2);
  assert.equal(plan.ring.length, 40);
  assert.equal(plan.gates.length, 2);
  assert.equal(plan.fences, 38);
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

test("planPen still plans the sizes of the pens built before plan a6: 3 and 4 do not throw (guard: the offer starts at 5, the plan does not)", () => {
  for (const size of [3, 4]) assert.doesNotThrow(() => planPen(GATE, "north", size), `size ${size}`);
});

test("the offered sizes are the lead rule's pen: PEN_SIZES runs from PEN_MIN_INSIDE to LEAD_PEN_MAX_INSIDE, not from numbers written here", () => {
  assert.deepEqual(PEN_SIZES, { min: PEN_MIN_INSIDE, max: LEAD_PEN_MAX_INSIDE });
});

test("every offered size is a pen the lead rule admits in all four facings, and the size under the offer is refused by it", () => {
  for (let size = PEN_SIZES.min; size <= PEN_SIZES.max; size++) {
    for (const facing of FACINGS) {
      const plan = planPen(GATE, facing, size, 2);
      assert.ok("frame" in penAdmission(plan.inside, plan.gates), `size ${size} facing ${facing}`);
    }
  }
  const under = planPen(GATE, "north", PEN_MIN_INSIDE - 1, 2);
  assert.deepEqual(penAdmission(under.inside, under.gates), { error: leadAnimalsOutcomes.penTooSmall(PEN_MIN_INSIDE - 1, PEN_MIN_INSIDE - 1) });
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

const keyAt = (cell: Position): string => areaKey(cell.x, cell.y, cell.z);

/** A box read with every ring cell named `oak_fence` (each gate's cell `oak_fence_gate`), then `changes` (by `areaKey`) overriding some; `undefined` leaves a cell out of the read. */
function ringArea(plan: PenPlan, changes: Record<string, string | undefined> = {}): BlockArea {
  const blocks = new Map<string, string>();
  for (const cell of plan.ring) {
    const key = keyAt(cell);
    const name = plan.gates.some((gate) => keyAt(gate) === key) ? "oak_fence_gate" : "oak_fence";
    if (key in changes) {
      const changed = changes[key];
      if (changed !== undefined) blocks.set(key, changed);
    } else blocks.set(key, name);
  }
  return { blocks, kinds: KINDS };
}
const PLAN = planPen(GATE, "north", 3, 1);
const PAIR = planPen(GATE, "north", 3, 2);

test("penState whole: no cell gone, the gate in place, its open state passed through (false, true, or null: never open by a guess)", () => {
  for (const gateOpen of [false, true, null]) {
    assert.deepEqual(penState(ringArea(PLAN), PLAN, [gateOpen]), { gone: [], gatesMissing: [], gateOpen, unread: [] }, `gateOpen ${gateOpen}`);
  }
});

test("penState two gone: the two fence cells named, the gate still in place", () => {
  const [a, b] = [PLAN.ring[1]!, PLAN.ring[5]!];
  const state = penState(ringArea(PLAN, { [keyAt(a)]: "air", [keyAt(b)]: "air" }), PLAN, [null]);
  assert.deepEqual(state.gone, [a, b]);
  assert.deepEqual(state.gatesMissing, []);
});

test("penState missing gate: the gate cell air is in gatesMissing, not a gone fence", () => {
  const state = penState(ringArea(PLAN, { [keyAt(PLAN.gate)]: "air" }), PLAN, [null]);
  assert.deepEqual(state.gatesMissing, [PLAN.gate]);
  assert.deepEqual(state.gone, []);
});

test("penState stone reported: a ring cell holding stone is gone (the skill reports it, never digs it)", () => {
  const stone = PLAN.ring[3]!;
  const state = penState(ringArea(PLAN, { [keyAt(stone)]: "stone" }), PLAN, [null]);
  assert.deepEqual(state.gone, [stone]);
});

test("penState unloaded ring read: a cell not in the box, or read unknown, is unread and never gone", () => {
  const absent = PLAN.ring[2]!;
  const unknown = PLAN.ring[7]!;
  const state = penState(ringArea(PLAN, { [keyAt(absent)]: undefined, [keyAt(unknown)]: "unloaded" }), PLAN, [null]);
  assert.deepEqual(state.unread, [absent, unknown]);
  assert.deepEqual(state.gone, []);
});

test("penState one of two gates open -> gateOpen true", () => {
  const state = penState(ringArea(PAIR), PAIR, [true, false]);
  assert.equal(state.gateOpen, true);
  assert.deepEqual(state.gatesMissing, []);
});

test("penState both gates shut -> gateOpen false; one unknown beside a shut one -> null", () => {
  assert.equal(penState(ringArea(PAIR), PAIR, [false, false]).gateOpen, false);
  assert.equal(penState(ringArea(PAIR), PAIR, [null, false]).gateOpen, null);
});

test("penState second gate missing: gatesMissing holds it, the first gate stays in place", () => {
  const second = PAIR.gates[1]!;
  const state = penState(ringArea(PAIR, { [keyAt(second)]: "air" }), PAIR, [false, false]);
  assert.deepEqual(state.gatesMissing, [second]);
  assert.deepEqual(state.gone, []);
});

test("penState both gates missing: both cells in gatesMissing", () => {
  const state = penState(ringArea(PAIR, { [keyAt(PAIR.gates[0]!)]: "air", [keyAt(PAIR.gates[1]!)]: "air" }), PAIR, [null, null]);
  assert.deepEqual(state.gatesMissing, PAIR.gates);
  assert.equal(state.gateOpen, null);
});

test("planPenAround at size 9: the gate is 5 blocks back from the middle, and the middle is the centre of the inside", () => {
  const middle: Position = { x: 0, y: 65, z: 0 };
  // Facing south the gate is 5 blocks north of the middle: the inside runs z -4..4 from gate + 1 to gate + 9.
  const plan = planPenAround(middle, "south", 9);
  assert.deepEqual(plan.gate, { x: 0, y: 65, z: -5 });
  assert.deepEqual(plan.inside, { min: { x: -4, y: 65, z: -4 }, max: { x: 4, y: 65, z: 4 } });
  assert.deepEqual(plan, planPen({ x: 0, y: 65, z: -5 }, "south", 9));
  for (const facing of FACINGS) {
    const around = planPenAround(middle, facing, 9);
    const centre = { x: (around.inside.min.x + around.inside.max.x) / 2, z: (around.inside.min.z + around.inside.max.z) / 2 };
    assert.deepEqual(centre, { x: 0, z: 0 }, facing);
  }
});
