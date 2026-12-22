// What a build leaves of its home plot and of its unfinished note: a house given up, a brain killed mid-build, a give-back that throws.
import assert from "node:assert/strict";
import test from "node:test";
import { AgentMemory } from "../agent/agent-memory.ts";
import { FailedSteps } from "../agent/failed-steps.ts";
import { GameFacts } from "../agent/game-facts.ts";
import { StepRunner } from "../agent/step-runner.ts";
import { newWork } from "../agent/work.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { TillFacts } from "../farming/site.ts";
import type { KnownPlace } from "../mind.ts";
import { planHouse, styleOrDefault } from "../building/plan.ts";
import { runStep, type SkillContext, type SkillResult, type UnfinishedHouse } from "../skills.ts";
import { FakeRuntime, scriptedMind, SMALL_MEDIEVAL_HOUSE, testPersona } from "../testing.ts";
import { houseBox } from "./build-house.ts";
import { contextFor, refusedBuild } from "./skill-fixtures.test.ts";

/** Where the bot's house goes when it builds standing at the origin. */
const DOOR = { x: 0, y: 64, z: 2 };
const BUILD = { skill: "build", structure: "house", size: "small" } as const;
/** The bump on the site: the one cell leveling has to dig. */
const BUMP = "-4,64,0";

/** The bot at the origin with a small house's materials and what leveling a bump takes. */
function builder(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "wooden_shovel", count: 1 }] };
  return runtime;
}

/** One brain run: its memory and its skills share one body, as the agent's do, and the unfinished note is saved through the memory. */
function brain(runtime: FakeRuntime, extra: Partial<SkillContext> = {}): { readonly memory: AgentMemory; readonly context: SkillContext } {
  const body = new Body(runtime, () => undefined, INSTANT_TYPING);
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, body);
  const context = contextFor(runtime, { body, style: "medieval", self: "Ayla", building: memory.building, saveUnfinished: () => memory.memorizeUnfinishedHouse(), ...extra });
  return { memory, context };
}

/** What the next brain remembers of the unfinished house: recalled from the notes the runtime kept. */
async function recalledUnfinished(runtime: FakeRuntime): Promise<UnfinishedHouse | null> {
  const { memory } = brain(runtime);
  await memory.recallMemory();
  return memory.building.unfinished;
}

const homePlots = (runtime: FakeRuntime) => runtime.areas.filter((area) => area.plot?.kind === "home").length;
const labels = (runtime: FakeRuntime) => runtime.areas.map((area) => area.label);
const detailOf = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);

/** An unfinished house noted before this build, its door at `x`, `DOOR.z`. */
const noted = (x: number, size = "small"): UnfinishedHouse => ({ kind: `${size} medieval house`, site: { door: { ...DOOR, x }, facing: "north" }, owner: "Ayla", dimension: "overworld", part: 1 });

/**
 * Builds the house at `step` twice, one cell refused each time: after two parts stand, then on the resume, so the house is
 * given up. Returns the second answer.
 */
async function givenUpOnResume(runtime: FakeRuntime, context: SkillContext, step: Parameters<typeof runStep>[0] = BUILD): Promise<SkillResult> {
  const submit = runtime.submit.bind(runtime);
  const refuse = () => { runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: "refused" }]); };
  let calls = 0;
  runtime.submit = (tool, input) => {
    if (tool === "build_structure" && (calls += 1) === 3) refuse();
    return submit(tool, input);
  };
  assert.equal((await runStep(step, context)).status, "failed");
  assert.equal(homePlots(runtime) > 0 && context.building!.unfinished !== null, true, "parts stand: the plot and the note are kept");
  refuse();
  const result = await runStep(step, context);
  runtime.submit = submit;
  assert.match(detailOf(result), /build somewhere else, or clear that cell first/u);
  return result;
}

test("a house given up on its resume gives its home plot back, and the next house is built 15 blocks away", async () => {
  const runtime = builder();
  const { context } = brain(runtime);
  await givenUpOnResume(runtime, context);
  assert.equal(homePlots(runtime), 0, "no house, no home plot");
  assert.deepEqual(labels(runtime), []);
  assert.equal(await recalledUnfinished(runtime), null);
  const next = await runStep({ ...BUILD, x: 15, y: 64, z: 2 }, context);
  assert.equal(next.status, "done", detailOf(next));
});

