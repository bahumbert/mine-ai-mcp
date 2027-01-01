// The step runner: house claims through its persona-bound model callback, what a skill's context holds, and the evidence sealed for each journal entry.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { collectBlockResultSchema, type CollectCaves } from "#src/actions/collect-block/contract.ts";
import { describeStep, stepSchema, type Step } from "../actions.ts";
import { TradeBoard } from "../relations/board.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import type { AgentOptions } from "../agent.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { BrainEvent } from "../brain-log.ts";
import { houseBox } from "../building/house-site.ts";
import { planTemplate, styleOrDefault } from "../building/plan.ts";
import { classicTemplate } from "../building/templates.ts";
import { recallWallBuilt } from "../apart-notes.ts";
import { memoryNote, type KnownHerd } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { TillFacts } from "../farming/site.ts";
import { knowing, MobsLoadAt, refusedBuild } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime, scriptedMind, SMALL_MEDIEVAL_HOUSE, testPersona, until, vanillaItemFamilies } from "../testing.ts";
import { AgentMemory } from "./agent-memory.ts";
import { FailedSteps } from "./failed-steps.ts";
import { GameFacts } from "./game-facts.ts";
import { herdsOf, learnHerd } from "./herd-store.ts";
import { recordOf, StepRunner } from "./step-runner.ts";
import { partLeft } from "./order-end.ts";
import { orderCheckRuns, workGoesOn } from "../order-end-check.ts";
import { orderCheckLine } from "../order-check.ts";
import { stepRunnerFor, TRADE_STEP_HOOKS } from "./agent-fixtures.test.ts";
import { errandOf, give, LOG, MIN } from "../village/errand-fixtures.test.ts";
import type { ExploreOutcome, SkillContext } from "../skills.ts";
import { VillageBoard } from "../village/board.ts";
import type { HelpHost } from "../village/help.ts";
import { neededWork, pushSituation } from "./stack.ts";
import { AgentRelations } from "../relations/agent-relations.ts";
import { BodyDown } from "../body-down.ts";
import { BodyStopped } from "../runtime-stopped.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { newWork, SET_ASIDE, type SituationState, type StepDecision, type StepRun, type Work } from "./work.ts";

const WALL = { kind: "step", thought: "", step: { skill: "build", structure: "wall", template: "stone-wall", x: 10, y: 64, z: 3, facing: "east" } } as const;
const TESTER = { username: "Tester", position: { x: 6.46, y: 69, z: -13.49 } };

/** The wall of build-occupied.test.ts sent `sends` times for an own objective, each send refused for the body in its cell. */
async function sendRefusedWall(players: FakeRuntime["snapshot"]["players"], sends: number) {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 41 }], players };
  runtime.blockTags = { air: ["air"], ...runtime.blockTags };
  const { runner, failedSteps } = stepRunnerFor(runtime);
  const work = newWork({ text: "build a wall", requester: null, purpose: "building" });
  for (let send = 0; send < sends; send += 1) {
    runtime.failNext.build_structure = refusedBuild([{ x: 6, y: 69, z: -14, detail: "overlaps an entity", cause: "entity" }]);
    const snapshot = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, WALL, snapshot), 1_000);
    await clock.settle(runner.recordStep(work, WALL, run, snapshot), 1_000);
  }
  return { work, earlier: failedSteps.earlier(await runtime.status()) };
}

test("a stopped step's record keeps what the step had given up, after the words of whatever stopped it", () => {
  const record = (result: StepRun["result"], end: Partial<StepRun> = {}) => recordOf("move_things", { result, stalled: null, died: null, ...end } as StepRun).detail;
  const gaveUp = { status: "stopped", gaveUp: "released 1 plot" } as const;
  assert.equal(record({ status: "stopped" }), SET_ASIDE);
  assert.equal(record(gaveUp), `${SET_ASIDE}; released 1 plot`);
  assert.equal(record(gaveUp, { died: "you died" }), "you died; released 1 plot");
  assert.equal(record(gaveUp, { stalled: "nothing gained" }), "nothing gained; released 1 plot");
});

test("a build refused only for a player in its cell stays out of the failed-step memory; the objective keeps its records", async () => {
  const { work, earlier } = await sendRefusedWall([TESTER], 3);
  assert.deepEqual(earlier, []);
  assert.deepEqual(work.steps.map((record) => record.outcome), ["failed", "failed", "failed"]);
  for (const record of work.steps) assert.match(record.detail, /Tester stands in a cell of it/u);
  assert.equal(work.steps[1]!.detail, work.steps[2]!.detail);
});

test("a build refused for a mob in its cell is remembered, each failure counted", async () => {
  const { earlier } = await sendRefusedWall([], 2);
  assert.deepEqual(earlier.map(({ step, count }) => ({ step, count })), [{ step: describeStep(WALL.step), count: 2 }]);
});

test("a stalled step's record is the stall's, so it is remembered whatever reason the skill gave", async () => {
  const runtime = new FakeRuntime();
  const { runner, failedSteps } = stepRunnerFor(runtime);
  const snapshot = await runtime.status();
  await runner.recordStep(newWork({ text: "build a wall", requester: null, purpose: "building" }), WALL,
    { label: "build wall", result: { status: "failed", detail: "cancelled", reason: "player_in_cell" }, started: monotonicNow(), actions: [], phases: [], after: null, stalled: "nothing gained", died: null }, snapshot);
  assert.deepEqual(failedSteps.earlier(snapshot).map(({ detail }) => detail), ["nothing gained"]);
});

test("a step's record names what its build says came down and is not back", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 41 }] };
  runtime.blockTags = { air: ["air"], ...runtime.blockTags };
  runtime.succeedNext.build_structure = { result: { structure: { fallen: { restored: 0, left: [{ x: 2, y: 64, z: 0, block: "torch", reason: "block_not_carried" }], leftCount: 1 } } } };
  const { runner } = stepRunnerFor(runtime);
  const work = newWork({ text: "build a wall", requester: null, purpose: "building" });
  const run = await clock.settle(runner.runChosenStep(work, WALL, await runtime.status()), 1_000);
  assert.ok(run.result.status !== "stopped");
  assert.match(run.result.detail, /came down when the block holding it was dug, and is not back: torch at 2 64 0 \(block_not_carried\)/u);
});

