// The gate a step left open inside its pen: named once at the next step's end away from it, shut by the watch's own checks, and an in-place shut that failed twice walks out (plan 2026-12-22-level6-leftovers-brain Task 3).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Step } from "../actions.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { TillFacts } from "../farming/site.ts";
import type { KnownPen } from "../memory.ts";
import { areaKey, type Position } from "../runtime-client.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { FENCED, PenReadRuntime, SECOND_GATE, SECOND_PEN, fencedRuntime, shutAt, shutOnUse, withSecondRing } from "./pen-census-fixtures.test.ts";
import { TRADE_STEP_HOOKS } from "./agent-fixtures.test.ts";
import { AgentMemory } from "./agent-memory.ts";
import { FailedSteps } from "./failed-steps.ts";
import { GameFacts } from "./game-facts.ts";
import { PenGateWatch } from "./pen-gate-watch.ts";
import { StepRunner } from "./step-runner.ts";
import { newWork, type StepDecision } from "./work.ts";

const GATE: Position = FENCED.gate;
const GATE_KEY = areaKey(GATE.x, GATE.y, GATE.z);
/** One block from the gate's middle, in use reach. */
const OUTSIDE: Position = { x: 0.5, y: 64, z: 0.5 };
/** Inside FENCED's box, the gate in use reach. */
const INSIDE: Position = { x: 0.5, y: 64, z: -2.5 };
/** Twenty blocks from the gate's middle: out of the watch's reach. */
const FAR: Position = { x: 20.5, y: 64, z: 0.5 };
/** Inside SECOND_PEN's box (the second pen is 10 blocks east of the first). */
const SECOND_INSIDE: Position = { x: 10.5, y: 64, z: -2.5 };
const SECOND_LEFT = "the gate of your cow pen at x=10 y=64 z=-1 was left open: go_to it and it is shut";
const OVERWORLD = "minecraft:overworld";
const COW_PEN: KnownPen = { ...FENCED, animal: "cow" };
const LEFT = "the gate of your cow pen at x=0 y=64 z=-1 was left open: go_to it and it is shut";

/** The bot holds wheat, which the cows follow (`view_block_drops` `tempts`). */
function holdingWheat(runtime: PenReadRuntime): PenReadRuntime {
  runtime.snapshot = { ...runtime.snapshot, held: ["wheat"] };
  runtime.whereabouts = { cow: { mob: "cow", hostile: false, tempts: ["wheat"] } };
  return runtime;
}

/** A step's end as the step runner makes it: the watch's shut, then its gate-left read, the clause the step's record takes. */
async function endAt(runtime: PenReadRuntime, watch: PenGateWatch, pens: readonly KnownPen[], position: Position, signal = new AbortController().signal) {
  const shut = await shutAt(runtime, watch, pens, position, { signal });
  const after = await runtime.status();
  const left = await watch.leftOpen(contextFor(runtime, { signal }), pens, after, () => {});
  return { ...shut, left };
}

const tools = (runtime: FakeRuntime): string[] => runtime.submitted.map((call) => call.tool);

test("a gate a step left open inside its pen is named once, at the next step's end away from it, and nothing is walked or used", async () => {
  const runtime = shutOnUse(holdingWheat(fencedRuntime(true)));
  const watch = new PenGateWatch();
  const inside = await endAt(runtime, watch, [COW_PEN], INSIDE);
  assert.deepEqual([inside.result, inside.left, tools(runtime)], ["done", null, []]);
  const away = await endAt(runtime, watch, [COW_PEN], FAR);
  assert.deepEqual([away.result, away.left, tools(runtime)], ["done", LEFT, []]);
  assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, null);
});

test("no clause for a pen never entered (its gate open, 20 blocks away), or a left pen whose gate reads shut", async () => {
  const never = await endAt(fencedRuntime(true), new PenGateWatch(), [COW_PEN], FAR);
  const shut = holdingWheat(fencedRuntime(true));
  const watch = new PenGateWatch();
  await endAt(shut, watch, [COW_PEN], INSIDE);
  shut.openCells.set(GATE_KEY, false);
  const reads = await endAt(shut, watch, [COW_PEN], FAR);
  assert.deepEqual([never.left, reads.left], [null, null]);
});

