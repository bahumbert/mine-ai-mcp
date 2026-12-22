// The gate watch's memory of a failed shut: only a refusal is remembered (not tried again while the gate reads open); a cancelled, partial or unknown use is tried again at the next step's end (plan 2026-12-22-gate-owed Task T3).
import assert from "node:assert/strict";
import test from "node:test";
import { useGateOutcomes } from "#src/actions/use-gate/contract.ts";
import type { KnownPen } from "../memory.ts";
import { areaKey, type Position } from "../runtime-client.ts";
import { FENCED, PenReadRuntime, fencedRuntime, shutAt, shutOnUse } from "./pen-census-fixtures.test.ts";
import { PenGateWatch } from "./pen-gate-watch.ts";

/** The first gate of FENCED: (0, 64, -1), facing north. */
const GATE: Position = FENCED.gate;
const GATE_KEY = areaKey(GATE.x, GATE.y, GATE.z);
/** The second gate of a two-gate pen, beside the first. */
const SECOND_GATE: Position = { x: 1, y: 64, z: -1 };
const SECOND_KEY = areaKey(SECOND_GATE.x, SECOND_GATE.y, SECOND_GATE.z);
/** The cell behind FENCED's gate, one block from the gate's middle, in use reach. */
const OUTSIDE: Position = { x: 0.5, y: 64, z: 0.5 };
const TWO_GATES: KnownPen = { ...FENCED, gates: 2 };
const WALK_ERROR = "[NAVIGATION_STOPPED] An entity occupies the doorway";
const SHUT_LINE = "shut a gate of your pen at x=0 y=64 z=-1 after the step";

/** One planned answer of a `use_gate`: a settled status with its words, or a refusal with its code. */
interface Planned {
  readonly status?: "failed" | "partial" | "cancelled";
  readonly error?: string | null;
  readonly refusal?: string;
  /** Runs when this answer is given, before it is returned (to arrange the next call's answer). */
  readonly before?: () => void;
}

/**
 * Makes the runtime's `use_gate` answer the planned ones, per cell, in order (once each); a use with nothing planned runs as the fake runs it. A
 * refusal is recorded as a call too, the call having been made.
 */
function answering(runtime: PenReadRuntime): Map<string, Planned[]> {
  const planned = new Map<string, Planned[]>();
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    const next = tool === "use_gate" ? planned.get(areaKey(Number(input.x), Number(input.y), Number(input.z)))?.shift() : undefined;
    if (next === undefined) return submit(tool, input);
    runtime.submitted.push({ tool, input });
    next.before?.();
    if (next.refusal !== undefined) return { state: "refused", code: next.refusal, error: "the test refused the call", activeActionId: null, unretrievedActionId: null };
    return { state: "settled", actionId: `planned-${tool}`, status: next.status ?? "failed", error: next.error ?? null };
  };
  return planned;
}

/** Queues planned answers for the use of the gate at `cell`. */
function queue(planned: Map<string, Planned[]>, cell: Position, ...answers: Planned[]): void {
  const key = areaKey(cell.x, cell.y, cell.z);
  planned.set(key, [...(planned.get(key) ?? []), ...answers]);
}

/** A runtime with a second gate of FENCED's pen, read `open`, as the pen's two-gate tests need it. */
function twoGateRuntime(): PenReadRuntime {
  const runtime = fencedRuntime(true);
  runtime.world.set(SECOND_KEY, "oak_fence_gate");
  runtime.openCells.set(SECOND_KEY, true);
  return runtime;
}

const tools = (runtime: PenReadRuntime): string[] => runtime.submitted.map((call) => call.tool);

/** How many `use_gate` calls named the cell. */
const usesAt = (runtime: PenReadRuntime, cell: Position): number =>
  runtime.submitted.filter((call) => call.tool === "use_gate" && call.input.x === cell.x && call.input.y === cell.y && call.input.z === cell.z).length;

