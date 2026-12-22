// The gate watch at a step's end: an open gate of a pen the bot stands next to is shut from outside, a shut that failed is not tried again (plan 2026-12-21-ranching-r3-fixes-a2 Task a2-2, D2); a bot inside its pen with no food in hand shuts an open gate from where it stands and walks out only for one out of reach (plan 2026-12-22-level6-d-fixes-brain Task B14).
import assert from "node:assert/strict";
import test from "node:test";
import { useGateOutcomes } from "#src/actions/use-gate/contract.ts";
import { planPen } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import { areaKey, type Position } from "../runtime-client.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { FENCED, PenReadRuntime, fencedRuntime } from "./pen-census-fixtures.test.ts";
import { PenGateWatch } from "./pen-gate-watch.ts";

/** The first gate of FENCED: (0, 64, -1), facing north. */
const GATE: Position = FENCED.gate;
const GATE_KEY = areaKey(GATE.x, GATE.y, GATE.z);
/** The cell behind FENCED's gate, outside its box: one block from the gate's middle, in use reach. */
const OUTSIDE: Position = { x: 0.5, y: 64, z: 0.5 };
/** Outside FENCED's box, 6 blocks from the gate's middle: the watch reads it (6.5 is its reach), the use's reach (4.5) does not. */
const REFUSED: Position = { x: 0.5, y: 64, z: 5.5 };
/** Inside FENCED's box (x -2 to 2, z -5 to -1). */
const INSIDE: Position = { x: 0.5, y: 64, z: -2.5 };
/** Far from every pen of these tests. */
const FAR_OUT: Position = { x: 30.5, y: 64, z: 0.5 };
const WALK_ERROR = "[NAVIGATION_STOPPED] An entity occupies the doorway";
const OVERWORLD = "minecraft:overworld";
const NETHER = "minecraft:the_nether";
/** A second gate of FENCED's pen when the pen has two gates: (1, 64, -1). */
const SECOND_GATE_CELL: Position = { x: 1, y: 64, z: -1 };
const TWO_GATES: KnownPen = { ...FENCED, gates: 2 };

/** A size-7 pen at FENCED's gate (box x -4 to 4, z -9 to -1): its far half is past the use's reach of the gate (the eye 4.5 from the gate's middle). */
const BIG_PEN: KnownPen = { ...FENCED, box: planPen(GATE, "north", 7, 1).box, size: 7 };
const BIG_TWO_GATES: KnownPen = { ...BIG_PEN, gates: 2 };
/** Inside BIG_PEN, 6.1 from its gate's middle with the eye: out of the use's reach. */
const FAR_IN: Position = { x: 0.5, y: 64, z: -6.5 };
/** Inside BIG_PEN: the eye 4.44 from the first gate's middle and 5.07 from the second's, so one is in reach and one not. */
const SIDE_IN: Position = { x: -2, y: 64, z: -4 };

/** A second ready pen, 5 blocks east of FENCED's gate, its gate in reach of `OUTSIDE` and outside `OUTSIDE`'s box. */
const NEAR_GATE: Position = { x: 5, y: 64, z: -1 };
const NEAR_PLAN = planPen(NEAR_GATE, "north", 3, 1);
const NEAR_PEN: KnownPen = { ...FENCED, box: NEAR_PLAN.box, gate: NEAR_GATE, regionId: 9, madeAt: "t2" };

/** Puts the near pen's ring and gate into the runtime's world, its gate read `open`. */
function withNearPen(runtime: PenReadRuntime, open: boolean): PenReadRuntime {
  for (const cell of NEAR_PLAN.ring) runtime.world.set(areaKey(cell.x, cell.y, cell.z), "oak_fence");
  for (const gate of NEAR_PLAN.gates) {
    runtime.world.set(areaKey(gate.x, gate.y, gate.z), "oak_fence_gate");
    runtime.openCells.set(areaKey(gate.x, gate.y, gate.z), open);
  }
  return runtime;
}

/** FENCED's second gate, read `open` (a pen of two gates). */
function withSecondGate(runtime: PenReadRuntime, open: boolean): PenReadRuntime {
  runtime.world.set(areaKey(SECOND_GATE_CELL.x, SECOND_GATE_CELL.y, SECOND_GATE_CELL.z), "oak_fence_gate");
  runtime.openCells.set(areaKey(SECOND_GATE_CELL.x, SECOND_GATE_CELL.y, SECOND_GATE_CELL.z), open);
  return runtime;
}

/** The use of `use_gate` shuts the cell it is sent to. */
function shutOnUse(runtime: PenReadRuntime): void {
  runtime.succeedEffects.use_gate = (input) => { runtime.openCells.set(areaKey(Number(input.x), Number(input.y), Number(input.z)), false); };
}

