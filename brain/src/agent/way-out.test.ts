// The way-out line of the prompts and the choice made before the mob came (plan 2027-01-01-p5-nights Task 5b, spec D4.3-4).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { createFakeServer } from "../../../src/test-support/fake-bot/fake-server.ts";
import { dayPhase } from "../../../src/world/daylight.ts";
import { SITUATION_STOP } from "../actions.ts";
import { memoryNote, parseMemory } from "../memory.ts";
import type { WorkDecision, WorkInput } from "../mind.ts";
import { goalParts, workParts } from "../prompt-parts.ts";
import type { ShelterHole } from "../shelter/resume.ts";
import type { Handoff } from "../relations/handoff.ts";
import { shelterRuntime } from "../skills/dig-shelter-fixture.test.ts";
import { scriptedMind, testPersona } from "../testing.ts";
import { agentFor, clockUntil, onClock, say } from "./agent-fixtures.test.ts";
import { handoffStep } from "./handoff-step.ts";
import { pickOwnObjective } from "./own-objective.ts";
import { SHELTER_FORM, withStay } from "./situation-options.ts";
import { HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import { pushAbove, pushHandoff, pushSituation, runStepOver, waitBelowOrdinary } from "./stack.ts";
import { ACCEPT, heldTrade, MIN, tradingRuntime } from "./trade-fixtures.test.ts";
import { wayOutLine } from "./way-out.ts";
import { newWork, type StepDecision, type StepRun, type Work } from "./work.ts";

const HOLE: ShelterHole = { x: 0, y: 64, z: 0, depth: 3, roofed: true };
const ZOMBIE = [{ name: "zombie", distance: 3 }] as const;
const STAY = `To stay: {"skill":"dig_shelter","minutes":<1-15>}.`;
const LINE = `- From your way out (0 64 0): zombie 3 blocks. A walk digs out. ${STAY}`;
const IN_HOLE = { x: 0.5, y: 61, z: 0.5 };
const running = (step: NonNullable<Work["running"]>["step"], extra: Partial<NonNullable<Work["running"]>> = {}): NonNullable<Work["running"]> =>
  ({ step, controller: new AbortController(), ...extra });

/** `wayOutLine` from `position`, the mobs at the exit `threats`; also the exits that were read. */
async function lineAt(position: { x: number; y: number; z: number }, options: { threats?: readonly { name: string; distance: number }[]; hole?: ShelterHole | null; step?: Work["running"]; world?: readonly (readonly [string, string])[] } = {}) {
  const runtime = shelterRuntime(6_000);
  runtime.exitAnswer = () => options.threats ?? ZOMBIE;
  for (const [cell, block] of options.world ?? []) runtime.world.set(cell, block);
  const hole = options.hole === undefined ? HOLE : options.hole;
  const line = await wayOutLine(runtime, { shelter: hole }, { ...runtime.snapshot, position }, options.step ?? null);
  return { line, reads: runtime.exitReads };
}

test("the line names each mob with its block count, what a walk does under that roof, and the stay", async () => {
  const two = [{ name: "creeper", distance: 1.2 }, { name: "zombie", distance: 5 }];
  assert.equal((await lineAt(IN_HOLE)).line, LINE);
  // The roof is read from the world, not from the record: one somebody took leaves a walk that climbs out.
  const open = `- From your way out (0 64 0): creeper 1 block, zombie 5 blocks. A walk climbs out. ${STAY}`;
  assert.equal((await lineAt(IN_HOLE, { threats: two, world: [["0,63,0", "air"]] })).line, open);
});

test("no line above the hole's floor, beside an opened side, or in another dimension", async () => {
  const opened = [1, 2, 3].map((x) => [`${x},61,0`, "air"] as const);
  for (const [what, position, options] of [
    ["on the scaffold dirt of the climb", { x: 0.5, y: 63, z: 0.5 }, {}],
    ["a side broken open", IN_HOLE, { world: opened }],
    ["a hole of the Nether", IN_HOLE, { hole: { ...HOLE, dimension: "minecraft:the_nether" } }],
    ["a hole of the Nether, sheltering", IN_HOLE, { hole: { ...HOLE, dimension: "minecraft:the_nether" }, step: running({ skill: "dig_shelter", minutes: 1 }) }],
  ] as const) assert.equal((await lineAt(position, options)).line, undefined, what);
});

test("no hole, a hole left behind, or no mob: no line, and no read without a hole around the bot", async () => {
  for (const [what, position, hole] of [["no hole", IN_HOLE, null], ["on the roof", { x: 0.5, y: 64, z: 0.5 }, HOLE], ["far", { x: 20.5, y: 61, z: 0.5 }, HOLE]] as const) {
    const at = await lineAt(position, { hole });
    assert.equal(at.line, undefined, what);
    assert.deepEqual(at.reads, [], what);
  }
  assert.equal((await lineAt(IN_HOLE, { threats: [] })).line, undefined);
});

test("the bed pocket's floor is the hole; a running shelter step reaches a block beside it, a plain step does not", async () => {
  assert.equal((await lineAt({ x: 2.5, y: 61, z: 0.5 })).line, LINE, "pocket cell");
  const diagonal = { x: 1.5, y: 62, z: 1.5 };
  assert.equal((await lineAt(diagonal)).line, undefined);
  assert.equal((await lineAt(diagonal, { step: running({ skill: "dig_shelter", minutes: 1 }) })).line, LINE);
  assert.equal((await lineAt(diagonal, { step: running({ skill: "sleep" }, { shelterPhase: true }) })).line, LINE);
  assert.equal((await lineAt(diagonal, { step: running({ skill: "sleep" }) })).line, undefined, "a sleep that digs no shelter");
  assert.equal((await lineAt(diagonal, { step: running({ skill: "dig_shelter", home: true }) })).line, undefined, "the home shut-in is no hole");
});

const carry: WorkDecision = { kind: "done", summary: "carry on" };
const goHome: WorkDecision = { kind: "step", step: HOME.step, thought: "" };

/** A prompt as the model reads it, from its parts. */
const textOf = (parts: ReturnType<typeof workParts>) => parts.map((part) => (part.before ?? "") + part.render(0)).join("");

test("the work and goal prompts hold the line once, and are byte-equal to today without it", async () => {
  const runtime = shelterRuntime(6_000);
  const base = { persona: testPersona(), snapshot: runtime.snapshot, places: [], areas: [], claims: [], objective: { text: "get logs", requester: null, purpose: null }, steps: [], paused: [] } satisfies WorkInput;
  const plain = textOf(workParts(base));
  assert.equal(textOf(workParts({ ...base, wayOut: undefined })), plain);
  assert.equal(textOf(workParts({ ...base, wayOut: LINE })).replace(`\n${LINE}`, ""), plain);
  const goal = { persona: testPersona(), snapshot: runtime.snapshot, places: [], areas: [], claims: [], opportunities: [], drawn: [], time: [], lately: [], lastFailed: null } as unknown as Parameters<typeof goalParts>[0];
  const goalPlain = textOf(goalParts(goal));
  assert.equal(textOf(goalParts({ ...goal, wayOut: LINE })).replace(`\n${LINE}`, ""), goalPlain);
});

/** An agent whose own work runs `dig_shelter` by day, with a mock server; its model answers come from `answers`. */
function shelteringAgent(clock: FakeClock, tps: number, answers: (input: WorkInput, call: number) => WorkDecision | Promise<WorkDecision>, start: ShelterStart = "step") {
  const server = createFakeServer(clock, { ticksPerSecond: tps, timeOfDay: 11_000 });
  const runtime = shelterRuntime(11_000);
  runtime.snapshot = { ...runtime.snapshot, lastDeath: null, inventory: [...runtime.snapshot.inventory, { name: "arbitrary", count: 1, families: ["bed"] }] };
  const inputs: WorkInput[] = [];
  const tiers = scriptedMind();
  const mind = tiers.mind;
  mind.next = async (input) => { inputs.push(input); return answers(input, inputs.length); };
  const h = { ...setup(clock, { runtime, mind, persona: testPersona({ goal: "stay alive" }) }), chat: tiers.chat };
  const observe = () => {
    runtime.snapshot = { ...runtime.snapshot, clock: { phase: dayPhase(server.timeOfDay), timeOfDay: server.timeOfDay, minutesUntilChange: null, sleeping: false } };
    h.agent["situations"].observe(runtime.snapshot);
  };
  const removeTime = server.onTimePacket(observe);
  const dig: StepDecision = { kind: "step", step: { skill: "dig_shelter", minutes: 5 }, thought: "" };
  // "step" runs the step alone; "advance" through the agent's turn of an ordinary work; "situation" through a question's (a respawn's: a night one ends by day).
  const work = start === "empty" ? undefined! : ordinary(h);
  const sheltering = start === "situation" || start === "empty" ? pushSituation(h.stack, { info: { kind: "respawn", cause: "respawn", raisedAt: 0 }, order: null, told: false }, "respawn", dig) : work;
  if (start === "advance") sheltering.planned = dig;
  // `advance` answers nothing; no test of that way reads the step's run.
  const begin = () => (start === "step" ? h.agent["runner"].runChosenStep(work, dig, runtime.snapshot) : h.agent["advance"](sheltering).then(() => undefined as unknown as StepRun));
  // A question's step waits to be started: a hand-off may come due before it runs.
  let running: Promise<StepRun> | undefined = start === "situation" || start === "empty" ? undefined : begin();
  const run = () => (running ??= begin());
  /** Waits for the hole, then raises one of the questions a running shelter can get (never a night one: it is under cover). */
  const ask = async (kind: "bedtime" | "low_health") => {
    await reaches(clock, () => h.agent["memory"].shelter !== null && runtime.snapshot.position.y === 61);
    if (kind === "bedtime") server.setDayTime(12_600);
    else runtime.snapshot = { ...runtime.snapshot, health: 4 };
    observe();
    await reaches(clock, () => inputs.length >= 1);
  };
  /** Ends the shelter: its minutes run out on the clock, with the world stopped so that no new question is raised, and it looks at its way out. */
  const endShelter = async () => {
    server.stop();
    return clock.settle(run(), 300_000, 15_000);
  };
  const dropped = () => h.situations().filter((event) => event.event === "dropped");
  const close = async () => {
    removeTime();
    server.stop();
    h.agent["stopAll"]();
    await clock.settle(run(), 300_000, 15_000);
    await h.stop();
  };
  return { clock, h, runtime, inputs, work, sheltering, get run() { return run(); }, ask, endShelter, dropped, close, observe, server };
}

/** How a test's shelter is run: the step alone, the agent's turn, or a question's work (with or without ordinary work under it). */
type ShelterStart = "step" | "advance" | "situation" | "empty";

/** One test on a mocked clock, closing its agent on it. */
function clocked(name: string, body: (clock: FakeClock) => Promise<void>): void {
  test(name, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    await body(clock);
  });
}