for (const throws of [false, true]) test(`a house claim uses the persona's sign model${throws ? "; its failure keeps the owner line" : ""}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_sign", count: 1 }] };
  runtime.blockTags = { ...runtime.blockTags, air: ["air", "replaceable"] };
  // Script the later server read: FakeRuntime's synthetic place_sign result does not update its text (T12).
  runtime.succeedEffects.place_sign = (input) => {
    runtime.signs = [{ position: { x: Number(input.x), y: Number(input.y), z: Number(input.z) }, block: "oak_sign", known: true,
      front: ["Ayla", "", "", ""], back: ["", "", "", ""] }];
  };
  runtime.blockTags = { ...runtime.blockTags, oak_sign: ["standing_signs"] };
  const persona = testPersona();
  const mind = scriptedMind().mind;
  let calls = 0;
  mind.signLines = async (input, signal) => {
    assert.deepEqual(input.persona, persona); // the runner's own copy (`stepRunnerFor` builds it with `testPersona`)
    assert.equal(input.occasion, "claim");
    assert.equal(input.owner, "Ayla");
    assert.equal(signal.aborted, false);
    calls += 1;
    if (throws) throw new Error("model unavailable");
    return ["Welcome home"];
  };
  const { runner, body } = stepRunnerFor(runtime, persona, mind);
  const work = newWork({ text: "build a house", requester: null, purpose: "building" });
  const run = await clock.settle(runner.runChosenStep(work, { kind: "step", thought: "", step: { skill: "build", structure: "house", size: "small" } }, await runtime.status()), 1_000);
  assert.equal(run.result.status, "done");
  assert.equal(calls, 1);
  assert.deepEqual(runtime.submitted.find(({ tool }) => tool === "place_sign")?.input.lines, throws ? ["Ayla"] : ["Ayla", "Welcome home"]);
  assert.equal(work.step, null);
  assert.equal(body.onAction, null);
});

// The skill is the step's whatever its outcome (plan a8 T39: `workGoesOn` closes a step that went on by a later one of the same skill).
test("a step's record keeps what its result says of the job and the site, and a death, a stall or a stop keeps neither; every record keeps the skill", async () => {
  const runtime = new FakeRuntime();
  const { runner } = stepRunnerFor(runtime);
  const snapshot = await runtime.status();
  const decision = { kind: "step", thought: "", step: { skill: "build", structure: "house", size: "small" } } as const;
  const part = { status: "done", detail: "stages 1-1 are built", goesOn: "stage 1", site: "0,64,2" } as const;
  const kept = async (run: Partial<Parameters<StepRunner["recordStep"]>[2]>) => {
    const record = await runner.recordStep(newWork({ text: "build a house", requester: null, purpose: "building" }), decision,
      { label: "build house", result: part, started: monotonicNow(), actions: [], phases: [], after: null, stalled: null, died: null, ...run }, snapshot);
    return { goesOn: record?.goesOn, site: record?.site, skill: record?.skill };
  };
  const neither = { goesOn: undefined, site: undefined, skill: "build" }; // a death or a stop is interrupted, a stall failed: the skill stays
  assert.deepEqual(await kept({}), { goesOn: "stage 1", site: "0,64,2", skill: "build" });
  assert.deepEqual(await kept({ result: { status: "failed", detail: "missing 1 oak_sign", site: "0,64,2" } }), { goesOn: undefined, site: "0,64,2", skill: "build" });
  assert.deepEqual(await kept({ died: "you died" }), neither);
  assert.deepEqual(await kept({ result: { status: "failed", detail: "cancelled", site: "0,64,2" }, stalled: "nothing gained" }), neither);
  assert.deepEqual(await kept({ result: { status: "stopped" } }), neither);
});

// Plan 2026-12-28-fix-missing-words Task 2: a done `store_items` with `noFreeCell` (the bed stood after a chest with no free cell) keeps the mark like a failed one.
test("a done store_items with noFreeCell keeps the no-free-cell mark; a plain done store keeps nothing", async () => {
  const runtime = new FakeRuntime();
  const { runner, memory } = stepRunnerFor(runtime);
  const snapshot = await runtime.status();
  const decision = { kind: "step" as const, thought: "", step: { skill: "store_items" as const, items: [{ item: "cobblestone" }] } };
  let kept = 0;
  memory.keepNoFreeCell = () => { kept += 1; };
  const record = (result: Parameters<StepRunner["recordStep"]>[2]["result"]) => runner.recordStep(newWork({ text: "store the cobblestone", requester: null, purpose: "storing" }), decision,
    { label: "store items", result, started: monotonicNow(), actions: [], phases: [], after: null, stalled: null, died: null }, snapshot);
  await record({ status: "done", detail: "stored 3 cobblestone; your bed is still in your bag", partly: true, noFreeCell: true });
  assert.equal(kept, 1, "a done store with no free cell keeps the mark");
  await record({ status: "done", detail: "stored 3 cobblestone" });
  assert.equal(kept, 1, "a plain done store keeps nothing");
});

test("the step journal keeps the goesOn and whole of a done result; a death or a failure after a stall journals no goesOn, and a done result without them journals neither key", async () => {
  const entries: BrainEvent[] = [];
  const runtime = new FakeRuntime();
  const { runner } = stepRunnerFor(runtime, testPersona(), scriptedMind().mind, (entry) => entries.push(entry));
  const snapshot = await runtime.status();
  const decision = { kind: "step", thought: "", step: { skill: "build", structure: "house", size: "small" } } as const;
  const part = { status: "done", detail: "stages 1-1 are built", goesOn: "stage 1", site: "0,64,2" } as const;
  const recorded = async (run: Partial<Parameters<StepRunner["recordStep"]>[2]>) => {
    entries.length = 0;
    const record = await runner.recordStep(newWork({ text: "build a house", requester: null, purpose: "building" }), decision,
      { label: "build house", result: part, started: monotonicNow(), actions: [], phases: [], after: null, stalled: null, died: null, ...run }, snapshot);
    const entry = entries.find((event) => event.kind === "step");
    assert.ok(entry?.kind === "step", "one step entry is journaled");
    return { record, entry };
  };
  // A done result that goes on: the journal keeps its goesOn, as the returned record does.
  const done = await recorded({});
  assert.equal(done.entry.goesOn, "stage 1");
  // A stall does not turn a done result failed, so the journal keeps the same goesOn as the record.
  const stalled = await recorded({ stalled: "nothing gained" });
  assert.equal(stalled.record?.outcome, "done");
  assert.equal(stalled.entry.goesOn, "stage 1");
  assert.equal(stalled.entry.goesOn, stalled.record?.goesOn);
  // A done result without goesOn journals no goesOn key at all.
  const plain = await recorded({ result: { status: "done", detail: "built" } });
  assert.equal("goesOn" in plain.entry, false);
  // A death, a failure after a stall, and a stop journal no goesOn key.
  assert.equal("goesOn" in (await recorded({ died: "you died" })).entry, false);
  assert.equal("goesOn" in (await recorded({ result: { status: "failed", detail: "cancelled" }, stalled: "nothing gained" })).entry, false);
  assert.equal(plain.entry.purpose, "building");
  assert.equal(plain.entry.outcome, "done");
  // A done whole result journals whole: true (plan 2026-12-26-l7-goal-end Task 1); a done result without it journals no whole key.
  const whole = await recorded({ result: { status: "done", detail: "the house is finished", whole: true } });
  assert.equal(whole.entry.whole, true);
  assert.equal("whole" in plain.entry, false);
});

// A done result that says nothing of the job is left carries `whole` to its record (plan 2026-12-26-l7-goal-end Task 1): an own goal's end check reads it.
test("recordOf copies whole from a done result; a died, failed or part-done record has none, and a whole result with leftOpen has none", () => {
  const whole = { status: "done", detail: "the house is finished", whole: true } as const;
  const runOf = (result: Parameters<typeof recordOf>[1]["result"], extra: Partial<Parameters<typeof recordOf>[1]> = {}) =>
    recordOf("build a house", { after: null, label: "build a house", result, started: 0, actions: [], phases: [], stalled: null, died: null, ...extra });
  assert.equal(runOf(whole).whole, true, "a done whole result keeps whole");
  assert.equal(runOf(whole, { died: "you died" }).whole, undefined, "a death is interrupted: no whole");
  // A failed result never carries whole (the type forbids it): the cast plants it, so only the record's own rule keeps it out.
  assert.equal(runOf({ status: "failed", detail: "missing 1 oak_sign", whole: true } as Parameters<typeof recordOf>[1]["result"]).whole, undefined, "a failed record has no whole");
  assert.equal(runOf({ status: "done", detail: "stages 1-1 are built", partly: true, whole: true }).whole, undefined, "a part-done record has no whole");
  assert.equal(runOf(whole, { leftOpen: "a chest is left open" }).whole, undefined, "a gate left open: no whole");
});

test("a home whose asked-for sign hangs right after its build is recorded whole; with no sign, another door, or a part done it is not", () => {
  const door = { x: 10, y: 64, z: 10 };
  const words = "; it has no sign yet";
  const result = { status: "done", detail: `built a house, door at (10, 64, 10)${words}`, noSign: { door, words } } as const;
  const runOf = (extra: Partial<Parameters<typeof recordOf>[1]>, partly?: true) =>
    recordOf("build a house", { after: null, label: "build a house", result: { ...result, ...(partly && { partly }) }, started: 0, actions: [], phases: [], stalled: null, died: null, ...extra });
  assert.equal(runOf({ signHungAt: door }).whole, true);
  assert.equal(runOf({}).whole, undefined, "no sign hung");
  assert.equal(runOf({ signHungAt: { ...door, x: 11 } }).whole, undefined, "a sign at another house's door");
  assert.equal(runOf({ signHungAt: door }, true).whole, undefined, "a part done");
  assert.equal(runOf({ signHungAt: door, leftOpen: "a chest is left open" }).whole, undefined, "a gate left open");
});

test("a skill's context carries claims", async () => {
  const runtime = new FakeRuntime();
  const { runner, memory } = stepRunnerFor(runtime);
  const gain = { stop: () => {}, stalled: () => null, heading: () => {}, alive: () => {}, wants: () => {} };
  // No skill reads claims yet (T6a will): the context is read where the runner builds it.
  const context = runner["stepContext"](newWork({ text: "build a house", requester: null, purpose: "building" }), new AbortController(), gain, 0, [], { caves: undefined, pick: { key: null }, step: LOOK }, () => undefined);
  assert.deepEqual(context.claims, []);
  // A claim read while the step runs (a chat line's decision) reaches the running skill: the context holds the agent's live list.
  const { x, y, z } = runtime.snapshot.position;
  runtime.claims = [{ owner: "Tom", kind: "structure", pending: false, dimension: runtime.snapshot.dimension, min: { x: x + 27, y, z: z - 3 }, max: { x: x + 33, y: y + 5, z: z + 3 }, sign: { x: x + 26, y: y + 1, z }, lines: ["Tom"] }];
  await memory.refreshClaims(await runtime.status());
  assert.deepEqual(context.claims, runtime.claims);
});

test("a skill's context gives the wall step the board and the watch's own memo; with no village board it gives neither", async () => {
  const runtime = new FakeRuntime();
  const gain = { stop: () => {}, stalled: () => null, heading: () => {}, alive: () => {}, wants: () => {} };
  const contextOf = (villageBoard: VillageBoard | undefined) => {
    const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {}, ...(villageBoard !== undefined && { villageBoard }) };
    const body = new Body(runtime, () => {}, INSTANT_TYPING);
    const memory = new AgentMemory(options, body);
    const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
    return { memory, context: runner["stepContext"](newWork({ text: "build a wall", requester: null, purpose: "building" }), new AbortController(), gain, 0, [], { caves: undefined, pick: { key: null }, step: LOOK }, () => undefined) };
  };
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const { memory, context } = contextOf(board);
  assert.equal(context.wall?.board, board);
  const home = { door: { x: 0, y: 64, z: 0 }, dimension: "overworld" } as HomeRecord;
  const memo = context.wall!.memo(home);
  assert.equal(memo, memory.wall.memo, "the step reads on what the watch reads");
  assert.equal(context.wall!.memo(home), memo, "and keeps it for the same home");
  assert.equal(contextOf(undefined).context.wall, undefined);
  memory.wall.memo.readAt = 5;
  context.wall!.stale();
  assert.equal(memory.wall.memo.readAt, undefined, "the watch reads the wall at its next pass");
  // The note holds every cell the bot placed: the newest one is the whole list, so a later write keeps the earlier cells.
  context.wall!.noteBuilt([{ x: 1, y: 64, z: 2, block: "cobblestone" }]);
  context.wall!.noteBuilt([{ x: 1, y: 65, z: 2, block: "cobblestone" }, { x: 1, y: 64, z: 2, block: "stone" }]);
  assert.equal(context.wall!.built().length, 2, "the step reads the cells the bot noted as its own");
  context.wall!.unseen([{ x: 3, y: 64, z: 2, block: "cobblestone" }]);
  context.wall!.unseen([{ x: 4, y: 64, z: 2, block: "cobblestone" }]);
  assert.deepEqual(memory.wall.unsettled.map((cell) => cell.x), [3, 4], "the cells out of sight wait for the watch");
  await until(() => runtime.notes.length === 2);
  assert.deepEqual([...recallWallBuilt([[2, runtime.notes[1]!.context]])].sort((a, b) => a.y - b.y), [{ x: 1, y: 64, z: 2, block: "stone" }, { x: 1, y: 65, z: 2, block: "cobblestone" }]);
});

test("a failed step is recorded in the bed window it failed in", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  const failedSteps = new FailedSteps();
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps, soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  const chosen = decision({ skill: "collect_block", block: "oak_log", count: 1 });
  // The bed window needs the clock's phase too (situations.ts inOverworld).
  const byDay = { ...runtime.snapshot, clock: { phase: "day" as const, minutesUntilChange: null, timeOfDay: 6000, sleeping: false } };
  const atBedtime = { ...byDay, clock: { phase: "night" as const, minutesUntilChange: null, timeOfDay: 12_542, sleeping: false } };
  runtime.snapshot = byDay;
  for (let i = 0; i < 2; i++) {
    runtime.failNext.collect_block = { error: "no path to the log" };
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
    await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  }
  assert.equal(work.steps.at(-1)?.outcome, "failed");
  assert.equal(failedSteps.earlier(byDay)[0]?.count, 2);
  assert.equal(failedSteps.earlier(atBedtime)[0]?.count, 0);
  assert.equal(failedSteps.earlier(atBedtime)[0]?.changed, true);
});

/** A full-inventory failure of a mining step, recorded with a home at `home` read by the memory; the failure detail the model reads. */
async function fullInventoryDetail(home: HomeRecord | null, containers: FakeRuntime["containers"], dimension = "overworld", inventory = [{ name: "granite", count: 64 }]): Promise<string> {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension, position: { x: 0.5, y: 64, z: 0.5 }, chestItem: "chest", inventory };
  runtime.containers = containers;
  runtime.failNext.collect_block = { error: "[INVENTORY_FULL] no free inventory slot" };
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  if (home !== null) memory.setHome(home);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: "mine stone", requester: null, purpose: null });
  const chosen = decision({ skill: "collect_block", block: "stone", count: 5 });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  assert.equal(work.steps.at(-1)?.outcome, "failed");
  return work.steps.at(-1)!.detail;
}

test("a full-inventory failure names the store clause from the home read when the home is in the bot's dimension, and none when it is in the Nether", async () => {
  const door = { x: 140, y: 64, z: 0 };
  const house = { size: "small" as const, style: "medieval", door, facing: "south" as const, materials: {} };
  const homeIn = (dimension: string): HomeRecord => ({ name: "your home", door, facing: "south", dimension, min: { x: 138, y: 63, z: -4 }, max: { x: 142, y: 68, z: 1 }, house: { ...house, dimension } });
  const chest = { x: 139, y: 64, z: -2, blockName: "chest", slotCount: 27, usedSlots: 3 };
  const storeFirst = /keep them at home first with one store_items step.*\(your home is 140 blocks away\)/u; // the whole text is asserted in inventory-room.test.ts
  assert.match(await fullInventoryDetail(homeIn("overworld"), [chest]), storeFirst);
  const noRoom = await fullInventoryDetail(homeIn("overworld"), [{ ...chest, usedSlots: 27 }]);
  assert.match(noRoom, /store_items keeps them at home once a chest is there or carried \(get_items chest\)$/u, "no chest with room: the drop stays the answer");
  const nether = await fullInventoryDetail(homeIn("the_nether"), [{ ...chest, dimension: "the_nether" }]);
  assert.doesNotMatch(nether, /store_items/u, "a home in the Nether: no store clause");
  assert.match(nether, /drop them all in one drop_item step/u);
  assert.doesNotMatch(await fullInventoryDetail(null, []), /store_items/u, "no home: today's text");
});

// A home 140 blocks from the bot, with a chest of room in its box (the kinds the chest holds decide the hint, owner 2026-12-12).
const HOME_AT_140: HomeRecord = {
  name: "your home", door: { x: 140, y: 64, z: 0 }, facing: "south", dimension: "overworld", min: { x: 138, y: 63, z: -4 }, max: { x: 142, y: 68, z: 1 },
  house: { size: "small", style: "medieval", door: { x: 140, y: 64, z: 0 }, facing: "south", materials: {}, dimension: "overworld" },
};
const CHEST_AT_HOME = { x: 139, y: 64, z: -2, blockName: "chest", slotCount: 27, usedSlots: 3 };

test("a full-inventory failure whose home chest holds a full stack of a carried kind says drop that kind, and keeps the store text for a stack short of full", async () => {
  const granite = [{ name: "granite", count: 64 }];
  const holding = (item: string, count: number) => [{ ...CHEST_AT_HOME, items: [{ item, count }] }];
  assert.match(await fullInventoryDetail(HOME_AT_140, holding("granite", 64), "overworld", granite), /drop them all in one drop_item step, without counts \(\{"skill":"drop_item","items":\[\{"item":"granite"\}\]\}\)$/u, "a full stack held: no store clause");
  assert.doesNotMatch(await fullInventoryDetail(HOME_AT_140, holding("granite", 64), "overworld", granite), /store_items/u);
  assert.match(await fullInventoryDetail(HOME_AT_140, holding("granite", 63), "overworld", granite), /keep them at home first with one store_items step.*\(your home is 140 blocks away\)/u, "63 of 64: not held, storing still the answer");
  const withDirt = [{ name: "granite", count: 64 }, { name: "dirt", count: 5 }];
  assert.match(await fullInventoryDetail(HOME_AT_140, holding("granite", 64), "overworld", withDirt), /your inventory is full: nothing you are doing needs 64 granite \(1 slot\), 5 dirt \(1 slot\): keep dirt at home first with one store_items step, without counts \(\{"skill":"store_items","items":\[\{"item":"dirt"\}\]\}\) \(your home is 140 blocks away\); your home chests already hold granite, so drop it with one drop_item step, without counts \(\{"skill":"drop_item","items":\[\{"item":"granite"\}\]\}\)$/u, "a dirt stack the chests do not hold: store it, drop the granite");
});

const CHEST_HOME: HomeRecord = { name: "the small medieval house you built", door: { x: 0, y: 64, z: 2 }, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 }, house: { size: "small", style: "medieval", facing: "north", door: { x: 0, y: 64, z: 2 }, materials: {}, dimension: "overworld" } };

/** The purposes of a get_items step's journal spans when it gains one barrel (a container) at the home door, the home box holding `containers`. */
async function barrelSpanPurposes(containers: FakeRuntime["containers"]): Promise<readonly (string | undefined)[]> {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 2.5 }, chestItem: "chest", inventory: [] };
  runtime.containers = containers;
  // The gained barrel carries its family, as the game's inventory does; the fake's plain stacks carry none.
  runtime.succeedEffects.collect_block = () => { runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "barrel", count: 1, families: vanillaItemFamilies("barrel") }] }; };
  runtime.succeedEffects.craft_item = () => { runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "barrel", count: 1, families: vanillaItemFamilies("barrel") }] }; };
  const events: BrainEvent[] = [];
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {}, journal: (event: BrainEvent) => events.push(event) };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  memory.setHome(CHEST_HOME);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: "fetch a barrel", requester: null, purpose: null });
  const chosen = decision({ skill: "get_items", items: [{ item: "barrel", count: 1 }] });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  const journal = events.find((event) => event.kind === "step");
  assert.ok(journal?.kind === "step");
  assert.ok(journal.times !== undefined, "a step journal entry carries its spans");
  return journal.times.map((span) => span.purpose);
}

test("a barrel gained at home with the home box empty is caring time: its journal span says caring", async () => {
  assert.ok((await barrelSpanPurposes([])).includes("caring"));
});

test("the same barrel with a chest in the home box is not caring time", async () => {
  assert.equal((await barrelSpanPurposes([{ x: 0, y: 64, z: 4, blockName: "chest", slotCount: 27, usedSlots: 3 }])).includes("caring"), false);
});

const caveRun = { mode: "inherited", boldness: "steady", exposure: 1, effectiveCaution: 1,
  weighed: true, notWeighed: null, brokeCave: 1, brokeOpen: 0, brokeUnknown: 0, openInReach: true,
  caveInReach: true, passedOverCave: 0, passedOverNearest: null } satisfies CollectCaves["runs"][number];

/** Synthetic receipts exercise the journal math, not runtime gear measurement (4d1). */
function caveResult(runs: CollectCaves["runs"], partial = false) {
  return collectBlockResultSchema.parse({ status: partial ? "partial" : "succeeded",
    ...(partial && { error: "[COLLECTION_INCOMPLETE] Stopped after an observed gain." }),
    collected: { requested: 2, gained: 1, gainedByItem: { oak_log: 1 }, blocksBroken: 1, brokenAt: [],
      caves: { ...caveRun, sameNeed: null, runs } } });
}

function decision(step: Step): StepDecision { return { kind: "step", thought: "", step }; }

for (const skill of ["collect_block", "get_items"] as const) {
  for (const boldness of ["cautious", "steady", "bold"] as const) {
    test(`${skill} inherits actual ${boldness} boldness again after step-only cave overrides`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const runtime = new FakeRuntime();
      runtime.simulateInventory = true;
      const { runner } = stepRunnerFor(runtime, { boldness });
      const work = newWork({ text: "gather wood", requester: null, purpose: null });
      for (const caves of [undefined, "avoid", "accept", undefined] as const) {
        // An empty pack each pass: the oak_log of the pass before is carried, and a get_items for it would be told, not walked.
        runtime.snapshot = { ...runtime.snapshot, inventory: [] };
        if (skill === "collect_block" && caves === "accept") runtime.succeedNext.collect_block = {
          result: caveResult([{ ...caveRun, mode: "numeric", boldness: undefined, caution: 0,
            effectiveCaution: 0, openInReach: false }]), effect: () => runtime.addItem("oak_log", 1),
        };
        const step: Step = skill === "collect_block" ? { skill, block: "oak_log", count: 1, caves }
          : { skill, items: [{ item: "oak_log", count: 1 }], caves };
        const run = await clock.settle(runner.runChosenStep(work, decision(step), await runtime.status()), 1_000);
        assert.equal(run.result.status, "done");
        if (skill === "collect_block" && caves === "accept") {
          assert.equal(run.caves?.accepted, true);
          assert.equal(run.caves.byChoice, 1);
          assert.equal(run.caves.forced, 0);
          assert.equal(run.caves.expectedSum, 1);
        }
      }
      assert.deepEqual(runtime.submitted.filter(({ tool }) => tool === "collect_block").map(({ input }) =>
        [input.cave_boldness, input.cave_caution]), [[boldness, undefined], [undefined, 1], [undefined, 0], [boldness, undefined]]);
      assert.equal(clock.pendingGlobalTimers(), 0);
    });
  }

  test(`${skill} journals interrupted receipts with their own weights; the next step starts empty`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = new FakeRuntime();
    const { runner, events, body } = stepRunnerFor(runtime);
    const work = newWork({ text: "gather wood", requester: null, purpose: null });
    const chosen = decision(skill === "collect_block" ? { skill, block: "oak_log", count: 2 }
      : { skill, items: [{ item: "oak_log", count: 2 }] });
    const result = caveResult([caveRun, { ...caveRun, exposure: 0.52, effectiveCaution: 0.68,
      brokeCave: 0, brokeOpen: 1, passedOverCave: 1 }], true);
    // A `failed` answer, its body saying so: the stop came before any counted answer (a `partial` one is part done and read before the stop, plan 2026-12-20-goal-met-reads-done Task 5).
    runtime.failNext.collect_block = { status: "failed", error: result.status === "partial" ? result.error : "",
      result: { ...result, status: "failed" }, effect: () => work.step!.abort() };
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
    assert.equal(run.result.status, "stopped");
    assert.ok(run.caves, "interrupted receipt survives the step abort");
    assert.deepEqual([run.caves.byChoice, run.caves.avoided, run.caves.expectedCount], [1, 1, 2]);
    assert.ok(Math.abs(run.caves.expectedSum - 0.32) < 1e-10);
    assert.equal(Object.isFrozen(run.caves), true);
    await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
    const journal = events.find((event) => event.kind === "step");
    assert.ok(journal?.kind === "step");
    assert.equal(journal.outcome, "interrupted");
    assert.equal(journal.caves, run.caves);
    const next = decision({ skill: "collect_block", block: "oak_log", count: 1 });
    const fresh = await clock.settle(runner.runChosenStep(work, next, before), 1_000);
    assert.equal(fresh.result.status, "done");
    assert.equal(Object.hasOwn(fresh, "caves"), false);
    await clock.settle(runner.recordStep(work, next, fresh, before), 1_000);
    assert.equal(Object.hasOwn(events.filter((event) => event.kind === "step")[1]!, "caves"), false);
    assert.equal(body.onAction, null);
    assert.equal(work.running, null);
    await clock.advance(301_000);
    assert.equal(clock.pendingGlobalTimers(), 0);
    assert.equal(events.filter((event) => event.kind === "step").length, 2);
  });
}

test("nested collect calls accumulate separate receipts before the journal handoff", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  const { runner } = stepRunnerFor(runtime);
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  runtime.succeedNext.collect_block = { result: caveResult([caveRun]), effect: () => {
    runtime.addItem("oak_log", 1);
    runtime.succeedNext.collect_block = { result: caveResult([{ ...caveRun, exposure: 0.52, effectiveCaution: 0.68 }]),
      effect: () => runtime.addItem("birch_log", 1) };
  } };
  const chosen = decision({ skill: "get_items", items: [{ item: "oak_log", count: 1 }, { item: "birch_log", count: 1 }] });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.equal(run.result.status, "done");
  assert.equal(run.caves?.expectedCount, 2);
  assert.equal(run.caves.byChoice, 2);
  assert.ok(Math.abs(run.caves.expectedSum - 0.32) < 1e-10);
});

test("a sealed callback cannot change its journal or contaminate a following step", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { runner, events } = stepRunnerFor(runtime);
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  // Retain the callback given to the real skill, to model a retired caller delivering late.
  const stepContext = runner["stepContext"].bind(runner);
  let late: ((result: unknown) => void) | undefined;
  runner["stepContext"] = (...args) => {
    const context = stepContext(...args);
    late ??= context.onCollectEvidence;
    return context;
  };
  runtime.succeedNext.collect_block = { result: caveResult([caveRun]) };
  const chosen = decision({ skill: "collect_block", block: "oak_log", count: 1 });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.ok(late, "the real skill received an evidence callback");
  const saved = structuredClone(run.caves);
  late(caveResult([caveRun]));
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  runtime.succeedEffects.collect_block = () => late!(caveResult([caveRun]));
  const fresh = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.deepEqual(run.caves, saved);
  assert.deepEqual(events.find((event) => event.kind === "step")?.caves, saved);
  assert.equal(Object.hasOwn(fresh, "caves"), false);
});

for (const missing of ["cancelled", "connection"] as const) {
  test(`a ${missing} collect without receipts stays unobserved in the journal`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = new FakeRuntime();
    const { runner, events } = stepRunnerFor(runtime);
    const work = newWork({ text: "gather wood", requester: null, purpose: null });
    if (missing === "cancelled") runtime.failNext.collect_block = { error: "cancelled without a receipt", effect: () => work.step!.abort() };
    if (missing === "connection") runtime.throwNext.collect_block = "connection lost";
    const chosen = decision({ skill: "collect_block", block: "oak_log", count: 1 });
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
    assert.equal(run.result.status, missing === "cancelled" ? "stopped" : "failed");
    assert.equal(Object.hasOwn(run, "caves"), false);
    await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
    assert.equal(Object.hasOwn(events.find((event) => event.kind === "step")!, "caves"), false);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

/** A runner whose memory holds the small medieval house (door 0 64 0, facing north) as its home, with `inventory` carried; builds put each block into the fake world. */
function lightRunner(inventory: { name: string; count: number }[]) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -5.5 }, inventory };
  runtime.succeedEffects.build_structure = (input) => {
    for (const block of input.blocks as { x: number; y: number; z: number; block_name: string }[]) runtime.world.set(`${block.x},${block.y},${block.z}`, block.block_name);
  };
  const events: BrainEvent[] = [];
  const options: AgentOptions = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {}, journal: (event) => events.push(event) };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  const door = { x: 0, y: 64, z: 0 };
  memory.setHome({ name: "your home", door, facing: "north", dimension: "overworld", min: { x: -4, y: 62, z: -2 }, max: { x: 4, y: 69, z: 6 }, house: { size: "small", style: "medieval", door, facing: "north", materials: {} } });
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  return { runtime, runner, events, memory };
}

test("a light_zone step that placed a torch makes the home's light read again at the next goal call, not a minute later", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner, memory } = lightRunner([{ name: "torch", count: 5 }]);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(memory.homeLight()?.interiorUncovered, 1, "the room is dark before the step");
  const work = newWork({ text: "light the home", requester: null, purpose: "caring" });
  const chosen = decision({ skill: "light_zone", zone: "interior" });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.equal(run.result.status, "done");
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow() + 1);
  assert.equal(memory.homeLight()?.interiorUncovered, 0, "the torch placed 1 ms ago is read at once");
});

for (const outcome of ["done", "stopped"] as const) {
  test(`a light_zone step that placed torches journals what it found (${outcome}), with the persona's light block as the default`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { runtime, runner, events } = lightRunner([{ name: "torch", count: 5 }]);
    const work = newWork({ text: "light the home", requester: null, purpose: "caring" });
    // The torch is the persona's own setting: the step names no block.
    const chosen = decision({ skill: "light_zone", zone: "interior" });
    if (outcome === "stopped") runtime.failNext.build_structure = { error: "cancelled", effect: () => { runtime.world.set("-1,64,1", "torch"); work.step!.abort(); } };
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
    assert.equal(run.result.status, outcome);
    const found = { zone: "interior", block: "torch", placed: [{ x: -1, y: 64, z: 1 }], left: 0 };
    assert.deepEqual(run.result.status === "done" || run.result.status === "stopped" ? run.result.light : undefined, found);
    await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
    const journal = events.find((event) => event.kind === "step");
    assert.ok(journal?.kind === "step");
    assert.deepEqual(journal.light, found);
    assert.equal(journal.activity, "caring");
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

// Plan 2026-12-11-l5-death-trips-a2 Task 4 ("order test"): the trip memory is written when a death ends the trip step, before the step record and the respawn menu.
const TRIP_PILE = { dimension: "overworld", position: { x: 50, y: 64, z: 0 }, observedAt: "2026-12-12T10:00:00Z", minutesAgo: 1, cause: null, worldTicksAgo: null, carried: [{ item: "stone", count: 4 }] as { item: string; count: number }[] | null };
const TRIP_END = "[RECOVERY_TRY_REPEATED] You tried this pile";

/** A runner over a bot that respawned at the origin with `TRIP_PILE` to recover and a real trip memory. */
function tripRunner() {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, dimension: "overworld", inventory: [], lastDeath: TRIP_PILE, recentDeaths: [TRIP_PILE] };
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const failedSteps = new FailedSteps();
  const runner = new StepRunner({ options, body, memory: new AgentMemory(options, body), facts: new GameFacts(runtime, options.log), failedSteps, soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  // Settles when the trip's body action is sent (the step is then running); `submit` is the fake's, wrapped to tell it.
  let started!: () => void;
  const actionStarted = new Promise<void>((resolve) => { started = resolve; });
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (...args) => {
    if (args[0] === "pick_up_items") started();
    return await submit(...args);
  };
  return { runtime, runner, failedSteps, actionStarted, work: newWork({ text: "get my things back", requester: null, purpose: null }), chosen: decision({ skill: "recover_items" }) };
}

test("a death on a pile trip: the trip is on record before the step record, the respawn menu hides it and the next try is refused with no action", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner, failedSteps, actionStarted, work, chosen } = tripRunner();
  runtime.durations.pick_up_items = 100_000;
  const before = await runtime.status();
  const running = runner.runChosenStep(work, chosen, before);
  await clock.settle(actionStarted, 1_000);
  // The bot dies on the way with an empty bag: its own death leaves no pile, so the one to recover is still `TRIP_PILE`.
  runtime.die("Zombie");
  const second = { ...runtime.snapshot.lastDeath!, carried: [] };
  runtime.snapshot = { ...runtime.snapshot, lastDeath: second, recentDeaths: [second, TRIP_PILE] };
  const run = await clock.settle(running, 2_000);
  assert.match(run.died ?? "", /^you died during this step/u);
  const respawned = await runtime.status();
  assert.equal(failedSteps.pileTried(TRIP_PILE, respawned), true, "a menu built before the step record is written");
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  assert.equal(failedSteps.pileTried(TRIP_PILE, respawned), true, "a menu built after the step record");
  const next = await clock.settle(runner.runChosenStep(work, chosen, respawned), 1_000);
  assert.equal(next.result.status, "failed");
  assert.match(next.result.status === "failed" ? next.result.detail : "", /^\[RECOVERY_TRY_REPEATED\] .* it ended "died" 1 min ago\./u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "pick_up_items").length, 1, "the refused try sent no action");
  await clock.settle(runner.recordStep(work, chosen, next, respawned), 1_000);
  assert.equal(failedSteps.pileTried(TRIP_PILE, respawned), true, "the record of a refused try does not lift the earlier trip");
  // The next action from the refused state: the step after the refusal runs and ends, through the runner.
  const eat = decision({ skill: "eat", food: "bread" });
  const meal = await clock.settle(runner.runChosenStep(work, eat, respawned), 1_000);
  assert.deepEqual(meal.result, { status: "done", detail: "ate bread" });
  await clock.settle(runner.recordStep(work, eat, meal, respawned), 1_000);
  assert.equal(work.steps.at(-1)?.outcome, "done");
  assert.equal(clock.pendingGlobalTimers(), 0);
});