test("R1: a use cancelled once with a bare reason, from outside: the next step's end shuts the gate", async () => {
  const runtime = fencedRuntime(true);
  shutOnUse(runtime);
  queue(answering(runtime), GATE, { status: "cancelled", error: "cancelled by caller" });
  const watch = new PenGateWatch();
  const first = await shutAt(runtime, watch, [FENCED], OUTSIDE);
  assert.deepEqual(first.lines, ["could not shut a gate of your pen at x=0 y=64 z=-1 after the step: cancelled by caller"]);
  assert.equal(runtime.openCells.get(GATE_KEY), true, "the gate still reads open after the cancel");
  const second = await shutAt(runtime, watch, [FENCED], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "use_gate", "navigate", "use_gate"]);
  assert.equal(runtime.openCells.get(GATE_KEY), false);
  assert.deepEqual(second.lines, [SHUT_LINE]);
});

test("R2: a use that settles partial with GATE_STATE_DIFFERS, from outside: the next step's end shuts the gate", async () => {
  const runtime = fencedRuntime(true);
  shutOnUse(runtime);
  queue(answering(runtime), GATE, { status: "partial", error: useGateOutcomes.differs(GATE, true, false) });
  const watch = new PenGateWatch();
  const first = await shutAt(runtime, watch, [FENCED], OUTSIDE);
  assert.deepEqual(first.lines, [`could not shut a gate of your pen at x=0 y=64 z=-1 after the step: ${useGateOutcomes.differs(GATE, true, false)}`]);
  const second = await shutAt(runtime, watch, [FENCED], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "use_gate", "navigate", "use_gate"]);
  assert.deepEqual(second.lines, [SHUT_LINE]);
});

test("R3: two gates, the first answers failed: the second is shut at the same end, and later ends call nothing while the first reads open", async () => {
  const runtime = twoGateRuntime();
  shutOnUse(runtime);
  queue(answering(runtime), GATE, { status: "failed", error: useGateOutcomes.failed(GATE, "the server refused") });
  const watch = new PenGateWatch();
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "use_gate", "use_gate"], "the round went on to the second gate");
  assert.equal(runtime.openCells.get(SECOND_KEY), false, "the second gate is shut at this end");
  assert.equal(runtime.openCells.get(GATE_KEY), true);
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "use_gate", "use_gate"], "no call at the later ends: the refused gate is not tried again");
});

test("R4: a walk out from outside cut (partial): the next step's end walks again and shuts the gate", async () => {
  const runtime = fencedRuntime(true);
  shutOnUse(runtime);
  runtime.failNext.navigate = { error: WALK_ERROR, status: "partial" };
  const watch = new PenGateWatch();
  await shutAt(runtime, watch, [FENCED], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate"], "the cut walk makes no use");
  assert.equal(runtime.openCells.get(GATE_KEY), true);
  await shutAt(runtime, watch, [FENCED], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "navigate", "use_gate"]);
  assert.equal(runtime.openCells.get(GATE_KEY), false);
});

test("R7: two gates, the first use refused at once: one call that end, and both gates are tried at the next end", async () => {
  const runtime = twoGateRuntime();
  shutOnUse(runtime);
  queue(answering(runtime), GATE, { refusal: "RUNTIME_UNAVAILABLE" });
  const watch = new PenGateWatch();
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "use_gate"], "the refused use ends the round: the second gate is not reached");
  assert.equal(usesAt(runtime, SECOND_GATE), 0);
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.equal(usesAt(runtime, GATE), 2, "the first gate is tried again");
  assert.equal(usesAt(runtime, SECOND_GATE), 1, "the second gate is tried");
  assert.deepEqual([runtime.openCells.get(GATE_KEY), runtime.openCells.get(SECOND_KEY)], [false, false]);
});