for (const kind of ["low_health", "bedtime"] as const) {
  clocked(`a ${kind} choice made before the mob came is dropped and asked again with the line`, async (clock) => {
    const a = shelteringAgent(clock, 20, () => goHome);
    try {
      await a.ask(kind);
      await reaches(clock, () => a.h.stack.length === 2 && a.h.stack.at(-1)!.planned !== null);
      const chosen = a.h.stack.at(-1)!;
      assert.equal(chosen.situation!.info.kind, kind);
      assert.equal(a.inputs[0]!.wayOut, undefined, "no mob yet");
      a.runtime.exitAnswer = () => ZOMBIE;
      const run = await a.endShelter();
      assert.equal(run.result.status === "done" && run.result.keptShut, true, run.result.status === "stopped" ? "stopped" : run.result.detail);
      assert.equal(chosen.planned, null, "the blind walk is not run");
      assert.equal(a.dropped().length, 1);
      assert.equal(a.runtime.submitted.some(({ tool, input }) => tool === "navigate" && input.x === 100), false);
      await clock.settle(a.h.agent["advance"](chosen), 20_000);
      assert.equal(a.inputs.length, 2, "the model is asked again");
      assert.equal(a.inputs[1]!.wayOut, LINE);
    } finally { await a.close(); }
  });

  clocked(`a ${kind} choice made with the line shown runs`, async (clock) => {
    const a = shelteringAgent(clock, 20, () => goHome);
    try {
      a.runtime.exitAnswer = () => ZOMBIE;
      await a.ask(kind);
      await reaches(clock, () => a.h.stack.length === 2 && a.h.stack.at(-1)!.planned !== null);
      const chosen = a.h.stack.at(-1)!;
      assert.equal(a.inputs[0]!.wayOut, LINE);
      await a.endShelter();
      assert.notEqual(chosen.planned, null);
      assert.equal(a.dropped().length, 0);
      await clock.settle(a.h.agent["advance"](chosen), 20_000);
      assert.equal(a.inputs.length, 1, "the chosen step runs with no new call");
      assert.equal(a.runtime.submitted.some(({ tool, input }) => tool === "navigate" && input.x === 100), true);
    } finally { await a.close(); }
  });
}

