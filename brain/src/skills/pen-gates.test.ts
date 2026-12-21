// Tests of `shutGates`, the gates of a pen shut from outside it: what a failed walk out leaves the answer to say (plan 2026-12-21-level6-c-review-fixes Task 3, s6 S1).
import assert from "node:assert/strict";
import test from "node:test";
import { PenReadRuntime } from "../agent/pen-census-fixtures.test.ts";
import { planPen } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import { areaKey, type Position } from "../runtime-client.ts";
import { shutGates } from "./pen-gates.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const GATE: Position = { x: 0, y: 64, z: -1 };
const PAIR = planPen(GATE, "north", 5, 2);
const PEN: KnownPen = { state: "ready", box: PAIR.box, gate: GATE, gates: 2, facing: "north", size: 5, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: { x: 0, y: 64, z: 0 }, regionId: 1 };
/** Inside the pen's box (x and z within it, on the pen's level). */
const INSIDE: Position = { x: 0.5, y: 64, z: -3.5 };
/** Outside the box, on the cell behind the first gate. */
const OUTSIDE: Position = { x: 0.5, y: 64, z: 0.5 };
const WALK_ERROR = "[NAVIGATION_STOPPED] An entity occupies the doorway";

const keyOf = ({ x, y, z }: Position): string => `${x},${y},${z}`;

/** A runtime standing at `position`, with each gate's `open` read as given (`undefined`: not read). */
function rig(position: Position, gates: readonly (boolean | undefined)[]): PenReadRuntime {
  const runtime = new PenReadRuntime();
  runtime.snapshot = { ...runtime.snapshot, position };
  PAIR.gates.forEach((gate, index) => {
    const open = gates[index];
    if (open !== undefined) runtime.openCells.set(areaKey(gate.x, gate.y, gate.z), open);
  });
  return runtime;
}

test("a failed walk out from inside a pen whose gates both read shut says shut, and that the bot is still inside, with the walk's error", async () => {
  const runtime = rig(INSIDE, [false, false]);
  runtime.failNext.navigate = { error: WALK_ERROR };
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "shut", stillInside: WALK_ERROR });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate"], "no use_gate follows a walk that failed");
});

test("a failed walk out from outside, the gates reading shut on the second read, says shut with no stillInside: a bot outside is not told it is inside", async () => {
  const runtime = rig(OUTSIDE, [true, false]);
  runtime.failNext.navigate = {
    error: "no route to the cell behind the gate",
    effect: () => runtime.openCells.set(keyOf(PAIR.gates[0]!), false),
  };
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "shut" });
});

test("a failed walk out whose gate still reads open after it is failed with the walk's error (a guard: this is the answer before the change too)", async () => {
  const runtime = rig(INSIDE, [true, false]);
  runtime.failNext.navigate = { error: WALK_ERROR };
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "failed", text: WALK_ERROR });
});

test("a failed walk out where the second read leaves one gate unread is failed with the walk's error, never shut (a guard)", async () => {
  const runtime = rig(OUTSIDE, [true, undefined]);
  runtime.failNext.navigate = {
    error: "no route to the cell behind the gate",
    effect: () => runtime.openCells.set(keyOf(PAIR.gates[0]!), false),
  };
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "failed", text: "no route to the cell behind the gate" });
});

test("a stop during a failed walk out is stopped, and no gate is read as shut after it (a guard)", async () => {
  const runtime = rig(INSIDE, [false, false]);
  const controller = new AbortController();
  runtime.failNext.navigate = { error: "cancelled by caller", effect: () => controller.abort() };
  assert.deepEqual(await shutGates(contextFor(runtime, { signal: controller.signal }), PEN), { kind: "stopped" });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate"]);
});

test("a stop during the read of the gates after a refused walk out is stopped, not shut with the walk's error (plan 2026-12-21-level6-c-review-fixes Task 3, T13)", async () => {
  const runtime = rig(INSIDE, [false, false]);
  const controller = new AbortController();
  const read = runtime.cellsAt.bind(runtime);
  let reads = 0;
  runtime.cellsAt = async (cells) => {
    const answer = await read(cells);
    if (++reads === 2) controller.abort();
    return answer;
  };
  runtime.failNext.navigate = { error: WALK_ERROR };
  assert.deepEqual(await shutGates(contextFor(runtime, { signal: controller.signal }), PEN), { kind: "stopped" });
});
