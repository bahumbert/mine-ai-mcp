// A farm the step names by plot name or position is tended or refused as that farm, never made again (plan 2026-12-22-one-farm-per-order Task 1).
import assert from "node:assert/strict";
import test from "node:test";
import { Body } from "../body.ts";
import { namesPlot } from "../land/places.ts";
import { ownPlots } from "../land/plots.ts";
import type { KnownFarm } from "../memory.ts";
import type { Position } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { calls } from "./farm-growth-scene.test.ts";
import type { FarmSize } from "./plot.ts";

const DOOR = { x: 0, y: 64, z: 0 };
/** Farm 1 (the first plot of the land) and farm 2. */
const A = { x: 17, y: 63, z: 0 };
const B = { x: -17, y: 63, z: 0 };
const C = { x: 0, y: 63, z: 17 };
const D = { x: 30, y: 63, z: 0 };
const HOE = { name: "stone_hoe", count: 1, families: ["hoe"] };
const CARRIED = [HOE, { name: "wooden_shovel", count: 1, families: ["shovel"] }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }, { name: "dirt", count: 32 }];
/** view_block_drops of the crops, as the game's loot tables answer (as in farm-take-up.test.ts). */
const SOURCES = {
  wheat_seeds: [{ block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }],
  wheat: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }],
  carrot: [{ block: "carrots", chance: 1, planted: true, seed: "carrot" }],
};
const TENDED_A = /^tended your wheat_seeds farm around 17 63 0\b/u;

type Place = { readonly crop?: string | undefined; readonly beside?: string; readonly side?: "south" | "west" };

/** The bot on flat dirt at its door, with a home plot and a farm plot on each of `farms`. */
function land(farms: readonly Position[], inventory: FakeRuntime["snapshot"]["inventory"] = CARRIED): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.dropSources = SOURCES;
  runtime.snapshot = { ...runtime.snapshot, position: { x: DOOR.x + 0.5, y: 64, z: DOOR.z + 0.5 }, inventory };
  runtime.seedLand({ home: DOOR, farms });
  return runtime;
}

/** The bot stands at x, z (its feet, on the row of the soil). */
function near(runtime: FakeRuntime, x: number, z: number): void {
  runtime.snapshot = { ...runtime.snapshot, position: { x, y: 64, z } };
}

/** A planted field of `size` around `centre`: farmland under `crop`, water in the middle. */
function field(runtime: FakeRuntime, centre: Position, size: FarmSize, crop = "wheat"): void {
  const half = (size - 1) / 2;
  for (let dx = -half; dx <= half; dx += 1) for (let dz = -half; dz <= half; dz += 1) {
    const isMiddle = dx === 0 && dz === 0;
    runtime.world.set(`${centre.x + dx},${centre.y},${centre.z + dz}`, isMiddle ? "water" : "farmland");
    runtime.world.set(`${centre.x + dx},${centre.y + 1},${centre.z + dz}`, isMiddle ? "air" : crop);
  }
}

/** The ground of farm 1's 3x3 turned to stone: no soil any more. */
function deadGround(runtime: FakeRuntime): void {
  for (let dx = -1; dx <= 1; dx += 1) for (let dz = -1; dz <= 1; dz += 1) runtime.world.set(`${A.x + dx},63,${A.z + dz}`, "stone");
}

/** The signal is cut as the next call of `read` starts; its answer still comes. */
function cutOn(runtime: FakeRuntime, read: "protectedRegions" | "blockSources" | "blocksIn", controller: AbortController): void {
  const original = (runtime[read] as (...args: unknown[]) => Promise<unknown>).bind(runtime);
  Object.assign(runtime, {
    [read]: async (...args: unknown[]) => {
      controller.abort();
      return original(...args);
    },
  });
}

const note = (centre: Position, size = 3, extra: Partial<KnownFarm> = {}): KnownFarm =>
  ({ crop: "wheat_seeds", size, centre, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 }, ...extra });

const at = (centre: Position) => `${centre.x} ${centre.y} ${centre.z}`;
const detail = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);
const tends = (runtime: FakeRuntime) => calls(runtime, "tend_crops");

