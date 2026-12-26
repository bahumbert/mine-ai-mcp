// A new pen's plot (plan 2026-12-21-land-plots-w2 Task 10): its place, the reservation, the levelling, the give-back, the release.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { PenReadRuntime } from "../agent/pen-census-fixtures.test.ts";
import { planPen, type PenPlan } from "../building/pen.ts";
import { levelBox } from "../building/terrain.ts";
import { buildLevel } from "../land/build-level.ts";
import { LandSurvey } from "../land/survey.ts";
import type { KnownPen } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import type { Box } from "../protected-areas.ts";
import type { Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { refusalText } from "../testing-land.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const key = ({ x, y, z }: Position): string => `${x},${y},${z}`;
const HOME: HomeRecord = {
  name: "home", door: at(0, 64, 0), facing: "north", dimension: "overworld",
  min: at(-2, 63, 0), max: at(2, 68, 4),
  house: { size: "small", style: "medieval", door: at(0, 64, 0), facing: "north", materials: {} },
};
/** The middles of a pen beside HOME's plot, west and east of it, and the size 5 pens there. */
const WEST = at(-18, 64, 0);
const EAST = at(18, 64, 0);
const WEST_PEN = planPen(at(-15, 64, 0), "west", 5);
const EAST_PEN = planPen(at(15, 64, 0), "east", 5);
const build = (size = 5, place: { beside?: string; side?: string; animal?: string } = {}) => stepSchema.parse({ skill: "pen", do: "build", size, ...place });
const release = stepSchema.parse({ skill: "pen", do: "release" });
const detailOf = (result: SkillResult): string => (result.status === "stopped" ? "" : result.detail);

interface Rig {
  readonly runtime: PenReadRuntime;
  readonly survey: LandSurvey;
  readonly controller: AbortController;
  readonly kept: { pen: KnownPen | null };
  run(step: ReturnType<typeof build>, extra?: Partial<SkillContext>): Promise<SkillResult>;
}

/** A bot at its home's door on flat ground with the fences, gates and a shovel of a size 5 pen; a build changes the fake world. */
function rig(options: { position?: Position; pen?: KnownPen; surveyed?: boolean } = {}): Rig {
  const runtime = new PenReadRuntime();
  const inventory = [{ name: "oak_fence", count: 80 }, { name: "oak_fence_gate", count: 4 }, { name: "stone_shovel", count: 1 }, { name: "dirt", count: 64 }];
  runtime.snapshot = { ...runtime.snapshot, position: options.position ?? at(0, 64, 0), inventory };
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  runtime.placesBuiltBlocks();
  const survey = new LandSurvey();
  const controller = new AbortController();
  const kept = { pen: options.pen ?? null };
  const rememberPen = async (pen: KnownPen | null): Promise<boolean> => {
    kept.pen = pen;
    return true;
  };
  const context = (extra: Partial<SkillContext>) => contextFor(runtime, { self: "self", signal: controller.signal, home: () => HOME, pen: () => kept.pen, rememberPen, ...(options.surveyed === false ? {} : { landSurvey: survey }), ...extra });
  return { runtime, survey, controller, kept, run: (step, extra = {}) => runStep(step, context(extra)) };
}

const pens = (areas: readonly ProtectedArea[]) => areas.filter((area) => area.plot?.kind === "pen");
const boxesLabelled = (areas: readonly ProtectedArea[], label: string) => areas.filter((area) => area.plot === undefined && area.label === label);
const unprotected = (rigged: Rig) => rigged.runtime.submitted.filter((call) => call.tool === "unprotect_region").map((call) => call.input.region_id);
const builtCells = (rigged: Rig) => rigged.runtime.submitted.filter((call) => call.tool === "build_structure").flatMap((call) => call.input.blocks as { x: number; y: number; z: number; block_name: string }[]);
const fenced = (rigged: Rig, plan: PenPlan) => plan.ring.every((cell) => (rigged.runtime.world.get(key(cell)) ?? "").startsWith("oak_fence"));

/** A wall of dirt two blocks high along every z of the columns `fromX..toX`, over the flat ground. */
function raise(rigged: Rig, fromX: number, toX: number): void {
  for (let x = fromX; x <= toX; x++) for (let z = -30; z <= 30; z++) for (const y of [64, 65]) rigged.runtime.world.set(key(at(x, y, z)), "dirt");
}

/** A note of the west size 5 pen. */
const westNote = (state: KnownPen["state"], regionId: number): KnownPen =>
  ({ state, box: WEST_PEN.box, gate: WEST_PEN.gate, gates: 2, facing: "west", size: 5, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: HOME.door, regionId });

/** The home's land with a pen plot at each middle, its fence box in it: the rows as an earlier run left them. Returns the box ids. */
function seedPens(rigged: Rig, ...plans: readonly { middle: Position; plan: PenPlan }[]): number[] {
  const [home] = rigged.runtime.seedLand({ home: HOME.door, pens: plans.map(({ middle }) => middle) });
  return plans.map(({ plan }, index) => {
    const regionId = 50 + index;
    rigged.runtime.areas.push({ regionId, label: "pen", owner: "self", min: plan.box.min, max: plan.box.max, landId: home!.landId });
    return regionId;
  });
}

const homePlot = async (rigged: Rig) => (await rigged.runtime.protectedRegions()).find((area) => area.plot?.kind === "home")!;
const held = async (rigged: Rig, kind: "pen" | "farm", side: "west") => {
  const home = await homePlot(rigged);
  return rigged.survey.held(kind, { beside: { regionId: home.regionId, kind: "home", centre: HOME.door, landId: home.regionId, min: home.min, max: home.max }, side });
};

test("a pen goes on the named place, its plot reserved there and its gate toward the land", async () => {
  const rigged = rig();
  assert.deepEqual(await rigged.run(build(5, { beside: "home", side: "east" })), { status: "done", partly: true, built: true, detail: `pen of size 5 built at gate x=15 y=64 z=0; the gates were not read` });
  assert.deepEqual(pens(rigged.runtime.areas).map((area) => area.plot?.centre), [EAST]);
  const [pen] = pens(rigged.runtime.areas);
  const [box] = boxesLabelled(rigged.runtime.areas, "pen");
  assert.deepEqual([box!.min, box!.max, box!.landId], [EAST_PEN.box.min, EAST_PEN.box.max, pen!.landId], "the fence box is a built box of the land");
  assert.equal(rigged.kept.pen?.regionId, box!.regionId);
});

test("a pen goes beside a farm: its plot touches the farm and not the home", async () => {
  const rigged = rig();
  rigged.runtime.seedLand({ home: HOME.door, farms: [at(0, 64, 17)] });
  assert.equal((await rigged.run(build(5, { beside: "farm", side: "south" }))).status, "done");
  const [pen] = pens(rigged.runtime.areas);
  assert.deepEqual(pen!.plot?.centre, at(0, 64, 31), "14 rows past the farm's middle: 6 of the farm, 7 of the pen, 1");
  assert.equal(rigged.kept.pen?.facing, "south", "away from the farm, its nearest plot");
});

test("a place beside a plot the land no longer has is refused with the list: nothing reserved, no note", async () => {
  const rigged = rig();
  seedPens(rigged, { middle: WEST, plan: WEST_PEN });
  const refused = await rigged.run(build(5, { beside: "pen 2" }));
  assert.equal(refused.status, "failed");
  assert.match(detailOf(refused), /^you have no "pen 2" on this land, only home, pen; room for a pen: /u);
  assert.deepEqual(rigged.runtime.plotRequests, []);
  assert.equal(rigged.kept.pen, null);
});

test("an even size is refused for a new pen with why: nothing read, reserved or noted", async () => {
  for (const size of [6, 8]) {
    const rigged = rig();
    assert.deepEqual(await rigged.run(build(size)), { status: "failed", detail: "a new pen is 5, 7 or 9 wide inside: an even size has no middle block" }, `size ${size}`);
    assert.deepEqual(rigged.runtime.submitted, [], `size ${size}`);
    assert.equal(rigged.kept.pen, null, `size ${size}`);
  }
});

test("an old pen of 6 is still mended, with no plot", async () => {
  const old = planPen(at(0, 64, -1), "north", 6, 1);
  const rigged = rig({ pen: { ...westNote("ready", 7), box: old.box, gate: old.gate, gates: 1, facing: "north", size: 6 } });
  rigged.runtime.areas.push({ regionId: 7, label: "pen", owner: "self", min: old.box.min, max: old.box.max });
  const mended = await rigged.run(build(6));
  assert.equal(mended.status, "done", detailOf(mended));
  assert.ok(fenced(rigged, old));
  assert.deepEqual(rigged.runtime.plotRequests, []);
});

test("a refused reservation saves no note and builds nothing", async () => {
  const rigged = rig();
  rigged.runtime.seedLand({ home: HOME.door });
  rigged.runtime.refuseNextPlot("PLOT_NOT_TOUCHING");
  assert.deepEqual(await rigged.run(build()), { status: "failed", detail: `could not protect the site of a size 5 pen: ${refusalText("PLOT_NOT_TOUCHING", "pen")}` });
  assert.equal(rigged.kept.pen, null);
  assert.deepEqual(builtCells(rigged), []);
  assert.deepEqual(rigged.runtime.areas.map((area) => area.plot?.kind), ["home"]);
});

test("release frees only the plot at the note's middle and its fence box", async () => {
  const rigged = rig();
  const [westBox, eastBox] = seedPens(rigged, { middle: WEST, plan: WEST_PEN }, { middle: EAST, plan: EAST_PEN });
  const [, westPlot, eastPlot] = rigged.runtime.areas.map((area) => area.regionId);
  rigged.kept.pen = { ...westNote("ready", eastBox!), box: EAST_PEN.box, gate: EAST_PEN.gate, facing: "east" };
  assert.equal((await rigged.run(release)).status, "done");
  assert.deepEqual(unprotected(rigged), [eastBox, eastPlot]);
  assert.deepEqual(rigged.runtime.areas.map((area) => area.regionId).sort(), [1, westPlot, westBox].sort());
  assert.equal(rigged.kept.pen, null);
});

test("a pen whose middle holds no pen plot releases its box alone", async () => {
  const north = planPen(at(0, 64, -15), "north", 5);
  const rigged = rig({ pen: { ...westNote("ready", 60), box: north.box, gate: north.gate, facing: "north" } });
  seedPens(rigged, { middle: WEST, plan: WEST_PEN });
  rigged.runtime.areas.push({ regionId: 60, label: "pen", owner: "self", min: north.box.min, max: north.box.max });
  assert.equal((await rigged.run(release)).status, "done");
  assert.deepEqual(unprotected(rigged), [60]);
  assert.equal(pens(rigged.runtime.areas).length, 1);
});

for (const { name, columns, dugCell } of [
  { name: "inside its own fence box", columns: [-30, -20], dugCell: at(WEST_PEN.box.min.x, 64, WEST_PEN.gate.z) },
  { name: "outside its gate", columns: [-14, -14], dugCell: at(-14, 64, 0) },
] as const) {
  test(`a pen on a 2-block slope ${name} is levelled with buildLevel's call, then fenced`, async () => {
    const rigged = rig();
    raise(rigged, columns[0], columns[1]);
    const result = await rigged.run(build(5, { side: "west" }));
    assert.equal(result.status, "done", detailOf(result));
    const { zone, level } = buildLevel("pen", WEST, 5);
    const dug = builtCells(rigged).filter((cell) => cell.block_name === "air");
    assert.ok(dug.every((cell) => cell.x >= zone.minX && cell.x <= zone.maxX && cell.z >= zone.minZ && cell.z <= zone.maxZ && cell.y >= level), JSON.stringify(dug));
    assert.ok(dug.some((cell) => cell.x === dugCell.x && cell.z === dugCell.z), "the slope's cell is dug");
    assert.ok(fenced(rigged, WEST_PEN));
    assert.equal(pens(rigged.runtime.areas).length, 1);
    assert.equal(rigged.runtime.areas.some((area) => area.label.startsWith("leveling ")), false, "the margin is given back");
  });
}

test("a kinded pen's levelling names the pen by its kind, in the progress and in the failure", async () => {
  const rigged = rig();
  raise(rigged, -30, -20);
  rigged.runtime.failNext.build_structure = { error: "[BUILD_STOPPED] The build stopped: no way there." };
  const progress: string[] = [];
  const result = await rigged.run(build(5, { side: "west", animal: "cow" }), { progress: (fact) => progress.push(fact) });
  assert.deepEqual(progress.filter((fact) => fact.startsWith("leveling ")), ["leveling my cow pen's ground: digging what stands above it"]);
  assert.match(detailOf(result), /^could not level the ground of your size 5 cow pen: .*: send pen do:"build","size":5,"animal":"cow" again for another place$/u);

  // A hole in the ground once the pen is reserved is filled: that progress line is the bot's own voice too.
  const holed = rig();
  const reserve = holed.runtime.protectRegion.bind(holed.runtime);
  holed.runtime.protectRegion = async (request) => {
    const outcome = await reserve(request);
    if (!("kind" in request) && request.label === "pen") holed.runtime.world.set(key(at(-18, 63, 0)), "air");
    return outcome;
  };
  const filling: string[] = [];
  await holed.run(build(5, { side: "west", animal: "cow" }), { progress: (fact) => filling.push(fact) });
  assert.deepEqual(filling.filter((fact) => fact.startsWith("filling ")), ["filling the 1 holes of my cow pen's ground with dirt"]);

  // Another's region over the ground once the pen is reserved: the refusal itself names the pen's ground, in the answer's words.
  const overlapped = rig();
  raise(overlapped, -30, -20);
  const protect = overlapped.runtime.protectRegion.bind(overlapped.runtime);
  overlapped.runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    if (!("kind" in request) && request.label === "pen") overlapped.runtime.areas.push({ regionId: 99, label: "shed", owner: "Ana", min: at(-18, 63, -1), max: at(-17, 66, 0) });
    return outcome;
  };
  assert.match(detailOf(await overlapped.run(build(5, { side: "west", animal: "cow" }))), /^could not level the ground of your size 5 cow pen: your cow pen's ground /u);
});

test("a levelling stopped mid-way gives the plot and the fence box back and drops the note", async () => {
  const rigged = rig();
  raise(rigged, -30, -20);
  rigged.runtime.succeedEffects.build_structure = () => rigged.controller.abort();
  assert.deepEqual(await rigged.run(build(5, { side: "west" })), { status: "stopped" });
  assert.deepEqual(rigged.runtime.areas.map((area) => area.plot?.kind), ["home"]);
  assert.equal(rigged.kept.pen, null);
  assert.equal(await held(rigged, "pen", "west"), false, "a stop judged nothing");
});

for (const { name, effect, detail } of [
  {
    name: "a levelling the game refuses",
    effect: (rigged: Rig) => { rigged.runtime.failNext.build_structure = { error: "[BUILD_STOPPED] The build stopped: no way there." }; },
    detail: /^could not level the ground of your size 5 pen: .*no way there.*: send pen build again for another place$/u,
  },
  {
    name: "a levelling that leaves the ground uneven",
    effect: (rigged: Rig) => { rigged.runtime.succeedEffects.build_structure = () => {}; },
    detail: /^the ground at gate x=-15 y=64 z=0 is still not flat, dry and clear after leveling: send pen build again for another place$/u,
  },
] as const) {
  test(`${name} holds the pen's place, not the farm's, and gives the plot back`, async () => {
    const rigged = rig();
    raise(rigged, -30, -20);
    effect(rigged);
    const result = await rigged.run(build(5, { side: "west" }));
    assert.equal(result.status, "failed");
    assert.match(detailOf(result), detail);
    assert.equal(await held(rigged, "pen", "west"), true);
    assert.equal(await held(rigged, "farm", "west"), false);
    assert.equal(rigged.survey.work("pen", 1).some((place) => place.side === "west"), false, "the room line lacks it");
    assert.deepEqual(rigged.runtime.areas.map((area) => area.plot?.kind), ["home"]);
    assert.equal(rigged.kept.pen, null);
  });
}

for (const { name, fail: refuse } of [
  { name: "a levelling the game refuses", fail: (rigged: Rig) => { raise(rigged, -30, -20); rigged.runtime.failNext.build_structure = { error: "[BUILD_STOPPED] no way" }; } },
  { name: "a fence build that puts nothing", fail: (rigged: Rig) => { rigged.runtime.failNext.build_structure = { error: "[BUILD_STOPPED] no way" }; } },
]) {
  test(`${name}, then a give-back the runtime refuses: the note is kept, so release still frees the site`, async () => {
    const rigged = rig();
    refuse(rigged);
    const unprotect = rigged.runtime.unprotectRegion.bind(rigged.runtime);
    rigged.runtime.unprotectRegion = async () => ({ status: "failed", error: "[DATA_ERROR] the store is busy" });
    assert.equal((await rigged.run(build(5, { side: "west" }))).status, "failed");
    assert.equal(rigged.kept.pen?.state, "building");
    assert.equal(pens(rigged.runtime.areas).length, 1);
    rigged.runtime.unprotectRegion = unprotect;
    assert.equal((await rigged.run(release)).status, "done");
    assert.deepEqual([pens(rigged.runtime.areas), boxesLabelled(rigged.runtime.areas, "pen")], [[], []]);
    assert.equal(rigged.kept.pen, null);
  });
}

test("a place no survey judged, no longer flat once reserved, is held and given back", async () => {
  const rigged = rig({ surveyed: false });
  const protect = rigged.runtime.protectRegion.bind(rigged.runtime);
  rigged.runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    if (!("kind" in request)) rigged.runtime.world.set(key(at(-18, 64, 0)), "dirt");
    return outcome;
  };
  const result = await rigged.run(build(5, { side: "west" }));
  assert.deepEqual(result, { status: "failed", detail: "the ground at gate x=-15 y=64 z=0 is no longer flat, dry and clear: send pen build again for another place" });
  assert.deepEqual(builtCells(rigged), []);
  assert.deepEqual(rigged.runtime.areas.map((area) => area.plot?.kind), ["home"]);
  assert.equal(rigged.kept.pen, null);
});