/** The watch at a step's end with the bot at `position`: its answer and the lines it logged. */
async function shutAt(runtime: PenReadRuntime, watch: PenGateWatch, pens: readonly KnownPen[], position: Position, options: { dimension?: string; signal?: AbortSignal } = {}) {
  runtime.snapshot = { ...runtime.snapshot, position, dimension: options.dimension ?? OVERWORLD };
  const after = await runtime.status();
  const lines: string[] = [];
  const context = contextFor(runtime, { signal: options.signal ?? new AbortController().signal });
  const result = await watch.shut(context, pens, after, (line) => { lines.push(line); });
  return { result, lines };
}

/** How many `cellsAt` reads named the cell. */
function readsOf(runtime: PenReadRuntime, cell: Position): number {
  return runtime.cellsRead.filter((cells) => cells.some((read) => read.x === cell.x && read.y === cell.y && read.z === cell.z)).length;
}

const tools = (runtime: PenReadRuntime): string[] => runtime.submitted.map((call) => call.tool);

test("an open gate with the bot outside and next to it is shut: one walk, then one use that shuts the gate", async () => {
  const runtime = fencedRuntime(true);
  shutOnUse(runtime);
  const { result, lines } = await shutAt(runtime, new PenGateWatch(), [FENCED], OUTSIDE);
  assert.equal(result, "walked");
  assert.deepEqual(tools(runtime), ["navigate", "use_gate"]);
  assert.deepEqual(lines, ["shut a gate of your pen at x=0 y=64 z=-1 after the step"]);
});

test("a pen whose gate reads shut costs one read and no call", async () => {
  const runtime = fencedRuntime(false);
  const { result, lines } = await shutAt(runtime, new PenGateWatch(), [FENCED], OUTSIDE);
  assert.deepEqual([result, runtime.submitted.length, readsOf(runtime, GATE), lines], ["done", 0, 1, []]);
});

test("a gate 6.5 blocks from the bot's place is read: the watch's reach", async () => {
  const runtime = fencedRuntime(false);
  await shutAt(runtime, new PenGateWatch(), [FENCED], { x: 7, y: 64, z: -0.5 });
  assert.equal(readsOf(runtime, GATE), 1);
});

const NOT_READ: ReadonlyArray<readonly [string, KnownPen[], Position, string | undefined]> = [
  ["a pen of another dimension", [FENCED], OUTSIDE, NETHER],
  ["a pen being built", [{ ...FENCED, state: "building" }], OUTSIDE, undefined],
];
for (const [name, pens, position, dimension] of NOT_READ) {
  test(`${name} is not read and nothing is called: its gate stays as it is`, async () => {
    const runtime = shutOnUseRuntime();
    const { result } = await shutAt(runtime, new PenGateWatch(), pens, position, dimension === undefined ? {} : { dimension });
    assert.equal(result, "done");
    assert.deepEqual([runtime.cellsRead.length, runtime.submitted.length], [0, 0]);
  });
}

function shutOnUseRuntime(): PenReadRuntime {
  const runtime = fencedRuntime(true);
  shutOnUse(runtime);
  return runtime;
}

/** The bot holds these items, and the game says a cow follows wheat (`view_block_drops` `tempts`, its food tag). */
function holding(runtime: PenReadRuntime, held: readonly string[], tempts: readonly string[] | null = ["wheat"]): PenReadRuntime {
  runtime.snapshot = { ...runtime.snapshot, held };
  runtime.whereabouts = { cow: { mob: "cow", hostile: false, tempts: tempts === null ? null : [...tempts] } };
  return runtime;
}
const COW_PEN: KnownPen = { ...FENCED, animal: "cow" };
const LEFT_HELD = "stayed in your pen at x=0 y=64 z=-1 with wheat in hand: its gates are left as they are";

// The box's edges count as inside, one step past each edge is outside: the watch's two sides of each bound (T10). With the
// kind's food in hand an inside bot reads nothing, so the gate reads tell the two sides apart.
const { min, max } = FENCED.box;
const EDGES: ReadonlyArray<readonly [string, Position, boolean]> = [
  ["on the east edge", { x: max.x, y: 64, z: -3 }, true],
  ["one step past the east edge", { x: max.x + 0.5, y: 64, z: -3 }, false],
  ["on the west edge", { x: min.x, y: 64, z: -3 }, true],
  ["one step past the west edge", { x: min.x - 0.5, y: 64, z: -3 }, false],
  ["on the north edge", { x: 0.5, y: 64, z: min.z }, true],
  ["one step past the north edge", { x: 0.5, y: 64, z: min.z - 0.5 }, false],
  ["on the south edge", { x: -1.5, y: 64, z: max.z }, true],
  ["one step past the south edge", { x: -1.5, y: 64, z: max.z + 0.5 }, false],
  ["in the gate cell", { x: 0.5, y: 64, z: -0.5 }, true],
  ["on the lowest level", { x: 0.5, y: min.y, z: -3 }, true],
  ["just under the lowest level", { x: 0.5, y: min.y - 0.1, z: -3 }, false],
  ["just under the top of the highest level", { x: 0.5, y: max.y + 0.9, z: -3 }, true],
  ["above the highest level", { x: 0.5, y: max.y + 1, z: -3 }, false],
];
for (const [name, at, inside] of EDGES) {
  test(`a bot ${name} of the pen's box ${inside ? "is inside: with the food in hand nothing is read" : "is outside: its gate is read once"}`, async () => {
    const runtime = holding(fencedRuntime(false), ["wheat"]);
    await shutAt(runtime, new PenGateWatch(), [COW_PEN], at);
    assert.equal(readsOf(runtime, GATE), inside ? 0 : 1);
  });
}

