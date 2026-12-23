// The step's pen in the step runner: the pick at the step's start, its save and drop by key, its log and its census (spec D3, plan 2026-12-21-several-pens Task 3).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Step } from "../actions.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { penKey, type KnownPen } from "../memory.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { areaKey, type BotSnapshot } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { FENCED, PEN_PLAN, SECOND_PEN, SECOND_PLAN, cowsRead, fencedRuntime, withSecondRing } from "./pen-census-fixtures.test.ts";
import { TRADE_STEP_HOOKS } from "./agent-fixtures.test.ts";
import { AgentMemory } from "./agent-memory.ts";
import { FailedSteps } from "./failed-steps.ts";
import { GameFacts } from "./game-facts.ts";
import { StepRunner } from "./step-runner.ts";
import { newWork, type SituationState, type StepDecision } from "./work.ts";
import { TillFacts } from "../farming/site.ts";
import { BodyStopped } from "../runtime-stopped.ts";

/** A ready pen of the overworld whose gate is `x` blocks east of the origin; `animal` absent: a pen for any kind. */
function readyPen(x: number, animal: string | undefined, madeAt = "2026-10-01T00:00:00.000Z"): KnownPen {
  return { state: "ready", box: { min: { x: x - 2, y: 63, z: -2 }, max: { x: x + 2, y: 68, z: 2 } }, gate: { x, y: 64, z: 0 }, gates: 2,
    facing: "north", size: 5, dimension: "minecraft:overworld", madeAt, homeDoor: { x: 0, y: 64, z: 10 }, ...(animal !== undefined && { animal }) };
}

/** A step runner whose log lines are kept in `lines` (the step pen's log is read from them). */
function penRunner(runtime: FakeRuntime, lines: string[], runSignal: AbortSignal = new AbortController().signal) {
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: (line: string) => { lines.push(line); } };
  const body = new Body(runtime, options.log, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => runSignal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  return { runner, memory, body };
}

function decision(step: Step): StepDecision { return { kind: "step", thought: "", step }; }

/** Runs one step and keeps the skill context it was given, so the test can ask the pen the step means after the step. */
async function runKeepingContext(clock: ReturnType<typeof createFakeClock>, runner: StepRunner, runtime: FakeRuntime, step: Step, snapshot?: BotSnapshot): Promise<SkillContext> {
  let context: SkillContext | undefined;
  const stepContext = runner["stepContext"].bind(runner);
  runner["stepContext"] = (...args) => (context = stepContext(...args));
  const work = newWork({ text: "do the step", requester: null, purpose: null });
  await clock.settle(runner.runChosenStep(work, decision(step), snapshot ?? await runtime.status()), 1_000);
  assert.ok(context !== undefined, "the step ran with a skill context");
  return context;
}

test("a step's pen is the one picked at its start: after the bot moved and the pen's census changed, pen() answers that pen's current note", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const lines: string[] = [];
  const { runner, memory } = penRunner(runtime, lines);
  const cow = readyPen(4, "cow");
  const pig = readyPen(30, "pig");
  memory.keepSeen(cow);
  memory.keepSeen(pig);
  const context = await runKeepingContext(clock, runner, runtime, { skill: "collect_block", block: "oak_log", count: 1 });
  // The bot walks to the pig's pen; the census of the cow's pen changes after the pick.
  memory.notePosition({ x: 30, y: 64, z: 0 }, "minecraft:overworld", monotonicNow());
  memory.saveCensus({ ...cow, census: { seenAt: "t1", changedAt: "t1", animals: [{ name: "cow", adults: 3, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 } });
  assert.equal(context.pen?.()?.census?.animals[0]?.adults, 3, "pen() is the cow's pen with its changed census");
  assert.equal(context.pen?.()?.animal, "cow");
});

test("a fresh build that fails drops only its own building pen: the ready pen of the step stays", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { runner, memory } = penRunner(runtime, []);
  const ready = readyPen(4, "pig");
  memory.keepSeen(ready);
  const context = await runKeepingContext(clock, runner, runtime, { skill: "collect_block", block: "oak_log", count: 1 });
  // pen build: the first note of the new pen is saved (building), the ring fails, and the build drops its note (pen-note save null).
  const building = { ...readyPen(20, "cow"), state: "building" as const };
  assert.equal(await context.rememberPen?.(building), true);
  assert.equal(context.pen?.()?.state, "building", "the first save makes the building pen the step's");
  assert.equal(await context.rememberPen?.(null), true);
  assert.deepEqual(memory.pens, [ready], "the ready pen stays and the building one goes");
});