clocked("a question still open when the shelter ends kept is asked again before its answer is used", async (clock) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const a = shelteringAgent(clock, 20, async (_input, call) => { if (call === 1) await gate; return goHome; });
  try {
    await a.ask("low_health");
    a.runtime.exitAnswer = () => ZOMBIE;
    await a.endShelter();
    release();
    await reaches(clock, () => a.inputs.length === 2);
    await clock.settle(a.h.agent["situations"].settled(), 20_000);
    assert.equal(a.inputs[1]!.wayOut, LINE);
    assert.equal(a.inputs[1]!.situation!.running, null, "the ended shelter is not said to run");
    assert.equal(a.inputs[1]!.situation!.view.facts.some((fact) => fact.includes("is running")), false);
    assert.equal(a.h.stack.filter((work) => work.situation !== null).length, 1, "only the second answer is taken");
  } finally { release(); await a.close(); }
});

clocked("a hole kept shut while the question reads its way out asks again before any walk", async (clock) => {
  const a = shelteringAgent(clock, 20, () => goHome);
  try {
    let reads = 0;
    a.runtime.exitThreats = async () => {
      if (++reads > 1) return ZOMBIE;
      a.h.agent["situations"].shelterKeptShut();
      return [];
    };
    await a.ask("low_health");
    await reaches(clock, () => a.inputs.length === 2);
    assert.equal(a.inputs[1]!.wayOut, LINE);
  } finally { await a.close(); }
});