/** Tom's area appears over the site once the house box is protected: the leveling is refused, so the house is given up at its first call. */
function tomBuildsOver(runtime: FakeRuntime): void {
  const protect = runtime.protectRegion.bind(runtime);
  runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    if (request.label === "small medieval house") runtime.areas.push({ regionId: 90, label: "Tom's base", owner: "Tom", min: { x: -2, y: 60, z: 0 }, max: { x: 2, y: 70, z: 4 } });
    return outcome;
  };
}

/** A new house given up at its first call: the leveling is refused. */
async function givenUpAtOnce(extra: Partial<SkillContext> = {}, before: UnfinishedHouse | null = null): Promise<{ readonly runtime: FakeRuntime; readonly context: SkillContext }> {
  const runtime = builder();
  const { context } = brain(runtime, extra);
  context.building!.unfinished = before;
  tomBuildsOver(runtime);
  assert.match(detailOf(await runStep(BUILD, context)), /that unfinished house is given up/u);
  return { runtime, context };
}

const knownHouse = (dimension: string): KnownPlace => ({ name: "the house you built", detail: "a house", own: true, house: { size: "small", style: "medieval", door: { ...DOOR, x: 5 }, facing: "north", materials: {}, dimension } });

/** A noted house that keeps an earlier one (its `previous`): both notes are put back whole. */
const NOTED_KEEPING_EARLIER: UnfinishedHouse = { ...noted(40), previous: noted(80, "large") };

// A house given up at its first call: the note that stood before comes back, and only another house's door (not one of
// another dimension) keeps the plot.
const GIVEN_UP = [
  { name: "a house noted far off: its note is back, no plot", extra: {}, before: noted(40), plots: 0 },
  { name: "another unfinished house's door in the plot: the plot is kept", extra: {}, before: noted(5, "large"), plots: 1 },
  { name: "a known house's door in the plot: the plot is kept", extra: { ownHouses: () => [knownHouse("overworld")] }, before: noted(40), plots: 1 },
  { name: "a known house of another dimension: the plot goes", extra: { ownHouses: () => [knownHouse("the_nether")] }, before: noted(40), plots: 0 },
  { name: "a noted house that keeps an earlier one: both are back", extra: {}, before: NOTED_KEEPING_EARLIER, plots: 0 },
];

for (const row of GIVEN_UP) {
  test(`a house given up at its first call, ${row.name}`, async () => {
    const { runtime, context } = await givenUpAtOnce(row.extra, row.before);
    assert.equal(homePlots(runtime), row.plots);
    assert.deepEqual(context.building!.unfinished, row.before);
    assert.deepEqual(await recalledUnfinished(runtime), row.before);
  });
}

// A new build that ends at the leveling with nothing standing, its plot and box given back.
const ENDED_AT_LEVELING = [
  { name: "stopped", end: (controller: AbortController) => controller.abort(), status: "stopped" },
  { name: "failed", end: (_controller: AbortController, runtime: FakeRuntime) => { runtime.failNext.build_structure = { error: "[PATH_NOT_FOUND] no way there" }; }, status: "failed" },
] as const;

for (const row of ENDED_AT_LEVELING) {
  test(`a new build ${row.name} during the leveling puts back the house noted before`, async () => {
    const runtime = builder();
    runtime.world.set(BUMP, "grass_block");
    const controller = new AbortController();
    const submit = runtime.submit.bind(runtime);
    runtime.submit = (tool, input) => {
      if (tool === "build_structure") row.end(controller, runtime);
      return submit(tool, input);
    };
    const { context } = brain(runtime, { signal: controller.signal });
    context.building!.unfinished = NOTED_KEEPING_EARLIER;
    assert.equal((await runStep(BUILD, context)).status, row.status);
    assert.deepEqual(labels(runtime), []);
    assert.deepEqual(context.building!.unfinished, NOTED_KEEPING_EARLIER);
    assert.deepEqual(await recalledUnfinished(runtime), NOTED_KEEPING_EARLIER);
  });
}