test("a pen that stands clears the hold of its place", async () => {
  const rigged = rig();
  const [home] = rigged.runtime.seedLand({ home: HOME.door });
  rigged.survey.hold("pen", [home!], WEST);
  assert.equal(await held(rigged, "pen", "west"), true, "control");
  assert.equal((await rigged.run(build(5, { beside: "home", side: "west" }))).status, "done");
  assert.equal(await held(rigged, "pen", "west"), false);
});

test("a pen stopped while its fences go in resumes on the same plot", async () => {
  const rigged = rig();
  const place = rigged.runtime.succeedEffects.build_structure!;
  rigged.runtime.succeedEffects.build_structure = (input) => {
    place({ blocks: (input.blocks as unknown[]).slice(0, 8) });
    rigged.controller.abort();
  };
  assert.deepEqual(await rigged.run(build()), { status: "stopped" });
  assert.equal(rigged.kept.pen?.state, "building");
  rigged.runtime.placesBuiltBlocks();
  assert.equal((await rigged.run(build(), { signal: new AbortController().signal })).status, "done");
  assert.equal(pens(rigged.runtime.areas).length, 1);
  assert.equal(rigged.runtime.plotRequests.filter((request) => request.kind === "pen").length, 1, "no second reservation");
  assert.equal(rigged.kept.pen?.state, "ready");
});

