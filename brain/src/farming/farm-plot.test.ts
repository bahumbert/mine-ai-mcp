// A new farm is a plot beside the bot's land, at a named place or the place of least work (plan 2026-12-21-land-plots-w2 Task 9).
import assert from "node:assert/strict";
import test from "node:test";
import { PLOT_CONTACT, plotBox, sharedSide } from "../../../src/world/plots.ts";
import { Body } from "../body.ts";
import { sideOf } from "../land/places.ts";
import { landNear, ownPlots, type Plot } from "../land/plots.ts";
import { LandSurvey } from "../land/survey.ts";
import type { KnownFarm } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import type { AreaOutcome, AreaRequest, Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { fill } from "../test-support/fill-box.ts";
import { TillFacts } from "./site.ts";

const DIM = "minecraft:overworld";
const DOOR: Position = { x: 0, y: 64, z: 0 };
const HOME: HomeRecord = { name: "home", door: DOOR, facing: "south", dimension: "overworld", min: { x: -4, y: 63, z: -8 }, max: { x: 4, y: 70, z: 0 }, house: { size: "small", style: "medieval", door: DOOR, facing: "south", materials: { wall: "dirt" } } };
const CARRIED = [{ name: "stone_hoe", count: 1 }, { name: "wooden_shovel", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }, { name: "dirt", count: 32 }];
type Land = Parameters<FakeRuntime["seedLand"]>[0];

/** A bot on flat dirt (feet at 64) with a land of its own: a home plot on the door at the origin unless `land` says otherwise. */
function landRuntime(position: Position = { x: 0.5, y: 64, z: 0.5 }, land: Land = { home: DOOR }, runtime = new FakeRuntime()): FakeRuntime {
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.dropSources = { wheat_seeds: [{ block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }] };
  runtime.snapshot = { ...runtime.snapshot, position, inventory: CARRIED };
  runtime.seedLand(land);
  return runtime;
}

/** One farm step by the bot "self"; the farms it remembers go to `remembered`. */
async function farmStep(runtime: FakeRuntime, place: { beside?: string; side?: "north" | "north-west" | "east" | "south" | "west" }, extra: Partial<SkillContext> = {}, remembered: KnownFarm[] = []): Promise<SkillResult> {
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "self", rememberFarm: (farm) => remembered.push(farm), ...extra };
  return runStep({ skill: "farm", crop: "wheat_seeds", size: 5, ...place }, context);
}

const asked = (runtime: FakeRuntime) => runtime.plotRequests.filter((request) => request.kind === "farm").map((request) => request.centre);
const farmRows = (runtime: FakeRuntime) => runtime.areas.filter((area) => area.label.startsWith("farm"));
const built = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "build_structure").flatMap((call) => call.input.blocks as { x: number; y: number; z: number; block_name: string }[]);
const detail = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);

/** The plots of the bot's land, the home's first. */
async function landOf(runtime: FakeRuntime): Promise<readonly Plot[]> {
  return landNear(ownPlots(await runtime.protectedRegions(), "self", DIM), DOOR);
}

/** The survey's east place of the home, judged on the ground as it is now. */
async function judged(runtime: FakeRuntime): Promise<{ survey: LandSurvey; land: readonly Plot[]; east: Position }> {
  const land = await landOf(runtime);
  const survey = new LandSurvey();
  await survey.judge("farm", runtime, land, await runtime.protectedRegions(), runtime.snapshot.position, "self");
  return { survey, land, east: survey.spotOf("farm", { beside: land[0]!, side: "east" })!.spot };
}

test("a farm goes on the named place, its plot touching that plot of the land", async () => {
  const pen = { home: DOOR, pens: [{ x: 18, y: 64, z: 3 }] };
  for (const row of [
    { runtime: landRuntime(), place: { beside: "home", side: "west" }, centre: { x: -17, y: 63, z: 0 }, touched: [true] },
    { runtime: landRuntime({ x: 30.5, y: 64, z: 3.5 }, pen), place: { beside: "pen", side: "east" }, centre: { x: 32, y: 63, z: 3 }, touched: [false, true] },
  ] as const) {
    const remembered: KnownFarm[] = [];
    const result = await farmStep(row.runtime, row.place, {}, remembered);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual([asked(row.runtime), remembered.map((farm) => farm.centre)], [[row.centre], [row.centre]]);
    const plot = plotBox("farm", row.centre);
    assert.deepEqual((await landOf(row.runtime)).filter((other) => other.kind !== "farm").map((other) => sharedSide(plot, other) >= PLOT_CONTACT), row.touched);
  }
});