for (const [name, error, refused] of [
  ["RECOVERY_SITE_UNREACHABLE", "[RECOVERY_SITE_UNREACHABLE] No route to the death site.", true],
  ["DEATH_ITEMS_NOT_SEEN", "[DEATH_ITEMS_NOT_SEEN] No dropped item is seen within 16 blocks of your death.", false],
] as const) test(`a pile trip that ends ${name} ${refused ? "is refused" : "is tried"} again from here with the same bag`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner, work, chosen } = tripRunner();
  runtime.failNext.pick_up_items = { error };
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  const again = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.equal(again.result.status === "failed" && again.result.detail.startsWith(TRIP_END), refused);
  assert.equal(runtime.submitted.filter((call) => call.tool === "pick_up_items").length, refused ? 1 : 2);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

// A trip cut off by the agent or broken by an error ends with no route and no death: nothing stays on record.
for (const cut of ["an abort of the running step", "an action that throws"] as const) test(`a pile trip ended by ${cut} is tried again from here with the same bag`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner, failedSteps, actionStarted, work, chosen } = tripRunner();
  const before = await runtime.status();
  let attempts = 0;
  if (cut === "an action that throws") {
    const submit = runtime.submit.bind(runtime);
    runtime.submit = async (...args) => {
      if (args[0] === "pick_up_items") { attempts += 1; throw new Error("the connection broke"); }
      return await submit(...args);
    };
  } else runtime.durations.pick_up_items = 100_000;
  const running = runner.runChosenStep(work, chosen, before);
  if (cut === "an abort of the running step") {
    await clock.settle(actionStarted, 1_000);
    work.step!.abort();
  }
  const first = await clock.settle(running, 2_000);
  assert.notEqual(first.result.status, "done");
  assert.equal(failedSteps.pileTried(TRIP_PILE, before), false, "the trip is no longer on record");
  runtime.durations.pick_up_items = 0;
  const again = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.equal(again.result.status === "failed" && again.result.detail.startsWith(TRIP_END), false);
  if (cut === "an action that throws") assert.equal(attempts, 2);
  else assert.equal(runtime.submitted.filter((call) => call.tool === "pick_up_items").length, 2);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a light_zone step refused before any read journals no light record", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner, events } = lightRunner([{ name: "cobblestone", count: 5 }]);
  const work = newWork({ text: "light the home", requester: null, purpose: "caring" });
  const chosen = decision({ skill: "light_zone", zone: "interior" });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.deepEqual(run.result, { status: "failed", detail: "you carry no torch" });
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  assert.equal(Object.hasOwn(events.find((event) => event.kind === "step")!, "light"), false);
});

