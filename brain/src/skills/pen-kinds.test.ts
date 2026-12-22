// Several pens per bot, by kind (plan 2026-12-21-several-pens Task 4a, spec D4): a build with `animal` makes or mends that kind's pen, a release names the kind it frees.
import assert from "node:assert/strict";
import test from "node:test";
import { buildStructureOutcomes } from "#src/actions/build-structure/contract.ts";
import { stepSchema, type Step } from "../actions.ts";
import { PenReadRuntime } from "../agent/pen-census-fixtures.test.ts";
import { planPen, type PenPlan } from "../building/pen.ts";
import { LandSurvey } from "../land/survey.ts";
import { areaKey, type CarriedStack, type Position } from "../runtime-client.ts";
import { penKey, type KnownPen } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import { runStep, type SkillResult } from "../skills.ts";
import { penForStep } from "./pen-choice.ts";
import { penPlotOf, planOf, regionOf } from "./pen-note.ts";
import { contextFor, facts } from "./skill-fixtures.test.ts";

const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const keyOf = ({ x, y, z }: Position): string => `${x},${y},${z}`;
const HOME: HomeRecord = {
  name: "home", door: at(0, 64, 0), facing: "north", dimension: "overworld",
  min: at(-2, 63, 0), max: at(2, 68, 4),
  house: { size: "small", style: "medieval", door: at(0, 64, 0), facing: "north", materials: {} },
};
/** The first size 5 pen of a bot with no pen beside HOME: the spot the chooser takes first (pen.test `NEW_PAIR`). */
const FIRST_PEN = planPen(at(-15, 64, 0), "west", 5, 2);
const INVENTORY: CarriedStack[] = [{ name: "oak_fence", count: 80 }, { name: "oak_fence_gate", count: 8 }];
const DONE_WITH = (detail: string) => ({ status: "done", detail });

const build = (size: number, animal?: string, place: { beside?: string; side?: string } = {}): Step =>
  stepSchema.parse({ skill: "pen", do: "build", size, ...(animal !== undefined && { animal }), ...place });
const release = (animal?: string): Step => stepSchema.parse({ skill: "pen", do: "release", ...(animal !== undefined && { animal }) });
const detailOf = (result: SkillResult): string => (result.status === "stopped" ? "" : result.detail);

interface Rig {
  readonly runtime: PenReadRuntime;
  /** The pens the agent keeps, in order: a save puts a pen in, or replaces the pen of its key; a drop takes the step's pen out. */
  readonly pens: KnownPen[];
  run(step: Step): Promise<SkillResult>;
}

/** A bot beside HOME on flat ground with fences and gates to build two pens; the pens the agent keeps are `pens`, as a note list. */
function rig(pens: KnownPen[] = []): Rig {
  const runtime = new PenReadRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: at(0, 64, 0), inventory: INVENTORY };
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  runtime.placesBuiltBlocks();
  const survey = new LandSurvey();
  const controller = new AbortController();
  const kept = [...pens];
  // The gates of every pen the agent keeps read shut: the fake reads a cell it does not list as unknown, and "gate shut" is said only for a read one.
  const shutGates = () => {
    for (const pen of kept) for (const gate of planOf(pen).gates) runtime.openCells.set(areaKey(gate.x, gate.y, gate.z), false);
  };
  return {
    runtime,
    pens: kept,
    run: (step) => {
      shutGates();
      // The pen the step means is picked once at its start (`penForStep`), as the step runner does (spec D3).
      const picked = penForStep(kept, step, { position: runtime.snapshot.position, dimension: runtime.snapshot.dimension });
      let pickedKey = picked === null ? null : penKey(picked);
      const rememberPen = async (pen: KnownPen | null): Promise<boolean> => {
        if (pen === null) {
          const at = kept.findIndex((known) => penKey(known) === pickedKey);
          if (at !== -1) kept.splice(at, 1);
          return true;
        }
        const at = kept.findIndex((known) => penKey(known) === penKey(pen));
        if (at === -1) kept.push(pen);
        else kept[at] = pen;
        // The runner sets the pick to the saved pen (step-runner.ts), so a later read of `pen()` in this run gets it.
        pickedKey = penKey(pen);
        return true;
      };
      const pen = () => (pickedKey === null ? null : kept.find((known) => penKey(known) === pickedKey) ?? null);
      return runStep(step, contextFor(runtime, { self: "self", signal: controller.signal, home: () => HOME, pen, rememberPen, landSurvey: survey }));
    },
  };
}

/** The pen's plot (`penPlotOf`) and fence box region (`regionOf`) as the land has them now. */
async function plotAndRegion(rigged: Rig, pen: KnownPen): Promise<{ plot: ReturnType<typeof penPlotOf>; region: ReturnType<typeof regionOf> }> {
  const regions = await rigged.runtime.protectedRegions();
  return { plot: penPlotOf(regions, pen, "self"), region: regionOf(regions, pen, "self") };
}