clocked("a hole kept shut while a bedtime answer reads the status drops the blind walk", async (clock) => {
  let held: ReturnType<ReturnType<typeof shelterRuntime>["holdNextStatus"]> | undefined;
  const a = shelteringAgent(clock, 20, () => { held = a.runtime.holdNextStatus(); return goHome; });
  try {
    await a.ask("bedtime");
    await clock.settle(held!.started, 20_000);
    a.h.agent["situations"].shelterKeptShut();
    held!.release();
    await reaches(clock, () => a.dropped().length === 1);
    assert.equal(a.h.stack.at(-1)!.planned, null);
  } finally { held?.release(); await a.close(); }
});

clocked("at bedtime with a carried bed the stay the line names is a choice", async (clock) => {
  const a = shelteringAgent(clock, 20, () => ({ kind: "step", step: { skill: "dig_shelter", minutes: 5 }, thought: "" }));
  try {
    a.runtime.exitAnswer = () => ZOMBIE;
    await a.ask("bedtime");
    await reaches(clock, () => a.h.stack.length === 2);
    assert.equal(a.h.stack.at(-1)!.planned?.step.skill, "dig_shelter");
    assert.equal(a.h.situations().filter((event) => event.event === "refused").length, 0);
    assert.equal(a.inputs[0]!.situation!.view.hidden.some((entry) => entry.startsWith("dig an emergency shelter here")), false);
    // In its own hole nothing is dug, so the offer is worded as the stay it is.
    assert.deepEqual(a.inputs[0]!.situation!.view.options.filter(({ form }) => form === SHELTER_FORM), [{ label: "stay in your hole until day", form: SHELTER_FORM }]);
  } finally { await a.close(); }
});

// A menu that already lists the plain dig (a bot with no bed) has that offer reworded where it stands.
test("at night a listed dig is worded as the stay in its place; by day the menu is left", () => {
  const dig = { label: "dig an emergency shelter here", form: SHELTER_FORM };
  const other = { label: "go home", form: "other" };
  const view = { home: null, facts: [], kept: [], weigh: [], options: [dig, other], hidden: [] };
  const clockAt = (timeOfDay: number) => ({ clock: { phase: dayPhase(timeOfDay), timeOfDay, minutesUntilChange: null, sleeping: false } });
  assert.deepEqual(withStay(view, clockAt(13_000)).options, [{ label: "stay in your hole until day", form: SHELTER_FORM }, other]);
  assert.deepEqual(withStay(view, clockAt(6_000)).options, [dig, other]);
});

// The listed form, run as the model picks it: a stay begun at night waits for day.
clocked("at bedtime the listed form of the stay is accepted and digs nothing", async (clock) => {
  const a = shelteringAgent(clock, 20, () => ({ kind: "step", step: { skill: "dig_shelter" }, thought: "" }));
  try {
    a.runtime.exitAnswer = () => ZOMBIE;
    await a.ask("bedtime");
    await reaches(clock, () => a.h.stack.length === 2 && a.h.stack.at(-1)!.planned !== null);
    const chosen = a.h.stack.at(-1)!;
    await a.endShelter();
    const dug = a.runtime.submitted.filter(({ tool, input }) => tool === "raw_action" && input.operation === "dig").length;
    const advancing = a.h.agent["advance"](chosen);
    // It waits in the hole as a shelter begun at night does; then day comes.
    await reaches(clock, () => chosen.running !== null);
    await clock.advance(60_000, 1_000);
    a.runtime.snapshot = { ...a.runtime.snapshot, clock: { phase: "day", timeOfDay: 1_000, minutesUntilChange: null, sleeping: false } };
    await clock.settle(advancing, 300_000, 1_000);
    assert.equal(chosen.steps.length, 1);
    assert.doesNotMatch(JSON.stringify(chosen.steps), /SHELTER_NO_NIGHT/u);
    // Kept shut beside the zombie: nothing was dug by the stay.
    assert.equal(a.runtime.submitted.filter(({ tool, input }) => tool === "raw_action" && input.operation === "dig").length, dug);
  } finally { await a.close(); }
});