async function step(runtime: FakeRuntime, farms: KnownFarm[], place: Place = {}, signal = new AbortController().signal, extra: Partial<SkillContext> = {}) {
  const remembered: KnownFarm[] = [];
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal, self: "self", farms, rememberFarm: (farm) => remembered.push(farm), ...extra };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", ...place }, context);
  return { result, remembered };
}

test("a farm named by its plot's name (any case), a bare \"farm\" (the nearest) or a position in it is tended from within reach for its crop or its harvest; no plot is made", async () => {
  const rows: readonly (Place & { readonly farm?: Position })[] = [{ beside: "farm 1" }, { beside: " Farm 1 " }, { beside: "17 63 0" }, { beside: "17 0" }, { beside: "farm 1", crop: "wheat" }, { beside: "farm", farm: B }];
  for (const { farm = A, ...place } of rows) {
    const runtime = land([A, B]);
    field(runtime, farm, 3);
    near(runtime, farm.x - Math.sign(farm.x) * 4.5, 0.5);
    const { result } = await step(runtime, [note(farm)], place);
    assert.ok(detail(result).startsWith(`tended your wheat_seeds farm around ${at(farm)}`), `${JSON.stringify(place)}: ${detail(result)}`);
    assert.deepEqual(runtime.plotRequests, [], JSON.stringify(place));
  }
});

test("a position names a farm up to the edge of its plot, or of a plot-less farm's field, and not one block outside", async () => {
  const PLOTLESS = { x: -30, y: 63, z: 0 };
  const rows = [
    { plots: [A, B], farm: A, beside: "23 63 6", tended: true },
    { plots: [A, B], farm: A, beside: "24 63 0", tended: false },
    { plots: [], farm: PLOTLESS, beside: "-29 63 1", tended: true },
    { plots: [], farm: PLOTLESS, beside: "-28 63 0", tended: false },
  ];
  for (const row of rows) {
    const runtime = land(row.plots);
    field(runtime, row.farm, 3);
    near(runtime, row.farm.x - 4.5, 0.5);
    await step(runtime, [note(row.farm)], { beside: row.beside });
    assert.equal(tends(runtime).length > 0, row.tended, row.beside);
  }
});

test("a place or a crop that is no farm's takes the new-farm path: another crop, a side, home", async () => {
  const rows: readonly { readonly name: string; readonly place: Place; readonly made: string }[] = [
    { name: "another crop", place: { beside: "farm 1", crop: "carrot" }, made: "made a 3x3 carrot farm around " },
    { name: "a name with a side", place: { beside: "farm 1", side: "south" }, made: "made a 3x3 wheat_seeds farm around " },
    { name: "home", place: { beside: "home" }, made: "made a 3x3 wheat_seeds farm around " },
  ];
  for (const row of rows) {
    const runtime = land([A, B], [...CARRIED, { name: "carrot", count: 4 }]);
    field(runtime, A, 3);
    near(runtime, 12.5, 0.5);
    const { result } = await step(runtime, [note(A)], row.place);
    assert.equal(detail(result).slice(0, row.made.length), row.made, `${row.name}: ${detail(result)}`);
    assert.equal(runtime.plotRequests.length, 1, row.name);
  }
});

test("a position with a side names the farm it refuses to tend, and nothing is reserved", async () => {
  const runtime = land([A, B]);
  field(runtime, A, 3);
  near(runtime, 12.5, 0.5);
  const { result } = await step(runtime, [note(A)], { beside: "17 63 0", side: "west" });
  assert.deepEqual(result, {
    status: "failed",
    detail: `"17 63 0" is your wheat_seeds farm: farm with "beside":"17 63 0" and no "side" to tend it; a new farm takes a plot's name as "beside" (farm 1)`,
  });
  assert.deepEqual([runtime.submitted, runtime.plotRequests], [[], []]);
});