test("a bot inside its pen with the food of its animals in hand: nothing is read or called, one line says why, another pen's open gate included", async () => {
  const runtime = holding(withNearPen(fencedRuntime(true), true), ["wheat"]);
  const { result, lines } = await shutAt(runtime, new PenGateWatch(), [COW_PEN, NEAR_PEN], INSIDE);
  assert.equal(result, "done");
  assert.deepEqual([runtime.cellsRead.length, runtime.submitted.length, lines], [0, 0, [LEFT_HELD]]);
});

const HANDS_FREE: ReadonlyArray<readonly [string, readonly string[], readonly string[] | null]> = [
  ["nothing in hand", [], ["wheat"]],
  ["a sword in hand", ["stone_sword"], ["wheat"]],
  ["wheat in hand by a kind that follows no item", ["wheat"], null],
];
for (const [name, held, tempts] of HANDS_FREE) {
  test(`a step's end inside its pen with ${name}: the gate in reach is shut from where the bot stands, the other pen is left for the next end`, async () => {
    const runtime = holding(withNearPen(fencedRuntime(true), true), held, tempts);
    shutOnUse(runtime);
    runtime.walkOnNavigate = true;
    const { result, lines } = await shutAt(runtime, new PenGateWatch(), [COW_PEN, NEAR_PEN], INSIDE);
    assert.equal(result, "done", "no walk: the runner keeps its place read");
    assert.deepEqual(tools(runtime), ["use_gate"]);
    assert.deepEqual(runtime.submitted[0]?.input, { ...GATE, open: false });
    assert.equal(runtime.openCells.get(GATE_KEY), false);
    assert.deepEqual(lines, ["shut a gate of your pen at x=0 y=64 z=-1 after the step"]);
    assert.equal(readsOf(runtime, NEAR_GATE), 0);
  });
}

/** A gate that is not read is left as it is and not claimed shut: with nothing open nothing is called, as with every gate shut. */
const NOTHING_OPEN: ReadonlyArray<readonly [string, boolean]> = [["read shut", false], ["are not read", true]];
for (const [name, unread] of NOTHING_OPEN) {
  test(`a step's end inside its pen whose gates ${name} calls nothing: the bot stays`, async () => {
    const runtime = holding(fencedRuntime(false), []);
    if (unread) runtime.openCells.delete(GATE_KEY);
    const { result, lines } = await shutAt(runtime, new PenGateWatch(), [COW_PEN], INSIDE);
    assert.deepEqual([result, runtime.submitted, lines, readsOf(runtime, GATE)], ["done", [], [], 1]);
  });
}

test("an open gate out of reach of a bot inside: it walks out to the cell behind the gate and shuts it", async () => {
  const runtime = holding(fencedRuntime(true), []);
  shutOnUse(runtime);
  runtime.walkOnNavigate = true;
  const { result, lines } = await shutAt(runtime, new PenGateWatch(), [BIG_PEN], FAR_IN);
  assert.equal(result, "walked");
  assert.deepEqual(tools(runtime), ["navigate", "use_gate"]);
  assert.deepEqual(runtime.submitted[0]?.input, { x: 0, y: 64, z: 0, range: 0 });
  assert.equal(runtime.openCells.get(GATE_KEY), false);
  assert.deepEqual(lines, ["shut a gate of your pen at x=0 y=64 z=-1 after the step"]);
});

test("a walk out refused after the gate was shut meanwhile says the bot is still inside", async () => {
  const runtime = holding(fencedRuntime(true), []);
  runtime.failNext.navigate = { error: WALK_ERROR, effect: () => { runtime.openCells.set(GATE_KEY, false); } };
  const { lines } = await shutAt(runtime, new PenGateWatch(), [BIG_PEN], FAR_IN);
  assert.deepEqual(lines, [`could not walk out of your pen at x=0 y=64 z=-1 after the step: ${WALK_ERROR}`]);
});