test("a side alone takes that side of the land's first plot, though a later plot's is nearer", async () => {
  const runtime = landRuntime({ x: 20.5, y: 64, z: 22.5 }, { home: DOOR, pens: [{ x: 18, y: 64, z: 0 }] });
  const result = await farmStep(runtime, { side: "south" });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual([asked(runtime)[0]!.z, asked(runtime)[0]!.x <= 7], [17, true], JSON.stringify(asked(runtime)));
});

test("with no place named or with only the plot named, the judged place of least work is taken, not the nearest; with no survey, the nearest spot", async () => {
  for (const place of [{}, { beside: "home" }]) {
    const runtime = landRuntime({ x: 16.5, y: 65, z: 0.5 });
    // Every other column east of x -10 stands one block higher: only the western places are flat.
    for (let x = -8; x <= 40; x += 2) fill(runtime, { x, y: 64, z: -40 }, { x, y: 64, z: 40 }, "dirt");
    const result = await farmStep(runtime, place, { landSurvey: new LandSurvey() });
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual([asked(runtime)[0]!.x <= -13, asked(runtime)[0]!.y], [true, 63], JSON.stringify(asked(runtime)));
  }
  const unjudged = landRuntime({ x: 16.5, y: 65, z: 0.5 });
  fill(unjudged, { x: -9, y: 64, z: -40 }, { x: 40, y: 64, z: 40 }, "dirt");
  assert.equal((await farmStep(unjudged, {})).status, "done");
  assert.deepEqual(asked(unjudged), [{ x: 17, y: 64, z: 0 }]);
});

test("a place the room line leaves out is taken when named", async () => {
  const runtime = landRuntime();
  const survey = new LandSurvey();
  const line = detail(await farmStep(runtime, { beside: "barn" }, { landSurvey: survey }));
  assert.match(line, /; room for a farm: /u);
  assert.doesNotMatch(line, /north-west of your home/u);
  const result = await farmStep(runtime, { beside: "home", side: "north-west" }, { landSurvey: survey });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(sideOf((await landOf(runtime))[0]!, asked(runtime)[0]!), "north-west");
});

test("a step that names a place makes a new farm beside a known one, which is not tended", async () => {
  const known: KnownFarm = { crop: "wheat_seeds", size: 5, centre: { x: 0, y: 63, z: 4 }, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } };
  for (const place of [{ side: "east" }, { beside: "home" }] as const) {
    const runtime = landRuntime();
    const result = await farmStep(runtime, place, { farms: [known] });
    assert.equal(result.status, "done", JSON.stringify(result));
    const tends = runtime.submitted.filter((call) => call.tool === "tend_crops").map((call) => call.input.water);
    assert.deepEqual(tends, asked(runtime).map(({ x, z }) => ({ x, z })), JSON.stringify(place));
    assert.equal(tends.length, 1);
  }
});

test("a named place with no room is refused with the list, nothing reserved and no other place taken; a listed place then works", async () => {
  const runtime = landRuntime();
  runtime.areas.push({ regionId: 40, owner: "Xena", label: "Xena's shed", min: { x: 11, y: 0, z: -20 }, max: { x: 40, y: 120, z: 20 } });
  const refused = await farmStep(runtime, { beside: "home", side: "east" });
  assert.equal(refused.status, "failed");
  assert.match(detail(refused), /^no room for a farm east of your home; room for a farm: /u);
  assert.deepEqual([asked(runtime), farmRows(runtime)], [[], []]);
  const listed = await farmStep(runtime, { beside: "home", side: "west" });
  assert.equal(listed.status, "done", JSON.stringify(listed));
});

test("a plot name the land does not have (a released pen, chat words) is refused with the names it has", async () => {
  for (const name of ["pen", "the pen"]) {
    const runtime = landRuntime();
    const result = await farmStep(runtime, { beside: name });
    assert.equal(result.status, "failed");
    assert.match(detail(result), new RegExp(`^you have no "${name}" on this land, only home; room for a farm: `, "u"));
    assert.deepEqual(asked(runtime), []);
  }
});