// A home at the bot's door, the house of home-light.test.ts (one grid point of light in its room): its light read is fresh from the first goal call.
function nearHome(): HomeRecord {
  const style = styleOrDefault("medieval");
  const door = { x: 0, y: 64, z: 0 };
  const { min, max } = houseBox(planTemplate(classicTemplate(style.id, "small")!, { door, facing: "north" }).batches.flat());
  return { name: "your home", door, facing: "north", dimension: "overworld", min, max, house: { size: "small", style: style.id, door, facing: "north", materials: {} } };
}

/** One step run with the home's light read taken at the bot's place (the room unlit); the detail the model reads. */
async function lightNeedDetail(home: HomeRecord, objective: string, step: Step, inventory: { name: string; count: number }[], full: boolean): Promise<string> {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension: "overworld", position: { x: 0.5, y: 64, z: -4.5 }, inventory: inventory.map((stack) => ({ ...stack, families: vanillaItemFamilies(stack.name) })) };
  if (full) runtime.failNext.collect_block = { error: "[INVENTORY_FULL] no free inventory slot" };
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  memory.setHome(home);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: objective, requester: null, purpose: null });
  const chosen = decision(step);
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  assert.equal(work.steps.at(-1)?.outcome, "failed");
  return work.steps.at(-1)!.detail;
}

const LIVE_TORCHES = [{ name: "oak_log", count: 51 }, { name: "torch", count: 24 }, { name: "stick", count: 22 }];

test("a full inventory with an unlit home room names no torch: the light need keeps them (plan 2026-12-11-l6-light-at-home-a1 Task 11, the FULL_INVENTORY path)", async () => {
  const detail = await lightNeedDetail(nearHome(),"mine stone", { skill: "collect_block", block: "stone", count: 5 }, LIVE_TORCHES, true);
  assert.match(detail, /nothing you are doing needs 51 oak_log \(1 slot\), 22 stick \(1 slot\)/u);
  assert.doesNotMatch(detail, /torch/u);
});

test("the drop refusal of the named dirt names no torch while the light need stands (plan 2026-12-11-l6-light-at-home-a1 Task 11, the drop_item path)", async () => {
  const dirt = [{ name: "dirt", count: 242 }, ...LIVE_TORCHES];
  const detail = await lightNeedDetail(nearHome(),"Replace the dirt walls", { skill: "drop_item", items: [{ item: "dirt", count: 242 }] }, dirt, false);
  assert.match(detail, /kept all 242 dirt: your current work needs them/u);
  assert.doesNotMatch(detail, /torch/u);
});

test("controls: with no fresh light read (home 140 blocks away) the torches are listed as junk, as before", async () => {
  const detail = await lightNeedDetail(HOME_AT_140,"mine stone", { skill: "collect_block", block: "stone", count: 5 }, LIVE_TORCHES, true);
  assert.match(detail, /24 torch \(1 slot\)/u);
});

// Review 2026-12-12 storage F1: a home whose floor has no free cell for the carried chest, its own chest full.
test("after a store_items ended with no free cell, the next full inventory gives the drop advice with the reason, and the drop runs and frees the slot", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const door = { x: 0, y: 64, z: 0 };
  const { min, max } = houseBox(planTemplate(classicTemplate(undefined, "small")!, { door, facing: "south" }).batches.flat());
  const home: HomeRecord = { name: "your home", door, facing: "south", dimension: "overworld", min, max, house: { size: "small", style: styleOrDefault(undefined).id, door, facing: "south", materials: {}, dimension: "overworld" } };
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, chestItem: "chest", inventory: [{ name: "granite", count: 64 }, { name: "chest", count: 1, families: vanillaItemFamilies("chest") }] };
  runtime.containers = [{ x: -1, y: 64, z: -1, blockName: "chest", slotCount: 27, usedSlots: 27 }];
  for (let x = -1; x <= 1; x += 1) for (let z = -3; z <= -1; z += 1) runtime.world.set(`${x},64,${z}`, "white_bed");
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  memory.setHome(home);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: "mine stone", requester: null, purpose: null });
  const play = async (step: Step) => {
    const chosen = decision(step);
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
    await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
    return { run, record: work.steps.at(-1)! };
  };
  const full = async () => {
    runtime.failNext.collect_block = { error: "[INVENTORY_FULL] no free inventory slot" };
    return (await play({ skill: "collect_block", block: "stone", count: 5 })).record.detail;
  };
  assert.match(await full(), /keep them at home first with one store_items step/u, "the first full inventory offers store_items: the carried chest is room");
  const stored = await play({ skill: "store_items", items: [{ item: "granite" }] });
  assert.equal(stored.record.outcome, "failed");
  assert.match(stored.record.detail, /^no free cell in your home to put the chest on/u);
  const detail = await full();
  assert.match(detail, /drop them all in one drop_item step.*; your home has no free cell for the chest you carry: empty a chest there/u, "its sentence is asserted whole in inventory-room.test.ts");
  assert.doesNotMatch(detail, /store_items/u);
  // The next action from the kept refusal: the drop runs, buries the granite and frees the slot.
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "granite", dropped: 64 }], effect: () => runtime.addItem("granite", -64) });
  runtime.submitted.length = 0;
  const dropped = await play({ skill: "drop_item", items: [{ item: "granite" }] });
  assert.equal(dropped.record.outcome, "done", dropped.record.detail);
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["drop_item"], "no walk home, no deposit");
  assert.equal((await runtime.status()).inventory.some((stack) => stack.name === "granite"), false);
  // Thirty minutes on, the home is offered again.
  await clock.advance(30 * 60_000, 60_000);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  runtime.addItem("granite", 64);
  assert.match(await full(), /keep them at home first with one store_items step/u, "after 30 minutes the carried chest is room again");
});

/** An explore step recorded with `run` over `work`; the journal events it wrote. */
async function recordedExplore(work: Work, over: Partial<StepRun>, explored: ExploreOutcome | null = MISSED_SHEEP, status: "done" | "failed" = "done", stayed?: string[]) {
  const runtime = new FakeRuntime();
  const { runner, events } = stepRunnerFor(runtime);
  // The steps the stay record was told of, when the test asks. A stopgap: the stay view shows nothing before its anchor is 5 minutes old (`StayWatch.view`), too long to build here.
  if (stayed !== undefined) runner["host"].memory.stay.record = (kept) => { stayed.push(kept.step); };
  const chosen = decision({ skill: "explore", toward: "north", chunks: 4, for: "sheep" });
  const before = await runtime.status();
  const run: StepRun = { label: "explore north for sheep", result: { status, detail: "walked north, no sheep", ...(explored !== null && { explored }) }, started: monotonicNow() - 120_000, after: before, actions: [], phases: [], stalled: null, died: null, ...over };
  const record = await runner.recordStep(work, chosen, run, before);
  return { record, events };
}
const MISSED_SHEEP: ExploreOutcome = { target: "sheep", label: "sheep", found: false, complete: true, known: false };
const ownWork = () => newWork({ text: "find food", requester: null, purpose: "caring" });

test("an own objective's complete explore that found nothing is a miss with the minutes the step took, and the journal's step event carries the outcome", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const work = ownWork();
  const { events } = await recordedExplore(work, {});
  const worst = work.misses.worst();
  assert.equal(worst?.target, "sheep");
  assert.equal(worst?.times, 1);
  assert.ok(worst !== null && worst.minutes >= 2 && worst.minutes < 2.1, `the 2 minutes of the step: ${worst?.minutes}`);
  assert.deepEqual((events.find((event) => event.kind === "step") as { explored?: ExploreOutcome } | undefined)?.explored, MISSED_SHEEP);
});

test("a step with no explore outcome adds no explored field to the journal and no miss", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const work = ownWork();
  const { events } = await recordedExplore(work, {}, null);
  assert.equal(work.misses.worst(), null);
  assert.equal(Object.hasOwn(events.find((event) => event.kind === "step")!, "explored"), false);
});

test("a failed explore (a walk cut short) is no miss, and its outcome is in the journal", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const work = ownWork();
  const cutShort = { ...MISSED_SHEEP, complete: false };
  const { events } = await recordedExplore(work, {}, cutShort, "failed");
  assert.equal(work.misses.worst(), null);
  assert.deepEqual((events.find((event) => event.kind === "step") as { explored?: ExploreOutcome } | undefined)?.explored, cutShort);
});

test("an order and a situation never count a miss, though the journal still shows the outcome", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const order = newWork({ text: "find me a sheep", requester: "Ayla", purpose: null });
  const orderRun = await recordedExplore(order, {});
  assert.equal(order.misses.worst(), null);
  assert.deepEqual((orderRun.events.find((event) => event.kind === "step") as { explored?: ExploreOutcome } | undefined)?.explored, MISSED_SHEEP);
  const situation = newWork({ text: "night", requester: null, purpose: null }, null, { info: { kind: "night", cause: "dusk", raisedAt: 0 }, order: null, told: false } satisfies SituationState);
  await recordedExplore(situation, {});
  assert.equal(situation.misses.worst(), null);
});