// By day `dig_shelter` without minutes is refused [SHELTER_NO_NIGHT], so the menu lists no stay; the line gives the form.
clocked("by day the menu lists no stay the skill refuses, and the line's form with minutes is accepted", async (clock) => {
  const a = shelteringAgent(clock, 20, () => ({ kind: "step", step: { skill: "dig_shelter", minutes: 1 }, thought: "" }));
  try {
    a.runtime.exitAnswer = () => ZOMBIE;
    await a.ask("low_health");
    await reaches(clock, () => a.h.stack.length === 2 && a.h.stack.at(-1)!.planned !== null);
    const view = a.inputs[0]!.situation!.view;
    assert.deepEqual(view.options.filter(({ form }) => form === SHELTER_FORM), []);
    assert.equal(view.hidden.some((entry) => entry.startsWith("dig an emergency shelter here")), false);
    assert.equal(view.withheld?.some(({ form }) => form === SHELTER_FORM) ?? false, false);
    assert.equal(a.h.situations().filter((event) => event.event === "refused").length, 0);
    const chosen = a.h.stack.at(-1)!;
    await a.endShelter();
    await clock.settle(a.h.agent["advance"](chosen), 120_000, 1_000);
    assert.equal(chosen.steps.length, 1);
    assert.doesNotMatch(JSON.stringify(chosen.steps), /SHELTER_NO_NIGHT/u);
  } finally { await a.close(); }
});

// The hole is kept with its dimension, and the note read back after a restart has it still.
clocked("the remembered hole is kept with its dimension, through its note", async (clock) => {
  const a = shelteringAgent(clock, 20, () => carry);
  try {
    // The status reading every step of the agent records before it runs (`step-runner.ts` `recordReading`).
    a.h.agent["memory"].notePosition(a.runtime.snapshot.position, a.runtime.snapshot.dimension, 0);
    await reaches(clock, () => a.h.agent["memory"].shelter !== null);
    const hole = a.h.agent["memory"].shelter!;
    assert.equal(hole.dimension, "minecraft:overworld");
    const read = parseMemory(memoryNote({ kind: "shelter", hole }).context);
    assert.deepEqual(read, { kind: "shelter", hole });
  } finally { await a.close(); }
});

clocked("a sleep in its bed shelter that keeps its hole shut drops the choice and asks with the line", async (clock) => {
  const a = shelteringAgent(clock, 20, () => goHome);
  try {
    await reaches(clock, () => a.h.agent["memory"].shelter !== null && a.runtime.snapshot.position.y === 61);
    a.h.agent["stopAll"]();
    await clock.settle(a.run, 60_000);
    a.runtime.failures.sleep = "[BED_NO_SAFE_ZONE] refused here";
    a.server.setDayTime(12_100); // evening, before the bed window
    a.observe();
    const work = ordinary(a.h);
    const run = a.h.agent["runner"].runChosenStep(work, { kind: "step", step: { skill: "sleep" }, thought: "" }, a.runtime.snapshot);
    // Its own hole goes under the one just left.
    await reaches(clock, () => work.running?.shelterPhase === true && a.h.agent["memory"].shelter?.y === 61 && a.runtime.snapshot.position.y === 58);
    a.runtime.snapshot = { ...a.runtime.snapshot, health: 4 };
    a.observe();
    await reaches(clock, () => a.h.stack.length === 2);
    const chosen = a.h.stack.at(-1)!;
    a.runtime.exitAnswer = () => ZOMBIE;
    a.server.setDayTime(23_459);
    a.observe();
    const ended = await clock.settle(run, 300_000, 15_000);
    assert.equal(ended.result.status === "done" && ended.result.keptShut, true, ended.result.status === "stopped" ? "stopped" : ended.result.detail);
    assert.equal(chosen.planned, null);
    // The fixture places every roof at 0 63 0; the lower hole's roof cell is set as the game would hold it.
    a.runtime.world.set("0,60,0", "dirt");
    await clock.settle(a.h.agent["advance"](chosen), 20_000);
    assert.equal(a.inputs.at(-1)!.wayOut, LINE.replace("(0 64 0)", "(0 61 0)"));
  } finally { await a.close(); }
});

clocked("a hand-off put under a waiting choice leaves the drop to the choice", async (clock) => {
  const a = shelteringAgent(clock, 20, () => goHome);
  try {
    await a.ask("low_health");
    await reaches(clock, () => a.h.stack.length === 2);
    const chosen = a.h.stack.at(-1)!;
    pushHandoff(a.h.stack, newWork({ text: "give Vex 1 dirt", requester: null, purpose: null, handoff: { kind: "give", tradeId: "t1", partner: "Vex", items: [{ item: "dirt", count: 1 }] } }));
    assert.equal(a.h.stack.at(-1), chosen, "the hand-off waits below the situation");
    a.runtime.exitAnswer = () => ZOMBIE;
    await a.endShelter();
    assert.equal(chosen.planned, null);
    assert.equal(a.dropped().length, 1);
  } finally { await a.close(); }
});