test("a release that moves the bot releases the step's pen, not the pen nearest to where the bot went", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { runner, memory } = penRunner(runtime, []);
  const cow = readyPen(4, "cow");
  const pig = readyPen(30, "pig");
  memory.keepSeen(cow);
  memory.keepSeen(pig);
  // The bot walks to the pig's pen while the release frees the cow's region (no region here: the read is where it moves).
  runtime.protectedRegions = async () => { memory.notePosition({ x: 30, y: 64, z: 0 }, "minecraft:overworld", monotonicNow()); return []; };
  const work = newWork({ text: "release my cow pen", requester: null, purpose: null });
  const run = await clock.settle(runner.runChosenStep(work, decision({ skill: "pen", do: "release", animal: "cow" } as Step), await runtime.status()), 1_000);
  assert.deepEqual(run.result, { status: "done", detail: "released your cow pen at gate x=4 y=64 z=0: its fences stay where they are, and you may build another pen" });
  assert.deepEqual(memory.pens, [pig], "the cow's pen is released; the pig's pen stays");
});

test("a bare release with only a cow pen in memory names the cow pen's release: the runner gives the step the pens it keeps", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { runner, memory } = penRunner(runtime, []);
  memory.keepSeen(readyPen(4, "cow"));
  const work = newWork({ text: "release my pen", requester: null, purpose: null });
  const run = await clock.settle(runner.runChosenStep(work, decision({ skill: "pen", do: "release" } as Step), await runtime.status()), 1_000);
  assert.deepEqual(run.result, { status: "failed", detail: 'you have no pen for any kind to release; pen do:"release","animal":"cow" frees your cow pen' });
  assert.equal(memory.pens.length, 1, "the cow pen is kept");
});

test("the step's pen is picked from the status read at the step's start, not from the model call's snapshot", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const lines: string[] = [];
  const { runner, memory } = penRunner(runtime, lines);
  const cow = readyPen(4, "cow");
  const pig = readyPen(30, "pig");
  memory.keepSeen(cow);
  memory.keepSeen(pig);
  // The model call saw the bot 30 blocks east, beside the pig's pen; the bot is at the origin when the step starts.
  const modelSnapshot = { ...(await runtime.status()), position: { x: 30.5, y: 64, z: 0.5 } };
  await clock.settle(runner.runChosenStep(newWork({ text: "gather wood", requester: null, purpose: null }), decision({ skill: "collect_block", block: "oak_log", count: 1 }), modelSnapshot), 1_000);
  assert.deepEqual(lines.filter((line) => line.startsWith("step pen: ")), [`step pen: ${penKey(cow)} (cow)`]);
});

const logCases: { name: string; pens: KnownPen[]; logged: string }[] = [
  { name: "a step logs its pen once: the key and the kind of the pen it means", pens: [readyPen(4, "cow")], logged: "step pen: minecraft:overworld 4 64 0 (cow)" },
  { name: "a step with no pen logs `step pen: none` once", pens: [], logged: "step pen: none" },
];
for (const { name, pens, logged } of logCases) test(name, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const lines: string[] = [];
  const { runner, memory } = penRunner(runtime, lines);
  for (const pen of pens) memory.keepSeen(pen);
  await clock.settle(runner.runChosenStep(newWork({ text: "gather wood", requester: null, purpose: null }), decision({ skill: "collect_block", block: "oak_log", count: 1 }), await runtime.status()), 1_000);
  assert.deepEqual(lines.filter((line) => line.startsWith("step pen: ")), [logged]);
});

test("rememberPen(null) with no picked pen writes no note and drops no pen: the pen of another dimension stays", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { runner, memory } = penRunner(runtime, []);
  // The step is in the overworld, so the kept pen of the nether is not its pen: the step picks none.
  const nether = { ...readyPen(4, "cow"), dimension: "minecraft:the_nether" };
  memory.keepSeen(nether);
  const context = await runKeepingContext(clock, runner, runtime, { skill: "collect_block", block: "oak_log", count: 1 });
  const notes = runtime.notes.length;
  assert.equal(await context.rememberPen?.(null), true);
  assert.equal(runtime.notes.length, notes, "no note is written");
  assert.deepEqual(memory.pens, [nether], "the nether pen is not the step's, so it stays");
});

test("the step's pen census reads the pen the step means, not the first pen of the list", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = withSecondRing(fencedRuntime());
  runtime.animalsAt.set(`${PEN_PLAN.inside.min.x} ${PEN_PLAN.inside.min.y} ${PEN_PLAN.inside.min.z}`, cowsRead(2));
  runtime.animalsAt.set(`${SECOND_PLAN.inside.min.x} ${SECOND_PLAN.inside.min.y} ${SECOND_PLAN.inside.min.z}`, cowsRead(5));
  const { runner, memory } = penRunner(runtime, []);
  // The far pen is first in the list; the step (collect_block) means the nearer one, the first pen's census must not answer.
  memory.keepSeen(SECOND_PEN);
  memory.keepSeen(FENCED);
  const context = await runKeepingContext(clock, runner, runtime, { skill: "collect_block", block: "oak_log", count: 1 });
  const answer = await context.penCensus?.();
  assert.equal(answer?.kind, "census");
  assert.deepEqual(answer?.kind === "census" ? answer.census.animals : [], [{ name: "cow", adults: 2, young: 0 }]);
});