test("an interrupted or a stalled explore is no miss", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const work = ownWork();
  await recordedExplore(work, { died: "you died during this step at 1 64 2 (\"fell\")" });
  await recordedExplore(work, { stalled: "no gain for 60 s" });
  await recordedExplore(work, { result: { status: "stopped" } }, null);
  assert.equal(work.misses.worst(), null);
});

test("another step done between two misses does not clear them", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const work = ownWork();
  await recordedExplore(work, {});
  await recordedExplore(work, { label: "collect 1 oak_log", result: { status: "done", detail: "collected 1 oak_log" } }, null);
  await recordedExplore(work, {});
  assert.equal(work.misses.worst()?.times, 2);
});

const TOLD_PLACE = "not walked: a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you: go_to 1158 -2335 first; this explore sent again walks its own way";

test("a told answer is kept in the objective's steps, but is no step done, no search and no miss", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const work = ownWork();
  // Even a result that carried an outcome (it should not) adds nothing for a told answer.
  const answer = await recordedExplore(work, { result: { status: "done", detail: TOLD_PLACE, told: true, explored: MISSED_SHEEP } }, null);
  assert.equal(answer.record?.told, true);
  assert.equal(answer.record?.outcome, "done");
  assert.equal(work.steps.at(-1)?.told, true);
  assert.equal(work.carried.length, work.steps.length, "the carried list keeps one entry per step");
  assert.deepEqual([work.doneSteps, work.doneLabels], [0, []]);
  assert.equal(work.misses.worst(), null);

  // The same step with no told flag is a step done: the control that makes the lines above mean something.
  const control = ownWork();
  const done = await recordedExplore(control, { result: { status: "done", detail: "walked north, no sheep" } }, null);
  assert.equal(done.record?.told, undefined);
  assert.deepEqual([control.doneSteps, control.doneLabels], [1, ["explore north for sheep"]]);
});

test("a told answer is no step tried at this stay (its inventory never changed); the same step done is", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const stayed: string[] = [];
  await recordedExplore(ownWork(), { result: { status: "done", detail: TOLD_PLACE, told: true } }, null, "done", stayed);
  assert.deepEqual(stayed, []);
  await recordedExplore(ownWork(), { result: { status: "done", detail: "walked north, no sheep" } }, null, "done", stayed);
  assert.deepEqual(stayed, ["explore north for sheep"]);
});

// Plan 2026-12-20-goal-met-reads-done Task 5b (a): a step done part way is a done step that says so, is no failure to remember, and shows in the journal.
test("a part-done step is recorded done with partly, journalled with partly, and never remembered as a failure", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { runner, events } = stepRunnerFor(runtime);
  const remembered: string[] = [];
  runner["host"].failedSteps.remember = (_objective, label) => { remembered.push(label); };
  const work = ownWork();
  const chosen = decision({ skill: "explore", toward: "north", chunks: 4, for: "sheep" });
  const before = await runtime.status();
  const run: StepRun = { label: "explore north for sheep", result: { status: "done", partly: true, detail: "part done: x" }, started: monotonicNow() - 1_000, after: before, actions: [], phases: [], stalled: null, died: null };
  const record = await runner.recordStep(work, chosen, run, before);
  assert.deepEqual(record, { step: "explore north for sheep", outcome: "done", detail: "part done: x", partly: true, skill: "explore" });
  assert.equal(work.steps.at(-1)?.partly, true);
  assert.equal(events.find((event) => event.kind === "step" && event.step === "explore north for sheep" && event.outcome === "done" && "partly" in event && event.partly === true)?.kind, "step", "the journal row carries partly: true");
  assert.deepEqual(remembered, []);
  // The control: a plain done step carries no partly in its record or its row.
  const plain = await runner.recordStep(ownWork(), chosen, { ...run, result: { status: "done", detail: "walked" } }, before);
  assert.equal(plain?.partly, undefined);
  assert.equal(events.filter((event) => event.kind === "step" && "partly" in event).length, 1, "only the part-done row has the field");
});

// (c): the no-gain watch stops a hunt that gained one and then nothing; the action answers what `interrupted` answers (partial, a gain): the record is the stall, failed.
test("a part-done hunt the no-gain watch stopped is a failed step with the stall text, remembered as a failure", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.durations.collect_mob_drop = 100_000;
  const settle = runtime["step"].bind(runtime);
  let gained = false;
  runtime["step"] = (actionId: string) => {
    // The one gain, while the hunt runs (read by the watch's next sample); then nothing for the whole window.
    if (!gained) runtime.addItem("ink_sac", 1);
    gained = true;
    const answer = settle(actionId);
    return answer.state === "settled" && answer.status === "cancelled" ? { ...answer, status: "partial", error: "[HUNT_INTERRUPTED] stopped", result: { status: "partial", error: "[HUNT_INTERRUPTED] stopped" } } : answer;
  };
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {}, noGain: { minutes: 5, sampleMs: 30_000 } };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  const remembered: string[] = [];
  const failedSteps = new FailedSteps();
  failedSteps.remember = (_objective, label) => { remembered.push(label); };
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps, soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: "get ink", requester: null, purpose: null });
  const chosen = decision({ skill: "hunt", mob: "glow_squid", drop: "ink_sac", count: 8 });
  const before = await runtime.status();
  // The gain is read by the first sample (30 s); 5 minutes of silence after it stop the hunt (at 6 minutes of clock at the latest).
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 7 * 60_000);
  assert.equal(run.result.status, "done", "the hunt answered part done");
  assert.notEqual(run.stalled, null);
  const record = await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  assert.equal(record?.outcome, "failed");
  assert.match(record?.detail ?? "", /nothing gained in 5 minutes: 1 of 8 ink_sac so far/u);
  assert.equal(record?.partly, undefined);
  assert.equal(remembered.length, 1, "a stalled part-done step counts as a failure of its step");
  assert.equal(clock.pendingGlobalTimers(), 0, "the watch's sampling timer is gone with the step");
});

test("the step runner gives the skill the objective's told places: the first explore tells a kept sighting, the second walks, a new objective tells again", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = knowing([]);
  runtime.notBlocks = new Set(["sheep"]);
  runtime.whereabouts = { sheep: { mob: "sheep", hostile: false, loaded: 0, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, sightings: [{ x: 1158, y: 64, z: -2335, distance: 128, minutesAgo: 3, count: 1 }] } };
  const { runner } = stepRunnerFor(runtime);
  const chosen = decision({ skill: "explore", toward: "east", chunks: 2, for: "sheep" });
  const play = async (work: Work) => clock.settle(runner.runChosenStep(work, chosen, await runtime.status()), 1_000);
  const navigations = () => runtime.submitted.filter((call) => call.tool === "navigate").length;

  const work = ownWork();
  const first = await play(work);
  assert.deepEqual([first.result.status, first.result.status === "done" ? first.result.told : null, navigations()], ["done", true, 0]);
  const second = await play(work);
  assert.equal(second.result.status === "done" ? second.result.told : null, undefined);
  assert.ok(navigations() > 0, "sent again, the same explore walks");
  const other = await play(ownWork());
  assert.equal(other.result.status === "done" ? other.result.told : null, true, "a new objective keeps no told place");
});

test("after a several-place answer, the go_to the first named place runs and walks there", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = knowing([]);
  runtime.notBlocks = new Set(["sheep"]);
  const sighting = (x: number, z: number, distance: number, minutesAgo: number) => ({ x, y: 64, z, distance, minutesAgo, count: 1 });
  runtime.whereabouts = { sheep: { mob: "sheep", hostile: false, loaded: 0, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, sightings: [sighting(400, 40, 180, 9), sighting(1158, -2335, 128, 3)] } };
  const { runner } = stepRunnerFor(runtime);
  const play = async (work: Work, step: Step) => clock.settle(runner.runChosenStep(work, decision(step), await runtime.status()), 1_000);
  const navigations = () => runtime.submitted.filter((call) => call.tool === "navigate");

  const work = ownWork();
  const answer = await play(work, { skill: "explore", toward: "east", chunks: 2, for: "sheep" });
  assert.equal(answer.result.status === "done" ? answer.result.told : null, true);
  assert.equal(answer.result.status === "done" ? answer.result.detail : "", "not walked: go_to 1158 -2335 first, or this explore sent again walks its own way; known places: a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you; a sheep went out of sight 9 minutes ago at 400 40, 180 blocks from you");
  assert.equal(navigations().length, 0, "the answer names the places and walks nowhere");
  await play(work, { skill: "go_to", x: 1158, z: -2335 });
  assert.equal(navigations().at(-1)?.input.x, 1158, "the go_to the first named place walks there");
  assert.equal(navigations().at(-1)?.input.z, -2335);
});

test("the step runner gives an own objective's explore the animals' uses: it stops once for sheep that give food, a new objective stops again, an order's and a situation's explore never does", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const sheep = { name: "sheep", kind: "animal" as const, hostile: false, count: 3, distance: 20, position: { x: 96, y: 64, z: -20 } };
  const runtime = knowing([], new MobsLoadAt(96, [sheep]));
  runtime.notBlocks = new Set(["cow"]);
  runtime.whereabouts = { sheep: { mob: "sheep", hostile: false, loaded: 3, drops: [{ item: "mutton", chance: 1, food: 2 }] } };
  const { runner } = stepRunnerFor(runtime);
  const chosen = decision({ skill: "explore", toward: "east", chunks: 8, for: "cow" });
  const play = async (work: Work) => {
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
    const run = await clock.settle(runner.runChosenStep(work, chosen, await runtime.status()), 1_000);
    return { run, told: run.result.status === "done" ? run.result.told : null };
  };

  const work = ownWork();
  const first = await play(work);
  assert.equal(first.told, true);
  assert.match(first.run.result.status === "done" ? first.run.result.detail : "", /^stopped for 3 sheep 20 blocks north, around 96 -20 \(mutton: you carry no food\): /u);
  assert.deepEqual([...work.animalsOffered], ["sheep"]);
  const record = await clock.settle(runner.recordStep(work, chosen, first.run, await runtime.status()), 1_000);
  assert.equal(record?.told, true, "the stop is an answer: no step done, no search, no miss");
  assert.equal(work.misses.worst(), null);
  const again = await play(work);
  assert.equal(again.told, undefined, "sent again, the same explore walks on");
  assert.deepEqual(again.run.result.status === "stopped" ? null : again.run.result.explored, { target: "cow", label: "cow", found: false, complete: true, known: false }, "its whole way, with its outcome");
  assert.equal((await play(ownWork())).told, true, "a new objective offers the sheep again");
  assert.equal((await play(newWork({ text: "find me a cow", requester: "Ayla", purpose: null }))).told, undefined, "an order");
  const night = { info: { kind: "night", cause: "dusk", raisedAt: 0 }, order: null, told: false } satisfies SituationState;
  assert.equal((await play(newWork({ text: "night", requester: null, purpose: null }, null, night))).told, undefined, "a situation");
  const hungry = { info: { kind: "hungry", cause: "You are hungry (4/20) and carry no food", raisedAt: 0, food: 4 }, order: null, told: false } satisfies SituationState;
  assert.equal((await play(newWork({ text: "hungry", requester: null, purpose: null }, null, hungry))).told, true, "the explore a hungry question chose stops for a food animal");
});

test("the pen stop reaches the model through the step runner: an own objective's explore at a home with no pen gives its detail the pen's bill", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const sheep = { name: "sheep", kind: "animal" as const, hostile: false, count: 3, distance: 20, position: { x: 96, y: 64, z: -20 } };
  const runtime = knowing([], new MobsLoadAt(96, [sheep]));
  runtime.notBlocks = new Set(["cow"]);
  // Sheep that give no need (wool only) and a food list a pen needs: a pen-only stop, with the home's pen bill and no pen.
  runtime.whereabouts = { sheep: { mob: "sheep", hostile: false, loaded: 3, eats: ["wheat"], drops: [{ item: "white_wool", chance: 1, food: null }] } };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, foods: [{ name: "bread", count: 20, points: 5, saturation: 1 }] };
  const door = { x: 90, y: 64, z: 0 };
  const home = { name: "your home", door, facing: "north", dimension: "overworld", min: { x: 86, y: 64, z: -4 }, max: { x: 94, y: 70, z: 4 }, house: { size: "small", style: "medieval", door, facing: "north", materials: {} } } as const;
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log, () => ({ home, pens: [], places: [], self: "" })), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = ownWork();
  const chosen = decision({ skill: "explore", toward: "east", chunks: 8, for: "cow" });
  const run = await clock.settle(runner.runChosenStep(work, chosen, await runtime.status()), 1_000);
  assert.equal(run.result.status === "done" ? run.result.told : null, true, "the stop is an answer");
  assert.equal(run.result.status === "done" ? run.result.detail : "", "stopped for 3 sheep 20 blocks north, around 96 -20 (could be penned: they follow wheat): a pen by your home takes 22 fences and 2 fence gates, you carry 0 and 0; this explore sent again walks on");
});