/** Two gates from inside: which is open, where the bot stands, and the calls that follow. Each ends with both gates shut. */
const TWO_FROM_INSIDE: ReadonlyArray<readonly [string, Position, readonly [boolean, boolean], readonly string[]]> = [
  ["both open and in reach are each used from there", INSIDE, [true, true], ["use_gate", "use_gate"]],
  ["both open, the second out of reach: the bot walks out and shuts both", SIDE_IN, [true, true], ["navigate", "use_gate", "use_gate"]],
  ["the one in reach open, the other shut and out of reach: used from there", SIDE_IN, [true, false], ["use_gate"]],
];
for (const [name, at, [first, second], calls] of TWO_FROM_INSIDE) {
  test(`two gates from inside, ${name}`, async () => {
    const runtime = holding(withSecondGate(fencedRuntime(first), second), []);
    shutOnUse(runtime);
    runtime.walkOnNavigate = true;
    await shutAt(runtime, new PenGateWatch(), [at === INSIDE ? TWO_GATES : BIG_TWO_GATES], at);
    assert.deepEqual(tools(runtime), calls);
    assert.deepEqual([GATE, SECOND_GATE_CELL].map((gate) => runtime.openCells.get(areaKey(gate.x, gate.y, gate.z))), [false, false]);
  });
}

test("a use from inside refused for the bot's body in the doorway: the bot walks out and shuts the gate from behind it", async () => {
  const runtime = holding(fencedRuntime(true), []);
  shutOnUse(runtime);
  runtime.walkOnNavigate = true;
  runtime.failNext.use_gate = { error: useGateOutcomes.doorwayOccupied(GATE) };
  const { result, lines } = await shutAt(runtime, new PenGateWatch(), [COW_PEN], { x: 0.5, y: 64, z: -0.5 });
  assert.equal(result, "walked");
  assert.deepEqual(tools(runtime), ["use_gate", "navigate", "use_gate"]);
  assert.equal(runtime.openCells.get(GATE_KEY), false);
  assert.deepEqual(lines, ["shut a gate of your pen at x=0 y=64 z=-1 after the step"]);
});

/** A use from inside cut short: what the watch answers and logs, and no walk follows it. The next step's end shuts the gate. */
const CUT_USES: ReadonlyArray<readonly [string, (runtime: PenReadRuntime, controller: AbortController) => void, string, readonly string[], readonly string[]]> = [
  ["a cancel that lands during it", (runtime, controller) => { runtime.failNext.use_gate = { error: "cancelled by caller", effect: () => controller.abort() }; }, "stopped", [], ["use_gate"]],
  ["a reflex that takes the body", (runtime) => { runtime.failNext.use_gate = { error: "cancelled by caller", status: "partial" }; }, "done", ["could not shut a gate of your pen at x=0 y=64 z=-1 after the step: cancelled by caller"], ["use_gate"]],
  ["the body stopped", (runtime) => { runtime.stopBodyOn("use_gate"); }, "stopped", [], []],
];
for (const [name, cut, answer, logged, sent] of CUT_USES) {
  test(`a use from inside cut by ${name} claims no shut and walks nowhere, and the next step's end shuts the gate`, async () => {
    const controller = new AbortController();
    const runtime = holding(fencedRuntime(true), []);
    shutOnUse(runtime);
    cut(runtime, controller);
    const watch = new PenGateWatch();
    const first = await shutAt(runtime, watch, [COW_PEN], INSIDE, { signal: controller.signal });
    assert.deepEqual([first.result, first.lines, tools(runtime), runtime.openCells.get(GATE_KEY)], [answer, logged, sent, true]);
    runtime.restoreBody();
    await shutAt(runtime, watch, [COW_PEN], INSIDE);
    assert.equal(runtime.openCells.get(GATE_KEY), false);
  });
}

test("a stop that lands during the reach read of a gate out of reach: no walk follows", async () => {
  const controller = new AbortController();
  const runtime = holding(fencedRuntime(true), []);
  const status = runtime.status.bind(runtime);
  let reads = 0;
  // The first read is the step's end the watch is given; the second is the watch's own, for the gate's reach.
  runtime.status = async () => {
    if (++reads === 2) controller.abort();
    return status();
  };
  const { result } = await shutAt(runtime, new PenGateWatch(), [BIG_PEN], FAR_IN, { signal: controller.signal });
  assert.deepEqual([result, runtime.submitted, reads], ["stopped", [], 2]);
});

test("two gates from inside, one unread and one open: the open one is shut and no shut of the pen is claimed", async () => {
  const runtime = holding(withSecondGate(fencedRuntime(true), true), []);
  runtime.openCells.delete(GATE_KEY);
  shutOnUse(runtime);
  const { lines } = await shutAt(runtime, new PenGateWatch(), [TWO_GATES], INSIDE);
  assert.deepEqual(tools(runtime), ["use_gate"]);
  assert.equal(runtime.submitted[0]?.input.x, SECOND_GATE_CELL.x);
  assert.deepEqual(lines, []);
});