test("a left pen whose gate cells are not loaded: no clause; loaded at the next end: the clause", async () => {
  const runtime = holdingWheat(fencedRuntime(true));
  const watch = new PenGateWatch();
  await endAt(runtime, watch, [COW_PEN], INSIDE);
  runtime.unloadedCells.add(GATE_KEY);
  assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, null);
  runtime.unloadedCells.delete(GATE_KEY);
  assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, LEFT);
});

test("a stopped step's end keeps the pen left: the next end away from it names the gate", async () => {
  const runtime = holdingWheat(fencedRuntime(true));
  const watch = new PenGateWatch();
  await endAt(runtime, watch, [COW_PEN], INSIDE);
  const controller = new AbortController();
  controller.abort();
  assert.equal((await endAt(runtime, watch, [COW_PEN], FAR, controller.signal)).left, null);
  assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, LEFT);
});

test("from the clause, a go_to that ends at the gate: the watch shuts it with a use", async () => {
  const runtime = shutOnUse(holdingWheat(fencedRuntime(true)));
  const watch = new PenGateWatch();
  await endAt(runtime, watch, [COW_PEN], INSIDE);
  assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, LEFT);
  const atGate = await endAt(runtime, watch, [COW_PEN], OUTSIDE);
  assert.equal(atGate.result, "walked");
  assert.deepEqual(tools(runtime), ["navigate", "use_gate"]);
  assert.equal(runtime.openCells.get(GATE_KEY), false);
});

test("an in-place shut that failed at the step before walks out and shuts the gate at the next end inside", async () => {
  const runtime = shutOnUse(holdingWheat(fencedRuntime(true)));
  runtime.snapshot = { ...runtime.snapshot, held: [] };
  const watch = new PenGateWatch();
  runtime.failNext.use_gate = { error: "the gate did not move" };
  const first = await endAt(runtime, watch, [COW_PEN], INSIDE);
  assert.deepEqual([first.result, tools(runtime)], ["done", ["use_gate"]]);
  runtime.failNext.use_gate = { error: "the gate did not move" };
  const second = await endAt(runtime, watch, [COW_PEN], INSIDE);
  assert.deepEqual([second.result, tools(runtime)], ["walked", ["use_gate", "use_gate", "navigate", "use_gate"]]);
  assert.equal(runtime.openCells.get(GATE_KEY), false);
  assert.deepEqual(second.lines.slice(-1), ["shut a gate of your pen at x=0 y=64 z=-1 after the step"]);
});

test("an in-place shut that failed, then an end that reads the gate shut, then one more failure: no walk, the failure is not the second", async () => {
  const runtime = shutOnUse(holdingWheat(fencedRuntime(true)));
  runtime.snapshot = { ...runtime.snapshot, held: [] };
  const watch = new PenGateWatch();
  runtime.failNext.use_gate = { error: "the gate did not move" };
  await endAt(runtime, watch, [COW_PEN], INSIDE);
  runtime.openCells.set(GATE_KEY, false);
  await endAt(runtime, watch, [COW_PEN], INSIDE);
  runtime.openCells.set(GATE_KEY, true);
  runtime.failNext.use_gate = { error: "the gate did not move" };
  const third = await endAt(runtime, watch, [COW_PEN], INSIDE);
  assert.deepEqual([third.result, tools(runtime)], ["done", ["use_gate", "use_gate"]]);
});