/** The breed's receipt (as `breed.test.ts` has it): two cows fed wheat at x 3.5 and 5.5, the young at x 4.5. */
const breedReceipt = {
  animal: "cow", food: "wheat", fed: 2, foodUnconfirmed: 0, young: { entityId: 41, position: { x: 4.5, y: 64, z: -2.5 } },
  parents: [{ x: 3.5, y: 64, z: -2.5 }, { x: 5.5, y: 64, z: -2.5 }], dimension: "minecraft:overworld", adultsNear: 2, youngNear: 1,
};

/** The cow hunt the herd lead answers: no loaded cow remains, and only the cow drops beef. */
function refusedCowHunt(runtime: FakeRuntime): void {
  runtime.mobDrops = { beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 0, biomes: ["plains"], explored: null }] };
  runtime.failNext.collect_mob_drop = { error: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained." };
}

test("the step context carries the learned herds", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { runner } = stepRunnerFor(runtime);
  const herd: KnownHerd = { animal: "cow", x: 3, y: 64, z: -3, dimension: "minecraft:overworld", bredAt: "2026-12-19T10:00:00.000Z", adultsNear: 2, youngNear: 1 };
  learnHerd(runner["host"].memory, herd, () => undefined);
  const stepContext = runner["stepContext"].bind(runner);
  let context: SkillContext | undefined;
  runner["stepContext"] = (...args) => (context = stepContext(...args));
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  await clock.settle(runner.runChosenStep(work, decision({ skill: "collect_block", block: "oak_log", count: 1 }), await runtime.status()), 1_000);
  assert.deepEqual(context?.herds?.(), [herd]);
});

test("a done breed writes its herd when recorded", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.succeedNext.breed_animals = { result: breedReceipt };
  const { runner } = stepRunnerFor(runtime);
  const work = newWork({ text: "breed the cows", requester: null, purpose: null });
  const bred = decision({ skill: "breed", animal: "cow" });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, bred, before), 1_000);
  assert.equal(run.result.status, "done");
  await clock.settle(runner.recordStep(work, bred, run, before), 1_000);
  assert.deepEqual(herdsOf(runner["host"].memory), [{ animal: "cow", x: 3, y: 64, z: -3, dimension: "minecraft:overworld", bredAt: new Date().toISOString(), adultsNear: 2, youngNear: 1 }]);
});

test("a breed done and a death in the same step writes none", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.succeedNext.breed_animals = { result: breedReceipt };
  const { runner } = stepRunnerFor(runtime);
  const work = newWork({ text: "breed the cows", requester: null, purpose: null });
  const bred = decision({ skill: "breed", animal: "cow" });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, bred, before), 1_000);
  const record = await clock.settle(runner.recordStep(work, bred, { ...run, died: 'you died during this step at 0 64 0 ("fall")' }, before), 1_000);
  assert.equal(record?.outcome, "interrupted");
  assert.deepEqual(herdsOf(runner["host"].memory), []);
});

test("a done breed, then a refused hunt, leads with the herd", async () => {
  const now = Date.parse("2026-12-19T12:00:00.000Z");
  const clock = createFakeClock({ mode: "mocked", startMs: now });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.succeedNext.breed_animals = { result: breedReceipt };
  refusedCowHunt(runtime);
  const { runner } = stepRunnerFor(runtime);
  const work = newWork({ text: "breed, then hunt", requester: null, purpose: null });
  const bred = decision({ skill: "breed", animal: "cow" });
  const run = await clock.settle(runner.runChosenStep(work, bred, await runtime.status()), 1_000);
  await clock.settle(runner.recordStep(work, bred, run, await runtime.status()), 1_000);
  const hunt = decision({ skill: "hunt", mob: "cow", drop: "beef", count: 1 });
  const hunted = await clock.settle(runner.runChosenStep(work, hunt, await runtime.status()), 1_000);
  assert.deepEqual(hunted.result, { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained. (you bred cow at 3 -3, 4 blocks away, just now; cow: none loaded, spawns in plains, none explored; hunted cow for beef; no other mob drops it)", sourceFailure: true });
});

// Plan 2026-12-22-house-climb-and-bill Task 1: a refused build's bill stays with its work until a build is done.
/** One step run and recorded in `work`, as the agent runs a step: its run, then its record. */
async function recordedStep(clock: ReturnType<typeof createFakeClock>, runner: StepRunner, runtime: FakeRuntime, work: Work, step: Step): Promise<void> {
  const chosen = decision(step);
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
}

/** A step runner, with its memory, whose objective-of-the-work lookup is `neededWork` (an order's work maps to itself). */
function runnerNeeding(runtime: FakeRuntime, neededWork: (work: Work) => Work = (work) => work): { readonly runner: StepRunner; readonly memory: AgentMemory } {
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  return { memory, runner: new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork, ...TRADE_STEP_HOOKS }) };
}

/**
 * The small house's bill carried without its planks (the build is refused for them), with 32 stone and 13 egg spare. The
 * planks, not the door as before the stages of main: a house lacking only its door is built up to its last stage, and a
 * refusal that gives the whole bill is the one of the first stage (the floor: cobblestone and planks).
 */
const BILL_WITHOUT_PLANKS = [...SMALL_MEDIEVAL_HOUSE.filter((stack) => stack.name !== "oak_planks"), { name: "stone", count: 32 }, { name: "egg", count: 13 }];

function billRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension: "overworld", position: { x: 0.5, y: 64, z: 0.5 }, inventory: BILL_WITHOUT_PLANKS };
  return runtime;
}

const SMALL_HOUSE_BUILD: Step = { skill: "build", structure: "house", size: "small" };
// Dirt, not stone: mining stone adds its drop (cobblestone) to the work's wanted items, which would hide the bill's cobblestone.
const MINE_DIRT: Step = { skill: "collect_block", block: "dirt", count: 5 };

test("a refused build's bill stays with its work: the next full inventory lists the stone and the egg, not the house's cobblestone (plan 2026-12-22-house-climb-and-bill Task 1)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = billRuntime();
  const { runner } = runnerNeeding(runtime);
  const work = newWork({ text: "build a house", requester: null, purpose: "building" });
  await recordedStep(clock, runner, runtime, work, SMALL_HOUSE_BUILD);
  assert.equal(work.steps.at(-1)?.outcome, "failed");
  assert.match(work.steps.at(-1)?.detail ?? "", /missing 11 oak_planks/u, "refused for the planks");
  runtime.failNext.collect_block = { error: "[INVENTORY_FULL] no free inventory slot" };
  await recordedStep(clock, runner, runtime, work, MINE_DIRT);
  const detail = work.steps.at(-1)?.detail ?? "";
  assert.match(detail, /32 stone/u);
  assert.match(detail, /13 egg/u);
  assert.doesNotMatch(detail, /cobblestone|oak_planks/u, "the bill's blocks are needed by the work, not junk");

  // The bill belongs to the work that was refused: a new work lists the cobblestone again (a control, test-writing T9).
  const next = newWork({ text: "mine stone", requester: null, purpose: null });
  runtime.failNext.collect_block = { error: "[INVENTORY_FULL] no free inventory slot" };
  await recordedStep(clock, runner, runtime, next, MINE_DIRT);
  assert.match(next.steps.at(-1)?.detail ?? "", /cobblestone/u);
});

/** A situation's work, as `pushSituation` puts it on the stack above the own objective. */
const nightOver = (stack: Work[]) => pushSituation(stack, { info: { kind: "night", cause: "dusk", raisedAt: 0 }, order: null, told: false }, "night", decision(SMALL_HOUSE_BUILD));

test("an order that interrupts a situation's work keeps its refused bill on its own work: the situation and the objective beneath keep none (plan 2026-12-22-house-climb-and-bill Task 1)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = billRuntime();
  const own = newWork({ text: "build a house", requester: null, purpose: "building" });
  const stack = [own];
  const night = nightOver(stack);
  const order = newWork({ text: "build a house for Bo", requester: "Bo", purpose: "building" });
  stack.push(order);
  const { runner } = runnerNeeding(runtime, (work) => neededWork(stack, work));
  await recordedStep(clock, runner, runtime, order, SMALL_HOUSE_BUILD);
  assert.equal(order.steps.at(-1)?.outcome, "failed");
  assert.ok(order.billed.has("cobblestone"), "the order keeps its own bill");
  assert.deepEqual([night.billed.size, own.billed.size], [0, 0], "neither work beneath it keeps any");
});

test("a situation's refused build keeps its bill on the objective beneath it, and the situation's own drop then keeps the bill's cobblestone (plan 2026-12-22-house-climb-and-bill Task 1)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = billRuntime();
  const own = newWork({ text: "build a house", requester: null, purpose: "building" });
  const stack = [own];
  const night = nightOver(stack);
  const { runner } = runnerNeeding(runtime, (work) => neededWork(stack, work));
  await recordedStep(clock, runner, runtime, night, SMALL_HOUSE_BUILD);
  assert.ok(own.billed.has("cobblestone"), "the objective beneath keeps the bill");
  assert.equal(night.billed.size, 0);
  await recordedStep(clock, runner, runtime, night, { skill: "drop_item", items: [{ item: "cobblestone", count: 16 }, { item: "stone", count: 32 }] });
  assert.match(night.steps.at(-1)?.detail ?? "", /kept all 16 cobblestone: your current work needs them/u);
  const dropped = runtime.submitted.filter((call) => call.tool === "drop_item").map((call) => JSON.stringify(call.input));
  assert.equal(dropped.some((input) => input.includes("cobblestone")), false, dropped.join(" "));
});

test("a build answering done after its refusal clears the bill its work kept (plan 2026-12-22-house-climb-and-bill Task 1)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = billRuntime();
  const { runner } = runnerNeeding(runtime);
  const work = newWork({ text: "build a house", requester: null, purpose: "building" });
  await recordedStep(clock, runner, runtime, work, SMALL_HOUSE_BUILD);
  assert.ok(work.billed.has("cobblestone"), "precondition: the refusal kept the bill");
  runtime.addItem("oak_planks", 36);
  await recordedStep(clock, runner, runtime, work, SMALL_HOUSE_BUILD);
  assert.equal(work.steps.at(-1)?.outcome, "done", work.steps.at(-1)?.detail ?? "");
  assert.equal(work.billed.size, 0);
});

test("only a done build or improve_house forgets the bill, and an order's drop obeys what was asked (plan 2026-12-22-house-climb-and-bill Task 1)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = billRuntime();
  const { runner, memory } = runnerNeeding(runtime);
  const work = newWork({ text: "build a house", requester: null, purpose: "building" });
  await recordedStep(clock, runner, runtime, work, SMALL_HOUSE_BUILD);
  await recordedStep(clock, runner, runtime, work, { skill: "drop_item", items: [{ item: "egg", count: 13 }] });
  assert.equal(work.steps.at(-1)?.outcome, "done", work.steps.at(-1)?.detail ?? "");
  assert.ok(work.billed.has("cobblestone"), "a done drop is no build: the bill stays");

  // An order keeps its bill for its full-inventory hint, but its own drop_item drops what was asked.
  const order = newWork({ text: "build a house for Bo", requester: "Bo", purpose: "building" });
  await recordedStep(clock, runner, runtime, order, SMALL_HOUSE_BUILD);
  await recordedStep(clock, runner, runtime, order, { skill: "drop_item", items: [{ item: "cobblestone", count: 16 }] });
  assert.doesNotMatch(order.steps.at(-1)?.detail ?? "", /your current work needs them/u);
  assert.ok(runtime.submitted.some((call) => call.tool === "drop_item" && JSON.stringify(call.input).includes("cobblestone")), "the order's cobblestone is dropped");

  const home = nearHome();
  memory.setHome({ ...home, house: { ...home.house!, materials: { wall: "dirt", roof: "dirt" } } });
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -4.5 }, inventory: SMALL_MEDIEVAL_HOUSE };
  await recordedStep(clock, runner, runtime, work, { skill: "improve_house" });
  assert.equal(work.steps.at(-1)?.outcome, "done", work.steps.at(-1)?.detail ?? "");
  assert.equal(work.billed.size, 0, "a done improve forgets the bill");
});

test("an improve_house refused for missing items keeps its bill for the full inventory after it: no block of the improve bill is listed (plan 2026-12-22-house-climb-and-bill Task 1)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension: "overworld", position: { x: 0.5, y: 64, z: -4.5 }, inventory: [{ name: "oak_planks", count: 27 }, { name: "stone", count: 32 }, { name: "egg", count: 13 }] };
  const { runner, memory } = runnerNeeding(runtime);
  const home = nearHome();
  memory.setHome({ ...home, house: { ...home.house!, materials: { wall: "dirt", roof: "dirt" } } });
  const work = newWork({ text: "improve my house", requester: null, purpose: "building" });
  await recordedStep(clock, runner, runtime, work, { skill: "improve_house" });
  assert.equal(work.steps.at(-1)?.outcome, "failed");
  assert.match(work.steps.at(-1)?.detail ?? "", /missing/u, "refused for missing items");
  runtime.failNext.collect_block = { error: "[INVENTORY_FULL] no free inventory slot" };
  await recordedStep(clock, runner, runtime, work, MINE_DIRT);
  const detail = work.steps.at(-1)?.detail ?? "";
  assert.match(detail, /32 stone/u);
  assert.doesNotMatch(detail, /oak_planks/u, "the improve bill's oak_planks are needed, not junk");
});