const KINDS_HELD: ReadonlyArray<readonly [string, KnownPen, boolean]> = [
  ["the census of an any-kind pen counts cows", { ...FENCED, census: { seenAt: "t1", changedAt: "t1", animals: [{ name: "cow", adults: 0, young: 1 }], gateOpen: false, gateMissing: 0, gone: 0 } }, true],
  ["the census counts no cow any more", { ...FENCED, animal: "pig", census: { seenAt: "t1", changedAt: "t1", animals: [{ name: "cow", adults: 0, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 } }, false],
];
for (const [name, pen, left] of KINDS_HELD) {
  test(`wheat in hand where ${name}: the gates are ${left ? "left" : "shut"}`, async () => {
    const runtime = holding(fencedRuntime(true), ["wheat"]);
    runtime.whereabouts = { ...runtime.whereabouts, pig: { mob: "pig", hostile: false, tempts: ["carrot"] } };
    shutOnUse(runtime);
    runtime.walkOnNavigate = true;
    await shutAt(runtime, new PenGateWatch(), [pen], INSIDE);
    assert.deepEqual(tools(runtime), left ? [] : ["use_gate"]);
  });
}

test("an any-kind pen with no census: the animals in sight count, so wheat beside a cow leaves the gates, wheat with none shuts them", async () => {
  for (const [mobs, expected] of [[[{ name: "cow", kind: "animal" as const, hostile: false, count: 1, distance: 3 }], []], [[], ["use_gate"]]] as const) {
    const runtime = holding(fencedRuntime(true), ["wheat"]);
    runtime.snapshot = { ...runtime.snapshot, mobs };
    shutOnUse(runtime);
    runtime.walkOnNavigate = true;
    await shutAt(runtime, new PenGateWatch(), [FENCED], INSIDE);
    assert.deepEqual(tools(runtime), expected);
  }
});

test("a runtime that does not say what the kind follows: the held item is treated as food", async () => {
  const runtime = holding(fencedRuntime(true), ["stone_sword"]);
  runtime.whereabouts = { cow: { mob: "cow", hostile: false } };
  await shutAt(runtime, new PenGateWatch(), [COW_PEN], INSIDE);
  assert.deepEqual(tools(runtime), []);
});

test("another owner's pen, which the bot keeps no note of, is never touched from inside, though it keeps a pen of its own elsewhere", async () => {
  const runtime = holding(fencedRuntime(true), []);
  const elsewhere: KnownPen = { ...NEAR_PEN, gate: { x: 40, y: 64, z: -1 }, box: planPen({ x: 40, y: 64, z: -1 }, "north", 3, 1).box };
  const { result } = await shutAt(runtime, new PenGateWatch(), [elsewhere], INSIDE);
  assert.equal(result, "done");
  assert.deepEqual([runtime.cellsRead.length, runtime.submitted.length], [0, 0]);
});

test("the body away during the walk out, then back: the next step's end shuts the gate", async () => {
  const runtime = holding(fencedRuntime(true), []);
  shutOnUse(runtime);
  runtime.walkOnNavigate = true;
  runtime.stopBodyOn("navigate");
  const watch = new PenGateWatch();
  const first = await shutAt(runtime, watch, [BIG_PEN], FAR_IN);
  assert.deepEqual([first.result, first.lines, runtime.openCells.get(GATE_KEY)], ["walked", [], true]);
  runtime.restoreBody();
  await shutAt(runtime, watch, [BIG_PEN], FAR_IN);
  assert.equal(runtime.openCells.get(GATE_KEY), false);
});

test("inside its pen with an aborted signal the watch reads and calls nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  const runtime = holding(fencedRuntime(true), []);
  const { result } = await shutAt(runtime, new PenGateWatch(), [COW_PEN], INSIDE, { signal: controller.signal });
  assert.equal(result, "stopped");
  assert.deepEqual([runtime.cellsRead.length, runtime.submitted.length], [0, 0]);
});

const CUT_WALKS: ReadonlyArray<readonly [string, (runtime: PenReadRuntime, controller: AbortController) => void, readonly string[]]> = [
  ["a cancel that lands during it", (runtime, controller) => { runtime.succeedEffects.navigate = () => controller.abort(); }, []],
  ["a reflex that takes the body", (runtime) => { runtime.failNext.navigate = { error: "cancelled by caller", status: "partial" }; }, ["could not shut a gate of your pen at x=0 y=64 z=-1 after the step: cancelled by caller"]],
  ["a refusal of the walk", (runtime) => { runtime.failNext.navigate = { error: WALK_ERROR }; }, [`could not shut a gate of your pen at x=0 y=64 z=-1 after the step: ${WALK_ERROR}`]],
];
for (const [name, cut, logged] of CUT_WALKS) {
  test(`a walk out from inside cut by ${name} claims no shut, and the next step's end shuts the gate`, async () => {
    const controller = new AbortController();
    const runtime = holding(fencedRuntime(true), []);
    shutOnUse(runtime);
    cut(runtime, controller);
    const watch = new PenGateWatch();
    const first = await shutAt(runtime, watch, [BIG_PEN], FAR_IN, { signal: controller.signal });
    assert.deepEqual([first.result, first.lines, tools(runtime), runtime.openCells.get(GATE_KEY)], ["walked", logged, ["navigate"], true]);
    delete runtime.succeedEffects.navigate;
    await shutAt(runtime, watch, [BIG_PEN], FAR_IN);
    assert.equal(runtime.openCells.get(GATE_KEY), false);
  });
}

// The distance is taken in three dimensions from the feet to the middle of the first gate (s6 S1); "a gate 6.5 blocks" above reads it, level.
const DISTANCES: ReadonlyArray<readonly [string, Position, number]> = [
  ["6.6 blocks away, level", { x: 7.1, y: 64, z: -0.5 }, 0],
  ["6.4 blocks over it", { x: 0.5, y: 70.4, z: -0.5 }, 1],
  ["6.6 blocks over it", { x: 0.5, y: 70.6, z: -0.5 }, 0],
];
for (const [name, at, reads] of DISTANCES) {
  test(`a gate ${name} is ${reads === 1 ? "read" : "not read"}`, async () => {
    const runtime = fencedRuntime(false);
    await shutAt(runtime, new PenGateWatch(), [FENCED], at);
    assert.equal(readsOf(runtime, GATE), reads);
  });
}

test("a bot in a mine under its pen is not walked up to the gate (s6 S1)", async () => {
  const runtime = shutOnUseRuntime();
  await shutAt(runtime, new PenGateWatch(), [FENCED], { x: 0.5, y: 14, z: 0.5 });
  assert.deepEqual(runtime.submitted, []);
});

test("a bot inside a building pen's box does nothing either: the box holds it whatever the state", async () => {
  const runtime = withNearPen(fencedRuntime(true), true);
  const { result } = await shutAt(runtime, new PenGateWatch(), [{ ...FENCED, state: "building" }, NEAR_PEN], INSIDE);
  assert.equal(result, "done");
  assert.deepEqual([runtime.cellsRead.length, runtime.submitted.length], [0, 0]);
});

test("a bot inside another dimension's pen box is not inside this pen: the bot's own dimension's pen in reach is shut", async () => {
  const runtime = withNearPen(fencedRuntime(true), true);
  const { result } = await shutAt(runtime, new PenGateWatch(), [{ ...FENCED, dimension: NETHER }, NEAR_PEN], INSIDE);
  assert.equal(result, "walked");
  assert.deepEqual(tools(runtime), ["navigate", "use_gate"], "the overworld pen in reach is shut");
  assert.ok(readsOf(runtime, NEAR_GATE) > 0, "the overworld pen is read");
  assert.equal(readsOf(runtime, GATE), 0, "the nether pen is not read");
});

test("two pens: the first gate is shut, the second gate open and in reach is shut too, the first is read once", async () => {
  const runtime = withNearPen(fencedRuntime(false), true);
  shutOnUse(runtime);
  const { result, lines } = await shutAt(runtime, new PenGateWatch(), [FENCED, NEAR_PEN], OUTSIDE);
  assert.equal(result, "walked");
  assert.deepEqual(tools(runtime), ["navigate", "use_gate"]);
  assert.equal(runtime.submitted[1]?.input.x, NEAR_GATE.x, "the use is at the second pen's gate");
  assert.equal(readsOf(runtime, GATE), 1, "the first pen is read once");
  assert.deepEqual(lines, ["shut a gate of your pen at x=5 y=64 z=-1 after the step"]);
});

test("a watch whose signal is already aborted walks nowhere and reads nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  const runtime = fencedRuntime(true);
  const { result } = await shutAt(runtime, new PenGateWatch(), [FENCED], OUTSIDE, { signal: controller.signal });
  assert.equal(result, "stopped");
  assert.deepEqual([runtime.cellsRead.length, runtime.submitted.length], [0, 0]);
});