test("a new build stopped at the claim sign puts back the house noted before", async () => {
  const runtime = builder();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "oak_sign", count: 1 }] };
  runtime.blockTags = { ...runtime.blockTags, oak_sign: ["standing_signs"] };
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (tool, input) => {
    if (tool === "place_sign") controller.abort();
    return submit(tool, input);
  };
  const { context } = brain(runtime, { signal: controller.signal });
  context.building!.unfinished = noted(40);
  assert.equal((await runStep(BUILD, context)).status, "stopped");
  assert.equal(runtime.submitted.some((call) => call.tool === "build_structure"), false, "stopped before the first block");
  assert.deepEqual(context.building!.unfinished, noted(40));
  assert.deepEqual(await recalledUnfinished(runtime), noted(40));
});

/** Submits as the runtime does up to the first call `dies` picks, which never answers: the brain that sent it is killed there. */
function killAt(runtime: FakeRuntime, dies: (tool: string, input: Readonly<Record<string, unknown>>) => boolean): Promise<Readonly<Record<string, unknown>>> {
  const submit = runtime.submit.bind(runtime);
  return new Promise((reached) => {
    runtime.submit = (tool, input) => {
      if (!dies(tool, input)) return submit(tool, input);
      runtime.submit = submit;
      reached(input);
      return new Promise(() => undefined);
    };
  });
}

/** True from the `count`-th `build_structure` on. */
function nthBuild(count: number): (tool: string) => boolean {
  let calls = 0;
  return (tool) => tool === "build_structure" && (calls += 1) >= count;
}

test("a brain killed with two parts standing, resumed and refused at once, keeps the house box", async () => {
  const runtime = builder();
  const killed = killAt(runtime, nthBuild(3));
  void runStep(BUILD, brain(runtime).context);
  await killed;
  const next = brain(runtime);
  await next.memory.recallMemory();
  assert.equal(next.memory.building.unfinished?.part, 2);
  runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: "refused" }]);
  assert.equal((await runStep(BUILD, next.context)).status, "failed");
  assert.deepEqual(labels(runtime), ["small medieval house", "small medieval house"], "the plot and the house box");
});

test("a brain killed while the finished house is remembered still has its note", async () => {
  const runtime = builder();
  const killed = killAt(runtime, (tool, input) => tool === "note_save" && String(input.context).includes("house you built"));
  const { memory, context } = brain(runtime);
  void runStep(BUILD, { ...context, remember: (place) => memory.learnPlace(place) });
  await killed;
  assert.notEqual(await recalledUnfinished(runtime), null);
});

for (const [where, x] of [["the same door", 0], ["6 blocks from the door", 6]] as const) {
  test(`a brain killed during the leveling leaves a note: the next one asked to build at ${where} finishes that house`, async () => {
    const runtime = builder();
    runtime.world.set(BUMP, "grass_block");
    const killed = killAt(runtime, nthBuild(1));
    void runStep(BUILD, brain(runtime).context);
    const leveling = await killed;
    assert.deepEqual(leveling.blocks, [{ x: -4, y: 64, z: 0, block_name: "air" }], "the kill is in the leveling");
    const unfinished = await recalledUnfinished(runtime);
    assert.deepEqual(unfinished && [unfinished.site.door, unfinished.part, unfinished.prepared], [DOOR, 0, false]);
    const next = brain(runtime);
    await next.memory.recallMemory();
    const result = await runStep({ ...BUILD, x, y: 64, z: 2 }, next.context);
    assert.equal(result.status, "done", detailOf(result));
    assert.match(detailOf(result), /^built a small medieval house, door at x=0 y=64 z=2 .*resumed your unfinished/u);
    assert.equal(homePlots(runtime), 1);
    assert.deepEqual(labels(runtime).filter((label) => label.startsWith("leveling ")), []);
  });
}

test("a brain killed after the site is ready leaves a note that does not level it again", async () => {
  const runtime = builder();
  runtime.world.set(BUMP, "grass_block");
  // The first `build_structure` is the leveling; the next one is part 1, where the brain is killed.
  const killed = killAt(runtime, nthBuild(2));
  void runStep(BUILD, brain(runtime).context);
  await killed;
  assert.equal((await recalledUnfinished(runtime))?.prepared, true);
  runtime.world.set(BUMP, "air");
  const next = brain(runtime);
  await next.memory.recallMemory();
  const result = await runStep(BUILD, next.context);
  assert.equal(result.status, "done", detailOf(result));
});

