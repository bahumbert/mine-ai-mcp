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
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { penForStep } from "./pen-choice.ts";
import { cellText, penPlotOf, penStep, planOf, regionOf } from "./pen-note.ts";
import { contextFor, facts, NO_OTHER_PEN, penWhole } from "./skill-fixtures.test.ts";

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
const DONE_WITH = (detail: string) => ({ status: "done", whole: true, detail });

const build = (size: number, animal?: string, place: { beside?: string; side?: string } = {}): Step =>
  stepSchema.parse({ skill: "pen", do: "build", size, ...(animal !== undefined && { animal }), ...place });
const release = (animal?: string): Step => stepSchema.parse({ skill: "pen", do: "release", ...(animal !== undefined && { animal }) });
const detailOf = (result: SkillResult): string => (result.status === "stopped" ? "" : result.detail);

interface Rig {
  readonly runtime: PenReadRuntime;
  /** The pens the agent keeps, in order: a save puts a pen in, or replaces the pen of its key; a drop takes the step's pen out. */
  readonly pens: KnownPen[];
  /** The saves the rig still takes: `allow` counts down, 0 refuses every save (the runner's `rememberPen` answers false). */
  readonly saves: { allow: number };
  /** `on`: the gates are not shut before each step, so a test starts from gates it opened itself. */
  readonly keepGates: { on: boolean };
  run(step: Step, extra?: Partial<SkillContext>): Promise<SkillResult>;
}

/** A bot beside HOME on flat ground with fences and gates to build two pens; the pens the agent keeps are `pens`, as a note list.
 * `surveyed` false: the steps get no land survey, so no place is judged (the ground of a place it did not judge is held, not levelled). */
function rig(pens: KnownPen[] = [], surveyed = true): Rig {
  const runtime = new PenReadRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: at(0, 64, 0), inventory: INVENTORY };
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  runtime.placesBuiltBlocks();
  const survey = new LandSurvey();
  const controller = new AbortController();
  const kept = [...pens];
  const saves = { allow: Infinity };
  const keepGates = { on: false };
  // The gates of every pen the agent keeps read shut: the fake reads a cell it does not list as unknown, and "gate shut" is said only for a read one.
  const shutGates = () => {
    for (const pen of kept) for (const gate of planOf(pen).gates) runtime.openCells.set(areaKey(gate.x, gate.y, gate.z), false);
  };
  return {
    runtime,
    pens: kept,
    saves,
    keepGates,
    run: (step, extra = {}) => {
      if (!keepGates.on) shutGates();
      // The pen the step means is picked once at its start (`penForStep`), as the step runner does (spec D3).
      const picked = penForStep(kept, step, { position: runtime.snapshot.position, dimension: runtime.snapshot.dimension });
      let pickedKey = picked === null ? null : penKey(picked);
      const rememberPen = async (pen: KnownPen | null): Promise<boolean> => {
        if (saves.allow <= 0) return false;
        saves.allow -= 1;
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
      return runStep(step, contextFor(runtime, { self: "self", signal: controller.signal, home: () => HOME, pen, pens: () => kept, rememberPen, ...(surveyed && { landSurvey: survey }), ...extra }));
    },
  };
}

/** The pen's plot (`penPlotOf`) and fence box region (`regionOf`) as the land has them now. */
async function plotAndRegion(rigged: Rig, pen: KnownPen): Promise<{ plot: ReturnType<typeof penPlotOf>; region: ReturnType<typeof regionOf> }> {
  const regions = await rigged.runtime.protectedRegions();
  return { plot: penPlotOf(regions, pen, "self"), region: regionOf(regions, pen, "Self") };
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
  assert.deepEqual(await rigged.run(build(5, "cow")), DONE_WITH(`${penWhole(cellText(cow.gate), "your cow pen")}; gate shut`));
  assert.equal(rigged.runtime.plotRequests.length, plotRequests, "no plot asked");
  assert.equal((await rigged.runtime.protectedRegions()).length, regions, "no region added");
  assert.equal(rigged.pens.length, 2);
});