test("a stop that comes with a refused use ends the watch: the second pen is not walked to", async () => {
  const controller = new AbortController();
  const runtime = withNearPen(fencedRuntime(true), true);
  runtime.failNext.use_gate = { error: useGateOutcomes.doorwayOccupied(GATE), effect: () => controller.abort() };
  const { result } = await shutAt(runtime, new PenGateWatch(), [FENCED, NEAR_PEN], OUTSIDE, { signal: controller.signal });
  assert.equal(result, "walked");
  assert.deepEqual(tools(runtime), ["navigate", "use_gate"], "no walk to the second pen");
  assert.equal(readsOf(runtime, NEAR_GATE), 0, "the second pen is not read");
});

test("a stop that comes with a shut use ends the watch at the next pen's check: the first pen is logged shut, the second not read", async () => {
  const controller = new AbortController();
  const runtime = withNearPen(fencedRuntime(true), true);
  runtime.succeedEffects.use_gate = (input) => {
    runtime.openCells.set(areaKey(Number(input.x), Number(input.y), Number(input.z)), false);
    controller.abort();
  };
  const { result, lines } = await shutAt(runtime, new PenGateWatch(), [FENCED, NEAR_PEN], OUTSIDE, { signal: controller.signal });
  assert.equal(result, "walked");
  assert.deepEqual(lines, ["shut a gate of your pen at x=0 y=64 z=-1 after the step"]);
  assert.equal(readsOf(runtime, NEAR_GATE), 0);
});