test("next action from a pen left building on ground never levelled: nothing is dug, the cell is named, release frees the site", async () => {
  const rigged = rig();
  const [box] = seedPens(rigged, { middle: WEST, plan: WEST_PEN });
  rigged.kept.pen = westNote("building", box!);
  const cell = WEST_PEN.ring[3]!;
  rigged.runtime.world.set(key(cell), "oak_planks");
  const result = await rigged.run(build());
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), new RegExp(`ring cell x=${cell.x} y=${cell.y} z=${cell.z} holds oak_planks: break it, or pen do:"release"`, "u"));
  assert.equal(rigged.runtime.world.get(key(cell)), "oak_planks");
  assert.equal((await rigged.run(release)).status, "done");
  assert.deepEqual(rigged.runtime.areas.map((area) => area.plot?.kind), ["home"]);
});

test("a home with no plot gets its own, and the pen goes beside it, never by another house's land", async () => {
  const atDoor = rig();
  atDoor.runtime.seedLand({ home: at(200, 64, 0) });
  const built = await atDoor.run(build(5, { side: "west" }));
  assert.equal(built.status, "done", detailOf(built));
  assert.equal(atDoor.kept.pen?.gate.x, -15);
  const away = rig({ position: at(200, 64, 0) });
  away.runtime.seedLand({ home: at(200, 64, 0) });
  assert.match(detailOf(await away.run(build())), /^your home is 200 blocks away \(door x=0 y=64 z=0\)/u);
  assert.equal(away.kept.pen, null);
});