test("the reach is the land's, not the home door's: a farm beside the pen is made 60 blocks from the door", async () => {
  const runtime = landRuntime({ x: 60.5, y: 64, z: 0.5 }, { home: DOOR, pens: [{ x: 18, y: 64, z: 0 }] });
  const result = await farmStep(runtime, { beside: "pen", side: "east" }, { home: () => HOME });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(asked(runtime)[0]!.x, 32);
});

test("48 blocks from the land's nearest plot box is in reach, 48.5 is not and says how far the land is", async () => {
  const near = landRuntime({ x: 58, y: 64, z: 0.5 });
  assert.equal((await farmStep(near, {}, { home: () => HOME })).status, "done");
  const far = landRuntime({ x: 58.5, y: 64, z: 0.5 });
  assert.deepEqual(await farmStep(far, {}, { home: () => HOME }), { status: "failed", detail: "your land is 49 blocks away (x=0 y=64 z=0): a farm is made close to your home, never elsewhere; go there and send it there" });
  assert.deepEqual([asked(far), far.submitted], [[], []]);
});

test("a judged spot is taken as it is: its hill is leveled and the farm planted there, inside an own old cube too", async () => {
  const cube: ProtectedArea = { regionId: 41, owner: "self", label: "around my home", min: { x: -40, y: 40, z: -40 }, max: { x: 40, y: 90, z: 40 } };
  for (const areas of [[], [cube]]) {
    const runtime = landRuntime();
    runtime.areas.push(...areas);
    // A strip three high across every east spot's ground, off the water: the plain ground check would move the farm.
    fill(runtime, { x: 18, y: 64, z: -15 }, { x: 19, y: 66, z: 15 }, "dirt");
    const { survey, east } = await judged(runtime);
    const remembered: KnownFarm[] = [];
    const result = await farmStep(runtime, { beside: "home", side: "east" }, { landSurvey: survey }, remembered);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual([asked(runtime), remembered.map((farm) => farm.centre)], [[east], [east]]);
    assert.ok(built(runtime).some((cell) => cell.x === 18 && cell.y === 66 && cell.block_name === "air"), "the hill is dug");
  }
});

/** Once `covered`, another's box lies over the farm's ground as soon as the farm's own box is stored. */
class CoveredLaterRuntime extends FakeRuntime {
  override async protectRegion(request: AreaRequest): Promise<AreaOutcome> {
    const outcome = await super.protectRegion(request);
    if (request.land !== undefined) this.areas.push({ regionId: 50, owner: "Tom", label: "tom's post", min: { x: request.min.x + 2, y: 60, z: 0 }, max: { x: request.min.x + 2, y: 70, z: 0 } });
    return outcome;
  }
}

