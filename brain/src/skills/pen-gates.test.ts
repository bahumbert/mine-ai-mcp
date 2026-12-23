// Tests of `shutGates`, the gates of a pen shut from outside it: what a failed walk out leaves the answer to say (plan 2026-12-21-level6-c-review-fixes Task 3, s6 S1).
import assert from "node:assert/strict";
import test from "node:test";
import { useGateOutcomes } from "#src/actions/use-gate/contract.ts";
import { PenReadRuntime } from "../agent/pen-census-fixtures.test.ts";
import { FACING_VECTOR } from "../building/blueprint.ts";
import { planPen } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import { areaKey, type ForegroundState, type ForegroundTool, type Position } from "../runtime-client.ts";
import { navigateInput } from "./positions.ts";
import { shutGates } from "./pen-gates.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const GATE: Position = { x: 0, y: 64, z: -1 };
const PAIR = planPen(GATE, "north", 5, 2);
const PEN: KnownPen = { state: "ready", box: PAIR.box, gate: GATE, gates: 2, facing: "north", size: 5, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: { x: 0, y: 64, z: 0 }, regionId: 1 };
/** Inside the pen's box (x and z within it, on the pen's level). */
const INSIDE: Position = { x: 0.5, y: 64, z: -3.5 };
/** Outside the box, on the cell behind the first gate. */
const OUTSIDE: Position = { x: 0.5, y: 64, z: 0.5 };
/** In the gate cell itself, its middle (z -0.5): the body fills the cell, so a use is refused for the bot's own body. Outside the box for `standsInside`. */
const IN_CELL: Position = { x: 0.5, y: 64, z: -0.5 };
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
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "failed", text: WALK_ERROR, refused: [gate0], retry: [] });
});

test("a failed walk out where the second read leaves one gate unread is failed with the walk's error, never shut (a guard)", async () => {
  const runtime = rig(OUTSIDE, [true, undefined]);
  runtime.failNext.navigate = {
    error: "no route to the cell behind the gate",
    effect: () => runtime.openCells.set(keyOf(PAIR.gates[0]!), false),
  };
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "failed", text: "no route to the cell behind the gate", refused: [], retry: [] });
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

const gate0 = PAIR.gates[0]!;
/** The cell behind the first gate along its facing (one out): where a step out of the gate cell goes, with no digging (`pen-gates.ts`). */
function stepOutCell(): Position {
  const [dx, dz] = FACING_VECTOR[PEN.facing];
  return { x: gate0.x - dx, y: gate0.y, z: gate0.z - dz };
}

test("a failed walk out, the bot outside and in reach and a gate reading open, goes on to shut the gate: a walk the server refused is not the end", async () => {
  const runtime = rig(OUTSIDE, [true, false]);
  runtime.failNext.navigate = { error: WALK_ERROR };
  runtime.succeedEffects.use_gate = () => runtime.openCells.set(keyOf(gate0), false);
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "shut" });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate", "use_gate"]);
  assert.deepEqual(runtime.submitted[1]!.input, { x: gate0.x, y: gate0.y, z: gate0.z, open: false });
});

test("a use refused for the bot's body steps one cell out along the facing with no digging, then uses the gate again", async () => {
  const runtime = rig(IN_CELL, [true, false]);
  runtime.failNext.use_gate = { error: useGateOutcomes.doorwayOccupied(gate0) };
  runtime.succeedEffects.use_gate = () => runtime.openCells.set(keyOf(gate0), false);
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "shut" });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate", "use_gate", "navigate", "use_gate"]);
  assert.deepEqual(runtime.submitted[2]!.input, { ...navigateInput(stepOutCell(), 0), dig: false, scaffold: false });
});

test("a use refused for the bot's body on every try fails with that text after one step out: never a third use (a bound)", async () => {
  const runtime = rig(IN_CELL, [true, false]);
  runtime.failures.use_gate = useGateOutcomes.doorwayOccupied(gate0);
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "failed", text: useGateOutcomes.doorwayOccupied(gate0), refused: [gate0], retry: [] });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate", "use_gate", "navigate", "use_gate"]);
});

test("a use refused out of reach fails at once with its text: no step out, no second round (a guard)", async () => {
  const runtime = rig(OUTSIDE, [true, false]);
  runtime.failNext.use_gate = { error: useGateOutcomes.outOfReach(gate0, 5) };
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "failed", text: useGateOutcomes.outOfReach(gate0, 5), refused: [gate0], retry: [] });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate", "use_gate"]);
});

/** A walk out that did not succeed where no use may follow: failed with the walk's words, and the gate not used (guards of `afterRefusedWalk`). */
const NO_USE_ROWS: readonly { readonly name: string; readonly position: Position; readonly walk: { readonly status?: "partial"; readonly error: string }; readonly refused: readonly Position[] }[] = [
  { name: "from 20 blocks away", position: { x: 0.5, y: 64, z: 19.5 }, walk: { error: WALK_ERROR }, refused: [gate0] },
  { name: "from the gate row's edge, inside the box (z -1, the box's last cell: a guard)", position: { x: 0.5, y: 64, z: -1 }, walk: { error: WALK_ERROR }, refused: [gate0] },
  { name: "settled partial (a reflex took the body, T13)", position: OUTSIDE, walk: { status: "partial", error: WALK_ERROR }, refused: [] },
];
for (const row of NO_USE_ROWS) {
  test(`a failed walk out ${row.name} is failed with the walk's words, and no gate is used`, async () => {
    const runtime = rig(row.position, [true, false]);
    runtime.failNext.navigate = row.walk;
    assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "failed", text: WALK_ERROR, refused: row.refused, retry: [] });
    assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate"]);
  });
}