test("a body stop during the watch ends it, and no later pen is walked to", async () => {
  const runtime = withNearPen(fencedRuntime(true), true);
  runtime.stopBodyOn("use_gate");
  const { result } = await shutAt(runtime, new PenGateWatch(), [FENCED, NEAR_PEN], OUTSIDE);
  assert.equal(result, "walked");
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 1, "only the first pen's walk");
  assert.equal(readsOf(runtime, NEAR_GATE), 0);
});

test("a read that throws is logged once and does not throw out of the watch", async () => {
  const runtime = fencedRuntime(true);
  runtime.cellsAt = async () => { throw new Error("the view failed"); };
  const { result, lines } = await shutAt(runtime, new PenGateWatch(), [FENCED], OUTSIDE);
  assert.equal(result, "done");
  assert.deepEqual(lines, ["could not check the gates of your pen: the view failed"]);
  assert.deepEqual(tools(runtime), []);
});

test("a pen whose note cannot be planned is logged once and does not throw out of the watch", async () => {
  const runtime = fencedRuntime(true);
  const { result, lines } = await shutAt(runtime, new PenGateWatch(), [{ ...FENCED, size: 2 }], OUTSIDE);
  assert.equal(result, "done");
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /^could not check the gates of your pen: \[PEN_SIZE\]/);
  assert.deepEqual([runtime.cellsRead.length, runtime.submitted.length], [0, 0]);
});

test("a shut that failed is not tried again at the next step end while the gate reads open: no walk and no line", async () => {
  const runtime = fencedRuntime(true);
  runtime.failNext.navigate = { error: WALK_ERROR };
  const watch = new PenGateWatch();
  const first = await shutAt(runtime, watch, [FENCED], REFUSED);
  assert.deepEqual(first.lines, [`could not shut a gate of your pen at x=0 y=64 z=-1 after the step: ${WALK_ERROR}`]);
  const second = await shutAt(runtime, watch, [FENCED], REFUSED);
  assert.deepEqual(second.lines, [], "no new walk and no new line");
  assert.deepEqual(tools(runtime), ["navigate"]);
});

const CLEARINGS: ReadonlyArray<readonly [string, (runtime: PenReadRuntime, watch: PenGateWatch) => Promise<unknown>]> = [
  ["its gate reads shut", (runtime, watch) => { runtime.openCells.set(GATE_KEY, false); return shutAt(runtime, watch, [FENCED], REFUSED); }],
  ["the bot is out of range at a step end", (runtime, watch) => shutAt(runtime, watch, [FENCED], FAR_OUT)],
  ["the pen is being built", (runtime, watch) => shutAt(runtime, watch, [{ ...FENCED, state: "building" }], REFUSED)],
  ["the bot is in another dimension at a step end", (runtime, watch) => shutAt(runtime, watch, [FENCED], REFUSED, { dimension: NETHER })],
];
for (const [name, clear] of CLEARINGS) {
  test(`a shut that failed is tried again once ${name}, when the gate reads open again`, async () => {
    const runtime = fencedRuntime(true);
    runtime.failNext.navigate = { error: WALK_ERROR };
    shutOnUse(runtime);
    const watch = new PenGateWatch();
    await shutAt(runtime, watch, [FENCED], REFUSED);
    await clear(runtime, watch);
    runtime.openCells.set(GATE_KEY, true);
    await shutAt(runtime, watch, [FENCED], REFUSED);
    assert.deepEqual(tools(runtime), ["navigate", "navigate", "use_gate"]);
  });
}

test("a pen of two gates: a gate whose shut failed is not tried again, and the other gate is shut once it opens", async () => {
  const runtime = withSecondGate(fencedRuntime(true), false);
  runtime.failNext.navigate = { error: WALK_ERROR };
  shutOnUse(runtime);
  const watch = new PenGateWatch();
  await shutAt(runtime, watch, [TWO_GATES], REFUSED);
  runtime.openCells.set(GATE_KEY, false);
  runtime.openCells.set(areaKey(SECOND_GATE_CELL.x, SECOND_GATE_CELL.y, SECOND_GATE_CELL.z), true);
  const later = await shutAt(runtime, watch, [TWO_GATES], REFUSED);
  assert.deepEqual(tools(runtime), ["navigate", "navigate", "use_gate"]);
  assert.equal(runtime.submitted[2]?.input.x, SECOND_GATE_CELL.x, "the use is at the second gate");
  assert.equal(later.lines.length, 1);
});

// A shut whose answer never came (GATE_STATE_UNKNOWN) may still have closed the gate: it is tried again at the next step's end (plan 2026-12-22-level6-e-fixes T2).
test("R1: a shut that ends unknown is tried once at each next step's end until it lands, and the round says it was unknown", async () => {
  const runtime = fencedRuntime(true);
  shutOnUse(runtime);
  const watch = new PenGateWatch();
  for (let end = 0; end < 3; end++) {
    runtime.failNext.use_gate = { error: useGateOutcomes.unknown(GATE), status: "partial" };
    const { lines } = await shutAt(runtime, watch, [FENCED], OUTSIDE);
    assert.deepEqual(lines, [`could not shut a gate of your pen at x=0 y=64 z=-1 after the step: ${useGateOutcomes.unknown(GATE)}`]);
  }
  const last = await shutAt(runtime, watch, [FENCED], OUTSIDE);
  assert.deepEqual(tools(runtime), Array(4).fill(["navigate", "use_gate"]).flat());
  assert.deepEqual(last.lines, ["shut a gate of your pen at x=0 y=64 z=-1 after the step"]);
});