/** A note of `plan` as a pen of `animal` (or of any kind), ready, with the region it has. */
function noteOf(plan: PenPlan, animal: string | undefined, regionId: number): KnownPen {
  return { state: "ready", box: plan.box, gate: plan.gate, gates: 2, facing: plan.facing, size: 5, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: HOME.door, regionId, ...(animal !== undefined && { animal }) };
}

test("a build for a kind beside a pen for any kind builds a second pen with its own plot and fence box, and the same build again mends it", async () => {
  const rigged = rig();
  assert.equal((await rigged.run(build(5))).status, "done");
  const [first] = rigged.pens;
  const result = await rigged.run(build(5, "cow"));
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(rigged.pens.map((pen) => pen.animal), [undefined, "cow"]);
  const cow = rigged.pens[1]!;
  assert.equal((await plotAndRegion(rigged, first!)).plot !== undefined, true, "the first pen keeps its plot");
  assert.equal((await plotAndRegion(rigged, first!)).region !== undefined, true, "the first pen keeps its fence box");
  assert.equal((await plotAndRegion(rigged, cow)).plot !== undefined, true, "the cow pen has its own plot");
  assert.equal((await plotAndRegion(rigged, cow)).region !== undefined, true, "the cow pen has its own fence box");
  const plotRequests = rigged.runtime.plotRequests.length;
  const regions = (await rigged.runtime.protectedRegions()).length;
  assert.deepEqual(await rigged.run(build(5, "cow")), DONE_WITH("pen whole; gate shut"));
  assert.equal(rigged.runtime.plotRequests.length, plotRequests, "no plot asked");
  assert.equal((await rigged.runtime.protectedRegions()).length, regions, "no region added");
  assert.equal(rigged.pens.length, 2);
});

test("a build without an animal mends the pen for any kind even with the bot nearer the cow pen, and ends with the animal clause", async () => {
  const rigged = rig();
  assert.equal((await rigged.run(build(5))).status, "done");
  assert.equal((await rigged.run(build(5, "cow"))).status, "done");
  const cow = rigged.pens[1]!;
  rigged.runtime.snapshot = { ...rigged.runtime.snapshot, position: { ...cow.gate } };
  assert.deepEqual(
    await rigged.run(build(5)),
    DONE_WITH('pen whole; gate shut; add "animal":"<id>" to build a new pen for one kind'),
  );
  assert.equal(rigged.pens[0]!.animal, undefined, "the pen for any kind is the one mended");
});

test("a cow build refused for its place, and an even size, are refused with nothing reserved or saved", async () => {
  const rigged = rig();
  assert.equal((await rigged.run(build(5))).status, "done");
  const plotRequests = rigged.runtime.plotRequests.length;
  const refused = await rigged.run(build(5, "cow", { beside: "pen 9" }));
  assert.equal(refused.status, "failed");
  assert.match(detailOf(refused), /^you have no "pen 9" on this land, only home, pen; room for a pen: /u);
  assert.deepEqual(await rigged.run(build(6, "cow")), { status: "failed", detail: "a new pen is 5, 7 or 9 wide inside: an even size has no middle block" });
  assert.equal(rigged.runtime.plotRequests.length, plotRequests, "no plot asked");
  assert.equal(rigged.pens.length, 1, "nothing saved");
});

test("a cow build stopped half built stays building: a sheep build makes its own pen, then a cow build resumes the cow pen", async () => {
  const rigged = rig();
  rigged.runtime.failNext.build_structure = {
    error: buildStructureOutcomes.incomplete(8, "8 cells of the ring", ""),
    // The note is saved before the build settles: its plan is the ring the build stands on.
    effect: () => {
      const plan = planOf(rigged.pens.at(-1)!);
      for (const cell of plan.ring.slice(0, 8)) rigged.runtime.world.set(keyOf(cell), plan.gates.some((gate) => keyOf(gate) === keyOf(cell)) ? "oak_fence_gate" : "oak_fence");
    },
  };
  const partial = await rigged.run(build(5, "cow"));
  assert.equal(partial.status, "failed");
  assert.match(detailOf(partial), /8 of 24 ring cells stand.*send pen build again to finish it/u);
  assert.deepEqual(rigged.pens.map((pen) => [pen.animal, pen.state]), [["cow", "building"]]);
  const sheep = await rigged.run(build(5, "sheep"));
  assert.equal(sheep.status, "done", detailOf(sheep));
  assert.deepEqual(rigged.pens.map((pen) => [pen.animal, pen.state]), [["cow", "building"], ["sheep", "ready"]]);
  assert.equal((await rigged.run(build(5, "cow"))).status, "done", "the cow build finishes its own pen");
  assert.deepEqual(rigged.pens.map((pen) => [pen.animal, pen.state]), [["cow", "ready"], ["sheep", "ready"]]);
});