test("a throw during the leveling gives the site back and puts back the house noted before", async () => {
  const runtime = builder();
  runtime.world.set(BUMP, "grass_block");
  const before = noted(40);
  const { context } = brain(runtime);
  context.building!.unfinished = before;
  runtime.throwNext.build_structure = "[BODY_RESTARTED] the body restarted";
  await assert.rejects(runStep(BUILD, context), /the body restarted/u);
  assert.deepEqual(labels(runtime), []);
  assert.deepEqual(context.building!.unfinished, before);
  assert.deepEqual(await recalledUnfinished(runtime), before);
});

test("a house box refused puts back the house noted before", async () => {
  const runtime = builder();
  const before = noted(40);
  const { context } = brain(runtime);
  context.building!.unfinished = before;
  runtime.protectRegion = async () => ({ status: "failed", error: "[REGION_TOO_LARGE] too large" });
  assert.match(detailOf(await runStep(BUILD, context)), /^could not protect the site/u);
  assert.deepEqual(context.building!.unfinished, before);
  assert.deepEqual(await recalledUnfinished(runtime), before);
});

// A give-back that throws: only the house box's release (the leveling's own error is kept), and every release (nothing is given back).
for (const [which, fails, error] of [
  ["the house box's release", (label: string) => label === "small medieval house", /the body restarted under the build/u],
  ["every release", () => true, /the body restarted under the release/u],
] as const) {
  test(`when ${which} throws too, the first error comes out, the note stays and the next build finishes the house`, async () => {
    const runtime = builder();
    runtime.world.set(BUMP, "grass_block");
    const unprotect = runtime.unprotectRegion.bind(runtime);
    runtime.unprotectRegion = async (regionId) => {
      if (fails(runtime.areas.find((area) => area.regionId === regionId)?.label ?? "")) throw new Error("[BODY_RESTARTED] the body restarted under the release");
      return unprotect(regionId);
    };
    const { context } = brain(runtime);
    runtime.throwNext.build_structure = "[BODY_RESTARTED] the body restarted under the build";
    await assert.rejects(runStep(BUILD, context), error);
    assert.equal(context.building!.unfinished?.part, 0);
    runtime.unprotectRegion = unprotect;
    const next = await runStep({ ...BUILD, x: 6, y: 64, z: 2 }, context);
    assert.equal(next.status, "done", detailOf(next));
    assert.equal(homePlots(runtime), 1);
  });
}

test("a build step the agent runs saves the unfinished note before the first block", async () => {
  // The step never ends (its brain is killed), so its watch's timer lives on the fake clock and goes with it.
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = builder();
  runtime.blockTags = { ...runtime.blockTags, air: ["air", "replaceable"] };
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => undefined };
  const body = new Body(runtime, () => undefined, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => undefined, journalState: () => undefined, runSignal: () => new AbortController().signal, neededWork: (work) => work });
  const killed = killAt(runtime, nthBuild(1));
  void runner.runChosenStep(newWork({ text: "build a house", requester: null, purpose: "building" }), { kind: "step", thought: "", step: BUILD }, await runtime.status());
  await clock.settle(killed, 1_000);
  assert.equal((await clock.settle(recalledUnfinished(runtime), 1_000))?.kind, "small medieval house");
});

test("a finished house keeps its plot when a later build elsewhere is given up", async () => {
  const runtime = builder();
  const places: KnownPlace[] = [];
  const { context } = brain(runtime, { remember: (place) => places.push(place), ownHouses: () => places });
  assert.equal((await runStep(BUILD, context)).status, "done");
  runtime.snapshot = { ...runtime.snapshot, inventory: builder().snapshot.inventory };
  await givenUpOnResume(runtime, context, { ...BUILD, x: 40, y: 64, z: 2 });
  assert.equal(homePlots(runtime), 1, "the finished house's");
  const release = await runStep({ skill: "release_area", area: 1 }, context);
  assert.equal(release.status, "failed", detailOf(release));
});

/** Aborts the build at its `count`-th `build_structure` submit: the house stays noted where it stopped. */
function abortAtBuild(runtime: FakeRuntime, controller: AbortController, count: number): void {
  const submit = runtime.submit.bind(runtime);
  let calls = 0;
  runtime.submit = (tool, input) => {
    if (tool === "build_structure" && (calls += 1) === count) controller.abort();
    return submit(tool, input);
  };
}

/** The same brain's context with a signal no earlier abort reached, and the given overrides. */
const fresh = (context: SkillContext, extra: Partial<SkillContext> = {}): SkillContext => ({ ...context, signal: new AbortController().signal, ...extra });