test("R2: two open gates, the first shut unknown: the second is shut at the same end, the first at the next end", async () => {
  const runtime = withSecondGate(fencedRuntime(true), true);
  runtime.failNext.use_gate = { error: useGateOutcomes.unknown(GATE), status: "partial" };
  shutOnUse(runtime);
  const watch = new PenGateWatch();
  const first = await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "use_gate", "use_gate"], "the round went on to the second gate");
  assert.equal(runtime.submitted[1]?.input.x, GATE.x, "the first use is at the first gate");
  assert.equal(runtime.submitted[2]?.input.x, SECOND_GATE_CELL.x, "the second use is at the second gate");
  assert.deepEqual(first.lines, [`could not shut a gate of your pen at x=0 y=64 z=-1 after the step: ${useGateOutcomes.unknown(GATE)}`]);
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "use_gate", "use_gate", "navigate", "use_gate"]);
  assert.equal(runtime.submitted[4]?.input.x, GATE.x, "the next end's use is at the first gate, the one that stayed open");
});

test("R4: a shut cut by a reflex that took the body ends unknown (cancelled): the next step's end tries the gate again", async () => {
  const runtime = fencedRuntime(true);
  runtime.failNext.use_gate = { error: useGateOutcomes.unknownCancelled(GATE, "a reflex took the body"), status: "partial" };
  shutOnUse(runtime);
  const watch = new PenGateWatch();
  await shutAt(runtime, watch, [FENCED], OUTSIDE);
  const second = await shutAt(runtime, watch, [FENCED], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "use_gate", "navigate", "use_gate"]);
  assert.deepEqual(second.lines, ["shut a gate of your pen at x=0 y=64 z=-1 after the step"]);
});

test("R5: the first gate unknown, a doorway refusal on the second, the step out refused: the first is tried again at the next end", async () => {
  const runtime = withSecondGate(fencedRuntime(true), true);
  runtime.failNext.use_gate = {
    error: useGateOutcomes.unknown(GATE),
    status: "partial",
    effect: () => {
      runtime.failNext.use_gate = {
        error: useGateOutcomes.doorwayOccupied(SECOND_GATE_CELL),
        effect: () => { runtime.failNext.navigate = { error: WALK_ERROR }; },
      };
    },
  };
  shutOnUse(runtime);
  const watch = new PenGateWatch();
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  const before = runtime.submitted.length;
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.ok(runtime.submitted.slice(before).some((call) => call.tool === "use_gate" && call.input.x === GATE.x), "the first gate is used again at the next end");
});

test("R6: a gate that failed before and then ends unknown is tried again at the next end", async () => {
  const runtime = withSecondGate(fencedRuntime(false), true);
  runtime.failNext.use_gate = { error: useGateOutcomes.failed(SECOND_GATE_CELL, "the server refused") };
  const watch = new PenGateWatch();
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  runtime.openCells.set(GATE_KEY, true);
  runtime.succeedEffects.use_gate = (input) => {
    runtime.openCells.set(areaKey(Number(input.x), Number(input.y), Number(input.z)), false);
    if (input.x === GATE.x) runtime.failNext.use_gate = { error: useGateOutcomes.unknown(SECOND_GATE_CELL), status: "partial" };
  };
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  const before = runtime.submitted.length;
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.ok(runtime.submitted.slice(before).some((call) => call.tool === "use_gate" && call.input.x === SECOND_GATE_CELL.x), "the second gate is used again at the next end");
});

test("C1: a shut refused with another code is not tried again at the next step's end while the gate reads open", async () => {
  const runtime = fencedRuntime(true);
  runtime.failNext.use_gate = { error: useGateOutcomes.failed(GATE, "the server refused") };
  const watch = new PenGateWatch();
  await shutAt(runtime, watch, [FENCED], OUTSIDE);
  await shutAt(runtime, watch, [FENCED], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "use_gate"], "no second try");
});

test("C2: a stop that comes with an unknown shut: the second gate gets no use", async () => {
  const controller = new AbortController();
  const runtime = withSecondGate(fencedRuntime(true), true);
  runtime.failNext.use_gate = { error: useGateOutcomes.unknown(GATE), status: "partial", effect: () => controller.abort() };
  shutOnUse(runtime);
  const { result } = await shutAt(runtime, new PenGateWatch(), [TWO_GATES], OUTSIDE, { signal: controller.signal });
  assert.equal(result, "walked");
  assert.deepEqual(tools(runtime), ["navigate", "use_gate"], "no use of the second gate after the stop");
});