test("a pen is asked for from a far plot of the home's land: within 48 of the farm, past 48 of the home", async () => {
  // The farm's plot ends at z 23 (47 away), the home's at z 10 (60 away).
  const rigged = rig({ position: at(0, 64, 70) });
  rigged.runtime.seedLand({ home: HOME.door, farms: [at(0, 64, 17)] });
  const result = await rigged.run(build());
  assert.equal(result.status, "done", detailOf(result));
});

test("a levelling that fails for want of a tool holds no place and names no other place", async () => {
  const rigged = rig();
  rigged.runtime.snapshot = { ...rigged.runtime.snapshot, inventory: [{ name: "oak_fence", count: 80 }, { name: "oak_fence_gate", count: 4 }] };
  raise(rigged, -30, -20);
  const result = await rigged.run(build(5, { side: "west" }));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /^could not level the ground of your size 5 pen: .*shovel.*: see to that, then send pen build again$/u);
  assert.equal(await held(rigged, "pen", "west"), false);
  assert.deepEqual(rigged.runtime.areas.map((area) => area.plot?.kind), ["home"]);
});

test("a levelling that fails after ignore_claims names the see-to-that build with ignore_claims too", async () => {
  const rigged = rig();
  rigged.runtime.snapshot = { ...rigged.runtime.snapshot, inventory: [{ name: "oak_fence", count: 80 }, { name: "oak_fence_gate", count: 4 }] };
  raise(rigged, -30, -20);
  const step = stepSchema.parse({ skill: "pen", do: "build", size: 5, animal: "cow", side: "west", ignore_claims: true });
  const result = await rigged.run(step, { claims: [EVERYWHERE] });
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /: see to that, then send pen do:"build","size":5,"animal":"cow","ignore_claims":true again$/u, detailOf(result));
});