test("a leveling that fails after the reserve gives the plot back and holds the place only when the ground refused it; a farm made there clears the hold", async () => {
  /** A two-column strip the leveling must dig. */
  const hill = (runtime: FakeRuntime) => fill(runtime, { x: 18, y: 64, z: -15 }, { x: 19, y: 66, z: 15 }, "dirt");
  const rows = [
    // The ground under the judged spot is gone since it was counted.
    { name: "floats", held: true, says: /platform in the air.*; a farm takes no height or zone: name another place with "beside" and "side"$/u,
      runtime: () => landRuntime(), before: () => undefined,
      after: (runtime: FakeRuntime, east: Position) => fill(runtime, { x: east.x - 4, y: 30, z: east.z - 4 }, { x: east.x + 4, y: 63, z: east.z + 4 }, "air") },
    { name: "covered", held: true, says: /tom's post.*: name another place with "beside" and "side"$/u,
      runtime: () => landRuntime(undefined, undefined, new CoveredLaterRuntime()), before: () => undefined, after: () => undefined },
    { name: "no shovel to be had", held: false, says: /\[NOT_FOUND\] no such block near$/u,
      runtime: () => landRuntime(), before: hill,
      after: (runtime: FakeRuntime) => {
        runtime.snapshot = { ...runtime.snapshot, inventory: CARRIED.filter((stack) => stack.name !== "wooden_shovel") };
        runtime.failures.craft_item = "[NO_MATERIALS] nothing to make a shovel from";
        runtime.failures.collect_block = "[NOT_FOUND] no such block near";
      } },
  ];
  for (const row of rows) {
    const runtime = row.runtime();
    row.before(runtime);
    const { survey, land, east } = await judged(runtime);
    row.after(runtime, east);
    const place = { beside: land[0]!, side: "east" } as const;
    const result = await farmStep(runtime, { beside: "home", side: "east" }, { landSurvey: survey });
    assert.equal(result.status, "failed", row.name);
    assert.match(detail(result), /^could not level the site of a 5x5 wheat_seeds farm: /u);
    assert.match(detail(result), row.says);
    assert.deepEqual([survey.held("farm", place), farmRows(runtime)], [row.held, []], row.name);
    if (row.name !== "floats") continue;
    fill(runtime, { x: east.x - 4, y: 30, z: east.z - 4 }, { x: east.x + 4, y: 63, z: east.z + 4 }, "dirt");
    for (const side of ["west", "east"] as const) {
      // The bucket of water the first farm poured is carried again for the second.
      runtime.snapshot = { ...runtime.snapshot, inventory: CARRIED };
      const next = await farmStep(runtime, { beside: "home", side }, { landSurvey: survey });
      assert.equal(next.status, "done", JSON.stringify(next));
      assert.equal(survey.held("farm", place), side === "west", side);
    }
  }
});

test("ground to farm only off the places is refused, naming another place, and nothing is reserved", async () => {
  const runtime = landRuntime({ x: 0.5, y: 64, z: 0.5 }, { home: { x: 0, y: 64, z: -13 } });
  // Stone everywhere but a patch 10 blocks south of the nearest place, where no farm plot of the land may have its middle.
  fill(runtime, { x: -40, y: 63, z: -40 }, { x: 40, y: 63, z: 30 }, "stone");
  fill(runtime, { x: -4, y: 63, z: 10 }, { x: 4, y: 63, z: 18 }, "dirt");
  const result = await farmStep(runtime, {});
  assert.equal(result.status, "failed");
  assert.match(detail(result), /^no ground to farm on a place touching your land within 16 blocks of 0 64 4: name another place with "beside" and "side"; room for a farm: /u);
  assert.deepEqual([asked(runtime), farmRows(runtime)], [[], []]);
});

test("a farm plot with no note is offered first and made on its own middle", async () => {
  const runtime = landRuntime({ x: -16.5, y: 64, z: 0.5 }, { home: DOOR, farms: [{ x: 17, y: 63, z: 0 }] });
  const result = await farmStep(runtime, {});
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(asked(runtime), [{ x: 17, y: 63, z: 0 }]);
  assert.equal(runtime.areas.filter((area) => area.plot?.kind === "farm").length, 1);
});

test("a farm plot with no note in another, far land is not made again from here", async () => {
  const runtime = landRuntime();
  runtime.seedLand({ home: { x: 600, y: 64, z: 0 }, farms: [{ x: 617, y: 63, z: 0 }] });
  const result = await farmStep(runtime, {});
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(asked(runtime)[0]!.x < 100, JSON.stringify(asked(runtime)));
});

test("a remake of a standing farm that fails keeps its plot", async () => {
  const runtime = landRuntime(undefined, { home: DOOR, farms: [{ x: 17, y: 63, z: 0 }] });
  runtime.world.set("17,63,0", "water");
  runtime.failures.tend_crops = "[STALLED] no progress";
  assert.equal((await farmStep(runtime, {})).status, "failed");
  assert.deepEqual(runtime.areas.map((area) => area.plot?.kind), ["home", "farm", undefined]);
});

test("a farm stopped, or broken by a failed read, after its plot is reserved gives it back", async () => {
  for (const end of ["stop", "throw"] as const) {
    const runtime = landRuntime();
    const controller = new AbortController();
    if (end === "stop") runtime.failNext.use_bucket = { error: "cancelled by caller", status: "failed", effect: () => controller.abort() };
    else runtime.failNext.build_structure = { error: "the runtime went away", status: "failed", effect: () => { throw new Error("the runtime went away"); } };
    const result = await farmStep(runtime, {}, { signal: controller.signal }).catch((error: unknown) => ({ status: "thrown", detail: String(error) }));
    assert.notEqual(result.status, "done", end);
    assert.deepEqual([asked(runtime).length, farmRows(runtime)], [1, []], end);
  }
});