/** The reach rule of a refused walk: the eye within `GATE_REACH` (4.5) of the gate cell's middle, the test `use_gate` makes itself. */
const REACH_ROWS: readonly { readonly name: string; readonly position: Position; readonly inReach: boolean }[] = [
  { name: "with the eye 4.44 from the gate's middle", position: { x: 0.5, y: 64, z: 3.8 }, inReach: true },
  { name: "with the eye 4.54 from the gate's middle", position: { x: 0.5, y: 64, z: 3.9 }, inReach: false },
  { name: "with the eye 4.6 above the gate's middle and the feet 2.98 (out with the eye height, in without it)", position: { x: 0.5, y: 67.48, z: 0.5 }, inReach: false },
];
for (const row of REACH_ROWS) {
  test(`a failed walk out with the bot ${row.name}: ${row.inReach ? "the gate is used" : "failed with the walk's words, no use"}`, async () => {
    const runtime = rig(row.position, [true, false]);
    runtime.failNext.navigate = { error: WALK_ERROR };
    runtime.succeedEffects.use_gate = () => runtime.openCells.set(keyOf(gate0), false);
    const result = await shutGates(contextFor(runtime), PEN);
    if (row.inReach) {
      assert.deepEqual(result, { kind: "shut" });
      assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate", "use_gate"]);
    } else {
      assert.deepEqual(result, { kind: "failed", text: WALK_ERROR, refused: [gate0], retry: [] });
      assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate"]);
    }
  });
}

test("next action from the step-out cell (a doorway refusal left the gate open): shutGates walks back to the cell behind the gate and shuts it", async () => {
  // The step-out cell's middle: x 0.5, z 0.5 (cell (0, 64, 0) for a north pen, the same as OUTSIDE); the gate still reads open.
  const runtime = rig(OUTSIDE, [true, false]);
  runtime.succeedEffects.use_gate = () => runtime.openCells.set(keyOf(gate0), false);
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "shut" });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate", "use_gate"]);
});

test("a stop during a use refused for the bot's body is stopped, with no step out after it (T13)", async () => {
  const runtime = rig(IN_CELL, [true, false]);
  const controller = new AbortController();
  runtime.failNext.use_gate = { error: useGateOutcomes.doorwayOccupied(gate0), effect: () => controller.abort() };
  assert.deepEqual(await shutGates(contextFor(runtime, { signal: controller.signal }), PEN), { kind: "stopped" });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate", "use_gate"]);
});

test("a stop during the step out is stopped, with no second use after it (T13)", async () => {
  const runtime = rig(IN_CELL, [true, false]);
  const controller = new AbortController();
  runtime.failNext.use_gate = {
    error: useGateOutcomes.doorwayOccupied(gate0),
    effect: () => {
      runtime.failNext.navigate = { error: "[NO_PATH] no path", effect: () => controller.abort() };
    },
  };
  assert.deepEqual(await shutGates(contextFor(runtime, { signal: controller.signal }), PEN), { kind: "stopped" });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate", "use_gate", "navigate"]);
});

test("a successful use whose effect stops the call is shut: a stop is read before an act, never after the last one (T13)", async () => {
  const runtime = rig(OUTSIDE, [true, false]);
  const controller = new AbortController();
  runtime.succeedEffects.use_gate = () => {
    runtime.openCells.set(keyOf(gate0), false);
    controller.abort();
  };
  assert.deepEqual(await shutGates(contextFor(runtime, { signal: controller.signal }), PEN), { kind: "shut" });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate", "use_gate"]);
});

test("a step out that fails is failed with the refusal's words, and no second use follows (T13)", async () => {
  const runtime = rig(IN_CELL, [true, false]);
  runtime.failNext.use_gate = {
    error: useGateOutcomes.doorwayOccupied(gate0),
    effect: () => {
      runtime.failNext.navigate = { error: "[NO_PATH] no route to the cell" };
    },
  };
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "failed", text: useGateOutcomes.doorwayOccupied(gate0), refused: [gate0], retry: [] });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate", "use_gate", "navigate"]);
});

test("a gate not read after a walk stays unread, never shut (a guard)", async () => {
  const runtime = rig(INSIDE, [undefined, undefined]);
  assert.deepEqual(await shutGates(contextFor(runtime), PEN), { kind: "unread" });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate"]);
});

/** A runtime whose `silent` call settles `cancelled` with no words (`ForegroundState.error` null). A stopgap: the type allows it, no real answer was measured. */
class SilentlyCancelled extends PenReadRuntime {
  constructor(private readonly silent: ForegroundTool) { super(); }

  override async submit(tool: ForegroundTool, input: Readonly<Record<string, unknown>>): Promise<ForegroundState> {
    const state = await super.submit(tool, input);
    return tool === this.silent && state.state === "settled" ? { state: "settled", actionId: state.actionId, status: "cancelled", error: null } : state;
  }
}

test("a use or a walk that settles with no words is told by its own pen", async () => {
  const use = new SilentlyCancelled("use_gate");
  use.snapshot = { ...use.snapshot, position: OUTSIDE };
  use.openCells.set(keyOf(PAIR.gates[0]!), true);
  use.openCells.set(keyOf(PAIR.gates[1]!), false);
  assert.deepEqual(await shutGates(contextFor(use), { ...PEN, animal: "cow" }), { kind: "failed", text: "shutting the gate of your cow pen cancelled", refused: [], retry: [gate0] });
  const walk = new SilentlyCancelled("navigate");
  walk.snapshot = { ...walk.snapshot, position: INSIDE };
  PAIR.gates.forEach((gate) => walk.openCells.set(keyOf(gate), false));
  assert.deepEqual(await shutGates(contextFor(walk), { ...PEN, animal: "cow" }), { kind: "shut", stillInside: "walking out of your cow pen cancelled" });
});