test("a note that cannot be saved after ignore_claims with no animal names the build with ignore_claims too", async () => {
  const rigged = rig();
  const step = stepSchema.parse({ skill: "pen", do: "build", size: 5, ignore_claims: true });
  const refused = await rigged.run(step, { claims: [EVERYWHERE], rememberPen: async () => false });
  assert.equal(refused.status, "failed");
  assert.match(detailOf(refused), /: nothing was built; send pen do:"build","size":5,"ignore_claims":true again$/u, detailOf(refused));
});

test("a stop while a place no survey judged turns uneven judges nothing: stopped, not held", async () => {
  const rigged = rig();
  rigged.survey.judged = () => false;
  const protect = rigged.runtime.protectRegion.bind(rigged.runtime);
  rigged.runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    if (!("kind" in request)) {
      rigged.runtime.world.set(key(at(-18, 64, 0)), "dirt");
      rigged.controller.abort();
    }
    return outcome;
  };
  assert.deepEqual(await rigged.run(build(5, { side: "west" })), { status: "stopped" });
  assert.equal(await held(rigged, "pen", "west"), false);
});

/** Stairs one row under the west pen's first ring cell: its ground refuses the fence, and levelling cannot fill it. */
function stairsUnderRing(rigged: Rig): void {
  rigged.runtime.world.set(key(at(WEST_PEN.ring[0]!.x, 63, WEST_PEN.ring[0]!.z)), "oak_stairs");
}