test("release with a kind frees only that kind's pen: its plot and fence box given back, the other pen kept", async () => {
  const rigged = rig();
  assert.equal((await rigged.run(build(5))).status, "done");
  assert.equal((await rigged.run(build(5, "cow"))).status, "done");
  const [first, cow] = rigged.pens as [KnownPen, KnownPen];
  const result = await rigged.run(release("cow"));
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(detailOf(result).startsWith("released your cow pen at gate "), detailOf(result));
  assert.deepEqual(rigged.pens.map((pen) => pen.animal), [undefined]);
  assert.equal((await plotAndRegion(rigged, cow)).plot, undefined, "the cow pen's plot is given back");
  assert.equal((await plotAndRegion(rigged, cow)).region, undefined, "the cow pen's fence box is given back");
  assert.notEqual((await plotAndRegion(rigged, first)).plot, undefined, "the other pen's plot stays");
  assert.notEqual((await plotAndRegion(rigged, first)).region, undefined, "the other pen's fence box stays");
  // The next action from here: a bring of cows goes to the pen for any kind, which is still there.
  const bring = stepSchema.parse({ skill: "pen", do: "bring", animal: "cow" });
  const here = { position: rigged.runtime.snapshot.position, dimension: rigged.runtime.snapshot.dimension };
  assert.equal(penForStep(rigged.pens, bring, here), rigged.pens[0]);
  const brought = await rigged.run(bring);
  assert.doesNotMatch(detailOf(brought), /you have no/u, detailOf(brought));
});

test("a release with no pen of its kind is refused and gives nothing back; a bare release with only a cow pen is refused too", async () => {
  const rigged = rig();
  assert.equal((await rigged.run(build(5))).status, "done");
  // The pen for any kind holds four cows: a release for cow picks the cow pen only, so this pen must be left alone (namedRungs).
  rigged.pens[0] = { ...rigged.pens[0]!, census: { seenAt: "t", changedAt: "t", animals: [{ name: "cow", adults: 4, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 } };
  const before = rigged.pens.map((pen) => pen.regionId);
  const areasBefore = rigged.runtime.areas.length;
  assert.deepEqual(await rigged.run(release("cow")), { status: "failed", detail: "you have no cow pen to release" });
  assert.deepEqual(rigged.pens.map((pen) => pen.regionId), before, "the pen for any kind is kept");
  assert.equal(rigged.runtime.areas.length, areasBefore, "no region given back");
  const cowOnly = rig();
  assert.equal((await cowOnly.run(build(5, "cow"))).status, "done");
  assert.deepEqual(await cowOnly.run(release()), { status: "failed", detail: "you have no pen for any kind to release" });
  assert.equal(cowOnly.pens.length, 1, "the cow pen is kept");
});

test("a build for a kind is checked by its name: a word that is no mob is refused before anything is reserved; a mob, or a name with no fact read, is built", async () => {
  const refused = rig();
  refused.runtime.names = { cows: facts("cows", { closest: ["cow"] }) };
  assert.deepEqual(await refused.run(build(5, "cows")), { status: "failed", detail: "cows is no mob of this game: closest cow" });
  assert.deepEqual(refused.runtime.plotRequests, []);
  assert.deepEqual(refused.runtime.submitted, []);
  assert.deepEqual(refused.pens, []);
  const mob = rig();
  mob.runtime.names = { cow: facts("cow", { mob: true, creature: true }) };
  assert.equal((await mob.run(build(5, "cow"))).status, "done");
  assert.deepEqual(mob.pens.map((pen) => pen.animal), ["cow"]);
  const unread = rig();
  unread.runtime.names = {};
  assert.equal((await unread.run(build(5, "cows"))).status, "done");
  assert.deepEqual(unread.pens.map((pen) => pen.animal), ["cows"]);
});

test("an old pen note with no kind is kept: a build for a kind makes a second pen beside it", async () => {
  const old = noteOf(FIRST_PEN, undefined, 7);
  const rigged = rig([old]);
  rigged.runtime.areas.push({ regionId: 7, label: "pen", owner: "self", min: FIRST_PEN.box.min, max: FIRST_PEN.box.max });
  for (const cell of FIRST_PEN.ring) rigged.runtime.world.set(areaKey(cell.x, cell.y, cell.z), "oak_fence");
  for (const gate of FIRST_PEN.gates) rigged.runtime.world.set(areaKey(gate.x, gate.y, gate.z), "oak_fence_gate");
  const result = await rigged.run(build(5, "cow"));
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(rigged.pens.length, 2, "the old pen and the cow pen");
  assert.deepEqual(rigged.pens[0], old, "the old pen kept as it was");
  assert.equal(rigged.pens[1]!.animal, "cow");
  assert.notEqual((await plotAndRegion(rigged, old)).region, undefined, "the old pen's fence box stays");
});

// The schema rows (j, l) are in actions.test.ts: the step forms and their words.