test("after a restart the lead's age comes from the stored time", async () => {
  const now = Date.parse("2026-12-19T12:00:00.000Z");
  const clock = createFakeClock({ mode: "mocked", startMs: now });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  // Bred 30 minutes before the recall: a restore that stamped its own time would read "14 min ago", not "44 min ago".
  const herd: KnownHerd = { animal: "cow", x: 12, y: 64, z: -16, dimension: "minecraft:overworld", bredAt: new Date(now - 30 * 60_000).toISOString(), adultsNear: 2, youngNear: 1 };
  runtime.notes = [memoryNote({ kind: "herd", ...herd })];
  refusedCowHunt(runtime);
  const { runner } = stepRunnerFor(runtime);
  await runner["host"].memory.recallMemory();
  await clock.advance(14 * 60_000);
  const work = newWork({ text: "hunt the cow", requester: null, purpose: null });
  const hunt = decision({ skill: "hunt", mob: "cow", drop: "beef", count: 1 });
  const hunted = await clock.settle(runner.runChosenStep(work, hunt, await runtime.status()), 1_000);
  assert.deepEqual(hunted.result, { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained. (you bred cow at 12 -16, 20 blocks away, 44 min ago; cow: none loaded, spawns in plains, none explored; hunted cow for beef; no other mob drops it)", sourceFailure: true });
});

test("ask_help through the step runner posts a need for an own goal, and is refused for an order, an errand, a hand-off and a situation", async () => {
  const runtime = new FakeRuntime();
  runtime.blockTags = { spruce_log: ["logs"] };
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 3, y: 64, z: 0 } }] };
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => {} });
  board.join("Ayla", {});
  board.join("Theo", {});
  const help: HelpHost = {
    board, self: "Ayla", facts: new GameFacts(runtime, () => undefined), bounds: { answerMs: 60_000, startMs: 60_000, quietMs: 60_000 },
    members: () => ["Theo"], bandOf: () => "neutral", tastesOf: () => ({ loves: ["woodcutting"], likes: [], dislikes: [], hates: [] }),
  };
  const { runner } = stepRunnerFor(runtime, testPersona(), undefined, undefined, { help });
  const ask: Step = { skill: "ask_help", items: [{ item: "spruce_log", count: 8 }], say: "Logs, please?" };
  const send = async (work: Work) => (await runner.runChosenStep(work, decision(ask), await runtime.status())).result;
  const own = { text: "get logs", requester: null, purpose: null };
  const refused = { status: "failed", detail: "ask_help is only for a goal of your own: go on without it." };
  const handoff = { tradeId: "t1", partner: "Theo", kind: "give" } as unknown as NonNullable<Work["objective"]["handoff"]>;
  assert.deepEqual(await send(newWork({ ...own, requester: "Steve" })), refused, "order");
  assert.deepEqual(await send(newWork({ ...own, needErrand: { needId: "n9", poster: "Theo", items: [{ item: "spruce_log", count: 8 }] } })), refused, "errand");
  assert.deepEqual(await send(newWork({ ...own, handoff })), refused, "hand-off");
  const situation = { info: { kind: "night" }, order: null, told: false } as unknown as SituationState;
  assert.deepEqual(await send(pushSituation([newWork(own)], situation, "night", decision(ask))), refused, "situation");
  assert.equal(board.openNeed("Ayla", "woodcutting"), null);
  assert.equal((await send(newWork(own))).status, "done");
  assert.deepEqual(board.openNeed("Ayla", "woodcutting")?.to, ["Theo"]);
});

// A member's errand (collaboration S2b, spec D4 and D5): what Theo's steps report of Ayla's need, and its give to her.

const LOOK: Step = { skill: "list_houses", family: "nobody" };

test("an errand's give counts what the poster took, not what was tossed, pays no trade, and says what is still owed", async () => {
  const e = errandOf(64, 40);
  e.toss(40, 30);
  const result = await e.send(give(40));
  assert.deepEqual(e.need()?.taken, [{ item: LOG, count: 30 }]);
  assert.deepEqual(e.tradeGives, []);
  // The 10 she did not take lie at her feet (the runtime's `collected` means all of the toss), so they are not owed again.
  assert.match(result.status === "done" ? result.detail : "", /you still owe "Ayla" 24 spruce_log: give_item them too\.$/u);
});

test("an errand's hand-over of the very item an agreed trade has me give its poster runs: the need takes it, the trade is owed still", async () => {
  const e = errandOf(4, 6);
  await e.relations.book.update("Ayla", (record) => ({ ...record, trades: [{
    id: "Theo-Ayla-1", partner: "Ayla", give: [{ item: LOG, count: 2 }], get: [{ item: "iron_ingot", count: 1 }], first: "them", state: "agreed",
    createdAt: 1, agreedAt: 1, receivedAt: null, gaveAt: null, received: [], endedAt: null, brokenBy: null, late: false, note: "", handedBack: [], gaveSome: [],
  }] }));
  e.toss(4, 4);
  const result = await e.send(give(4));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(e.need(), null, "delivered");
  assert.deepEqual([e.relations.book.trades()[0]?.state, e.relations.book.trades()[0]?.gaveSome], ["agreed", []]);
  assert.deepEqual(e.tradeGives, []);
});

test("a yes to her need and to a trade for the same item: the errand's give ends the need, the trade's own give its side, and both deals end", async () => {
  const trades = new TradeBoard();
  const e = errandOf(4, 6, { trades });
  await e.relations.book.update("Ayla", (record) => ({ ...record, trades: [{
    id: "Theo-Ayla-1", partner: "Ayla", give: [{ item: LOG, count: 2 }], get: [{ item: "iron_ingot", count: 1 }], first: "them", state: "agreed",
    createdAt: new Date().getTime(), agreedAt: new Date().getTime(), receivedAt: null, gaveAt: null, received: [], endedAt: null, brokenBy: null, late: false, note: "", handedBack: [], gaveSome: [],
  }] }));
  trades.isLocal = () => true;
  trades.receivedBy = () => [];
  const tick = () => e.relations.trades.tick(e.runtime.snapshot, new Set(), new AbortController().signal);
  await tick();

  e.toss(4, 4);
  await e.send(give(4), e.errand());
  assert.equal(e.need(), null, "the need is delivered");
  await e.relations.trades.settled();
  assert.deepEqual([e.relations.book.trades()[0]?.state, e.relations.book.trades()[0]?.gaveSome], ["agreed", []], "the trade's side is owed still");

  e.toss(2, 2);
  await e.send(give(2));
  e.runtime.snapshot = { ...e.runtime.snapshot, inventory: [{ name: "iron_ingot", count: 1 }] };
  await tick();
  await e.relations.trades.settled();

  assert.equal(e.relations.book.trades()[0]?.state, "done", e.relations.book.trades()[0]?.note);
});

/** A bot whose agreed trade owes Ayla 27 logs, on a board where `show` sets what her record says she received. */
async function owingAyla() {
  const trades = new TradeBoard();
  const e = errandOf(4, 30, { trades });
  await e.relations.book.update("Ayla", (record) => ({ ...record, trades: [{
    id: "Theo-Ayla-1", partner: "Ayla", give: [{ item: LOG, count: 27 }], get: [{ item: "iron_ingot", count: 1 }], first: "them", state: "agreed",
    createdAt: new Date().getTime(), agreedAt: new Date().getTime(), receivedAt: null, gaveAt: null, received: [], endedAt: null, brokenBy: null, late: false, note: "", handedBack: [], gaveSome: [],
  }] }));
  trades.isLocal = () => true;
  let shown: readonly { item: string; count: number }[] = [];
  trades.receivedBy = () => shown;
  const stillOwed = () => e.relations.trades.owed().find((owed) => owed.item === LOG)?.count;
  const show = (count: number) => { shown = [{ item: LOG, count }]; };
  const tick = () => e.relations.trades.tick(e.runtime.snapshot, new Set(), new AbortController().signal);
  return { e, show, tick, stillOwed };
}

test("a give of its own to the partner counts once: the partner's record, seen while the give runs, is not counted beside it", async () => {
  const { e, show, tick, stillOwed } = await owingAyla();
  e.toss(12, 12);
  e.onGive(async () => {
    // Ayla has the logs, and her record says so, before the give answers.
    show(12);
    await tick();
  });

  await e.send(give(12));
  await e.relations.trades.settled();

  const [trade] = e.relations.book.trades();
  assert.deepEqual([trade?.state, stillOwed()], ["agreed", 15], trade?.note);
});

for (const cut of ["a body that is down", "an owner's stop", "a body the host stopped"] as const) {
  test(`a give cut by ${cut} leaves the partner's record to be counted`, async () => {
    const { e, show, tick, stillOwed } = await owingAyla();
    // The toss is still running when the owner stops the step.
    if (cut === "an owner's stop") e.runtime.durations.drop_item = 5;
    e.onGive(() => {
      show(12);
      if (cut === "a body that is down") throw new BodyDown(null, new Error("down"));
      if (cut === "an owner's stop") e.work.running!.controller.abort();
      else e.runtime.bodyStopped = () => new BodyStopped("stopped");
    });

    const sent = e.send(give(12));
    if (cut === "an owner's stop") assert.equal((await sent).status, "stopped");
    else await assert.rejects(sent);
    await tick();
    await e.relations.trades.settled();

    assert.equal(stillOwed(), 15);
  });
}

test("a second give adds to the first, and the one that completes the need ends it delivered", async () => {
  const e = errandOf(4, 4);
  e.toss(1, 1);
  await e.send(give(1));
  e.toss(3, 3);
  const result = await e.send(give(3));
  assert.equal(e.need(), null, "delivered");
  assert.equal(e.board.endedLately("Ayla", "woodcutting", MIN), false, "a delivery");
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /still owe/u);
});

for (const tps of [20, 10]) {
  test(`a toss nobody confirmed counts nothing for the taker; picked up 10 ticks later at ${tps} tps, the poster's gain delivers it`, async () => {
    const e = errandOf(4, 4);
    e.toss(4, 0);
    const result = await e.send(give(4));
    assert.deepEqual(e.need()?.taken, []);
    assert.doesNotMatch(result.status === "done" ? result.detail : "", /still owe/u);
    await e.clock.advance(10 * 1_000 / tps);
    e.board.receive("Ayla", [{ item: LOG, count: 4 }], e.board.awaitedBy("Ayla").ids, new Set(["theo"]));
    assert.equal(e.need(), null, "delivered");
    assert.equal(e.board.endedLately("Ayla", "woodcutting", MIN), false, "a delivery");
  });
}

test("what an errand's give takes above the need is a give like any other", async () => {
  const e = errandOf(4, 10);
  e.toss(10, 10);
  await e.send(give(10));
  assert.equal(e.need(), null);
  assert.deepEqual(e.tradeGives, [["Ayla", LOG, 6]]);
});

test("an errand's give of another item, or to another player, is a give like any other", async () => {
  const e = errandOf(4, 4);
  e.runtime.snapshot = { ...e.runtime.snapshot, players: [...e.runtime.snapshot.players, { username: "Mo", position: { x: 2, y: 64, z: 0 } }] };
  e.toss(2, 2);
  await e.send(give(2, "Mo"));
  assert.deepEqual(e.tradeGives, [["Mo", LOG, 2]]);
  assert.deepEqual(e.need()?.taken, []);
});

test("a poster who keeps walking counts nothing: the errand goes on with no word of where they are", async () => {
  const e = errandOf(4, 4);
  const error = "[DROP_RECIPIENT_MOVING] Ayla kept walking; nothing was tossed.";
  e.runtime.dropOutcomes.push({ status: "failed", error, dropped: [{ item: LOG, dropped: 0 }] });
  e.onGive(() => e.clock.advance(MIN)); // the drop takes the whole time the give is tried for, so it is not tried again
  const result = await e.send(give(4));
  assert.deepEqual(result, { status: "failed", detail: error, reason: "recipient_busy" });
  assert.deepEqual(e.need()?.taken, []);
});

// What the code does now, no spec decides it: only `recipient_busy` is kept apart, so a give the reflex cut is an errand's failed give like any other.
test("an errand's give the reflex cut (body_taken) counts nothing for the need, is told where the poster is and is remembered as one failed step (the join of main's body_taken reason and the collaboration track's errand give)", async () => {
  const e = errandOf(4, 4);
  // The poster's own peer says it stands elsewhere than the taker sees it: what any failed give of an errand is told.
  e.ayla.position = { ...e.ayla.position, x: 100, y: 70, z: -5 };
  const error = "Cancelled: the survival reflex took the body.";
  e.runtime.failNext.drop_item = { status: "cancelled", error };
  const result = await e.send(give(4));
  assert.deepEqual(result, { status: "failed", detail: `${error}; "Ayla" is at 100 70 -5: go_to it, then give_item again.`, reason: "body_taken" });
  assert.deepEqual(e.need()?.taken, []);
  assert.deepEqual(e.runner["host"].failedSteps.earlier(await e.runtime.status()).map(({ count }) => count), [1]);
});