clocked("an order taken over a shelter is asked with the line, and the choice it replaced is dropped once", async (clock) => {
  const a = shelteringAgent(clock, 20, (_input, call) => (call === 1 ? goHome : carry));
  try {
    await a.ask("low_health");
    await reaches(clock, () => a.h.stack.length === 2);
    a.runtime.exitAnswer = () => ZOMBIE;
    (a.h.agent as unknown as { take(objective: Work["objective"]): void }).take({ text: "come here", requester: "Steve", purpose: null });
    const run = await clock.settle(a.run, 300_000, 15_000);
    assert.equal(a.dropped().length, 1, "by the order, not a second time at the shelter's end");
    const order = a.h.stack.at(-1)!;
    assert.equal(order.objective.requester, "Steve");
    assert.equal(run.result.status === "done" && run.result.keptShut, true, "the shelter under the order's work runs on to its own end");
    await clock.settle(a.h.agent["advance"](order), 20_000);
    assert.equal(a.inputs.at(-1)!.wayOut, LINE);
  } finally { await a.close(); }
});

clocked("an order that cuts the shelter is asked with the line, and its step runs", async (clock) => {
  const a = shelteringAgent(clock, 20, () => goHome);
  try {
    await reaches(clock, () => a.h.agent["memory"].shelter !== null && a.runtime.snapshot.position.y === 61);
    a.runtime.exitAnswer = () => ZOMBIE;
    (a.h.agent as unknown as { take(objective: Work["objective"]): void }).take({ text: "come here", requester: "Steve", purpose: null });
    assert.equal((await clock.settle(a.run, 60_000)).result.status, "stopped");
    await clock.settle(a.h.agent["advance"](a.h.stack.at(-1)!), 60_000);
    assert.equal(a.inputs[0]!.wayOut, LINE);
    assert.equal(a.runtime.submitted.some(({ tool, input }) => tool === "navigate" && input.x === 100), true);
    assert.equal(a.dropped().length, 0);
  } finally { await a.close(); }
});

for (const end of ["death", "stop"] as const) {
  clocked(`${end} before the shelter ends stops it, and no choice is dropped for the way out`, async (clock) => {
    const a = shelteringAgent(clock, 20, () => goHome);
    try {
      await a.ask("low_health");
      await reaches(clock, () => a.h.stack.length === 2);
      a.runtime.exitAnswer = () => ZOMBIE;
      if (end === "death") { a.runtime.die("Zombie"); a.observe(); } else a.h.agent["stopAll"]();
      await flush();
      const run = await a.endShelter();
      if (end === "stop") assert.equal(run.result.status, "stopped");
      assert.equal(a.dropped().filter((event) => "detail" in event && event.detail?.includes("way out")).length, 0);
    } finally { await a.close(); }
  });
}

clocked("the goal call from a hole with a mob at its exit carries the line", async (clock) => {
  const a = shelteringAgent(clock, 20, () => carry);
  try {
    a.runtime.exitAnswer = () => ZOMBIE;
    await reaches(clock, () => a.h.agent["memory"].shelter !== null && a.runtime.snapshot.position.y === 61);
    a.h.agent["stopAll"]();
    await clock.settle(a.run, 60_000);
    const asked: (string | undefined)[] = [];
    a.h.agent["options"].mind.chooseObjective = async (input) => { asked.push(input.wayOut); return { text: "wait for day", purpose: null }; };
    await clock.settle(pickOwnObjective(a.h.agent["ownObjective"]), 60_000);
    assert.deepEqual(asked, [LINE]);
  } finally { await a.close(); }
});

clocked("the chat prompt carries no way-out line", async (clock) => {
  const a = shelteringAgent(clock, 20, () => carry);
  try {
    a.runtime.exitAnswer = () => ZOMBIE;
    await reaches(clock, () => a.h.agent["memory"].shelter !== null && a.runtime.snapshot.position.y === 61);
    a.h.chat.reply({ spoken_to: ["Steve"], say: "hi", route: "talk", request: "" });
    await clock.settle(a.h.agent.handle({ username: "Steve", channel: "chat", message: "n1 hello", addressed: true }), 20_000);
    assert.equal(a.h.chat.requests.length, 1);
    assert.equal(a.h.chat.requests[0]!.map((turn) => turn.content).join("\n").includes("From your way out"), false);
  } finally { await a.close(); }
});

// A trade that comes due does not walk the bot out of its shelter (plan 2027-01-02-level7-round1-review-fixes Task 6, nights S3).
const GIVE: Handoff = { kind: "give", tradeId: "t1", partner: "Vex", items: [{ item: "dirt", count: 1 }] };
const due = (a: ReturnType<typeof shelteringAgent>) => (a.h.agent as unknown as { takeHandoff(h: Handoff): void }).takeHandoff(GIVE);
const onStack = (a: ReturnType<typeof shelteringAgent>) => a.h.stack.map((work) => (work.objective.handoff !== undefined ? "handoff" : work.situation !== null ? "situation" : "work"));
const walks = (a: ReturnType<typeof shelteringAgent>) => a.runtime.submitted.filter(({ tool }) => tool === "navigate").length;
/** The hand-off's turn, as the work loop gives it one when it is on top. Its trade is unknown: run, it ends "already handed over". */
const turn = (a: ReturnType<typeof shelteringAgent>) => {
  const work = a.h.stack.at(-1)!;
  return a.clock.settle(handoffStep(a.h.agent["tradeHost"], work, work.objective.handoff!), 20_000);
};
const inHole = (a: ReturnType<typeof shelteringAgent>) => reaches(a.clock, () => a.h.agent["memory"].shelter !== null && a.runtime.snapshot.position.y === 61);