test("a build without an animal mends the pen for any kind even with the bot nearer the cow pen, and its answer advises no other pen", async () => {
  const rigged = rig();
  assert.equal((await rigged.run(build(5))).status, "done");
  assert.equal((await rigged.run(build(5, "cow"))).status, "done");
  const cow = rigged.pens[1]!;
  rigged.runtime.snapshot = { ...rigged.runtime.snapshot, position: { ...cow.gate } };
  assert.deepEqual(
    await rigged.run(build(5)),
    DONE_WITH(`${penWhole(cellText(rigged.pens[0]!.gate))}; gate shut${NO_OTHER_PEN}`),
  );
  assert.equal(rigged.pens[0]!.animal, undefined, "the pen for any kind is the one mended");
});

/** A rig with the pen for any kind and a cow pen built, and the two as they are kept. */
async function twoPens(): Promise<{ rigged: Rig; bare: KnownPen; cow: KnownPen }> {
  const rigged = rig();
  assert.equal((await rigged.run(build(5))).status, "done");
  assert.equal((await rigged.run(build(5, "cow"))).status, "done");
  const [bare, cow] = rigged.pens as [KnownPen, KnownPen];
  return { rigged, bare, cow };
}

/** Takes the first fence of the pen's ring out of the world. */
function takeFence(rigged: Rig, pen: KnownPen): void {
  const plan = planOf(pen);
  const fence = plan.ring.find((cell) => !plan.gates.some((gate) => keyOf(gate) === keyOf(cell)))!;
  rigged.runtime.world.delete(keyOf(fence));
}

test("a build that names a place at a pen that stands whole says which pen stands, where, and that the place was not used", async () => {
  const { rigged, bare, cow } = await twoPens();
  assert.deepEqual(
    await rigged.run(build(5, "cow", { beside: "home" })),
    DONE_WITH(`${penWhole(cellText(cow.gate), "your cow pen")}, so the place you named was not used; gate shut`),
    "beside alone",
  );
  assert.deepEqual(
    await rigged.run(build(5, undefined, { side: "north" })),
    DONE_WITH(`${penWhole(cellText(bare.gate))}, so the place you named was not used; gate shut${NO_OTHER_PEN}`),
    "side alone",
  );
});

test("a bare build at a pen that stands, the bot still inside it: the walk's error comes before the way to build a kind's pen", async () => {
  const { rigged, bare } = await twoPens();
  const { min, max } = bare.box;
  rigged.runtime.snapshot = { ...rigged.runtime.snapshot, position: at((min.x + max.x) / 2, min.y, (min.z + max.z) / 2) };
  rigged.runtime.failNext.navigate = { error: "no way out" };
  assert.equal(detailOf(await rigged.run(build(5))), `${penWhole(cellText(bare.gate))}; gate shut; you are still inside your pen: no way out${NO_OTHER_PEN}`);
});

test("a mend that names a place says the place was not used because that pen stands", async () => {
  const { rigged, cow } = await twoPens();
  takeFence(rigged, cow);
  assert.deepEqual(
    await rigged.run(build(5, "cow", { side: "north" })),
    DONE_WITH(`pen mended: 1 fences put back; the place you named was not used: your cow pen stands at gate ${cellText(cow.gate)}; gate shut`),
  );
});

test("a kinded pen short of a fence names its pen in the bill", async () => {
  const { rigged, cow } = await twoPens();
  takeFence(rigged, cow);
  rigged.runtime.snapshot = { ...rigged.runtime.snapshot, inventory: [{ name: "oak_fence_gate", count: 2 }] };
  assert.deepEqual(await rigged.run(build(5, "cow")), { status: "failed", detail: "finishing your size 5 cow pen takes 1 fences; you carry 0 fences and 2 fence gates: fetch the miss" });
});