test("a walk to the named farm that fails says so and tends nothing", async () => {
  const runtime = land([A, B]);
  field(runtime, A, 3);
  near(runtime, -13, 0.5);
  runtime.failNext.navigate = { error: "[NO_PATH] no route", status: "failed" };
  const facts: string[] = [];
  const { result } = await step(runtime, [note(A)], { beside: "farm 1" }, undefined, { progress: (fact) => facts.push(fact) });
  assert.deepEqual(facts, ["walking to my wheat_seeds farm around 17 63 0"]);
  assert.deepEqual(result, { status: "failed", detail: "could not reach your wheat_seeds farm around 17 63 0: [NO_PATH] no route" });
  assert.deepEqual(tends(runtime), []);
});

test("a stop during any read of the named farm, or its cut walk, is a stop: nothing walks, tends or is remembered after it", async () => {
  type Cut = (runtime: FakeRuntime, controller: AbortController) => void;
  const planted = (runtime: FakeRuntime) => field(runtime, A, 3);
  const during = (read: "protectedRegions" | "blockSources" | "blocksIn"): Cut => (runtime, controller) => cutOn(runtime, read, controller);
  const rows: readonly { readonly name: string; readonly place: Place; readonly from?: number; readonly ground?: (runtime: FakeRuntime) => void; readonly cut: Cut; readonly sent?: readonly string[]; readonly unnoted?: boolean; readonly housed?: boolean }[] = [
    // No farmland there: were the stop not taken, the step would go on to the new-farm path.
    { name: "the field of a plot with no note", place: { beside: "17 63 0", side: "west" }, ground: () => undefined, cut: during("blocksIn"), unnoted: true },
    // The stop comes as the bot is read again, after the field showed no farmland: nothing is reserved.
    { name: "the read before a farm is made on an empty plot", place: { beside: "farm 1" }, ground: () => undefined, unnoted: true, housed: true, cut: (runtime, controller) => {
      const blocks = runtime.blocksIn.bind(runtime);
      const status = runtime.status.bind(runtime);
      let looked = false;
      runtime.blocksIn = async (min, max) => {
        looked = true;
        return blocks(min, max);
      };
      runtime.status = async () => {
        if (looked) controller.abort();
        return status();
      };
    } },
    // Out of reach: were the stop not taken, the refusal a bare step gets would answer.
    { name: "the checks of a take-up", place: { beside: "farm 1" }, from: -80, unnoted: true, housed: true, cut: (runtime, controller) => {
      const regions = runtime.protectedRegions.bind(runtime);
      let reads = 0;
      runtime.protectedRegions = async () => {
        if (++reads === 2) controller.abort();
        return regions();
      };
    } },
    // A name that is no farm's: were the stop not taken, the new-farm path would refuse at once.
    { name: "the land", place: { beside: "farm 9" }, cut: during("protectedRegions") },
    { name: "the crop", place: { beside: "farm 1", crop: "carrot" }, cut: during("blockSources") },
    { name: "the dead ground", place: { beside: "farm 1" }, ground: deadGround, cut: during("blocksIn") },
    { name: "the soil, before a position's tend advice", place: { beside: "17 63 0", side: "west" }, cut: during("blocksIn") },
    // The runtime cancels the walk the stop found.
    { name: "the walk", place: { beside: "farm 1" }, from: -13, cut: (runtime, controller) => void (runtime.failNext.navigate = { error: "cancelled by caller", status: "failed", effect: () => controller.abort() }), sent: ["navigate"] },
    // The stop comes as the bot is read again, where the walk ended.
    { name: "the read after the walk", place: { beside: "farm 1" }, from: -13, cut: (runtime, controller) => {
      const status = runtime.status.bind(runtime);
      runtime.status = async () => {
        if (runtime.submitted.length > 0) controller.abort();
        return status();
      };
    }, sent: ["navigate"] },
  ];
  for (const row of rows) {
    const runtime = land([A, B]);
    (row.ground ?? planted)(runtime);
    near(runtime, row.from ?? 12.5, 0.5);
    const controller = new AbortController();
    row.cut(runtime, controller);
    // No house of its own (unless the row needs the checks after it): the new-farm path would refuse at once, so only a stop answers "stopped".
    const { result, remembered } = await step(runtime, row.unnoted === true ? [] : [note(A)], row.place, controller.signal, row.housed === true ? {} : { ownHouses: () => [] });
    assert.deepEqual([result, runtime.submitted.map((call) => call.tool), remembered], [{ status: "stopped" }, row.sent ?? [], []], row.name);
  }
});