for (const tps of [20, 10] as const) {
  clocked(`a hand-off due in a shelter waits below it and starts when the shelter ends with no mob (${tps} tps)`, async (clock) => {
    const a = shelteringAgent(clock, tps, () => carry, "advance");
    try {
      await inHole(a);
      due(a);
      assert.deepEqual(onStack(a), ["handoff", "work"]);
      assert.equal(a.work.running?.controller.signal.aborted, false, "the shelter runs on");
      await a.endShelter();
      assert.deepEqual(onStack(a), ["work", "handoff"]);
    } finally { await a.close(); }
  });
}

for (const dueWhen of ["in the shelter", "after it ended"] as const) {
  clocked(`a mob at the exit, a hand-off due ${dueWhen}: its turn leaves the next step to the model, after that step too, and it runs once the mob left`, async (clock) => {
    const a = shelteringAgent(clock, 20, () => carry, "advance");
    try {
      await inHole(a);
      a.runtime.exitAnswer = () => ZOMBIE;
      if (dueWhen === "in the shelter") due(a);
      await a.endShelter();
      if (dueWhen === "after it ended") due(a);
      assert.deepEqual(onStack(a), ["work", "handoff"]);
      const before = walks(a);
      await turn(a);
      assert.deepEqual(onStack(a), ["handoff", "work"]);
      // The model's next step in the hole: the hand-off comes up after it, and leaves the turn to the model again.
      a.work.planned = { kind: "step", step: { skill: "wait", seconds: 1 }, thought: "" };
      await clock.settle(a.h.agent["advance"](a.work), 20_000);
      await turn(a);
      assert.deepEqual(onStack(a), ["handoff", "work"]);
      assert.equal(walks(a), before, "nothing walked out");
      a.runtime.exitAnswer = () => [];
      a.work.planned = { kind: "step", step: { skill: "wait", seconds: 1 }, thought: "" };
      await clock.settle(a.h.agent["advance"](a.work), 20_000);
      await turn(a);
      assert.deepEqual(onStack(a), ["work"], "the hand-off ran and is over");
    } finally { await a.close(); }
  });
}

clocked("a situation stops the shelter: the hand-off is next after the stopped step, and its turn runs before the resumed work", async (clock) => {
  const a = shelteringAgent(clock, 20, () => carry, "advance");
  try {
    await inHole(a);
    due(a);
    a.work.step!.abort(SITUATION_STOP);
    await clock.settle(a.run, 60_000);
    assert.deepEqual(onStack(a), ["work", "handoff"]);
    await turn(a);
    assert.deepEqual(onStack(a), ["work"], "the hand-off ran and is over");
  } finally { await a.close(); }
});

clocked("a player's order cancels the shelter: the hand-off does not rise above the order", async (clock) => {
  const a = shelteringAgent(clock, 20, () => carry, "advance");
  try {
    await inHole(a);
    due(a);
    assert.equal(a.work.running?.controller.signal.aborted, false);
    (a.h.agent as unknown as { take(objective: Work["objective"]): void }).take({ text: "come here", requester: "Steve", purpose: null });
    await clock.settle(a.run, 60_000);
    assert.deepEqual(a.h.stack.map((work) => work.objective.requester ?? (work.objective.handoff === undefined ? "own" : "handoff")), ["own", "handoff", "Steve"]);
  } finally { await a.close(); }
});

/** A trade's give due for the bot's own goal, as a hand-off (`pushHandoff`). */
const shelterGive = () => newWork({ text: "give Vex 1 dirt", requester: null, purpose: null, handoff: { kind: "give", tradeId: "t1", partner: "Vex", items: [{ item: "dirt", count: 1 }] } });

test("a give due in a shelter, then an order, then a stopped shelter step: the give is next after the order", async () => {
  const own = newWork({ text: "own goal", requester: null, purpose: null });
  const stack: Work[] = [own];
  own.running = { step: { skill: "dig_shelter", minutes: 5 }, controller: new AbortController() };
  pushHandoff(stack, shelterGive());
  pushAbove(stack, newWork({ text: "order", requester: "Steve", purpose: null }));
  own.running = null;
  await runStepOver(stack, own, async () => ({ result: { status: "stopped" } as const }));
  stack.pop(); // the order is over: nobody shelters now
  assert.equal(stack.at(-1)!.objective.text, "give Vex 1 dirt");
});