/** A collect_block step run with the bot on the cell behind FENCED's gate (its gate open or shut): the step's record and the runtime. */
async function stepBesideGate(open: boolean, options: { runSignal?: AbortSignal; situation?: SituationState; stopOn?: "use_gate"; onCollect?: (runtime: FakeRuntime) => void } = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime(open);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  runtime.succeedEffects.use_gate = (input) => { runtime.openCells.set(areaKey(Number(input.x), Number(input.y), Number(input.z)), false); };
  if (options.onCollect !== undefined) runtime.succeedEffects.collect_block = () => options.onCollect?.(runtime);
  if (options.stopOn !== undefined) runtime.stopBodyOn(options.stopOn);
  const { runner, memory } = penRunner(runtime, [], options.runSignal);
  memory.keepSeen(FENCED);
  const work = newWork({ text: "gather wood", requester: null, purpose: null }, null, options.situation ?? null);
  const run = await clock.settle(runner.runChosenStep(work, decision({ skill: "collect_block", block: "oak_log", count: 1 }), await runtime.status()), 1_000);
  return { run, runtime };
}

const gateKey = areaKey(FENCED.gate.x, FENCED.gate.y, FENCED.gate.z);
const gateCalls = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "navigate" || call.tool === "use_gate");

test("a step that ends beside its pen with the gate open shuts the gate: the watch's walk and use are the step's recorded actions, and the step's result does not change", async () => {
  const shut = await stepBesideGate(true);
  const plain = await stepBesideGate(false);
  assert.deepEqual(shut.run.result, plain.run.result, "the step's result is the same as with the gate shut");
  // Open choice O3: the watch's walk counts in run.actions as `navigate`, then the use as `use_gate`.
  assert.deepEqual(shut.run.actions.slice(-2).map((action) => action.tool), ["navigate", "use_gate"]);
  assert.equal(shut.runtime.openCells.get(gateKey), false, "the gate is shut");
});

// The step's end is not a step's end (the guards of the watch's call): no walk, no use, the gate stays open.
const NO_WATCH: ReadonlyArray<readonly [string, () => Promise<{ runtime: FakeRuntime }>]> = [
  ["its run was stopped before the step's end", () => {
    const stopped = new AbortController();
    stopped.abort();
    return stepBesideGate(true, { runSignal: stopped.signal });
  }],
  ["its run is aborted during the step", () => {
    const aborting = new AbortController();
    return stepBesideGate(true, { runSignal: aborting.signal, onCollect: () => aborting.abort() });
  }],
  ["the bot dies during the step", () => stepBesideGate(true, {
    onCollect: (runtime) => { runtime.snapshot = { ...runtime.snapshot, lastDeath: { dimension: "minecraft:overworld", position: { x: 0.5, y: 64, z: 0.5 }, observedAt: "t-death", cause: null, minutesAgo: 0, worldTicksAgo: 0, carried: [] } }; },
  })],
  ["a situation is on the stack", () => stepBesideGate(true, { situation: { info: { kind: "night", cause: "dusk", raisedAt: 0 }, order: null, told: false } })],
];
for (const [name, run] of NO_WATCH) {
  test(`a step's end with ${name} runs no gate watch: no walk and no use, the gate stays open`, async () => {
    const { runtime } = await run();
    assert.deepEqual(gateCalls(runtime), []);
    assert.equal(runtime.openCells.get(gateKey), true);
  });
}

test("a step beside its pen that walks the bot to the cell behind the gate: the next step runs from there, with the gate read shut and no new call", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime(true);
  // The bot stands 6 blocks from the gate: the watch walks it to the cell behind the gate (the fake's walk stands it there).
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 5.5 } };
  runtime.walkOnNavigate = true;
  runtime.succeedEffects.use_gate = (input) => { runtime.openCells.set(areaKey(Number(input.x), Number(input.y), Number(input.z)), false); };
  const { runner, memory } = penRunner(runtime, []);
  memory.keepSeen(FENCED);
  const collect: Step = { skill: "collect_block", block: "oak_log", count: 1 };
  const first = await clock.settle(runner.runChosenStep(newWork({ text: "gather wood", requester: null, purpose: null }, null, null), decision(collect), await runtime.status()), 1_000);
  assert.deepEqual(first.after?.position, { x: 0, y: 64, z: 0 }, "the step's end is the cell behind the gate: the watch's walk is kept in the reading");
  assert.deepEqual(gateCalls(runtime).map((call) => call.tool), ["navigate", "use_gate"]);
  const callsAfterFirst = gateCalls(runtime).length;
  const second = await clock.settle(runner.runChosenStep(newWork({ text: "gather wood", requester: null, purpose: null }, null, null), decision(collect), await runtime.status()), 1_000);
  assert.notEqual(second.result.status, "failed", "the next step finishes from the cell behind the gate");
  assert.equal(gateCalls(runtime).length, callsAfterFirst, "the gate reads shut: the watch makes no call at the second step's end");
});