test("a kinded pen that stands names itself by kind in every refusal and clause of its mend", async () => {
  const unsaved = await twoPens();
  takeFence(unsaved.rigged, unsaved.cow);
  unsaved.rigged.saves.allow = 0;
  assert.equal(detailOf(await unsaved.rigged.run(build(5, "cow"))), "could not save the note of your cow pen: nothing was put back");

  const open = await twoPens();
  open.rigged.keepGates.on = true;
  open.rigged.runtime.openCells.set(keyOf(planOf(open.cow).gates[0]!), true);
  open.rigged.runtime.failNext.use_gate = { error: "refused" };
  assert.equal(detailOf(await open.rigged.run(build(5, "cow"))), `${penWhole(cellText(open.cow.gate), "your cow pen")}; the gates of your cow pen could not be shut: refused`);

  const inside = await twoPens();
  const { min, max } = inside.cow.box;
  inside.rigged.runtime.snapshot = { ...inside.rigged.runtime.snapshot, position: at((min.x + max.x) / 2, min.y, (min.z + max.z) / 2) };
  inside.rigged.runtime.failNext.navigate = { error: "no way out" };
  assert.equal(detailOf(await inside.rigged.run(build(5, "cow"))), `${penWhole(cellText(inside.cow.gate), "your cow pen")}; gate shut; you are still inside your cow pen: no way out`);

  const away = await twoPens();
  away.rigged.runtime.snapshot = { ...away.rigged.runtime.snapshot, position: at(200, 64, 0) };
  assert.equal(detailOf(await away.rigged.run(build(5, "cow"))), "your cow pen goes by your home: go there (door x=0 y=64 z=0)");

  const far = await twoPens();
  const position = at(far.cow.gate.x + 49, 64, far.cow.gate.z);
  far.rigged.runtime.snapshot = { ...far.rigged.runtime.snapshot, position };
  assert.equal(detailOf(await far.rigged.run(build(5, "cow"))), `your cow pen at ${cellText(far.cow.gate)} is 49 blocks away: go there first`);
});

test("the build's progress is the bot's own voice: it names its pen with `my`, size and kind", async () => {
  const rigged = rig();
  const progress: string[] = [];
  await rigged.run(build(5, "cow"), { progress: (fact) => progress.push(fact) });
  assert.deepEqual(progress.filter((fact) => fact.startsWith("building ")), [`building my size 5 cow pen at gate ${cellText(rigged.pens[0]!.gate)}`]);
});

test("a kept cow pen whose protection is refused at its mend is named by size and kind", async () => {
  const { rigged, cow } = await twoPens();
  takeFence(rigged, cow);
  rigged.runtime.areas.splice(rigged.runtime.areas.findIndex((area) => area.regionId === cow.regionId), 1);
  rigged.runtime.protectRegion = async () => ({ status: "failed", error: "[REGION_OVERLAP] overlaps #3" });
  assert.equal(detailOf(await rigged.run(build(5, "cow"))), "could not protect the site of your size 5 cow pen: [REGION_OVERLAP] overlaps #3");
});

test("a cow build out of the home's reach with no cow pen kept claims none", async () => {
  const rigged = rig();
  rigged.runtime.snapshot = { ...rigged.runtime.snapshot, position: at(200, 64, 0) };
  rigged.runtime.seedLand({ home: HOME.door });
  assert.equal(detailOf(await rigged.run(build(5, "cow"))), "your pen goes by your home: go there (door x=0 y=64 z=0)");
});