test("ground refused beside a farm plot names the surface, not the row under it", async () => {
  const runtime = landRuntime({ x: 0.5, y: 64, z: 30.5 }, { home: DOOR, farms: [{ x: 0, y: 63, z: 17 }] });
  fill(runtime, { x: -60, y: 63, z: -60 }, { x: 60, y: 63, z: 90 }, "stone");
  const known: KnownFarm = { crop: "wheat_seeds", size: 5, centre: { x: 0, y: 63, z: 17 }, madeAt: "t0", tendedAt: "t0", state: { planted: 24, ripe: 0, empty: 0 } };
  assert.match(detail(await farmStep(runtime, { side: "south" }, { farms: [known] })), /around y 63: the plot there is 25 stone;/u);
});

test("a farm refused for a missing hoe leaves no plot; with the hoe fetched the same place reserves one", async () => {
  const runtime = landRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: CARRIED.slice(1) };
  const refused = await farmStep(runtime, { beside: "home", side: "south" });
  assert.match(detail(refused), /needs 1 wooden_hoe .*get_items/u);
  assert.deepEqual([asked(runtime), farmRows(runtime)], [[], []]);
  runtime.snapshot = { ...runtime.snapshot, inventory: CARRIED };
  assert.equal((await farmStep(runtime, { beside: "home", side: "south" })).status, "done");
  assert.deepEqual([asked(runtime).length, farmRows(runtime).length], [1, 2]);
});

test("a stop during the survey or the walk reserves nothing", async () => {
  for (const during of ["survey", "walk"] as const) {
    // Stopped during the survey, the bot stands by the place: no walk would notice the stop before the plot is reserved.
    const runtime = landRuntime(during === "survey" ? { x: -16.5, y: 64, z: 0.5 } : undefined);
    const controller = new AbortController();
    if (during === "walk") {
      runtime.walkOnNavigate = false;
      runtime.failNext.navigate = { error: "cancelled by caller", status: "failed", effect: () => controller.abort() };
    } else {
      const read = runtime.surfaceIn.bind(runtime);
      runtime.surfaceIn = async (min, max) => { controller.abort(); return read(min, max); };
    }
    const result = await farmStep(runtime, { side: "west" }, { signal: controller.signal, landSurvey: new LandSurvey() });
    assert.deepEqual(result, { status: "stopped" }, during);
    assert.deepEqual([asked(runtime), farmRows(runtime)], [[], []], during);
  }
});

/** Columns west of the water's side cells one row lower, open to the west: `soil` at 62 under air. */
function lowerWest(soil: string): FakeRuntime {
  const runtime = landRuntime({ x: 0.5, y: 64, z: 0.5 }, { home: { x: 0, y: 64, z: -13 } });
  fill(runtime, { x: -4, y: 63, z: 0 }, { x: -2, y: 63, z: 8 }, "air");
  fill(runtime, { x: -4, y: 62, z: 0 }, { x: -2, y: 62, z: 8 }, soil);
  return runtime;
}

test("a farm over lower columns with a walk-in edge is made with them lower: no fill there, the tend's row the water's (a2)", async () => {
  const runtime = lowerWest("dirt");
  const result = await farmStep(runtime, {});
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(built(runtime).filter((cell) => cell.x === -2 && cell.y === 63), []);
  const tend = runtime.submitted.find((call) => call.tool === "tend_crops")!.input;
  assert.deepEqual([tend.y, tend.water], [63, { x: 0, z: 4 }]);
});

test("lower columns over a block a hoe failed on are filled by the leveling: it gets the bot's facts (a2)", async () => {
  const runtime = lowerWest("podzol");
  runtime.blockTags = { ...runtime.blockTags, podzol: ["dirt"] };
  const soil = new TillFacts();
  soil.failed("podzol", { x: 0, z: 0 });
  soil.failed("podzol", { x: 40, z: 0 });
  const result = await farmStep(runtime, {}, { soil });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(built(runtime).some((cell) => cell.x === -2 && cell.y === 63 && cell.block_name === "dirt"), "the column is filled");
});