test("a step's record names the gate its step left open, at the next step's end away from the pen", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = holdingWheat(fencedRuntime(true));
  const lines: string[] = [];
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: (line: string) => { lines.push(line); } };
  const body = new Body(runtime, options.log, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  memory.keepSeen(COW_PEN);
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: "tend the cows", requester: null, purpose: null });
  const step: Step = { skill: "collect_block", block: "oak_log", count: 1 };
  const chosen: StepDecision = { kind: "step", thought: "", step };
  const endingAt = async (position: typeof INSIDE) => {
    runtime.snapshot = { ...runtime.snapshot, position, dimension: OVERWORLD };
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
    return clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  };
  const inside = await endingAt(INSIDE);
  assert.equal(inside?.detail.includes("was left open"), false);
  const away = await endingAt(FAR);
  assert.ok(away?.detail.endsWith(`; ${LEFT}`), `the record's detail ends with the clause, got: ${away?.detail}`);
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "use_gate"), []);
});

test("a pen not ready names no gate at an end away from it; once ready again, the clause names its gate", async () => {
  const runtime = holdingWheat(fencedRuntime(true));
  const watch = new PenGateWatch();
  await endAt(runtime, watch, [COW_PEN], INSIDE);
  const building: KnownPen = { ...COW_PEN, state: "building" };
  assert.equal((await endAt(runtime, watch, [building], FAR)).left, null);
  assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, LEFT);
});

test("a gate cell loaded with no open read does not hide an open gate of the same two-gate pen", async () => {
  const runtime = holdingWheat(fencedRuntime(true));
  runtime.openCells.delete(GATE_KEY);
  runtime.openCells.set(areaKey(1, 64, -1), true);
  runtime.world.set(areaKey(1, 64, -1), "oak_fence_gate");
  const pen: KnownPen = { ...COW_PEN, gates: 2 };
  const watch = new PenGateWatch();
  await endAt(runtime, watch, [pen], INSIDE);
  assert.equal((await endAt(runtime, watch, [pen], FAR)).left, "the gate of your cow pen at x=1 y=64 z=-1 was left open: go_to it and it is shut");
});

test("a stop during a later pen's gate read keeps the earlier pen's gate for the next end, which names both", async () => {
  const runtime = withSecondRing(holdingWheat(fencedRuntime(true)));
  runtime.openCells.set(areaKey(SECOND_GATE.x, SECOND_GATE.y, SECOND_GATE.z), true);
  const pens: KnownPen[] = [COW_PEN, { ...SECOND_PEN, animal: "cow" }];
  const watch = new PenGateWatch();
  await shutAt(runtime, watch, pens, INSIDE);
  await shutAt(runtime, watch, pens, SECOND_INSIDE);
  await shutAt(runtime, watch, pens, FAR);
  const controller = new AbortController();
  const read = runtime.cellsAt.bind(runtime);
  let reads = 0;
  runtime.cellsAt = async (positions) => {
    reads += 1;
    if (reads === 2) controller.abort();
    return read(positions);
  };
  const after = await runtime.status();
  assert.equal(await watch.leftOpen(contextFor(runtime, { signal: controller.signal }), pens, after, () => {}), null);
  runtime.cellsAt = read;
  assert.equal((await endAt(runtime, watch, pens, FAR)).left, `${LEFT}; ${SECOND_LEFT}`);
});

test("a bot in another dimension names no gate; back in the pen's dimension, the clause is still due", async () => {
  const runtime = holdingWheat(fencedRuntime(true));
  const watch = new PenGateWatch();
  await endAt(runtime, watch, [COW_PEN], INSIDE);
  const nether = { ...(await runtime.status()), position: FAR, dimension: "minecraft:the_nether" };
  assert.equal(await watch.leftOpen(contextFor(runtime), [COW_PEN], nether, () => {}), null);
  assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, LEFT);
});

test("a stop inside the gate read names nothing; the next end away from the pen names the gate", async () => {
  const runtime = holdingWheat(fencedRuntime(true));
  const watch = new PenGateWatch();
  await endAt(runtime, watch, [COW_PEN], INSIDE);
  await shutAt(runtime, watch, [COW_PEN], FAR);
  const controller = new AbortController();
  const read = runtime.cellsAt.bind(runtime);
  runtime.cellsAt = async (positions) => {
    controller.abort();
    return read(positions);
  };
  const after = await runtime.status();
  assert.equal(await watch.leftOpen(contextFor(runtime, { signal: controller.signal }), [COW_PEN], after, () => {}), null);
  runtime.cellsAt = read;
  assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, LEFT);
});