test("a new cow pen that cannot be noted or built names itself by kind", async () => {
  const unsaved = rig();
  unsaved.saves.allow = 0;
  assert.equal(detailOf(await unsaved.run(build(5, "cow"))), 'could not save the note of your cow pen: nothing was built; send pen do:"build","size":5,"animal":"cow" again');

  // The first save (the note, before the fences) goes through; the save at the end of the build is refused.
  const late = rig();
  late.saves.allow = 1;
  const built = await late.run(build(5, "cow"));
  assert.equal(built.status, "done", detailOf(built));
  assert.match(detailOf(built), /; the note of your cow pen could not be saved: send pen do:"build","size":5,"animal":"cow" again to save it/u);

  const empty = rig();
  empty.runtime.failNext.build_structure = { error: "[BUILD_STOPPED] no way" };
  assert.equal(detailOf(await empty.run(build(5, "cow"))), "could not build your cow pen: [BUILD_STOPPED] no way; its region is released");

  const gone = rig();
  gone.runtime.failNext.build_structure = { error: "[BUILD_STOPPED] no way", effect: () => gone.runtime.world.set(keyOf(planOf(gone.pens[0]!).ring[2]!), "unloaded") };
  const after = await gone.run(build(5, "cow"));
  assert.equal(detailOf(after), `the ring of your cow pen at ${cellText(gone.pens[0]!.gate)} is not loaded: go there first`, "read after the build");

  // The next step from here resumes it: the ring is read once by the mend and once more before the build, and unloads between the two.
  const cell = keyOf(planOf(gone.pens[0]!).ring[2]!);
  gone.runtime.world.delete(cell);
  const blocksIn = gone.runtime.blocksIn.bind(gone.runtime);
  let reads = 0;
  gone.runtime.blocksIn = async (min, max) => {
    if (++reads === 2) gone.runtime.world.set(cell, "unloaded");
    return blocksIn(min, max);
  };
  assert.equal(detailOf(await gone.run(build(5, "cow"))), `the ring of your cow pen at ${cellText(gone.pens[0]!.gate)} is not loaded: go there first`, "read before the build");
  assert.equal(reads, 2);
});