test("a ground that levelling cannot make hold the fence is refused before any digging, and the place is held", async () => {
  const rigged = rig();
  stairsUnderRing(rigged);
  const result = await rigged.run(build(5, { side: "west" }));
  assert.deepEqual(result, { status: "failed", detail: "the ground at gate x=-15 y=64 z=0 cannot be made flat, dry and clear by leveling: send pen build again for another place" });
  assert.deepEqual(builtCells(rigged).filter((cell) => cell.block_name === "air"), [], "no cell dug");
  assert.equal(rigged.runtime.submitted.some((call) => call.tool === "build_structure"), false, "nothing built, the fence not begun");
  assert.equal(await held(rigged, "pen", "west"), true);
});

test("a stop while the levelling plan is read after a ground check is stopped, and holds no place", async () => {
  const rigged = rig();
  stairsUnderRing(rigged);
  // Stop only at the levelling plan's read of the reserved pen (`readLevelArea`): the earlier `blockKinds` calls are the bill and the survey's counts.
  const kinds = rigged.runtime.blockKinds.bind(rigged.runtime);
  rigged.runtime.blockKinds = async (names) => {
    if (names.includes("oak_stairs") && boxesLabelled(rigged.runtime.areas, "pen").length > 0) rigged.controller.abort();
    return kinds(names);
  };
  assert.deepEqual(await rigged.run(build(5, { side: "west" })), { status: "stopped" });
  assert.deepEqual(rigged.runtime.areas.map((area) => area.plot?.kind), ["home"]);
  assert.equal(rigged.kept.pen, null);
  assert.equal(await held(rigged, "pen", "west"), false);
});