test("a failed gate read is logged and names nothing; the next end away from the pen names the gate", async () => {
  const runtime = holdingWheat(fencedRuntime(true));
  const watch = new PenGateWatch();
  await endAt(runtime, watch, [COW_PEN], INSIDE);
  await shutAt(runtime, watch, [COW_PEN], FAR);
  const read = runtime.cellsAt.bind(runtime);
  runtime.cellsAt = async () => {
    runtime.cellsAt = read;
    throw new Error("the runtime refused the read");
  };
  const lines: string[] = [];
  const after = await runtime.status();
  assert.equal(await watch.leftOpen(contextFor(runtime), [COW_PEN], after, (line) => { lines.push(line); }), null);
  assert.deepEqual(lines, ["could not check the gates left open: the runtime refused the read"]);
  assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, LEFT);
});

test("an away end between two in-place failures forgets the first: the second is not a walk-out", async () => {
  const runtime = shutOnUse(fencedRuntime(true));
  runtime.snapshot = { ...runtime.snapshot, held: [] };
  const watch = new PenGateWatch();
  runtime.failNext.use_gate = { error: "the gate did not move" };
  assert.equal((await endAt(runtime, watch, [COW_PEN], INSIDE)).result, "done");
  await endAt(runtime, watch, [COW_PEN], FAR);
  runtime.failNext.use_gate = { error: "the gate did not move" };
  const second = await endAt(runtime, watch, [COW_PEN], INSIDE);
  assert.deepEqual([second.result, tools(runtime)], ["done", ["use_gate", "use_gate"]]);
});

/** Within reach of the gate and out of the pen, a shut that does not land: what the cut does to the watch's read of the pen's gate. */
const WITHIN_CUTS: ReadonlyArray<readonly [string, (runtime: PenReadRuntime, controller: AbortController) => void]> = [
  ["a failed shut", (runtime) => { runtime.failNext.use_gate = { error: "the gate did not move" }; }],
  ["a stop during the walk to the gate", (runtime, controller) => { runtime.succeedEffects.navigate = () => controller.abort(); }],
  ["a gate read that throws", (runtime) => {
    const read = runtime.cellsAt.bind(runtime);
    runtime.cellsAt = async () => {
      runtime.cellsAt = read;
      throw new Error("the runtime refused the read");
    };
  }],
];
for (const [name, cut] of WITHIN_CUTS) {
  test(`a gate left open is named once at the next end away from the pen after ${name} within reach of it`, async () => {
    const controller = new AbortController();
    const runtime = shutOnUse(holdingWheat(fencedRuntime(true)));
    const watch = new PenGateWatch();
    await endAt(runtime, watch, [COW_PEN], INSIDE);
    cut(runtime, controller);
    await shutAt(runtime, watch, [COW_PEN], OUTSIDE, { signal: controller.signal });
    assert.equal(runtime.openCells.get(GATE_KEY), true, "the gate still reads open after the cut");
    const sameEnd = await runtime.status();
    assert.equal(await watch.leftOpen(contextFor(runtime), [COW_PEN], sameEnd, () => {}), null, "within reach the clause waits for an end beyond reach");
    assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, LEFT);
    assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, null);
    delete runtime.succeedEffects.navigate;
    const atGate = await endAt(runtime, watch, [COW_PEN], OUTSIDE);
    assert.deepEqual([atGate.result, runtime.openCells.get(GATE_KEY)], ["walked", false], "from the clause, a go_to to the gate shuts it");
  });
}

test("control: a shut within reach that lands names nothing, even when the gate is opened again later", async () => {
  const runtime = shutOnUse(holdingWheat(fencedRuntime(true)));
  const watch = new PenGateWatch();
  await endAt(runtime, watch, [COW_PEN], INSIDE);
  await shutAt(runtime, watch, [COW_PEN], OUTSIDE);
  assert.equal(runtime.openCells.get(GATE_KEY), false);
  runtime.openCells.set(GATE_KEY, true);
  assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, null);
});