/** The bot's inventory refilled with a small house's materials. */
function refill(runtime: FakeRuntime): void {
  runtime.snapshot = { ...runtime.snapshot, inventory: builder().snapshot.inventory };
}

/** A house's box as a build takes it: its door at `x` (`DOOR.z`), facing north, medieval. */
const boxAt = (size: "small" | "medium", x: number) => houseBox(planHouse(styleOrDefault("medieval"), size, { door: { ...DOOR, x }, facing: "north" }, {}, {}, []).batches.flat());

/** Where Tom's house goes (its door at x 40): the cell a refusal names is one inside it. */
const TOM = { ...BUILD, x: 40, y: 64, z: 2 } as const;
const TOM_REFUSED = { x: 41, y: 64, z: 1, detail: "refused", cause: "policy" } as const;

test("a house finished elsewhere leaves the first house's note, and the next build there resumes it", async () => {
  const runtime = builder();
  const controller = new AbortController();
  abortAtBuild(runtime, controller, 4);
  const { context } = brain(runtime, { signal: controller.signal });
  assert.equal((await runStep(BUILD, context)).status, "stopped");
  const first = structuredClone(context.building!.unfinished!);
  refill(runtime);
  assert.equal((await runStep(TOM, fresh(context, { requester: "Tom" }))).status, "done");
  assert.deepEqual(context.building!.unfinished, first);
  assert.deepEqual(await recalledUnfinished(runtime), first);
  refill(runtime);
  const next = await runStep({ ...BUILD, x: 0, y: 64, z: 2 }, fresh(context));
  assert.equal(next.status, "done", detailOf(next));
  assert.match(detailOf(next), /resumed your unfinished small medieval house/u);
  assert.equal(context.building!.unfinished, null);
});

test("a house finished elsewhere leaves the note of a house stopped by a refused cell, with that cell", async () => {
  const runtime = builder();
  runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: "refused", cause: "policy" }]);
  const { context } = brain(runtime);
  assert.notEqual((await runStep(BUILD, context)).status, "done");
  const first = structuredClone(context.building!.unfinished!);
  assert.deepEqual(first.refused?.map(({ x, y, z }) => ({ x, y, z })), [{ x: 1, y: 64, z: 1 }]);
  refill(runtime);
  assert.equal((await runStep(TOM, fresh(context, { requester: "Tom" }))).status, "done");
  assert.deepEqual(context.building!.unfinished, first);
  assert.deepEqual(await recalledUnfinished(runtime), first);
});

test("a finished house drops the note of an overlapping house in the same dimension", async () => {
  // Guard: passes on the unchanged code (its done build clears every note); planting the fault of dropping the overlap check turns it red.
  const runtime = builder();
  const { context } = brain(runtime);
  context.building!.unfinished = { ...noted(0, "medium"), part: 0 };
  assert.equal((await runStep(BUILD, context)).status, "done");
  assert.equal(context.building!.unfinished, null);
  assert.equal(await recalledUnfinished(runtime), null);
});

test("a finished house keeps a note of another dimension, even when its box overlaps", async () => {
  const runtime = builder();
  const { context } = brain(runtime);
  const note = { ...noted(0, "medium"), part: 0, dimension: "the_nether" };
  context.building!.unfinished = note;
  assert.equal((await runStep(BUILD, context)).status, "done");
  assert.deepEqual(context.building!.unfinished, note);
  assert.deepEqual(await recalledUnfinished(runtime), note);
});

// The bound of the overlap: a box sharing one column with the finished house's box is superseded; one block farther, which
// shares none, is kept. The medium house's door x is computed from the two boxes.
// Guard: the "shares one column" row passes on the unchanged code too (its done build clears every note); planting the
// overlap fault (always keep) turns it red. The "touches" row is red on the unchanged code.
const SMALL_BOX = boxAt("small", 0);
const MEDIUM_MIN_X = boxAt("medium", 0).min.x;
for (const [where, gap, kept] of [["shares one column with the finished house's box", 0, false], ["touches the finished house's box and shares no column", 1, true]] as const) {
  test(`a finished house ${kept ? "keeps" : "drops"} a note whose house box ${where}`, async () => {
    const runtime = builder();
    const { context } = brain(runtime);
    const note = { ...noted(SMALL_BOX.max.x - MEDIUM_MIN_X + gap, "medium"), part: 0 };
    context.building!.unfinished = note;
    assert.equal((await runStep(BUILD, context)).status, "done");
    assert.deepEqual(context.building!.unfinished, kept ? note : null);
    assert.deepEqual(await recalledUnfinished(runtime), kept ? note : null);
  });
}