test("a named farm far off the bot's land is refused as the new-farm path refuses it, and nothing walks", async () => {
  const runtime = land([A, B]);
  field(runtime, A, 3);
  // Past HOME_LIGHT_RANGE (48) from the nearest plot's edge (B's, at x -23): out of reach.
  near(runtime, -80, 0.5);
  const { result } = await step(runtime, [note(A)], { beside: "farm 1" });
  assert.match(detail(result), /^your land is \d+ blocks away \(/u);
  assert.deepEqual([calls(runtime, "navigate"), tends(runtime)], [[], []]);
});

test("four farms kept in mind do not stop a farm named by its plot: it is tended", async () => {
  const runtime = land([A, B, C, D]);
  for (const centre of [A, B, C, D]) field(runtime, centre, 3);
  near(runtime, 12.5, 0.5);
  const { result } = await step(runtime, [note(A), note(B), note(C), note(D)], { beside: "farm 1" });
  assert.match(detail(result), TENDED_A);
});

test("a noted farm with no plot is named by a position in its field and tended", async () => {
  const E = { x: -30, y: 63, z: 0 };
  const runtime = land([]);
  field(runtime, E, 3);
  near(runtime, -22.5, 0.5);
  const { result } = await step(runtime, [note(E)], { beside: "-30 63 0" });
  assert.match(detail(result), /^tended your wheat_seeds farm around -30 63 0\b/u);
});

test("a noted farm with a plot of the bot's on another land is not walked to by its position", async () => {
  const far = { x: 500, y: 63, z: 0 };
  const runtime = land([A]);
  runtime.seedLand({ home: { x: 500, y: 64, z: -20 }, farms: [far] });
  near(runtime, 12.5, 0.5);
  const { result } = await step(runtime, [note(far)], { beside: "500 63 0" });
  assert.equal(result.status, "failed");
  assert.deepEqual([calls(runtime, "navigate"), tends(runtime)], [[], []]);
});

test("a position that is no farm's, with farms noted, says what a new farm's place takes and the farms of this dimension before the refusal, in reach or out", async () => {
  const rows = [
    { from: 12.5, told: /^a new farm takes a plot's name as "beside", not a position, and only goes beside your land; you have: wheat_seeds farm around 17 63 0; you have no "0 64 0" on this land/u },
    { from: -80, told: /^a new farm takes a plot's name as "beside", not a position, .*; your land is \d+ blocks away \(/u },
  ];
  for (const row of rows) {
    const runtime = land([A, B]);
    field(runtime, A, 3);
    near(runtime, row.from, 0.5);
    const { result } = await step(runtime, [note(A), note(C, 3, { dimension: "minecraft:the_nether" })], { beside: "0 64 0" });
    assert.equal(result.status, "failed");
    assert.match(detail(result), row.told);
  }
});

test("a new farm made short of seeds names its position in the detail; that position tends it from 40 blocks away, and no plot is made", async () => {
  const runtime = land([], CARRIED.map((item) => (item.name === "wheat_seeds" ? { name: "wheat_seeds", count: 4 } : item)));
  runtime.tendAfter = { crops: { "wheat age 0": 4 }, emptyFarmland: 4, dryFarmland: 0, water: 1 };
  const made = await step(runtime, [], { beside: "home", side: "west" });
  assert.match(detail(made.result), /^made a 3x3 wheat_seeds farm around /u);
  // The position is read from the detail's own text, not from the farm the step remembered.
  const position = /"beside":"(-?\d+ -?\d+ -?\d+)"/u.exec(detail(made.result))?.[1];
  const { centre } = made.remembered[0]!;
  assert.equal(position, at(centre), detail(made.result));
  const before = { plots: runtime.plotRequests.length, walks: calls(runtime, "navigate").length };
  runtime.snapshot = { ...runtime.snapshot, position: { x: centre.x + 40, y: 64, z: centre.z + 0.5 }, inventory: CARRIED };
  const named = await step(runtime, [...made.remembered], { beside: position! });
  assert.ok(detail(named.result).startsWith(`tended your wheat_seeds farm around ${position}`), detail(named.result));
  assert.deepEqual([runtime.plotRequests.length, calls(runtime, "navigate").length], [before.plots, before.walks + 1]);
});

test("at the largest size with its seeds, a farm named by its plot gives the bare farm's answer", async () => {
  const answers: { result: SkillResult; tools: string[] }[] = [];
  for (const place of [{}, { beside: "farm 1" }]) {
    const runtime = land([A, B], [...CARRIED.filter((item) => item.name !== "wheat_seeds"), { name: "wheat_seeds", count: 16 }]);
    // The full farm's scene runs with no seeds spent by a tend (farm-growth.md "Tests of the full farm").
    runtime.simulateInventory = false;
    field(runtime, A, 9);
    near(runtime, 12.5, 0.5);
    const { result } = await step(runtime, [note(A, 9)], place);
    answers.push({ result, tools: runtime.submitted.map((call) => call.tool) });
  }
  assert.match(detail(answers[1].result), /its largest, with 16 wheat_seeds left: /u);
  assert.deepEqual(answers[1], answers[0]);
});

/** A farm plot with no note (farm 1) among four noted farms, none within FARM_RANGE of where the bot stands. */
const E = { x: 0, y: 63, z: -17 };

test("a farm plot with no note, named by its plot or a position in it, answers as a bare farm step standing on it: taken up, or refused for a house, the farms kept or the crop", async () => {
  const kept = [note(B), note(C), note(D), note(E)];
  const rows: readonly { readonly name: string; readonly farms: KnownFarm[]; readonly crop?: undefined; readonly extra?: Partial<SkillContext>; readonly told: RegExp }[] = [
    { name: "allowed", farms: [], told: /^found your wheat_seeds farm again around 17 63 0\b/u },
    { name: "no house", farms: [], extra: { ownHouses: () => [] }, told: /^a new farm needs a house of your own first/u },
    { name: "four farms kept", farms: kept, told: /^you keep 4 farms in mind: /u },
    { name: "no crop", farms: [note(B)], crop: undefined, told: /^a new farm needs a crop to plant/u },
  ];
  for (const row of rows) {
    const answers: { result: SkillResult; tools: string[] }[] = [];
    for (const place of [{}, { beside: "farm 1" }, { beside: "17 63 0" }]) {
      const runtime = land([A, B, C, D, E]);
      for (const centre of [A, B, C, D, E]) field(runtime, centre, 3);
      near(runtime, 12.5, 0.5);
      const { result } = await step(runtime, row.farms, { ...("crop" in row && { crop: row.crop }), ...place }, undefined, row.extra);
      answers.push({ result, tools: runtime.submitted.map((call) => call.tool) });
    }
    assert.match(detail(answers[0]!.result), row.told, row.name);
    assert.deepEqual(answers.slice(1), [answers[0], answers[0]], row.name);
  }
});

test("a plot with no note and no farmland, named by its plot or a position in it, is farmed where a bare step farms it, after one walk", async () => {
  const made: unknown[] = [];
  for (const place of [{}, { beside: "farm 1" }, { beside: "17 63 0" }]) {
    const runtime = land([A, B]);
    near(runtime, 17, -10);
    const { result, remembered } = await step(runtime, [], place);
    made.push([detail(result), remembered.at(-1)?.centre, runtime.plotRequests.length, calls(runtime, "navigate").length]);
  }
  const [bare] = made as [[string, Position, number, number]];
  assert.ok(bare[0].startsWith("made a 3x3 wheat_seeds farm around 17 63 0,"), bare[0]);
  assert.deepEqual(bare.slice(1), [A, 1, 1]);
  assert.deepEqual(made.slice(1), [bare, bare]);
});

test("a position with a side on a plot with no note whose field can be tended names the step that tends it, which then does", async () => {
  const runtime = land([A, B]);
  field(runtime, A, 3);
  near(runtime, 12.5, 0.5);
  const refused = await step(runtime, [], { beside: "17 63 0", side: "west" });
  // Taking the plot up needs a crop to plant, as a bare step does: the advice asks for it.
  assert.deepEqual(refused.result, {
    status: "failed",
    detail: `"17 63 0" is your farm: farm with "beside":"17 63 0" and no "side", with a "crop", to tend it; a new farm takes a plot's name as "beside" (farm 1)`,
  });
  assert.deepEqual([runtime.submitted, runtime.plotRequests], [[], []]);
  const beside = /farm with "beside":"([^"]+)" and no "side"/u.exec(detail(refused.result))![1]!;
  assert.match(detail((await step(runtime, [], { beside })).result), /^found your wheat_seeds farm again around 17 63 0\b/u);
});

test("a position with a side gives no tend advice with nothing to tend, or where the tend step would be refused", async () => {
  const rows: readonly { readonly name: string; readonly farms: KnownFarm[]; readonly ground: (runtime: FakeRuntime) => void; readonly extra?: Partial<SkillContext> }[] = [
    { name: "a noted farm on dead ground", farms: [note(A)], ground: deadGround },
    { name: "a plot with no note and no farmland", farms: [], ground: () => undefined },
    { name: "a plot with no note and no house", farms: [], ground: (runtime) => field(runtime, A, 3), extra: { ownHouses: () => [] } },
  ];
  for (const row of rows) {
    const runtime = land([A, B]);
    row.ground(runtime);
    near(runtime, 12.5, 0.5);
    const { result } = await step(runtime, row.farms, { beside: "17 63 0", side: "west" }, undefined, row.extra);
    assert.doesNotMatch(detail(result), /to tend it/u, row.name);
  }
});

test("a land's only plot of a kind is also its number 1; with several, each number names its own plot", () => {
  const namedBy = (farms: readonly Position[], name: string, pens: readonly Position[] = []) => {
    const runtime = new FakeRuntime();
    runtime.seedLand({ home: DOOR, farms, pens });
    const plots = ownPlots(runtime.areas, "self", runtime.snapshot.dimension);
    return plots.filter((plot) => namesPlot(plot, plots, name)).map((plot) => `${plot.kind} ${plot.centre.x}`);
  };
  for (const name of ["farm", "farm 1", " Farm 1 "]) assert.deepEqual(namedBy([A], name), ["farm 17"], name);
  assert.deepEqual(namedBy([A], "farm 2"), []);
  assert.deepEqual(namedBy([A, B], "farm 1"), ["farm 17"]);
  assert.deepEqual(namedBy([A, B], "farm 2"), ["farm -17"]);
  assert.deepEqual(namedBy([], "pen 1", [C]), ["pen 0"]);
  assert.deepEqual(namedBy([], "pen 2", [C]), []);
});

test("a farm made or a plot taken up says it took ground; a tend, a refusal and a farm left partly planted do not (plan 2026-12-22-one-farm-per-order a2 Task a2-4)", async () => {
  const rows: readonly { readonly name: string; readonly farms: KnownFarm[]; readonly place: Place; readonly partly?: true; readonly took: true | undefined }[] = [
    { name: "a new farm", farms: [note(A)], place: { side: "west" }, took: true },
    { name: "a plot taken up", farms: [], place: { beside: "farm 1" }, took: true },
    { name: "a tend", farms: [note(A)], place: { beside: "farm 1" }, took: undefined },
    { name: "a refusal", farms: [note(A)], place: { beside: "17 63 0", side: "west" }, took: undefined },
    { name: "a farm partly planted", farms: [note(A)], place: { side: "west" }, partly: true, took: undefined },
  ];
  for (const row of rows) {
    const runtime = land([A]);
    if (row.partly === true) runtime.tendSkipped = { "no wheat_seeds left": [{ x: -17, z: 1 }] };
    field(runtime, A, 3);
    near(runtime, 12.5, 0.5);
    const { result } = await step(runtime, row.farms, row.place);
    assert.equal(result.status === "done" ? result.built : undefined, row.took, `${row.name}: ${detail(result)}`);
    if (row.partly === true) assert.equal(result.status === "done" && result.partly, true, detail(result));
  }
});

test("a tend that made no new farm says so, and how a new one is asked while fewer than four are kept; a new farm and a part-done tend do not (plan a2 Task a2-6)", async () => {
  const HOW = 'no new farm was made (a new one takes "beside" and "side" of a place of the room line)';
  const rows: readonly { readonly name: string; readonly farms: readonly Position[]; readonly place: Place; readonly partly?: true; readonly end: string | null }[] = [
    { name: "a tend", farms: [A], place: { beside: "farm 1" }, end: `; ${HOW}` },
    { name: "a bare tend", farms: [A], place: {}, end: `; ${HOW}` },
    { name: "a tend with four farms kept", farms: [A, B, C, E], place: { beside: "farm 1" }, end: "; no new farm was made" },
    { name: "a new farm", farms: [A], place: { side: "west" }, end: null },
    { name: "a part-done tend", farms: [A], place: { beside: "farm 1" }, partly: true, end: null },
  ];
  for (const row of rows) {
    const runtime = land(row.farms);
    if (row.partly === true) runtime.tendSkipped = { "unreachable: no path": [{ x: A.x, z: A.z + 1 }] };
    for (const centre of row.farms) field(runtime, centre, 3);
    near(runtime, 12.5, 0.5);
    const { result } = await step(runtime, row.farms.map((centre) => note(centre)), row.place);
    assert.equal(result.status, "done", `${row.name}: ${detail(result)}`);
    if (row.end === null) assert.doesNotMatch(detail(result), /no new farm/u, row.name);
    else assert.ok(detail(result).endsWith(row.end), `${row.name}: ${detail(result)}`);
  }
});

test("g21d a tend with four farms kept whose soil read fails after the tend is done with its own answer: the note is only extra, so the failure does not end the tend", async () => {
  const runtime = land([A, B, C, E]);
  for (const centre of [A, B, C, E]) field(runtime, centre, 3);
  near(runtime, 12.5, 0.5);
  const blocks = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = (min, max) => {
    if (tends(runtime).length >= 1) throw new Error("runtime connection lost");
    return blocks(min, max);
  };
  const { result } = await step(runtime, [A, B, C, E].map((centre) => note(centre)), { beside: "farm 1" });
  assert.equal(result.status, "done", detail(result));
  assert.equal(tends(runtime).length, 1, detail(result));
  assert.doesNotMatch(detail(result), /no new farm was made/u);
});

test("the only farm named \"farm 1\" is tended, and no plot is made", async () => {
  const runtime = land([A]);
  field(runtime, A, 3);
  near(runtime, 12.5, 0.5);
  const { result } = await step(runtime, [note(A)], { beside: "farm 1" });
  assert.match(detail(result), TENDED_A);
  assert.equal(runtime.plotRequests.length, 0);
});

test("a new farm's text names it by its plot, and that name then tends it; a plot with no note farmed adds no number", async () => {
  const runtime = land([A]);
  field(runtime, A, 3);
  near(runtime, 17.5, 0.5);
  const second = await step(runtime, [note(A)], { side: "west" });
  const centre = second.remembered[0]!.centre;
  assert.ok(detail(second.result).startsWith(`made a 3x3 wheat_seeds farm around ${at(centre)}, your farm 2, on your own land, the only ground a farm goes on: `), detail(second.result));
  near(runtime, centre.x + 0.5, centre.z + 0.5);
  const tended = await step(runtime, [note(A), second.remembered[0]!], { beside: "farm 2" });
  assert.ok(detail(tended.result).startsWith(`tended your wheat_seeds farm around ${at(centre)}`), detail(tended.result));

  const bare = land([A]);
  near(bare, 17, -10);
  assert.match(detail((await step(bare, [])).result), /^made a 3x3 wheat_seeds farm around 17 63 0, your farm, on your own land/u);
});

test("a farm noted in another dimension at the same place does not name the plot's farm here", async () => {
  const runtime = land([A, B]);
  field(runtime, A, 3);
  near(runtime, 12.5, 0.5);
  const { result } = await step(runtime, [note(A, 3, { crop: "carrot", dimension: "minecraft:the_nether" })], { beside: "farm 1" });
  assert.match(detail(result), /^found your wheat_seeds farm again around 17 63 0\b/u);
});