test("a cull that cannot read or has nothing to cull names the kinded pen", async () => {
  const { rigged } = await twoPens();
  const cull = stepSchema.parse({ skill: "pen", do: "cull", animal: "cow", keep: 2 });
  const one = { seenAt: "t1", changedAt: "t1", animals: [{ name: "cow", adults: 1, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 };
  assert.equal(detailOf(await rigged.run(cull, { penCensus: async () => ({ kind: "failed", error: "boom" }) })), "the animals of your cow pen could not be read: boom");
  assert.equal(detailOf(await rigged.run(cull, { penCensus: undefined })), "your cow pen cannot be read here");
  assert.equal(detailOf(await rigged.run(cull, { penCensus: async () => ({ kind: "census", census: one }) })), "you have 1 grown cow in your cow pen; keep 2 leaves none to cull");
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

test("a cow build stopped half built stays building: a bring says to finish it with that step, a sheep build makes its own pen, then a cow build resumes the cow pen", async () => {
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
  assert.equal(detailOf(partial), `your cow pen is half built: 8 of 24 ring cells stand (${buildStructureOutcomes.incomplete(8, "8 cells of the ring", "")}); send pen do:"build","size":5,"animal":"cow" again to finish it`);
  assert.deepEqual(rigged.pens.map((pen) => [pen.animal, pen.state]), [["cow", "building"]]);
  const bring = stepSchema.parse({ skill: "pen", do: "bring", animal: "cow" });
  assert.equal(
    detailOf(await rigged.run(bring)),
    `your cow pen at ${cellText(rigged.pens[0]!.gate)} is still being built: pen do:"build","size":5,"animal":"cow" finishes it`,
  );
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
  assert.deepEqual(await cowOnly.run(release()), { status: "failed", detail: 'you have no pen for any kind to release; pen do:"release","animal":"cow" frees your cow pen' });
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

test("a build for a kind is refused when the name is a mob but no creature: an armor stand is no pen's animal, and nothing is reserved", async () => {
  const refused = rig();
  refused.runtime.names = { armor_stand: facts("armor_stand", { mob: true }) };
  assert.deepEqual(await refused.run(build(5, "armor_stand")), { status: "failed", detail: "armor_stand is no mob of this game" });
  assert.deepEqual(refused.runtime.plotRequests, []);
  assert.deepEqual(refused.pens, []);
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

test("a cow pen whose ring holds a foreign block says to release the cow pen; a release whose save fails says to send it again; the second release gives back the cow pen only", async () => {
  const rigged = rig();
  assert.equal((await rigged.run(build(5))).status, "done");
  assert.equal((await rigged.run(build(5, "cow"))).status, "done");
  const [first, cow] = rigged.pens as [KnownPen, KnownPen];
  const plan = planOf(cow);
  const fence = plan.ring.find((cell) => !plan.gates.some((gate) => keyOf(gate) === keyOf(cell)))!;
  rigged.runtime.world.set(areaKey(fence.x, fence.y, fence.z), "stone");
  assert.deepEqual(await rigged.run(build(5, "cow")), {
    status: "failed",
    detail: `ring cell ${cellText(fence)} holds stone: break it, or pen do:"release","animal":"cow" and build elsewhere`,
  });
  rigged.saves.allow = 0;
  assert.deepEqual(await rigged.run(release("cow")), {
    status: "failed",
    detail: 'could not save that your cow pen is released; send pen do:"release","animal":"cow" again',
  });
  assert.equal((await plotAndRegion(rigged, cow)).plot, undefined, "the cow pen's plot was given back before the save");
  rigged.saves.allow = Infinity;
  const released = await rigged.run(release("cow"));
  assert.equal(released.status, "done", detailOf(released));
  assert.deepEqual(rigged.pens.map((pen) => pen.animal), [undefined]);
  assert.equal((await plotAndRegion(rigged, cow)).plot, undefined, "the cow pen's plot is given back");
  assert.notEqual((await plotAndRegion(rigged, first)).plot, undefined, "the other pen's plot stays");
});

test("a cow build whose reserved ground turns uneven holds its place and says to send the cow build again for another place", async () => {
  const rigged = rig([], false);
  const protect = rigged.runtime.protectRegion.bind(rigged.runtime);
  rigged.runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    // The dirt goes in the middle of the pen's own box, the cell the site picks: the place of the pen is the rig's, not FIRST_PEN's.
    if (!("kind" in request)) rigged.runtime.world.set(areaKey((request.min.x + request.max.x) / 2, 64, (request.min.z + request.max.z) / 2), "dirt");
    return outcome;
  };
  const answer = await rigged.run(build(5, "cow"));
  assert.equal(answer.status, "failed", detailOf(answer));
  assert.match(detailOf(answer), /^the ground at gate x=-?\d+ y=64 z=-?\d+ is no longer flat, dry and clear: send pen do:"build","size":5,"animal":"cow" again for another place$/u);
  assert.equal(rigged.pens.length, 0, "no note kept");
});

test("a bare build whose note cannot be saved at its end says to send the build again to save it, and names no pen for one kind", async () => {
  const rigged = rig();
  // The first save (the note, before the fences) goes through; the save at the end of the build is refused.
  rigged.saves.allow = 1;
  const result = await rigged.run(build(5));
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /; the note of your pen could not be saved: send pen build again to save it; the gates were not read$/u);
  assert.doesNotMatch(detailOf(result), /"animal":"<id>"/u);
});

test("a build of another size for a cow pen says its kinded release and build; a build of another size for a pen for any kind keeps today's words", async () => {
  const rigged = rig();
  assert.equal((await rigged.run(build(5, "cow"))).status, "done");
  const resized = await rigged.run(build(7, "cow"));
  assert.equal(resized.status, "done", detailOf(resized));
  assert.ok(detailOf(resized).endsWith('; your cow pen is size 5 and build does not change it: pen do:"release","animal":"cow" frees it, then pen do:"build","animal":"cow" and another "size"'), detailOf(resized));
  const bare = rig();
  assert.equal((await bare.run(build(5))).status, "done");
  const bareResized = await bare.run(build(7));
  assert.equal(bareResized.status, "done", detailOf(bareResized));
  assert.ok(detailOf(bareResized).endsWith('; your pen is size 5 and build does not change it: pen do:"release" frees it, then build another size'), detailOf(bareResized));
});

test("every build and release form penStep gives for one kind is a step the schema accepts, the build with that pen's own size", () => {
  for (const pen of [{ animal: "cow", size: 5 }, { animal: "sheep", size: 9 }]) {
    const forms = [{ form: "build", text: penStep(pen, "build") }, { form: "release", text: penStep(pen, "release") }] as const;
    for (const { form, text } of forms) {
      assert.ok(text.startsWith("pen do:"), text);
      // The text after `pen ` is the step's own fields, `do` quoted: `{"skill":"pen",` + it is the JSON of the step.
      const step = JSON.parse(`{"skill":"pen",${text.slice("pen ".length).replace(/^do:/u, '"do":')}}`);
      const parsed = stepSchema.safeParse(step);
      assert.equal(parsed.success, true, `${text}: ${parsed.success ? "" : parsed.error.issues.map((issue) => issue.message).join("; ")}`);
      if (form === "build") assert.equal(step.size, pen.size, text);
    }
  }
});

test("release_area of a cow pen's plot says to release the cow pen by its kind, and that release gives the plot back", async () => {
  const rigged = rig();
  assert.equal((await rigged.run(build(5))).status, "done");
  assert.equal((await rigged.run(build(5, "cow"))).status, "done");
  const [any, cow] = rigged.pens as [KnownPen, KnownPen];
  const { plot } = await plotAndRegion(rigged, cow);
  assert.notEqual(plot, undefined, "the cow pen has its plot");
  const area = plot!.regionId;
  const anyId = (await plotAndRegion(rigged, any)).plot!.regionId;
  assert.deepEqual(await rigged.run(stepSchema.parse({ skill: "release_area", area })), {
    status: "failed",
    detail: `area #${area} is part of your land: it is given back with its build, your cow pen at gate ${cellText(cow.gate)}: pen do:"release","animal":"cow"; your other pens: area #${anyId} is your pen for any kind at gate ${cellText(any.gate)}: pen do:"release"`,
  });
  assert.notEqual((await plotAndRegion(rigged, cow)).plot, undefined, "the refusal gives nothing back");
});

test("release_area of a plot of a pen for any kind names that pen, its release step, and the other pens with their own steps", async () => {
  const rigged = rig();
  assert.equal((await rigged.run(build(5))).status, "done");
  assert.equal((await rigged.run(build(5, "sheep"))).status, "done");
  const [any, sheep] = rigged.pens as [KnownPen, KnownPen];
  const { plot: anyPlot } = await plotAndRegion(rigged, any);
  const { plot: sheepPlot } = await plotAndRegion(rigged, sheep);
  assert.notEqual(anyPlot, undefined, "the any-kind pen has its plot");
  assert.notEqual(sheepPlot, undefined, "the sheep pen has its plot");
  const rows = rigged.runtime.areas.length;
  const detail = detailOf(await rigged.run(stepSchema.parse({ skill: "release_area", area: anyPlot!.regionId })));
  assert.equal(
    detail,
    `area #${anyPlot!.regionId} is part of your land: it is given back with its build, your pen for any kind at gate ${cellText(any.gate)}: pen do:"release"; your other pens: area #${sheepPlot!.regionId} is your sheep pen at gate ${cellText(sheep.gate)}: pen do:"release","animal":"sheep"`,
  );
  assert.equal(rigged.pens.length, 2, "the refusal drops no pen");
  assert.equal(rigged.runtime.areas.length, rows, "the refusal drops no row");
  // Next action: the step the message gives for the sheep pen frees the sheep pen only.
  const bySheep = detailOf(await rigged.run(stepSchema.parse({ skill: "release_area", area: sheepPlot!.regionId })));
  assert.equal(
    bySheep,
    `area #${sheepPlot!.regionId} is part of your land: it is given back with its build, your sheep pen at gate ${cellText(sheep.gate)}: pen do:"release","animal":"sheep"; your other pens: area #${anyPlot!.regionId} is your pen for any kind at gate ${cellText(any.gate)}: pen do:"release"`,
  );
  assert.equal((await rigged.run(release("sheep"))).status, "done");
  assert.deepEqual(rigged.pens, [any]);
  assert.equal((await plotAndRegion(rigged, sheep)).plot, undefined, "the sheep pen's plot is given back");
  assert.notEqual((await plotAndRegion(rigged, any)).plot, undefined, "the any-kind pen keeps its plot");
});

test("release_area of a pen's fence box names that pen and its release step", async () => {
  const rigged = rig();
  assert.equal((await rigged.run(build(5))).status, "done");
  const [any] = rigged.pens as [KnownPen];
  const { region } = await plotAndRegion(rigged, any);
  assert.notEqual(region, undefined, "the pen has its fence box");
  assert.equal(
    detailOf(await rigged.run(stepSchema.parse({ skill: "release_area", area: region!.regionId }))),
    `area #${region!.regionId} is part of your land: it is given back with its build, your pen for any kind at gate ${cellText(any.gate)}: pen do:"release"`,
  );
});

test("release_area of a pen for any kind, read from a far gate, says to go to its gate before the release step", async () => {
  const near = noteOf(FIRST_PEN, undefined, 7);
  const far = noteOf(planPen(at(15, 64, 0), "east", 5, 2), undefined, 8);
  const rigged = rig([near, far]);
  // Each pen's region is its plot: the plot is centred on its box, as `penPlotOf` reads it.
  for (const [pen, regionId] of [[near, 7], [far, 8]] as const) {
    rigged.runtime.areas.push({ regionId, label: "pen", owner: "self", min: pen.box.min, max: pen.box.max, plot: { kind: "pen", centre: { x: (pen.box.min.x + pen.box.max.x) / 2, y: pen.gate.y, z: (pen.box.min.z + pen.box.max.z) / 2 } }, landId: 5 });
  }
  // The bot stands at the far pen's gate, so the step's pick is the far pen, not the one the refusal names.
  rigged.runtime.snapshot = { ...rigged.runtime.snapshot, position: { x: far.gate.x, y: far.gate.y, z: far.gate.z } };
  const detail = detailOf(await rigged.run(stepSchema.parse({ skill: "release_area", area: 7 })));
  assert.match(detail, /your pen for any kind at gate .*: go to its gate first, then pen do:"release"/u, detail);
});

test("after a breed stopped with a sheep pen beside the cow pen, the cow build shuts the cow pen's gates and leaves the sheep pen's open", async () => {
  const rigged = rig();
  assert.equal((await rigged.run(build(5, "cow"))).status, "done");
  assert.equal((await rigged.run(build(5, "sheep"))).status, "done");
  const [cow, sheep] = rigged.pens as [KnownPen, KnownPen];
  // The stopped breed left every gate open: the next step must be the one that shuts the cow pen's.
  rigged.keepGates.on = true;
  for (const pen of [cow, sheep]) for (const gate of planOf(pen).gates) rigged.runtime.openCells.set(areaKey(gate.x, gate.y, gate.z), true);
  rigged.runtime.submitted.length = 0;
  const next = await rigged.run(build(5, "cow"));
  assert.equal(next.status, "done", detailOf(next));
  const gateCalls = rigged.runtime.submitted.filter((call) => call.tool === "use_gate").map((call) => call.input as { x: number; y: number; z: number; open: boolean });
  const sameCellAs = (gate: Position) => (call: { x: number; y: number; z: number }) => call.x === gate.x && call.y === gate.y && call.z === gate.z;
  for (const gate of planOf(cow).gates) assert.ok(gateCalls.some((call) => sameCellAs(gate)(call) && call.open === false), "the cow pen's gate is shut");
  for (const gate of planOf(sheep).gates) assert.equal(gateCalls.some(sameCellAs(gate)), false, "the sheep pen's gate is not touched");
});

// The schema rows (j, l) are in actions.test.ts: the step forms and their words.