test("a pen is asked for within 48 blocks of the home's land: at a second house it is refused with the way", async () => {
  const far = rig({ position: at(200, 64, 0) });
  far.runtime.seedLand({ home: HOME.door });
  far.runtime.seedLand({ home: at(200, 64, 0) });
  const refusal = { status: "failed", detail: "your pen goes by your home: go there (door x=0 y=64 z=0)" };
  assert.deepEqual(await far.run(build()), refusal);
  assert.equal(far.kept.pen, null);
  // The home plot's east column is x 10: 58 is 48 blocks from it, 59 is 49.
  for (const [x, status] of [[58, "done"], [59, "failed"]] as const) {
    const near = rig({ position: at(x, 64, 0) });
    near.runtime.seedLand({ home: HOME.door });
    assert.equal((await near.run(build())).status, status, `x ${x}`);
  }
});

// Sign claims (plan 2026-12-24-small-homes Task 8e, spec D7a): a new pen keeps off the ground another's sign claims.
const SIGN_CLAIM = (box: Box, owner = "Tom"): SignClaimFact => ({ owner, kind: "area", pending: false, dimension: "minecraft:overworld", min: box.min, max: box.max, sign: at(0, 65, 0), lines: [owner, "", "", ""] });
/** The box a new pen's levelling works in at a spot: the one a claim must not meet to keep the spot. */
const levelledGround = (spot: Position): Box => {
  const { zone, level } = buildLevel("pen", spot, 5);
  return levelBox(zone, level);
};
/** A claim over every place a pen could take near the home: no spot is clear of it. */
const EVERYWHERE: SignClaimFact = SIGN_CLAIM({ min: at(-40, 60, -40), max: at(40, 75, 40) });
/** The pen's first place with no claim, found by a run without one. */
async function firstPlace(): Promise<Position> {
  const rigged = rig();
  await rigged.run(build());
  const [pen] = pens(rigged.runtime.areas);
  return pen!.plot!.centre;
}

test("ignore_claims keeps the first pen place even when a claim covers it", async () => {
  const first = await firstPlace();
  const ignored = rig();
  assert.equal((await ignored.run(stepSchema.parse({ skill: "pen", do: "build", size: 5, ignore_claims: true }), { claims: [SIGN_CLAIM(levelledGround(first))] })).status, "done");
  assert.deepEqual(pens(ignored.runtime.areas).map((area) => area.plot?.centre), [first], "with ignore_claims the first place is taken");
});