// Run 5's order of events (Lena): a bring ends outside with the gate shut, then a breed with no `in` walks into the pen and leaves it open.
test("a bring, then a breed with no in that walks into the pen: its gate is shut and the bot ends outside", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime(false);
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  runtime.succeedEffects.use_gate = (input) => { runtime.openCells.set(areaKey(Number(input.x), Number(input.y), Number(input.z)), false); };
  runtime.succeedNext.lead_animals = { result: { animal: "cow", food: "wheat", followed: 2, inside: 2, lost: 0, gateOpen: false, at: { x: 0, y: 64, z: 0 } } };
  runtime.succeedNext.breed_animals = {
    result: { status: "succeeded", animal: "cow", food: "wheat", fed: 2, foodUnconfirmed: 0, foodHeld: false, young: { entityId: 41, position: { x: 0.5, y: 64, z: -2.5 } }, parents: [], dimension: "minecraft:overworld", adultsNear: 2, youngNear: 1 },
    effect: () => { runtime.openCells.set(gateKey, true); runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -2.5 } }; },
  };
  const { runner, memory } = penRunner(runtime, []);
  memory.keepSeen({ ...FENCED, animal: "cow" });
  const run = async (step: Step) => clock.settle(runner.runChosenStep(newWork({ text: "tend the herd", requester: null, purpose: null }), decision(step), await runtime.status()), 1_000);
  await run({ skill: "pen", do: "bring", animal: "cow" } as Step);
  const bred = await run({ skill: "breed", animal: "cow" } as Step);
  assert.equal(bred.result.status, "done");
  assert.equal(runtime.openCells.get(gateKey), false, "the gate the walk in opened is shut");
  assert.deepEqual(bred.after?.position, { x: 0, y: 64, z: 0 }, "the step ends outside, behind the gate");
});

// A player in the pen calls the bot: it comes, stays with the gate shut, serves them, then leaves (plan 2026-12-22-level6-d-fixes-brain Task B14).
test("go_to_player into the pen: the gate is shut and the bot stays; give_item ends done inside; go_to outside ends outside with the gate shut", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime(false);
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, players: [{ username: "Steve", position: { x: 0.5, y: 64, z: -2.5 } }] };
  runtime.succeedEffects.use_gate = (input) => { runtime.openCells.set(areaKey(Number(input.x), Number(input.y), Number(input.z)), false); };
  // A walk that crosses the gate line (z -1) opens the gate it passes and leaves it open, as the navigator may.
  runtime.succeedEffects.navigate = (input) => {
    if ((runtime.snapshot.position!.z < -1) !== (Number(input.z) < -1)) runtime.openCells.set(gateKey, true);
  };
  const { runner, memory } = penRunner(runtime, []);
  memory.keepSeen(FENCED);
  const run = async (step: Step) => clock.settle(runner.runChosenStep(newWork({ text: "come here", requester: "Steve", purpose: null }), decision(step), await runtime.status()), 1_000);
  const inBox = (position: { z: number } | null | undefined) => position !== null && position !== undefined && position.z <= -1 && position.z >= FENCED.box.min.z;

  const came = await run({ skill: "go_to_player", player: "Steve" });
  assert.equal(came.result.status, "done");
  assert.ok(inBox(came.after?.position), "the bot stays in the pen");
  assert.equal(runtime.openCells.get(gateKey), false, "the gate is shut");

  const gave = await run({ skill: "give_item", player: "Steve", item: "oak_log", count: 1 });
  assert.equal(gave.result.status, "done");
  assert.ok(inBox(gave.after?.position), "the bot is still in the pen");
  assert.equal(runtime.openCells.get(gateKey), false);

  const left = await run({ skill: "go_to", x: 0, y: 64, z: 3 });
  assert.equal(left.result.status, "done");
  assert.ok(!inBox(left.after?.position), "the bot is outside");
  assert.equal(runtime.openCells.get(gateKey), false, "the gate the walk out opened is shut");
});

test("a body stop during the watch's use ends the step with the stop: the step rejects with BodyStopped", async () => {
  await assert.rejects(stepBesideGate(true, { stopOn: "use_gate" }), BodyStopped);
});