for (const [how, reread] of [["in the same brain", false], ["in a new brain, recalled between the two steps", true]] as const) {
  test(`a house stopped by a refused cell, built again ${how}, puts back the note of the house it replaced`, async () => {
    const runtime = builder();
    const controller = new AbortController();
    abortAtBuild(runtime, controller, 4);
    const { context } = brain(runtime, { signal: controller.signal });
    assert.equal((await runStep(BUILD, context)).status, "stopped");
    const own = structuredClone(context.building!.unfinished!);
    refill(runtime);
    runtime.failNext.build_structure = refusedBuild([TOM_REFUSED]);
    assert.notEqual((await runStep(TOM, fresh(context, { requester: "Tom" }))).status, "done");
    refill(runtime);
    const again = reread ? brain(runtime) : undefined;
    if (again !== undefined) await again.memory.recallMemory();
    const ctx = again?.context ?? context;
    assert.equal((await runStep(TOM, fresh(ctx, { requester: "Tom" }))).status, "done");
    assert.deepEqual(ctx.building!.unfinished, own);
    assert.deepEqual(await recalledUnfinished(runtime), own);
  });
}

/** A first house stopped and noted, then a second house (Tom's, refused at a cell) noted over it: the second keeps the first. */
async function secondHouseNoted(): Promise<{ readonly runtime: FakeRuntime; readonly context: SkillContext; readonly second: UnfinishedHouse }> {
  const runtime = builder();
  const controller = new AbortController();
  abortAtBuild(runtime, controller, 4);
  const { context } = brain(runtime, { signal: controller.signal });
  assert.equal((await runStep(BUILD, context)).status, "stopped");
  refill(runtime);
  runtime.failNext.build_structure = refusedBuild([TOM_REFUSED]);
  assert.notEqual((await runStep(TOM, fresh(context, { requester: "Tom" }))).status, "done");
  const second = structuredClone(context.building!.unfinished!);
  assert.notEqual(second.previous, undefined, "the second house keeps the first note");
  refill(runtime);
  return { runtime, context, second };
}

test("a third house finishing puts back the second house's note as it stood, its own earlier note with it", async () => {
  const { runtime, context, second } = await secondHouseNoted();
  assert.equal((await runStep({ ...BUILD, x: 80, y: 64, z: 2 }, fresh(context, { requester: "Carol" }))).status, "done");
  assert.deepEqual(context.building!.unfinished, second);
  assert.deepEqual(await recalledUnfinished(runtime), second);
});

test("a third house stopped before it ends keeps the second house's note as its own previous, one level", async () => {
  const { runtime, context, second } = await secondHouseNoted();
  const third = new AbortController();
  abortAtBuild(runtime, third, 4);
  assert.equal((await runStep({ ...BUILD, x: 80, y: 64, z: 2 }, fresh(context, { requester: "Carol", signal: third.signal }))).status, "stopped");
  const { previous, ...secondAlone } = second;
  void previous;
  assert.deepEqual(context.building!.unfinished!.previous, secondAlone);
});

test("a house given up on its resume puts back the note it replaced", async () => {
  const runtime = builder();
  const controller = new AbortController();
  abortAtBuild(runtime, controller, 4);
  const { context } = brain(runtime, { signal: controller.signal });
  assert.equal((await runStep(BUILD, context)).status, "stopped");
  const own = structuredClone(context.building!.unfinished!);
  refill(runtime);
  runtime.failNext.build_structure = refusedBuild([TOM_REFUSED]);
  assert.notEqual((await runStep(TOM, fresh(context, { requester: "Tom" }))).status, "done");
  refill(runtime);
  runtime.failNext.build_structure = refusedBuild([TOM_REFUSED]);
  const given = await runStep(TOM, fresh(context, { requester: "Tom" }));
  assert.match(detailOf(given), /build somewhere else, or clear that cell first/u);
  assert.deepEqual(context.building!.unfinished, own);
  assert.deepEqual(await recalledUnfinished(runtime), own);
});