test("control: a gate read shut within reach forgets the pen, so a later open gate is not named", async () => {
  const runtime = holdingWheat(fencedRuntime(true));
  const watch = new PenGateWatch();
  await endAt(runtime, watch, [COW_PEN], INSIDE);
  runtime.openCells.set(GATE_KEY, false);
  await shutAt(runtime, watch, [COW_PEN], OUTSIDE);
  runtime.openCells.set(GATE_KEY, true);
  assert.equal((await endAt(runtime, watch, [COW_PEN], FAR)).left, null);
});

/** A step runner for `pen` (kept seen, or none) and a chosen collect_block step: `stepAt` runs it from `start`, `during` inside it, and returns its run and record. */
function stepRig(runtime: PenReadRuntime, clock: ReturnType<typeof createFakeClock>, pen: KnownPen | null) {
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: (_line: string) => {} };
  const body = new Body(runtime, options.log, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  if (pen !== null) memory.keepSeen(pen);
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: "tend the cows", requester: null, purpose: null });
  const chosen: StepDecision = { kind: "step", thought: "", step: { skill: "collect_block", block: "oak_log", count: 1 } };
  const stepAt = async (start: Position, during?: () => void) => {
    runtime.snapshot = { ...runtime.snapshot, position: start, dimension: OVERWORLD };
    if (during !== undefined) runtime.succeedEffects.collect_block = during;
    else delete runtime.succeedEffects.collect_block;
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
    const record = await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
    return { run, record };
  };
  return { work, stepAt };
}

test("R5: a step that walks in and is cut inside its pen with the gate open: the next step's end away from the pen names the gate, and a step to the gate shuts it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = shutOnUse(holdingWheat(fencedRuntime(true)));
  const rig = stepRig(runtime, clock, COW_PEN);
  // The start read is outside the pen: only the end read, taken after the walk in, can note it.
  const cut = await rig.stepAt(OUTSIDE, () => {
    runtime.snapshot = { ...runtime.snapshot, position: INSIDE };
    rig.work.step?.abort();
  });
  assert.equal(cut.record?.detail.includes("was left open"), false, "the cut step names nothing");
  const away = await rig.stepAt(FAR);
  assert.ok(away.record?.detail.endsWith(`; ${LEFT}`), `the record's detail ends with the clause, got: ${away.record?.detail}`);
  await rig.stepAt(OUTSIDE);
  assert.equal(runtime.openCells.get(GATE_KEY), false, "a step to the gate shuts it");
});

test("R6: a step that throws inside its pen: the next step's start reads the bot inside, and its end away from the pen names the gate", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = shutOnUse(holdingWheat(fencedRuntime(true)));
  const rig = stepRig(runtime, clock, COW_PEN);
  runtime.throwNext.collect_block = "the connection broke";
  const thrown = await rig.stepAt(INSIDE);
  assert.equal(thrown.run.result.status, "failed");
  const away = await rig.stepAt(INSIDE, () => { runtime.snapshot = { ...runtime.snapshot, position: FAR }; });
  assert.ok(away.record?.detail.endsWith(`; ${LEFT}`), `the record's detail ends with the clause, got: ${away.record?.detail}`);
  await rig.stepAt(OUTSIDE);
  assert.equal(runtime.openCells.get(GATE_KEY), false, "a step to the gate shuts it");
});

test("R11: a pen whose size the plan refuses is noted without a throw: the step's record is the one it has with no pen kept", async () => {
  const SMALL: KnownPen = { ...COW_PEN, size: 2 };
  const recordAway = async (pen: KnownPen | null) => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = holdingWheat(fencedRuntime(true));
    const rig = stepRig(runtime, clock, pen);
    await rig.stepAt(INSIDE, () => rig.work.step?.abort());
    return (await rig.stepAt(FAR)).record?.detail;
  };
  assert.equal(await recordAway(SMALL), await recordAway(null));
});