test("R8: a use cancelled with a bare reason ends the round: the other gate is not used at that end, and the cancelled one is tried at the next end", async () => {
  const runtime = twoGateRuntime();
  shutOnUse(runtime);
  queue(answering(runtime), GATE, { status: "cancelled", error: "cancelled by caller" });
  const watch = new PenGateWatch();
  const first = await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "use_gate"]);
  assert.deepEqual(first.lines, ["could not shut a gate of your pen at x=0 y=64 z=-1 after the step: cancelled by caller"]);
  assert.equal(first.lines.some((line) => line.startsWith("shut a gate")), false, "no shut is claimed");
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.equal(usesAt(runtime, GATE), 2, "the cancelled gate is not remembered as refused");
});

test("R9: a gate that failed, then a doorway refusal on the second gate, the step out, and the first gate shut in the second round: the first is not remembered", async () => {
  const runtime = twoGateRuntime();
  shutOnUse(runtime);
  const planned = answering(runtime);
  queue(planned, GATE, { status: "failed", error: useGateOutcomes.failed(GATE, "the server refused") });
  queue(planned, SECOND_GATE, { status: "failed", error: useGateOutcomes.doorwayOccupied(SECOND_GATE) }, { status: "failed", error: useGateOutcomes.doorwayOccupied(SECOND_GATE) });
  const watch = new PenGateWatch();
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.equal(runtime.openCells.get(GATE_KEY), false, "the first gate is shut in the second round");
  assert.equal(usesAt(runtime, GATE), 2, "the first gate: refused, then shut after the step out");
  runtime.openCells.set(GATE_KEY, true);
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.equal(usesAt(runtime, GATE), 3, "the first gate reads open again and is tried at the next end: it was not remembered");
});

test("R10: a refused gate stays remembered through a later end whose round breaks at the other gate first", async () => {
  const runtime = twoGateRuntime();
  shutOnUse(runtime);
  const planned = answering(runtime);
  queue(planned, SECOND_GATE, { status: "failed", error: useGateOutcomes.failed(SECOND_GATE, "the server refused") });
  const watch = new PenGateWatch();
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.equal(usesAt(runtime, SECOND_GATE), 1, "the second gate is refused once");
  assert.equal(runtime.openCells.get(GATE_KEY), false, "the first gate is shut in that round");
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.equal(usesAt(runtime, SECOND_GATE), 1, "the refused gate is not tried at the next end while it reads open");
  runtime.openCells.set(GATE_KEY, true);
  queue(planned, GATE, { status: "cancelled", error: "cancelled by caller" });
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.equal(usesAt(runtime, GATE), 2, "the round went to the first gate, which was cancelled");
  assert.equal(usesAt(runtime, SECOND_GATE), 1, "the cancel ends the round before the refused second gate");
  runtime.openCells.set(GATE_KEY, false);
  await shutAt(runtime, watch, [TWO_GATES], OUTSIDE);
  assert.equal(usesAt(runtime, SECOND_GATE), 1, "the second gate is still remembered as refused");
  assert.equal(runtime.openCells.get(SECOND_KEY), true);
});

test("R12: a use refused for the bot's body, then the step out cut (partial): the next end walks out and uses the gate again", async () => {
  const runtime = fencedRuntime(true);
  shutOnUse(runtime);
  queue(answering(runtime), GATE, {
    status: "failed",
    error: useGateOutcomes.doorwayOccupied(GATE),
    before: () => {
      runtime.failNext.navigate = { error: "cancelled by caller", status: "partial" };
    },
  });
  const watch = new PenGateWatch();
  await shutAt(runtime, watch, [FENCED], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "use_gate", "navigate"], "the step out is cut: its gate is not remembered");
  assert.equal(runtime.openCells.get(GATE_KEY), true);
  await shutAt(runtime, watch, [FENCED], OUTSIDE);
  assert.deepEqual(tools(runtime), ["navigate", "use_gate", "navigate", "navigate", "use_gate"], "the next end walks out and uses the gate again");
  assert.equal(runtime.openCells.get(GATE_KEY), false);
});