test("a give held back for a mob at the way out takes its turn after a stopped step too", async () => {
  const own = newWork({ text: "own goal", requester: null, purpose: null });
  const held = shelterGive();
  const stack: Work[] = [own, held];
  assert.equal(waitBelowOrdinary(stack, held), true);
  await runStepOver(stack, own, async () => ({ result: { status: "stopped" } as const }));
  assert.equal(stack.at(-1), held);
});

test("a shelter step that throws (a body restart) raises its waiting give as a finished step does", async () => {
  const own = newWork({ text: "own goal", requester: null, purpose: null });
  const stack: Work[] = [own];
  own.running = { step: { skill: "dig_shelter", minutes: 5 }, controller: new AbortController() };
  pushHandoff(stack, shelterGive());
  own.running = null;
  await assert.rejects(runStepOver(stack, own, async () => { throw new Error("BodyDown"); }), /BodyDown/);
  assert.equal(stack.at(-1)!.objective.text, "give Vex 1 dirt");
});

for (const dueBefore of [false, true]) {
  clocked(`a question's shelter, a hand-off due ${dueBefore ? "before its step begins" : "in it"}: next in line under the question, and kept shut it goes below the ordinary work`, async (clock) => {
    const a = shelteringAgent(clock, 20, () => carry, "situation");
    try {
      if (dueBefore) due(a);
      a.runtime.exitAnswer = () => ZOMBIE;
      void a.run;
      await inHole(a);
      if (!dueBefore) due(a);
      await a.endShelter();
      assert.deepEqual(onStack(a), ["work", "handoff", "situation"]);
      a.h.stack.pop(); // the question is answered and over
      await turn(a);
      assert.deepEqual(onStack(a), ["handoff", "work"]);
    } finally { await a.close(); }
  });
}

// With nothing under it the hand-off cannot wait: it is cut, which each kind of hand-off takes up again.
for (const [handoff, ended] of [
  [GIVE, ["handoffCut", "t1"]],
  [{ kind: "collect", tradeId: "t1", items: [{ item: "dirt", count: 1 }] }, ["handoffCut", "t1"]],
  [{ kind: "await", tradeId: "t1", partner: "Vex" }, ["awaitEnded", "t1"]],
  [{ kind: "fetch", tradeId: "t1", chest: { x: 1, y: 64, z: 1 }, items: [{ item: "dirt", count: 1 }] }, ["fetchEnded", "dropped"]],
] as const) {
  clocked(`a ${handoff.kind} with no other work, kept shut: it leaves the stack as a cut one`, async (clock) => {
    const a = shelteringAgent(clock, 20, () => carry, "empty");
    try {
      const told: unknown[][] = [];
      const trades = a.h.agent["relations"]!.trades;
      for (const name of ["handoffCut", "awaitEnded", "fetchEnded"] as const) trades[name] = (first: string) => { told.push([name, first]); };
      a.runtime.exitAnswer = () => ZOMBIE;
      void a.run;
      await inHole(a);
      (a.h.agent as unknown as { takeHandoff(h: Handoff): void }).takeHandoff(handoff);
      await a.endShelter();
      a.h.stack.splice(a.h.stack.findIndex((work) => work.situation !== null), 1);
      await turn(a);
      assert.deepEqual(a.h.stack, []);
      assert.deepEqual(told, [ended]);
    } finally { await a.close(); }
  });
}

// The trade's own clock runs while the give waits: the answer is the one any late give gets.
test("the trade's deadline passes while it is shut in: the trade is cancelled, nothing walks or is tossed", onClock(async (clock, scope) => {
  const runtime = tradingRuntime();
  const { agent, chat, action } = agentFor(scope, runtime);
  const release = action.hold();
  try {
    const stack = (agent as unknown as { stack: Work[] }).stack;
    const shelter = newWork({ text: "shelter", requester: null, purpose: null });
    shelter.running = { step: { skill: "dig_shelter" }, controller: new AbortController() };
    stack.push(shelter);
    chat.reply(ACCEPT);
    await clock.settle(agent.handle(say("Theo", "Ayla, 5 iron_ingot for your 5 bread?")), 20_000);
    await clockUntil(clock, () => stack.some((work) => work.objective.handoff !== undefined));
    assert.equal(stack.at(-1), shelter, "the give waits below the shelter");
    clock.stepWallClock(60 * MIN);
    await clockUntil(clock, () => heldTrade(agent)?.state === "cancelled", 60_000);
    // The shelter over, the give comes up: it finds its trade ended.
    stack.splice(stack.indexOf(shelter), 1);
    release();
    await clockUntil(clock, () => !stack.some((work) => work.objective.handoff !== undefined), 60_000);
    assert.equal(runtime.submitted.some(({ tool }) => tool === "drop_item" || tool === "navigate"), false);
  } finally { release(); }
}));