test("a give that cannot reach the poster is told where they are, and in another dimension which one", async () => {
  for (const [at, told] of [
    [{ x: 100, y: 70, z: -5 }, '"Ayla" is at 100 70 -5: go_to it, then give_item again.'],
    [{ x: 3, y: 64, z: 0, dimension: "minecraft:the_nether" }, '"Ayla" is in the_nether, not in your dimension: go there, then give_item again.'],
  ] as const) {
    const e = errandOf(4, 4);
    e.ayla.position = { dimension: e.runtime.snapshot.dimension, ...at };
    e.runtime.snapshot = { ...e.runtime.snapshot, players: [{ username: "Ayla", position: null }] };
    const result = await e.send(give(4));
    assert.equal(result.status, "failed");
    assert.ok(result.status === "failed" && result.detail.endsWith(`; ${told}`), JSON.stringify(result));
  }
});

test("where the poster is: not told within 6 blocks, told past them, and told when it is out of reach beside the taker", async () => {
  for (const [x, told] of [[6, false], [7, true]] as const) {
    const e = errandOf(4, 4);
    e.ayla.position = { ...e.ayla.position, x };
    e.runtime.snapshot = { ...e.runtime.snapshot, players: [{ username: "Ayla", position: null }] };
    const result = await e.send(give(4));
    assert.equal(result.status === "failed" && result.detail.includes("then give_item again."), told, `${x} blocks: ${JSON.stringify(result)}`);
  }
  const e = errandOf(4, 4);
  e.runtime.dropOutcomes.push({ status: "failed", error: "[DROP_RECIPIENT_OUT_OF_REACH] Ayla stands above me; nothing was tossed.", dropped: [{ item: LOG, dropped: 0 }] });
  const result = await e.send(give(4));
  assert.match(result.status === "failed" ? result.detail : "", /"Ayla" is at 3 64 0: go_to it/u);
});

test("1 log carried at minute 0 and 10 received at minute 14: the need is open at minute 16", async () => {
  const e = errandOf(64, 1);
  await e.send(LOOK);
  await e.clock.advance(14 * MIN);
  e.board.givenNeed("n1", "poster", LOG, 10);
  await e.clock.advance(2 * MIN);
  assert.notEqual(e.need(), null);
});

test("40 of 64 given at minute 0, then 5 carried at minute 14: the need is open at minute 16", async () => {
  const e = errandOf(64, 40);
  e.toss(40, 40);
  await e.send(give(40));
  await e.clock.advance(14 * MIN);
  e.runtime.snapshot = { ...e.runtime.snapshot, inventory: [{ name: LOG, count: 5 }] };
  await e.send(LOOK);
  await e.clock.advance(2 * MIN);
  assert.notEqual(e.need(), null);
});

test("20 logs carried, a give from minute 10 to 30 that fails: open at minute 34, lapsed after minute 35", async () => {
  const e = errandOf(64, 20);
  await e.send(LOOK);
  await e.clock.advance(10 * MIN);
  e.onGive(() => e.clock.advance(20 * MIN));
  e.runtime.dropOutcomes.push({ status: "failed", error: "[DROP_RECIPIENT_MOVING] Ayla kept walking; nothing was tossed.", dropped: [{ item: LOG, dropped: 0 }] });
  await e.send(give(20));
  await e.clock.advance(4 * MIN);
  assert.notEqual(e.need(), null, "minute 34: the 20 minutes of the give are not counted");
  await e.clock.advance(MIN + 1);
  assert.equal(e.need(), null, "a moment after minute 35: lapsed");
});

test("after a give that failed with all the logs carried the need is still held", async () => {
  const e = errandOf(4, 4);
  e.runtime.dropOutcomes.push({ status: "failed", error: "[DROP_RECIPIENT_MOVING] Ayla kept walking; nothing was tossed.", dropped: [{ item: LOG, dropped: 0 }] });
  await e.send(give(4));
  assert.equal(e.need()?.holding, true);
});

test("a give cut by a body that is down, or by an order, leaves a part carried to the quiet clock", async () => {
  for (const cut of ["body down", "order"] as const) {
    const e = errandOf(64, 20);
    e.onGive(() => {
      if (cut === "body down") throw new BodyDown(null, new Error("down"));
      e.work.step?.abort();
    });
    await e.send(give(20)).catch((error: unknown) => assert.ok(error instanceof BodyDown, String(error)));
    assert.equal(e.need()?.holding, false, cut);
    await e.clock.advance(11 * MIN);
    assert.notEqual(e.need(), null, `${cut}: the errand's first step started the quiet clock`);
    await e.clock.advance(4 * MIN + 1);
    assert.equal(e.need(), null, `${cut}: lapsed`);
  }
});

test("the statuses the step reads, at its start and during it, reach the village: the poster's position is told from them", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Ayla", position: { x: 3, y: 64, z: 0 } }], inventory: [{ name: LOG, count: 4 }] };
  const seen: number[] = [];
  const village = { tellIfPlotsChanged: () => {}, told: () => {}, saw: (snapshot: BotSnapshot) => { seen.push(snapshot.position.y); } };
  const submit = runtime.submit.bind(runtime);
  const atSubmit: number[] = [];
  runtime.submit = async (tool, input) => { atSubmit.push(seen.length); runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 70, z: 0 } }; return submit(tool, input); };
  const { runner } = stepRunnerFor(runtime, testPersona(), undefined, undefined, { village });
  await runner.runChosenStep(newWork({ text: "give", requester: null, purpose: null }), decision(give(4)), await runtime.status());
  assert.ok((atSubmit[0] ?? 0) > 0, "the start read was seen before the first action");
  assert.ok(seen.includes(70), "a read after the action moved the bot was seen");
});

test("an ask_chest step tells the owner this bot's card with its whisper", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Ayla", position: { x: 3, y: 64, z: 0 } }] };
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  chestBoard.join("Theo");
  chestBoard.join("Ayla");
  const relations = new AgentRelations({
    persona: testPersona({ username: "Theo" }), mind: scriptedMind().mind, runtime, body: {} as Body, takeHandoff: () => {}, isAgent: () => true, lacks: () => [], shortOfObjective: () => [],
    journal: () => {}, log: () => {}, hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false,
  });
  const told: string[][] = [];
  const village = { tellIfPlotsChanged: () => {}, told: (names: readonly string[]) => { told.push([...names]); } };
  const { runner, memory } = stepRunnerFor(runtime, { username: "Theo" }, undefined, undefined, { village, relations }, { chestBoard });
  memory.claims.push({ owner: "Ayla", kind: "area", pending: false, dimension: runtime.snapshot.dimension, min: { x: 0, y: 60, z: 0 }, max: { x: 10, y: 70, z: 10 }, sign: { x: 0, y: 64, z: 0 }, lines: ["Ayla's shop"] });
  const step = stepSchema.parse({ skill: "ask_chest", owner: "Ayla", op: "take", items: [{ item: "bread", count: 3 }], say: "Could I take 3 bread, Ayla?" });
  const run = await runner.runChosenStep(newWork({ text: "borrow bread", requester: null, purpose: "farming" }), decision(step), await runtime.status());
  assert.equal(run.result.status, "done", JSON.stringify(run.result));
  assert.deepEqual(told, [["Ayla"]]);
});

test("an ask of a player whose words the runner's family check refuses is not whispered", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Ayla", position: { x: 3, y: 64, z: 0 } }] };
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  chestBoard.join("Theo");
  const relations = new AgentRelations({
    persona: testPersona({ username: "Theo" }), mind: scriptedMind().mind, runtime, body: {} as Body, takeHandoff: () => {}, isAgent: () => false, lacks: () => [], shortOfObjective: () => [],
    journal: () => {}, log: () => {}, hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false,
  });
  const mind = scriptedMind();
  mind.chat.checkReply({ job_unfit: false, say_unfit: true, why: "an insult" });
  const { runner, memory } = stepRunnerFor(runtime, { username: "Theo" }, mind.mind, undefined, { relations }, { chestBoard });
  memory.claims.push({ owner: "Ayla", kind: "area", pending: false, dimension: runtime.snapshot.dimension, min: { x: 0, y: 60, z: 0 }, max: { x: 10, y: 70, z: 10 }, sign: { x: 0, y: 64, z: 0 }, lines: ["Ayla's shop"] });
  const step = stepSchema.parse({ skill: "ask_chest", owner: "Ayla", op: "take", items: [{ item: "bread", count: 3 }], say: "Hand over the bread, Ayla." });
  const run = await runner.runChosenStep(newWork({ text: "borrow bread", requester: null, purpose: "farming" }), decision(step), await runtime.status());
  assert.equal(run.result.status, "failed", JSON.stringify(run.result));
  assert.match(JSON.stringify(run.result), /not fit for children/u);
  assert.deepEqual(runtime.said, []);
});

/** A runner whose bot stands at 0 0 with a hurt recorded 5 minutes ago at 100 100, on an installed mocked clock. */
function runnerByDanger() {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 },
    dangers: [{ dimension: null, position: { x: 100, y: 64, z: 100 }, at: new Date(Date.now() - 5 * MIN).toISOString(), died: false, reach: 16, threats: [{ name: "pillager", count: 1 }] }] };
  return { runtime, ...stepRunnerFor(runtime) };
}
const WALK_THERE: Step = { skill: "go_to", x: 100, z: 100 };
const navigationsOf = (runtime: FakeRuntime): number => runtime.submitted.filter((call) => call.tool === "navigate").length;

test("a walk into a dangerous place is told once and nothing runs; sent again it walks, with no memory of a failure", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner, failedSteps } = runnerByDanger();
  const work = newWork({ text: "go there", requester: null, purpose: "exploring" });
  const send = async () => {
    const snapshot = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, decision(WALK_THERE), snapshot), 5_000);
    return { run, record: await clock.settle(runner.recordStep(work, decision(WALK_THERE), run, snapshot), 5_000) };
  };
  const first = await send();
  assert.equal(first.record?.outcome, "done");
  assert.equal(first.record?.told, true);
  assert.equal(first.record?.detail, "not started: at 100 100, where a pillager hurt you 5 min ago; this step sent again starts");
  assert.equal(navigationsOf(runtime), 0);
  assert.deepEqual([work.doneSteps, work.doneLabels], [0, []]);
  assert.deepEqual(failedSteps.earlier(await runtime.status()), []);

  const second = await send();
  assert.equal(second.record?.told, undefined, second.record?.detail ?? "");
  assert.ok(navigationsOf(runtime) > 0);
});

test("a held build keeps its bill and the wanted items", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner } = runnerByDanger();
  const build: Step = { skill: "build", structure: "house", size: "small", x: 100, y: 64, z: 100 };
  const work = newWork({ text: "build a house", requester: null, purpose: "building" });
  work.billed.add("oak_planks");
  work.wanted.set("oak_log", 3);
  const snapshot = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, decision(build), snapshot), 5_000);
  const record = await clock.settle(runner.recordStep(work, decision(build), run, snapshot), 5_000);
  assert.equal(record?.told, true, record?.detail ?? "");
  assert.deepEqual([...work.billed], ["oak_planks"]);
  assert.equal(work.wanted.get("oak_log"), 3);
});

for (const kind of ["night", "low_health"] as const) test(`a ${kind} menu's step is never held`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner } = runnerByDanger();
  const own = newWork({ text: "build a house", requester: null, purpose: "building" });
  const situation = pushSituation([own], { info: { kind, cause: "dusk", raisedAt: 0 }, order: null, told: false }, kind, decision(WALK_THERE));
  const run = await clock.settle(runner.runChosenStep(situation, decision(WALK_THERE), await runtime.status()), 5_000);
  assert.ok(run.result.status !== "stopped" && !run.result.detail.startsWith("not started:"), JSON.stringify(run.result));
  assert.ok(navigationsOf(runtime) > 0);
});

test("a held build is no done step at an order's end: a part-built build stays open and no check or end line is asked", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner } = runnerByDanger();
  const build: Step = { skill: "build", structure: "house", size: "small", x: 100, y: 64, z: 100 };
  const work = newWork({ text: "build me a house", requester: "Tester", purpose: "building" });
  work.steps.push({ step: "build house", skill: "build", outcome: "done", detail: "stage 1 of 4 built", goesOn: "stages 2-4 left" });
  work.carried.push(null);
  const snapshot = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, decision(build), snapshot), 5_000);
  await clock.settle(runner.recordStep(work, decision(build), run, snapshot), 5_000);
  const held = work.steps.at(-1);
  assert.equal(held?.held, true, JSON.stringify(held));
  assert.equal(workGoesOn(work.steps), true);
  assert.equal(orderCheckRuns(work.objective, false, held), false);
  assert.equal(orderCheckLine(work.objective, held, false), "");
  // The check said "goes on" before the hold: a held step does not lose that.
  work.steps.splice(0, 1, { step: "go there", outcome: "done", detail: "arrived" });
  work.saidLeft = work.steps[0]!;
  assert.equal(partLeft(work), true);
});