test("a claim over every pen place refuses the pen with the claim named and ignore_claims; nothing reserved", async () => {
  const rigged = rig();
  const refused = await rigged.run(build(), { claims: [EVERYWHERE] });
  assert.equal(refused.status, "failed", JSON.stringify(refused));
  assert.match(detailOf(refused), /^the pen places here overlap a place claimed by a sign \("Tom", sign at 0 65 0\)/u);
  assert.match(detailOf(refused), /"ignore_claims":true/u);
  assert.deepEqual(pens(rigged.runtime.areas), [], "no plot reserved");
  assert.doesNotMatch(detailOf(refused), /room for a pen/u, "no room line offers the claimed places");
  assert.equal(rigged.runtime.plotRequests.filter((request) => request.kind === "pen").length, 0, "no pen plot asked for");
  const step = stepSchema.parse({ skill: "pen", do: "build", size: 5, ignore_claims: true });
  assert.equal((await rigged.run(step, { claims: [EVERYWHERE] })).status, "done");
  assert.deepEqual(pens(rigged.runtime.areas).map((area) => area.plot?.centre), [await firstPlace()], "the next action on the same bot takes the first place");
});

test("a claim one column past the levelled ground leaves the place; one column into it takes the place", async () => {
  const first = await firstPlace();
  const ground = levelledGround(first);
  const outside = SIGN_CLAIM({ min: at(ground.max.x + 1, ground.min.y, ground.min.z), max: at(ground.max.x + 5, ground.max.y, ground.max.z) });
  const inside = SIGN_CLAIM({ min: at(ground.max.x, ground.min.y, ground.min.z), max: at(ground.max.x + 5, ground.max.y, ground.max.z) });
  const past = rig();
  assert.equal((await past.run(build(), { claims: [outside] })).status, "done");
  assert.deepEqual(pens(past.runtime.areas).map((area) => area.plot?.centre), [first], "the place one column past is kept");
  const into = rig();
  assert.equal((await into.run(build(), { claims: [inside] })).status, "done");
  assert.notDeepEqual(pens(into.runtime.areas).map((area) => area.plot?.centre), [first], "a claim one column in takes the place");
});

test("an unfinished pen under a claim is finished, with no second plot", async () => {
  const rigged = rig();
  const [box] = seedPens(rigged, { middle: WEST, plan: WEST_PEN });
  rigged.kept.pen = westNote("building", box!);
  assert.equal((await rigged.run(build(), { claims: [EVERYWHERE] })).status, "done");
  assert.equal(fenced(rigged, WEST_PEN), true);
  assert.equal(rigged.runtime.plotRequests.filter((request) => request.kind === "pen").length, 0, "no pen plot asked for");
});

test("a place that cannot be levelled after ignore_claims names the build with ignore_claims too", async () => {
  const rigged = rig();
  raise(rigged, -30, -20);
  rigged.runtime.failNext.build_structure = { error: "[BUILD_STOPPED] The build stopped: no way there." };
  const step = stepSchema.parse({ skill: "pen", do: "build", size: 5, animal: "cow", side: "west", ignore_claims: true });
  const refused = await rigged.run(step, { claims: [EVERYWHERE] });
  assert.match(detailOf(refused), /: send pen do:"build","size":5,"animal":"cow","ignore_claims":true again for another place$/u, detailOf(refused));
});

test("a note that cannot be saved after ignore_claims names the build with ignore_claims too", async () => {
  const rigged = rig();
  const step = stepSchema.parse({ skill: "pen", do: "build", size: 5, animal: "cow", side: "west", ignore_claims: true });
  const refused = await rigged.run(step, { claims: [EVERYWHERE], rememberPen: async () => false });
  assert.match(detailOf(refused), /: nothing was built; send pen do:"build","size":5,"animal":"cow","ignore_claims":true again$/u, detailOf(refused));
});
