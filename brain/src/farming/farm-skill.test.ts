import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { contextFor as skillContext } from "../skills/skill-fixtures.test.ts";
import { memoryNote, recall, type KnownFarm } from "../memory.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { SignClaimFact } from "../runtime-client.ts";
import { runStep, type SkillContext } from "../skills.ts";
import type { AreaOutcome, AreaRequest, PlotRequest, Position } from "../runtime-client.ts";
import { overlapsOf } from "../skills/protected-areas.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import { TillFacts } from "./site.ts";
import { FakeRuntime } from "../testing.ts";
import { firstRipeIn } from "./growth-rule.ts";

function contextFor(runtime: FakeRuntime, extra: Partial<SkillContext> = {}): SkillContext {
  return skillContext(runtime, { self: "self", ...extra });
}

// What view_block_drops answers for the crops used here: the planted block and the item it is planted from.
const FARM_DROP_SOURCES = {
  wheat_seeds: [{ block: "short_grass", chance: 0.125, planted: false }, { block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }],
  wheat: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }],
  carrot: [{ block: "carrots", chance: 1, planted: true, seed: "carrot" }],
};

/**
 * A runtime standing on flat ground (dirt up to y 63, feet at 64) carrying what a farm needs; `position` and `runtime` (a
 * subclass of a test) may be given. With `land`, the bot keeps a home plot 13 blocks north of it, so the nearest place
 * beside its land for a farm has its middle 4 blocks south of it (0 63 4 for the default position).
 */
function farmRuntime(inventory: { name: string; count: number }[], position: Position = { x: 0.5, y: 64, z: 0.5 }, runtime = new FakeRuntime(), land = true): FakeRuntime {
  runtime.simulateInventory = true;
  runtime.dropSources = FARM_DROP_SOURCES;
  runtime.snapshot = { ...runtime.snapshot, position, inventory };
  if (land) runtime.seedLand({ home: { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) - 13 } });
  return runtime;
}

/** The stored rows of the bot's farms: the farm plot and the box in it. */
const farmRows = (runtime: FakeRuntime) => runtime.areas.filter((area) => area.label.startsWith("farm "));
/** The box a farm protects (not its plot). */
const farmArea = (runtime: FakeRuntime) => runtime.areas.find((area) => area.label === "farm wheat_seeds" && area.plot === undefined)!;
/** The farm plots asked for, refused or not. */
const farmRequests = (runtime: FakeRuntime): PlotRequest[] => runtime.plotRequests.filter((request) => request.kind === "farm");

/** Foreground actions only (protecting an area is not one). */
const calls = (runtime: FakeRuntime) => runtime.submitted.filter((call) => !["send_message", "protect_region", "unprotect_region"].includes(call.tool)).map((call) => call.tool === "use_bucket" ? `use_bucket ${String(call.input.action)}` : call.tool);

test("a new farm needs a hoe, the crop and a bucket: what is missing is named as the get_items step to take", async () => {
  const runtime = farmRuntime([{ name: "wheat_seeds", count: 5 }]);
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 9 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /needs 1 wooden_hoe, 1 bucket .*get_items/u);
  assert.deepEqual(calls(runtime), []);
});

test("a new farm is refused without an own house, then made after one is known", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 24 }, { name: "water_bucket", count: 1 }]);
  const house: KnownPlace = { name: "hut", detail: "a temporary house", own: true, house: { size: "small", style: "medieval", door: { x: 20, y: 64, z: 2 }, facing: "north", materials: { wall: "dirt", roof: "dirt" } } };
  let places: KnownPlace[] = [];
  const context = contextFor(runtime, { ownHouses: () => ownHousesOf(places, null) });
  const step = { skill: "farm", crop: "wheat_seeds", size: 5 } as const;
  const refusal = {
    status: "failed",
    detail: "a new farm needs a house of your own first: build one (a temporary one counts), then farm again",
  };
  assert.deepEqual(await runStep(step, context), refusal);
  assert.deepEqual(await runStep({ skill: "farm", size: 5 }, context), refusal);
  const distantFarm: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: 30, y: 63, z: 30 }, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } };
  assert.deepEqual(await runStep(step, { ...context, farms: [distantFarm] }), refusal);
  assert.equal(runtime.submitted.some((call) => call.tool === "protect_region" || call.tool === "tend_crops"), false);
  places = [house];
  assert.equal((await runStep(step, context)).status, "done");
  assert.ok(runtime.submitted.some((call) => call.tool === "tend_crops"));
});

test("only an own house or home record permits a new farm", async () => {
  const house: NonNullable<KnownPlace["house"]> = { size: "small", style: "medieval", door: { x: 20, y: 64, z: 2 }, facing: "north", materials: { wall: "dirt" } };
  const home: HomeRecord = { name: "home", door: house.door, facing: house.facing, dimension: "overworld", min: { x: 16, y: 62, z: 0 }, max: { x: 24, y: 69, z: 8 }, house };
  const cases: { places: KnownPlace[]; home: HomeRecord | null; expected: "done" | "failed" }[] = [
    { places: [], home, expected: "done" },
    { places: [{ name: "other", detail: "someone else's", own: false, house }], home: null, expected: "failed" },
    { places: [{ name: "shelter", detail: "dug shelter" }], home: null, expected: "failed" },
    { places: [{ name: "unfinished", detail: "construction", own: true }], home: null, expected: "failed" },
  ];
  for (const row of cases) {
    const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 24 }, { name: "water_bucket", count: 1 }]);
    const context = contextFor(runtime, { ownHouses: () => ownHousesOf(row.places, row.home) });
    const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, context);
    assert.equal(result.status, row.expected, JSON.stringify(row));
    if (row.expected === "failed") assert.deepEqual(result, { status: "failed", detail: "a new farm needs a house of your own first: build one (a temporary one counts), then farm again" });
  }
});

test("a new farm is protected, leveled, watered from a filled bucket, tilled and planted, then remembered", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }]);
  const remembered: KnownFarm[] = [];
  const facts: string[] = [];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, {
    rememberFarm: (farm) => remembered.push(farm),
    progress: (fact) => facts.push(fact),
  }));
  assert.equal(result.status, "done", JSON.stringify(result));
  // At the nearest place beside the land, soil at y 63, the middle cell at 0 63 4; the plot and the box in it.
  assert.deepEqual([farmArea(runtime).min, farmArea(runtime).max], [{ x: -3, y: 62, z: 1 }, { x: 3, y: 65, z: 7 }]);
  assert.deepEqual(farmRequests(runtime).map((request) => request.centre), [{ x: 0, y: 63, z: 4 }]);
  assert.deepEqual([farmArea(runtime).landId, runtime.areas.find((area) => area.plot?.kind === "farm")!.landId], [1, 1]);
  // The ground is already flat (leveling sets its zone aside and finds nothing to do), then the water hole.
  assert.ok(runtime.submitted.some((call) => call.tool === "protect_region" && String(call.input.label).startsWith("leveling ")));
  assert.deepEqual(calls(runtime), ["build_structure", "use_bucket fill", "use_bucket pour", "tend_crops"]);
  // The hole is dug as an air cell of build_structure, which works inside her own farm region (live 2026-10-03:
  // collect_block refused it there).
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "build_structure")!.input.blocks, [{ x: 0, y: 63, z: 4, block_name: "air" }]);
  const tend = runtime.submitted.find((call) => call.tool === "tend_crops")!.input;
  assert.deepEqual(tend, { x1: -2, z1: 2, x2: 2, z2: 6, y: 63, water: { x: 0, z: 4 }, plant: "wheat_seeds" });
  const pour = runtime.submitted.find((call) => call.tool === "use_bucket" && call.input.action === "pour")!.input;
  assert.deepEqual([pour.x, pour.y, pour.z], [0, 63, 4]);
  assert.equal(remembered.length, 1);
  assert.deepEqual([remembered[0]!.crop, remembered[0]!.size, remembered[0]!.centre], ["wheat_seeds", 5, { x: 0, y: 63, z: 4 }]);
  // The plot's centre is the note's centre: the water cell.
  assert.deepEqual(farmRequests(runtime)[0]!.centre, remembered[0]!.centre);
  assert.match(result.status === "done" ? result.detail : "", /made a 5x5 wheat_seeds farm around 0 63 4/u);
  assert.ok(facts.some((fact) => /fetching water/u.test(fact)), facts.join(" | "));
});

test("of two known farms in reach, the nearest is tended, not the first remembered (plan 2026-12-21-farm-grows n1)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }], { x: 7.5, y: 64, z: 0.5 }, new FakeRuntime(), false);
  const farmAt = (x: number): KnownFarm => ({ crop: "wheat_seeds", size: 3, centre: { x, y: 63, z: 0 }, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } });
  const result = await runStep({ skill: "farm" }, contextFor(runtime, { farms: [farmAt(0), farmAt(8)] }));
  assert.equal(result.status, "done", JSON.stringify(result));
  const tend = runtime.submitted.find((call) => call.tool === "tend_crops")!.input;
  assert.deepEqual([tend.x1, tend.x2], [7, 9]);
});

test("a new farm with no size is 3x3: one tend over its 3 cells, 8 planted (spec D2)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 30 }, { name: "water_bucket", count: 1 }]);
  const remembered: KnownFarm[] = [];
  const result = await runStep(stepSchema.parse({ skill: "farm", crop: "wheat_seeds" }), contextFor(runtime, { rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "tend_crops")!.input, { x1: -1, z1: 3, x2: 1, z2: 5, y: 63, water: { x: 0, z: 4 }, plant: "wheat_seeds" });
  assert.deepEqual([remembered[0]!.size, remembered[0]!.centre], [3, { x: 0, y: 63, z: 4 }]);
  assert.match(result.status === "done" ? result.detail : "", /made a 3x3 wheat_seeds farm around 0 63 4, your farm, on your own land, the only ground a farm goes on: 8 planted/u);
});

test("a new farm the step sizes at 9 is 9x9 with the seeds it carries: a size given is kept (spec D6)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 16 }, { name: "water_bucket", count: 1 }]);
  const result = await runStep(stepSchema.parse({ skill: "farm", crop: "wheat_seeds", size: 9 }), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "tend_crops")!.input, { x1: -4, z1: 0, x2: 4, z2: 8, y: 63, water: { x: 0, z: 4 }, plant: "wheat_seeds" });
  assert.match(result.status === "done" ? result.detail : "", /made a 9x9 wheat_seeds farm around 0 63 4/u);
});

test("grow false does not stop a new farm far from the farms it knows: it only stops a growth (spec D6)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 30 }, { name: "water_bucket", count: 1 }]);
  const distantFarm: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: 30, y: 63, z: 30 }, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } };
  const result = await runStep(stepSchema.parse({ skill: "farm", crop: "wheat_seeds", grow: false }), contextFor(runtime, { farms: [distantFarm] }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /made a 3x3 wheat_seeds farm/u);
});

test("with a water bucket already carried, or water already in the middle, there is no trip to fill a bucket", async () => {
  const carrying = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  assert.equal((await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(carrying))).status, "done");
  assert.deepEqual(calls(carrying), ["build_structure", "use_bucket pour", "tend_crops"]);

  const watered = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }]);
  watered.world.set("0,63,4", "water");
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(watered));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(watered), ["tend_crops"]);
});

test("a farm's ground is filled with dirt, never cobblestone: soil must be tillable", async () => {
  // Live 2026-10-03: carrying more cobblestone than dirt, the leveling filled 10 hollows of the plot with it and
  // tend_crops skipped them "not tillable (cobblestone)".
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }, { name: "cobblestone", count: 64 }, { name: "dirt", count: 30 }]);
  runtime.groundTop = 62;
  runtime.world.set("0,63,4", "dirt");
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  const fills = runtime.submitted
    .filter((call) => call.tool === "build_structure")
    .flatMap((call) => (call.input.blocks as { block_name: string }[]).map((cell) => cell.block_name))
    .filter((block) => block !== "air");
  assert.ok(fills.length > 0, "the hollow plot was filled");
  assert.deepEqual([...new Set(fills)], ["dirt"]);
});

test("a new farm that cannot be finished releases its protection, so trying again elsewhere is not refused", async () => {
  // Live 2026-10-03: a worn-out shovel stopped the leveling; the plot stayed protected, and every new try from a
  // step aside overlapped it ("overlaps protected area #20 'farm wheat_seeds'").
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  runtime.failures.use_bucket = "[BUCKET_FAILED] The water did not land.";
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.equal(farmRequests(runtime).length, 1, "the plot was reserved before the failure");
  assert.deepEqual(runtime.areas.map((area) => area.label), ["home"], "the farm's plot and box are given back, the home's stays");
});

test("farming near a known farm without a house dispatches a tend, not a new plot", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }]);
  runtime.tendAfter = { crops: {}, emptyFarmland: 81, dryFarmland: 81, water: 0 };
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 9, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 80, ripe: 0, empty: 0 } }];
  const remembered: KnownFarm[] = [];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 9 }, contextFor(runtime, { farms, ownHouses: () => [], rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime), ["tend_crops"]);
  assert.deepEqual(runtime.submitted[0]!.input, { x1: 0, z1: 2, x2: 8, z2: 10, y: 63, water: { x: 4, z: 6 } });
  assert.deepEqual([remembered[0]!.centre, remembered[0]!.madeAt], [{ x: 4, y: 63, z: 6 }, "t0"]);
  assert.match(result.status === "done" ? result.detail : "", /tended your wheat_seeds farm around 4 63 6/u);
});

test("a leveling that fails for no area is not read as a refusal of the ground by a nether area over the farm's columns (plan 2026-12-23-collab-s3-warehouse Task 6b)", async () => {
  // The ground is one dirt block low, so the leveling fills it, and the fill is refused. Only then does the farm read
  // the ground again: a stored nether area over its columns must not hold the place out or tell the farm to take no height.
  const runtime = farmRuntime(haveForFarm);
  runtime.groundTop = 62;
  runtime.failures.build_structure = "[BUILD_FAILED] the fill was refused";
  runtime.areas.push({ regionId: 9, owner: "Steve", label: "steve's nether field", dimension: "minecraft:the_nether", min: { x: -3, y: 60, z: 1 }, max: { x: 3, y: 75, z: 7 } });
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "could not level the site of a 5x5 wheat_seeds farm: leveling stopped at 1/1: [BUILD_FAILED] the fill was refused" });
  assert.deepEqual(calls(runtime), ["collect_block", "build_structure"]);
});

test("a farm in another dimension does not permit a new farm without a house", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }]);
  runtime.snapshot = { ...runtime.snapshot, dimension: "minecraft:overworld" };
  runtime.tendAfter = { crops: {}, emptyFarmland: 9, water: 0 };
  const known: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: 0, y: 63, z: 0 }, dimension: "the_nether", madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } };
  const context = contextFor(runtime, { farms: [known], ownHouses: () => [] });
  const step = { skill: "farm", size: 3 } as const;
  assert.deepEqual(await runStep(step, context), { status: "failed", detail: "a new farm needs a house of your own first: build one (a temporary one counts), then farm again" });
  assert.deepEqual(runtime.submitted, []);
  const sameDimension = { ...known, dimension: "overworld" };
  assert.equal((await runStep(step, { ...context, farms: [sameDimension] })).status, "done");
  assert.deepEqual(calls(runtime), ["tend_crops"]);
});

/** A known 3x3 wheat farm and the runtime's answer to its tend, for the growth tests. */
function grownFarm(after: Record<string, unknown> | null): { runtime: FakeRuntime; farms: KnownFarm[]; remembered: KnownFarm[] } {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }]);
  runtime.tendAfter = after;
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 3, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 9, ripe: 0, empty: 0 } }];
  return { runtime, farms, remembered: [] };
}

test("the first tend of a new farm stores the watered estimate", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 16 }, { name: "water_bucket", count: 1 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 8, ripeAge: { wheat: 7 }, water: 1 };
  const remembered: KnownFarm[] = [];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(remembered[0]?.firstRipeIn, firstRipeIn(3, true, 0, 7));
});

test("a farm whose water is gone reads part done, naming its middle, and stores the dry estimate", async () => {
  const { runtime, farms, remembered } = grownFarm({ crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 8, ripeAge: { wheat: 7 }, water: 0 });
  runtime.tendSkipped = { "not tillable (air)": [{ x: 4, z: 6 }] };
  runtime.tendSkippedStatus = "failed";
  // The middle-left answer is a part-done one: a tend that harvested nothing says so, never "nothing was ripe" (Task 19).
  runtime.tendHarvest = { harvested: 0, gained: {}, dropsLeft: [] };
  const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(result.status === "done" ? result.partly : undefined, true);
  assert.match(result.status === "done" ? result.detail : "", /, partly: nothing harvested; now 8 planted/u);
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /nothing was ripe/u);
  assert.match(result.status === "done" ? result.detail : "", /; its middle at 4 63 6 has no water \(it is gone\): farm with "beside":"4 63 6" and no "side" carrying a water_bucket to pour it back$/u);
  assert.equal(remembered[0]?.firstRipeIn, firstRipeIn(3, false, 0, 7));
});

/** A known 3x3 wheat farm whose middle is air (its water gone) and whose tend answers as a complete one. */
function dryMiddleFarm(inventory: { name: string; count: number }[]): { runtime: FakeRuntime; farms: KnownFarm[]; remembered: KnownFarm[] } {
  const farm = grownFarm({ crops: { "wheat age 2": 8 }, emptyFarmland: 0, ripeAge: { wheat: 7 }, water: 1 });
  farm.runtime.snapshot = { ...farm.runtime.snapshot, inventory };
  farm.runtime.world.set("4,63,6", "air");
  return farm;
}

test("a known farm whose middle is air pours water back from a carried water bucket before its tend, and no fill", async () => {
  const { runtime, farms, remembered } = dryMiddleFarm([{ name: "wooden_hoe", count: 1 }, { name: "water_bucket", count: 1 }]);
  const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime), ["use_bucket pour", "tend_crops"]);
  assert.deepEqual(runtime.submitted[0]!.input, { action: "pour", liquid: "water", x: 4, y: 63, z: 6 });
  assert.equal(runtime.world.get("4,63,6"), "water");
});

test("a known farm whose middle is air, with only an empty bucket carried, is tended without a fill", async () => {
  const { runtime, farms, remembered } = dryMiddleFarm([{ name: "wooden_hoe", count: 1 }, { name: "bucket", count: 1 }]);
  const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime), ["tend_crops"]);
});

test("a failed pour back does not end the tend: the tend goes on and its result says the water was not poured back", async () => {
  const { runtime, farms, remembered } = dryMiddleFarm([{ name: "wooden_hoe", count: 1 }, { name: "water_bucket", count: 1 }]);
  runtime.failNext.use_bucket = { error: "no water in reach", status: "failed" };
  const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.deepEqual(calls(runtime), ["use_bucket pour", "tend_crops"]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /; could not pour the water back: no water in reach; no new farm was made[^;]*$/u);
});

test("an abort during the pour back stops the farm before its tend", async () => {
  const { runtime, farms, remembered } = dryMiddleFarm([{ name: "wooden_hoe", count: 1 }, { name: "water_bucket", count: 1 }]);
  const controller = new AbortController();
  runtime.failNext.use_bucket = { error: "cancelled by caller", status: "failed", effect: () => controller.abort() };
  const context = contextFor(runtime, { farms, signal: controller.signal, rememberFarm: (farm) => remembered.push(farm) });
  assert.deepEqual(await runStep({ skill: "farm", size: 3 }, context), { status: "stopped" });
  assert.deepEqual(calls(runtime), ["use_bucket pour"]);
});

// Spec 2026-12-26-l7-goal-end D1: an own goal's end check is asked on `whole`, so it is said only of a farm read planted.
test("a tend is whole only when the farm read after it has no empty cell, every cell was tended and no water is left unpoured", async () => {
  const planted = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  const empty = { ...planted, emptyFarmland: 4 };
  const rows: { name: string; after: Record<string, unknown>; seeds?: number; arrange?: (runtime: FakeRuntime) => void; whole?: true }[] = [
    { name: "planted whole", after: planted, whole: true },
    { name: "empty left, no seeds", after: empty },
    { name: "empty left, seeds carried", after: empty, seeds: 30 },
    // Not a game answer (the runtime's contract requires `after`): the brain's branch for an answer it could not read.
    { name: "the farm not read", after: planted, arrange: (runtime) => { runtime.succeedNext.tend_crops = { result: { tended: { skipped: {} } } }; } },
    { name: "a cell left untended", after: planted, arrange: (runtime) => { runtime.tendSkipped = { "unreachable: no path": [{ x: 3, z: 5 }] }; } },
    { name: "the water not poured back", after: planted, arrange: (runtime) => { runtime.world.set("4,63,6", "air"); runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_hoe", count: 1 }, { name: "water_bucket", count: 1 }] }; runtime.failNext.use_bucket = { error: "no water in reach", status: "failed" }; } },
  ];
  for (const { name, after, seeds, arrange, whole } of rows) {
    const { runtime, farms } = grownFarm(after);
    if (seeds !== undefined) runtime.addItem("wheat_seeds", seeds);
    arrange?.(runtime);
    const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms }));
    assert.equal(result.status, "done", `${name}: ${JSON.stringify(result)}`);
    assert.equal(result.status === "done" ? result.whole : "not done", whole, `${name}: ${JSON.stringify(result)}`);
  }
});

test("a tend left with a cell that is not the middle stays failed, though the middle is dry", async () => {
  const { runtime, farms, remembered } = grownFarm({ crops: { "wheat age 2": 8 }, emptyFarmland: 0, ripeAge: { wheat: 7 }, water: 0 });
  runtime.tendSkipped = { "not tillable (cobblestone)": [{ x: 3, z: 6 }], "not tillable (air)": [{ x: 4, z: 6 }] };
  runtime.tendSkippedStatus = "failed";
  const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "failed", JSON.stringify(result));
});

test("a tend that stalls with only its dry middle left stays failed: the part-done reading needs the tend's own incomplete answer", async () => {
  const { runtime, farms, remembered } = grownFarm({ crops: { "wheat age 2": 8 }, emptyFarmland: 0, ripeAge: { wheat: 7 }, water: 0 });
  runtime.failNext.tend_crops = { error: "stalled: no progress for 60 s", status: "failed", result: { tended: { after: { crops: { "wheat age 2": 8 }, emptyFarmland: 0, ripeAge: { wheat: 7 } }, skipped: { "not tillable (air)": [{ x: 4, z: 6 }] } } } };
  const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "failed", JSON.stringify(result));
});

test("a tend with no stage clears the estimate", async () => {
  const { runtime, farms, remembered } = grownFarm({ crops: {}, emptyFarmland: 8, dryFarmland: 8, ripeAge: {}, water: 0 });
  farms[0] = { ...farms[0]!, firstRipeIn: 30 };
  const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(remembered[0], "the completed tend remembers the replacement farm");
  assert.equal(Object.hasOwn(remembered[0]!, "firstRipeIn"), true, "the replacement explicitly clears the estimate");
  assert.equal(remembered[0]?.firstRipeIn, undefined);
  const newer = memoryNote({ kind: "farm", farm: remembered[0]! }).context;
  const older = memoryNote({ kind: "farm", farm: farms[0]! }).context;
  const recalled = recall([newer, older], { places: 0, lately: 0, farms: 4, times: 0 }).farms[0]!;
  assert.equal(Object.hasOwn(recalled, "firstRipeIn"), false, "the newest note does not resurrect the older estimate");
});

test("a harvest tend stores the estimate from the stage after the replant", async () => {
  const { runtime, farms, remembered } = grownFarm({ crops: { "wheat age 4": 4, "wheat age 0": 2 }, emptyFarmland: 0, ripeAge: { wheat: 7 } });
  runtime.tendBefore = { "wheat age 4": 4, "wheat age 7 ripe": 2 };
  farms[0] = { ...farms[0]!, state: { planted: 6, ripe: 0, empty: 2, stage: 1, ripeAge: 7 } };
  const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done");
  assert.equal(remembered[0]?.firstRipeIn, firstRipeIn(3, true, 8 / 3, 7));
  assert.equal(remembered[0]?.state.stage, 8 / 3);
});

test("a tend answered before an abort reads done; one aborted before its answer makes the estimate stale", async () => {
  const answered = grownFarm({ crops: { "wheat age 2": 8 }, emptyFarmland: 0, ripeAge: { wheat: 7 } });
  const answeredController = new AbortController();
  answered.runtime.succeedEffects.tend_crops = () => answeredController.abort();
  const done = await runStep({ skill: "farm", size: 3 }, contextFor(answered.runtime, { farms: answered.farms, signal: answeredController.signal, rememberFarm: (farm) => answered.remembered.push(farm) }));
  assert.equal(done.status, "done");
  assert.equal(done.status === "done" ? done.partly : undefined, undefined);
  assert.equal(answered.remembered[0]?.paceFresh, true, "the answered tend is remembered as fresh");

  const part = grownFarm({ crops: { "wheat age 2": 8 }, emptyFarmland: 0, ripeAge: { wheat: 7 } });
  part.runtime.tendSkipped = { "unreachable: no path": [{ x: 3, z: 3 }] };
  part.runtime.tendSkippedStatus = "partial";
  const partController = new AbortController();
  part.runtime.succeedEffects.tend_crops = () => partController.abort();
  const partly = await runStep({ skill: "farm", size: 3 }, contextFor(part.runtime, { farms: part.farms, signal: partController.signal, rememberFarm: (farm) => part.remembered.push(farm) }));
  assert.equal(partly.status, "done");
  assert.equal(partly.status === "done" ? partly.partly : undefined, true);
  assert.match(partly.status === "done" ? partly.detail : "", /partly: .*; 1 cell left as they were: 1 unreachable: no path$/u);

  const { runtime, farms, remembered } = grownFarm({ crops: { "wheat age 2": 8 }, emptyFarmland: 0, ripeAge: { wheat: 7 } });
  farms[0] = { ...farms[0]!, firstRipeIn: 30, state: { ...farms[0]!.state, stage: 1, ripeAge: 7 } };
  const controller = new AbortController();
  runtime.failNext.tend_crops = { error: "cancelled by caller", status: "failed", effect: () => controller.abort() };
  const context = contextFor(runtime, { farms, signal: controller.signal, rememberFarm: (farm) => remembered.push(farm) });
  assert.deepEqual(await runStep({ skill: "farm", size: 3 }, context), { status: "stopped" });
  assert.deepEqual(remembered[0], { ...farms[0]!, paceFresh: false });
  runtime.succeedEffects.tend_crops = undefined;
  const next = await runStep({ skill: "farm", size: 3 }, { ...context, farms: [remembered[0]!], signal: new AbortController().signal });
  assert.equal(next.status, "done");
  assert.equal(remembered[1]?.firstRipeIn, firstRipeIn(3, true, 2, 7));
  assert.equal(remembered[1]?.paceFresh, true);
});

test("a tend saves its own crop's stage over loaded cells, plus dry farmland and dimension", async () => {
  const cases = [
    { crops: { "wheat age 3": 6, "wheat age 7 ripe": 2 }, empty: 1, dry: 2, water: 0, want: { planted: 8, ripe: 2, empty: 1, stage: 4, ripeAge: 7, dry: 2 } },
    { crops: { "wheat age 7 ripe": 2, "wheat age 1": 3 }, empty: 0, dry: 0, water: 1, want: { planted: 5, ripe: 2, empty: 0, stage: 3.4, ripeAge: 7, dry: 0 } },
    { crops: { "wheat age 2": 4, "carrots age 7 ripe": 4 }, empty: 0, dry: 0, water: 1, want: { planted: 8, ripe: 4, empty: 0, stage: 2, ripeAge: 7, dry: 0 } },
  ];
  for (const row of cases) {
    const { runtime, farms, remembered } = grownFarm({ crops: row.crops, emptyFarmland: row.empty, dryFarmland: row.dry, ripeAge: { wheat: 7, carrots: 7 }, water: row.water });
    const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(remembered[0]!.state, row.want);
    assert.equal(remembered[0]!.dimension, runtime.snapshot.dimension);
    if (row.dry > 0) assert.match(result.status === "done" ? result.detail : "", /8 planted, 2 ripe, 1 farmland empty.*, at stage 4\.0 of 7, 2 dry farmland \(grows slower; water within 4 blocks hydrates it\)/u);
  }
});

test("a failed crop lookup still tends and remembers", async () => {
  const { runtime, farms, remembered } = grownFarm({ crops: { "wheat age 3": 9 }, emptyFarmland: 0, dryFarmland: 0, ripeAge: { wheat: 7 }, water: 1 });
  runtime.blockSources = async () => { throw new Error("view_block_drops is down"); };
  const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime), ["tend_crops"]);
  assert.deepEqual(remembered[0]!.state, { planted: 9, ripe: 0, empty: 0, dry: 0 });
});

test("a result without ripeAge still tends", async () => {
  // An older runtime: no ripeAge, no dryFarmland reported.
  const { runtime, farms, remembered } = grownFarm({ crops: { "wheat age 3": 9 }, emptyFarmland: 0, water: 1 });
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(remembered[0]!.state, { planted: 9, ripe: 0, empty: 0 });
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /stage|dry/u);
});

test("farmland left empty for want of seeds says so, naming the get_items step", async () => {
  // Live 2026-10-03: 4 of 24 cells stayed empty (20 seeds), the result only said "4 farmland empty", and the model
  // tended the farm three more times until the repeat guard failed the order.
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 20 }, emptyFarmland: 4, dryFarmland: 0, water: 1 };
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 5, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 20, ripe: 0, empty: 4 } }];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms }));
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /4 farmland empty because you carry no wheat_seeds: get_items wheat_seeds 4, then farm with "beside":"-?\d+ -?\d+ -?\d+" and no "side" to plant them/u);
  assert.equal(result.status === "done" ? result.goesOn : undefined, "empty 4");
});

test("only farmland left empty for want of seeds makes a farm go on, a partly tended one too", async () => {
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 5, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 20, ripe: 0, empty: 4 } }];
  const tendWith = async (seeds: number, emptyFarmland: number, skipped: boolean) => {
    const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, ...(seeds > 0 ? [{ name: "wheat_seeds", count: seeds }] : [])]);
    runtime.tendAfter = { crops: { "wheat age 0": 20 }, emptyFarmland, dryFarmland: 0, water: 1 };
    if (skipped) runtime.tendSkipped = { "unreachable: no path": [{ x: 3, z: 3 }] };
    const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms }));
    assert.equal(result.status, "done", JSON.stringify(result));
    return result.status === "done" ? { goesOn: result.goesOn, partly: result.detail.includes(", partly: ") } : null;
  };
  assert.deepEqual(await tendWith(0, 4, true), { goesOn: "empty 4", partly: true });
  // The tend plants from what is carried: 30 seeds leave some over a 5x5 plot's 24 cells.
  assert.deepEqual(await tendWith(30, 4, false), { goesOn: undefined, partly: false }, "seeds left");
  assert.deepEqual(await tendWith(0, 0, false), { goesOn: undefined, partly: false }, "nothing empty");
});

test("cells a tend left as they were are counted by reason, not left as a list she never sees", async () => {
  // Live 2026-10-03: told "11 cells could not be farmed; see skipped", she guessed she needed a hoe, fetched one,
  // dropped the two she carried and fetched them again.
  const runtime = farmRuntime([{ name: "stone_hoe", count: 2 }, { name: "wheat_seeds", count: 20 }]);
  runtime.tendSkipped = { "not tillable (cobblestone)": [{ x: 1, z: 1 }, { x: 2, z: 1 }], "unreachable: no path": [{ x: 3, z: 3 }] };
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 5, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 20, ripe: 0, empty: 0 } }];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms }));
  assert.equal(result.status, "done");
  const detail = result.status === "done" ? result.detail : "";
  assert.match(detail, /partly: .*; 3 cells left as they were: 2 not tillable \(cobblestone\), 1 unreachable: no path$/u);
  assert.doesNotMatch(detail, /see skipped/u);
  // Live 2026-10-03, minutes later: the same tend settled failed (no cell changed) and said "see skipped" again.
  runtime.tendSkippedStatus = "failed";
  const failed = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms }));
  assert.match(failed.status === "failed" ? failed.detail : "", /stopped: .*; 3 cells left as they were: 2 not tillable \(cobblestone\), 1 unreachable: no path$/u);
});

/** A known wheat_seeds farm at (4, 63, 6), 3 by 3, with 8 ripe crops standing in it (the tend answers from its own rig). */
const ripeKnownFarm: KnownFarm[] = [{ crop: "wheat_seeds", size: 3, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 8, empty: 0 } }];

test("a known farm's tend leads with what it harvested and got, then the plot as it stands", async () => {
  // Plan 2026-12-20-ranching-r1-fixes Task R5: a tend that harvested said only the plot afterwards.
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 8 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  runtime.tendHarvest = { harvested: 8, gained: { wheat: 8, wheat_seeds: 5 }, dropsLeft: [] };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { farms: ripeKnownFarm }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /^tended your wheat_seeds farm around 4 63 6: harvested 8 ripe crops \(got 8 wheat, 5 wheat_seeds\); now 8 planted, 0 ripe, 0 farmland empty/u);
});

test("a known farm's harvest names the drops left on the ground, each once, when nothing was picked up", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 8 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  runtime.tendHarvest = { harvested: 8, gained: {}, dropsLeft: ["wheat", "wheat"] };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { farms: ripeKnownFarm }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /: harvested 8 ripe crops \(left on the ground: wheat\); now 8 planted, 0 ripe, 0 farmland empty/u);
});

test("a known farm's part-done tend says the harvest, partly, before the plot and what it left", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 8 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  runtime.tendHarvest = { harvested: 3, gained: { wheat: 3 }, dropsLeft: [] };
  runtime.tendSkipped = { "unreachable: no path": [{ x: 3, z: 3 }] };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { farms: ripeKnownFarm }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /, partly: harvested 3 ripe crops \(got 3 wheat\); now 8 planted, 0 ripe, 0 farmland empty; 1 cell left as they were: 1 unreachable: no path$/u);
});

test("a known farm's tend that harvested nothing says nothing was ripe", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 8 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  runtime.tendHarvest = { harvested: 0, gained: {}, dropsLeft: [] };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { farms: ripeKnownFarm }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /^tended your wheat_seeds farm around 4 63 6: nothing was ripe; now 8 planted, 0 ripe, 0 farmland empty; no new farm was made[^;]*$/u);
});

test("a part-done tend that harvested nothing says nothing harvested, never nothing was ripe", async () => {
  // Plan 2026-12-21-level6-c-review-fixes-part2 Task 19 (s6 S4): the review's probe, 8 cells unreachable, 0 harvested.
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 8 }]);
  runtime.tendAfter = { crops: { "wheat age 7 ripe": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  runtime.tendHarvest = { harvested: 0, gained: {}, dropsLeft: [] };
  runtime.tendSkipped = { "unreachable: no path": Array.from({ length: 8 }, (_, index) => ({ x: index % 3, z: Math.floor(index / 3) })) };
  runtime.tendSkippedStatus = "partial";
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { farms: ripeKnownFarm }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(result.status === "done" ? result.partly : undefined, true);
  assert.match(result.status === "done" ? result.detail : "", /, partly: nothing harvested; now 8 planted, 8 ripe, 0 farmland empty/u);
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /nothing was ripe/u);
});

test("a known farm's tend from a runtime that reports no harvest keeps the text it had", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 8 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { farms: ripeKnownFarm }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /^tended your wheat_seeds farm around 4 63 6: 8 planted, 0 ripe, 0 farmland empty; no new farm was made[^;]*$/u);
});

test("a new farm that reports a harvest keeps the old text: the harvest is named only for a known farm", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 16 }, { name: "water_bucket", count: 1 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  runtime.tendHarvest = { harvested: 8, gained: { wheat: 8 }, dropsLeft: [] };
  const house = { name: "hut", detail: "a temporary house", own: true, house: { size: "small" as const, style: "medieval" as const, door: { x: 20, y: 64, z: 2 }, facing: "north" as const, materials: { wall: "dirt", roof: "dirt" } } };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { ownHouses: () => ownHousesOf([house], null) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  const detail = result.status === "done" ? result.detail : "";
  assert.match(detail, /^made a 3x3 wheat_seeds farm around \d+ 63 \d+, your farm, on your own land, the only ground a farm goes on: 8 planted, 0 ripe, 0 farmland empty$/u);
  assert.doesNotMatch(detail, /harvested|nothing was ripe/u);
});

test("a known farm's harvest counts only what was gained above zero, and says nothing of the rest", async () => {
  // The contract allows a negative gain (a planted seed counted back): it is not "got -2 wheat_seeds".
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 8 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  // Boundary at zero: carrot 0 is not named, beetroot 1 is (T10).
  runtime.tendHarvest = { harvested: 8, gained: { wheat: 8, wheat_seeds: -2, carrot: 0, beetroot: 1 }, dropsLeft: [] };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { farms: ripeKnownFarm }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /^tended your wheat_seeds farm around 4 63 6: harvested 8 ripe crops \(got 8 wheat, 1 beetroot\); now 8 planted, 0 ripe, 0 farmland empty; no new farm was made[^;]*$/u);

  // Every gain at or below zero: no "got" part, and no parentheses at all when nothing was left on the ground either.
  const none = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 8 }]);
  none.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  none.tendHarvest = { harvested: 8, gained: { wheat_seeds: -2, carrot: 0 }, dropsLeft: [] };
  const bare = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(none, { farms: ripeKnownFarm }));
  assert.match(bare.status === "done" ? bare.detail : "", /^tended your wheat_seeds farm around 4 63 6: harvested 8 ripe crops; now 8 planted, 0 ripe, 0 farmland empty; no new farm was made[^;]*$/u);

  // One harvested crop is singular (plan 2026-12-21-level6-c-review-fixes-part2 Task 19, N1); 8 above stays plural.
  const one = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 8 }]);
  one.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  one.tendHarvest = { harvested: 1, gained: { wheat: 1 }, dropsLeft: [] };
  const single = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(one, { farms: ripeKnownFarm }));
  assert.match(single.status === "done" ? single.detail : "", /: harvested 1 ripe crop \(got 1 wheat\); now 8 planted/u);
});

test("a known farm's harvest lists what it gained most first, then by name, and names what was left on the ground after it", async () => {
  // Insertion order is not the expected one, and beetroot and wheat_seeds tie at 5: by name, beetroot first.
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 8 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  runtime.tendHarvest = { harvested: 8, gained: { wheat_seeds: 5, wheat: 8, beetroot: 5 }, dropsLeft: ["carrot"] };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { farms: ripeKnownFarm }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /: harvested 8 ripe crops \(got 8 wheat, 5 beetroot, 5 wheat_seeds; left on the ground: carrot\); now 8 planted/u);
});

test("a plot whose ground is air says it is in a cave or over a pit, and to farm under the open sky", async () => {
  // Live 2026-10-09: Ayla, in a cave at y 10, farmed there 20 times, each "25 not tillable (air)".
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }], { x: 4.5, y: 10, z: 6.5 });
  runtime.groundTop = 9;
  runtime.tendSkipped = { "not tillable (air)": Array.from({ length: 25 }, (_, index) => ({ x: index % 5, z: Math.floor(index / 5) })) };
  runtime.tendSkippedStatus = "failed";
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /25 not tillable \(air\); there is no ground at y \d+ here \(a cave or a pit\): farm on grass or dirt under the open sky/u);
});

test("a farm she knows, asked for another crop: the crop asked is planted on empty farmland when carried", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "carrot", count: 6 }]);
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 9, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 70, ripe: 0, empty: 10 } }];
  await runStep({ skill: "farm", crop: "carrot", size: 9 }, contextFor(runtime, { farms }));
  assert.equal(runtime.submitted[0]!.input.plant, "carrot");
});

test("a farm next to her house is placed beside it, clear of the protected area (live 2026-10-10: her own house undone)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  const house = { regionId: 4, owner: "self", label: "small medieval house", min: { x: -3, y: 60, z: -3 }, max: { x: 3, y: 75, z: 3 } };
  runtime.areas.push(house);
  const remembered: KnownFarm[] = [];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 9 }, contextFor(runtime, { rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(overlapsOf([house], farmArea(runtime)), []);
  assert.equal(remembered.length, 1);
});

/** Another's box appears on the chosen place as the farm reserves its plot: the store refuses it. */
class BoxAtReservationRuntime extends FakeRuntime {
  override async protectPlot(request: PlotRequest): Promise<AreaOutcome> {
    const { x, z } = request.centre;
    if (request.kind === "farm") this.areas.push({ regionId: 40, owner: "Tom", label: "tom's hut", min: { x: x - 3, y: 60, z: z - 3 }, max: { x: x + 3, y: 75, z: z + 3 } });
    return super.protectPlot(request);
  }
}

test("a box another made before the reservation refuses the farm with the store's text, and nothing of the farm is kept or done", async () => {
  const runtime = farmRuntime(haveForFarm, undefined, new BoxAtReservationRuntime());
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /^could not protect the site of a 5x5 wheat_seeds farm: \[PLOT_OVERLAP\].*tom's hut/u);
  assert.deepEqual(farmRows(runtime), []);
  assert.deepEqual(calls(runtime), []);
});

/** The store refuses the box inside a plot. */
class BoxRefusedRuntime extends FakeRuntime {
  override async protectRegion(request: AreaRequest): Promise<AreaOutcome> {
    if (request.land !== undefined) return { status: "failed", error: "[REGION_TOO_LARGE] no" };
    return super.protectRegion(request);
  }
}

test("a farm whose box is refused gives its plot back", async () => {
  const runtime = farmRuntime(haveForFarm, undefined, new BoxRefusedRuntime());
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "could not protect the site of a 5x5 wheat_seeds farm: [REGION_TOO_LARGE] no" });
  assert.equal(farmRequests(runtime).length, 1);
  assert.deepEqual(runtime.areas.map((area) => area.label), ["home"]);
});

test("land with no room around it for a farm is refused and protects nothing (live 2026-10-10: her own house undone)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }]);
  runtime.areas.push({ regionId: 4, owner: "Xena", label: "Xena's field", min: { x: -60, y: 0, z: -60 }, max: { x: 60, y: 120, z: 60 } });
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 9 }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "no room for a farm touching your land: no farm can be made beside your land for now; in the way beside your land: protected area #4 \"Xena's field\" (owned by Xena)" });
  assert.equal(runtime.submitted.filter((call) => call.tool === "protect_region").length, 0);
  assert.deepEqual(calls(runtime), []);
});

test("a farm asked for the harvest plants its seed: wheat is fetched as wheat_seeds and says so", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "bucket", count: 1 }]);
  const missing = await runStep({ skill: "farm", crop: "wheat", size: 5 }, contextFor(runtime));
  assert.match(missing.status === "failed" ? missing.detail : "", /a 5x5 wheat_seeds farm needs 16 wheat_seeds .*get_items/u);
  assert.deepEqual(calls(runtime), []);

  const ready = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  const remembered: KnownFarm[] = [];
  const result = await runStep({ skill: "farm", crop: "wheat", size: 5 }, contextFor(ready, { rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(ready.submitted.find((call) => call.tool === "tend_crops")!.input.plant, "wheat_seeds");
  assert.equal(remembered[0]!.crop, "wheat_seeds");
  assert.match(result.status === "done" ? result.detail : "", /wheat is the harvest: planted wheat_seeds/u);
});

test("a crop that is its own seed is planted as it is, with no note", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "carrot", count: 20 }, { name: "water_bucket", count: 1 }]);
  const result = await runStep({ skill: "farm", crop: "carrot", size: 5 }, contextFor(runtime));
  assert.equal(runtime.submitted.find((call) => call.tool === "tend_crops")!.input.plant, "carrot");
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /harvest/u);
});

test("an item no crop grows from is no farm: the failure says so and nothing is protected", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "oak_log", count: 20 }, { name: "bucket", count: 1 }]);
  const result = await runStep({ skill: "farm", crop: "oak_log", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /oak_log grows on no crop: a farm is planted with what a crop drops whatever its age \(its seed\)/u);
  assert.deepEqual(runtime.submitted, []);
});

test("tending a known wheat farm asked for wheat plants wheat_seeds", async () => {
  const runtime = farmRuntime([{ name: "wheat_seeds", count: 6 }]);
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 5, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 20, ripe: 0, empty: 4 } }];
  const result = await runStep({ skill: "farm", crop: "wheat", size: 5 }, contextFor(runtime, { farms }));
  assert.equal(runtime.submitted[0]!.input.plant, "wheat_seeds");
  assert.match(result.status === "done" ? result.detail : "", /wheat is the harvest: planted wheat_seeds/u);
});

test("a new farm is not made on stone: the place on a grass patch is taken", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  // Soil level 63 is stone everywhere in reach, except a grass patch east of her.
  for (let x = -20; x <= 20; x += 1) for (let z = -12; z <= 20; z += 1) runtime.world.set(`${x},63,${z}`, x >= 4 && x <= 14 && z >= -1 && z <= 9 ? "grass_block" : "stone");
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  const tend = runtime.submitted.find((call) => call.tool === "tend_crops")!.input;
  assert.ok(Number(tend.x1) >= 4 && Number(tend.x2) <= 14, JSON.stringify(tend));
});

test("a new farm on stone with no tillable ground near is refused with the reason, nothing protected or tended", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  for (let x = -20; x <= 20; x += 1) for (let z = -12; z <= 20; z += 1) runtime.world.set(`${x},63,${z}`, "stone");
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /no ground to farm within .*25 stone; name another place with "beside" and "side", on grass or dirt under the open sky; room for a farm: /u);
  assert.deepEqual(calls(runtime), []);
  assert.deepEqual(farmRequests(runtime), []);
});

test("a new farm under a roof is refused: a cave floor of dirt is not open to the sky", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  for (let x = -20; x <= 20; x += 1) for (let z = -12; z <= 20; z += 1) runtime.world.set(`${x},66,${z}`, "stone");
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /roofed/u);
});

test("a remembered farm standing on stone is not tended again", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  for (let x = -20; x <= 20; x += 1) for (let z = -12; z <= 20; z += 1) runtime.world.set(`${x},63,${z}`, "stone");
  const known: KnownFarm = { crop: "wheat_seeds", size: 5, centre: { x: 0, y: 63, z: 4 }, madeAt: "2026-10-14T00:00:00Z", tendedAt: "2026-10-14T00:00:00Z", state: { planted: 0, ripe: 0, empty: 0 } };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms: [known] }));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /no ground to farm/u);
  assert.deepEqual(calls(runtime), []);
});

test("a remembered farm on stone does not shadow the farm made since: the one on soil is tended (run 13 review)", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }]);
  for (let x = -6; x <= 2; x += 1) for (let z = -2; z <= 10; z += 1) runtime.world.set(`${x},63,${z}`, "stone");
  const made = { crop: "wheat_seeds", size: 5, madeAt: "2026-10-14T00:00:00Z", tendedAt: "2026-10-14T00:00:00Z", state: { planted: 0, ripe: 0, empty: 0 } };
  const stale: KnownFarm = { ...made, centre: { x: 0, y: 63, z: 4 } };
  const good: KnownFarm = { ...made, centre: { x: 5, y: 63, z: -3 } };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms: [stale, good] }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime), ["tend_crops"]);
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "tend_crops")!.input, { x1: 3, z1: -5, x2: 7, z2: -1, y: 63, water: { x: 5, z: -3 }, plant: "wheat_seeds" });
});

test("a remembered farm in chunks that are not loaded is kept, not replaced by a new farm", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }]);
  for (let x = -6; x <= 6; x += 1) for (let z = -2; z <= 10; z += 1) runtime.world.set(`${x},63,${z}`, "unloaded");
  const known: KnownFarm = { crop: "wheat_seeds", size: 5, centre: { x: 0, y: 63, z: 4 }, madeAt: "t0", tendedAt: "t0", state: { planted: 20, ripe: 0, empty: 0 } };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms: [known] }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime), ["tend_crops"]);
});

/** A runtime standing `east` blocks east of the origin: its new farm is a plot in the chunk there (the game's chunk is 16 wide). */
function farmRuntimeAt(east: number, inventory: { name: string; count: number }[]): FakeRuntime {
  const runtime = farmRuntime(inventory);
  runtime.snapshot = { ...runtime.snapshot, position: { x: east + 0.5, y: 64, z: 0.5 } };
  return runtime;
}

const haveForFarm = [{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }];
const farmWith = async (runtime: FakeRuntime, soil: TillFacts) => runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { soil }));

test("a till that failed on a block name at two places is remembered, and a later success forgets it (SF2, SKL-02)", async () => {
  const soil = new TillFacts();
  // One failed cell on dirt (a block on top, lag) and one on podzol, on the plot in chunk 0: nothing is refused.
  const once = farmRuntime(haveForFarm);
  once.tendUntillable = { dirt: [{ x: 1, z: 1 }], podzol: [{ x: 1, z: 2 }] };
  once.tendSkipped = { "not tillable (dirt)": [{ x: 1, z: 1 }], "not tillable (podzol)": [{ x: 1, z: 2 }], "unreachable: no path": [{ x: 3, z: 3 }] };
  await farmWith(once, soil);
  assert.deepEqual([soil.refuses("dirt"), soil.refuses("podzol"), soil.refuses("unreachable: no path")], [false, false, false]);
  // Podzol failing on a plot in another chunk is a second place: refused; dirt stays soil.
  const elsewhere = farmRuntimeAt(40, haveForFarm);
  elsewhere.tendUntillable = { podzol: [{ x: 42, z: 2 }] };
  await farmWith(elsewhere, soil);
  assert.deepEqual([soil.refuses("podzol"), soil.refuses("dirt")], [true, false]);
  // A till that worked on podzol later forgets the failures.
  const worked = farmRuntime(haveForFarm);
  worked.tendTilledSoil = { podzol: 3 };
  await farmWith(worked, soil);
  assert.equal(soil.refuses("podzol"), false);
});

test("many untillable cells of one plot in one call, and two bots tending one plot, are one place: the name stays soil (SKL-02)", async () => {
  const soil = new TillFacts();
  const many = farmRuntime(haveForFarm);
  many.tendUntillable = { grass_block: [{ x: -1, z: 2 }, { x: 0, z: 2 }, { x: 1, z: 2 }, { x: 2, z: 2 }, { x: 1, z: 3 }] };
  await farmWith(many, soil);
  assert.equal(soil.refuses("grass_block"), false);
  // A second bot tending the same plot (the facts are shared by every bot of the process) adds no new place.
  const second = farmRuntime(haveForFarm);
  second.tendUntillable = { grass_block: [{ x: 0, z: 3 }, { x: 1, z: 4 }] };
  await farmWith(second, soil);
  assert.equal(soil.refuses("grass_block"), false);
  // Next action from that state: the farm is still made on grass.
  const next = farmRuntime(haveForFarm);
  const result = await farmWith(next, soil);
  assert.equal(result.status, "done", JSON.stringify(result));
});

test("a hoe that broke mid-plot teaches nothing: dirt stays soil and the next farm on dirt is made (V1)", async () => {
  const have = [{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }];
  const soil = new TillFacts();
  const broke = farmRuntime(have);
  broke.tendSkipped = { "no hoe left": [{ x: 1, z: 1 }, { x: 2, z: 1 }, { x: 3, z: 1 }] };
  await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(broke, { soil }));
  assert.equal(soil.refuses("dirt"), false);
  // A use that timed out on three dirt cells, and the old reason text, teach nothing either.
  const timedOut = farmRuntime(have);
  timedOut.tendSkipped = { "till failed: not confirmed": [{ x: 1, z: 1 }, { x: 2, z: 1 }, { x: 3, z: 1 }], "not tillable (dirt)": [{ x: 1, z: 2 }, { x: 2, z: 2 }] };
  await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(timedOut, { soil }));
  assert.equal(soil.refuses("dirt"), false);
  const next = farmRuntime(have);
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(next, { soil }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(calls(next).includes("tend_crops"));
  // Cells a hoe really was used on without a change, at two places, still refuse the name (T5 behaviour kept).
  const real = farmRuntime(have);
  real.tendUntillable = { dirt: [{ x: 1, z: 1 }, { x: 2, z: 1 }] };
  await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(real, { soil }));
  assert.equal(soil.refuses("dirt"), false);
  const realElsewhere = farmRuntimeAt(40, have);
  realElsewhere.tendUntillable = { dirt: [{ x: 41, z: 1 }] };
  await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(realElsewhere, { soil }));
  assert.equal(soil.refuses("dirt"), true);
});

test("farm carrot with 3 carried plants 3 cells: one carried carrot plants one cell (N1)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "carrot", count: 3 }, { name: "water_bucket", count: 1 }]);
  const result = await runStep({ skill: "farm", crop: "carrot", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.submitted.find((call) => call.tool === "tend_crops")!.input.plant, "carrot");
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "carrot"), undefined);
});

test("farm carrot with none carried names where a first one comes from, not get_items (N1)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "water_bucket", count: 1 }]);
  runtime.mobDrops = { carrot: [{ mob: "zombie", chance: 0.008333, hostile: true }] };
  const result = await runStep({ skill: "farm", crop: "carrot", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /zombie/u);
  assert.doesNotMatch(detail, /fetch exactly those with get_items/u);
  assert.deepEqual(calls(runtime), []);
  // A crop with a wild source (seeds from grass) still says to fetch it with get_items: that works.
  runtime.dropSources = { ...runtime.dropSources, wheat_seeds: [{ block: "short_grass", chance: 0.125, planted: false }, { block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }] };
  const seeds = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.match(seeds.status === "failed" ? seeds.detail : "", /get_items/u);
});

// ---- A farm by the home (plan 2026-12-20-farm-by-home, task t1b: tests (e)-(q)) ----

/** The home's house, the farm file's fixtures: door 0 64 -4 facing south; its box x -4..4, y 63..70, z -12..-4. */
const HOUSE: NonNullable<KnownPlace["house"]> = { size: "small", style: "medieval", door: { x: 0, y: 64, z: -4 }, facing: "south", materials: { wall: "dirt" } };
const HOME: HomeRecord = { name: "home", door: HOUSE.door, facing: "south", dimension: "overworld", min: { x: -4, y: 63, z: -12 }, max: { x: 4, y: 70, z: -4 }, house: HOUSE };
const HUT: KnownPlace = { name: "hut", detail: "a temporary house", own: true, house: HOUSE };
/** A runtime with no plot yet, standing at `position`, walking when navigated: its home is the record alone. */
function standingAt(position: Position, inventory = haveForFarm): FakeRuntime {
  const runtime = farmRuntime(inventory, position, new FakeRuntime(), false);
  runtime.walkOnNavigate = true;
  return runtime;
}
const homeContext = (runtime: FakeRuntime, extra: Partial<SkillContext> = {}) => contextFor(runtime, { home: () => HOME, ...extra });

test("with no plot yet, a new farm the home cannot hold is refused and submits nothing: 49 blocks from the home, a home in another dimension, no home (e, f, g)", async () => {
  const rows: { position: Position; extra: Partial<SkillContext>; detail: string }[] = [
    { position: { x: 0.5, y: 64, z: 45 }, extra: { home: () => HOME }, detail: "your home is 49 blocks away (door x=0 y=64 z=-4): a farm is made close to your home, never elsewhere; go there and send it there" },
    { position: { x: 0.5, y: 64, z: 0.5 }, extra: { home: () => ({ ...HOME, dimension: "the_nether" }) }, detail: "your home is in another dimension (door x=0 y=64 z=-4): a farm is made close to your home, never elsewhere; go there and send it there" },
    { position: { x: 0.5, y: 64, z: 0.5 }, extra: { home: () => null, ownHouses: () => ownHousesOf([HUT], null) }, detail: "you have no home: build one or set_home first" },
  ];
  for (const { position, extra, detail } of rows) {
    const runtime = standingAt(position);
    assert.deepEqual(await runStep({ skill: "farm", crop: "wheat_seeds", size: 9 }, contextFor(runtime, extra)), { status: "failed", detail });
    assert.deepEqual(calls(runtime), []);
    assert.equal(runtime.submitted.filter((call) => call.tool === "protect_region").length, 0);
  }
});

test("a known farm far from the home is tended: the reach rule is not reached (j)", async () => {
  const runtime = standingAt({ x: 300.5, y: 64, z: 302.5 }, [{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 8 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 3, centre: { x: 300, y: 63, z: 300 }, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } }];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, homeContext(runtime, { farms }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(calls(runtime).includes("tend_crops"));
});

// a2 F4: the note keeps the lower and lost counts a tend reports (`after.lower`, `before.untilled`).
test("a tend reporting lower farmland saves state.lower on a new farm's note, and a new farm's first tend saves no state.lost though it found untilled cells", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 16 }, { name: "water_bucket", count: 1 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, lower: 6, dryFarmland: 0, ripeAge: { wheat: 7 }, water: 1 };
  runtime.tendBeforeUntilled = 2;
  const remembered: KnownFarm[] = [];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(remembered[0]?.state.lower, 6);
  assert.equal(remembered[0]?.state.lost, undefined);
});

test("the untilled cells a known farm's tend found save state.lost, the farmland it lost since its last tend", async () => {
  const { runtime, farms, remembered } = grownFarm({ crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, lower: 0, water: 1 });
  runtime.tendBeforeUntilled = 2;
  const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(remembered[0]?.state.lost, 2);
});

/** A runtime whose home plot is beside the farm's place, standing 40 blocks east of it (the farm's place beside the plot is more than WALK_RANGE away): a new farm is walked to. */
function farFromSite(inventory = [{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]): FakeRuntime {
  const runtime = farmRuntime(inventory);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 40.5, y: 64, z: 0.5 } };
  runtime.failNext.navigate = { error: "[NAVIGATION_STOPPED] Pathfinder stopped: no path." };
  return runtime;
}

test("the farm's walk keeps an unfinished house's blocks: its bill by count, so the walk lays none of what the walls still take (plan 2026-11-14 Task 7b)", async () => {
  const runtime = farFromSite();
  const unfinished = { kind: "small medieval house", template: "medieval-small", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" as const }, part: 0, prepared: true, materials: {} };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { building: { unfinished } }));
  const walks = runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input);
  assert.equal(result.status, "failed", "the could-not-reach-the-site failure stays");
  assert.ok(walks.length >= 1, "the farm is walked to");
  const reserved = walks[0]!.reserve_items as { item: string; count: number }[];
  assert.ok(reserved.some((entry) => entry.item === "cobblestone" && entry.count > 0), `the walk reserves the house's cobblestone: ${JSON.stringify(walks[0])}`);
  assert.equal(walks[0]!.keep_items, undefined, "counts, not names: a spare may bridge");
});

test("a farm's walk with no unfinished house keeps nothing", async () => {
  const runtime = farFromSite();
  await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  const walk = runtime.submitted.find((call) => call.tool === "navigate")!.input;
  assert.equal(walk.reserve_items, undefined);
  assert.equal(walk.keep_items, undefined);
});

// T5a (plan 2026-12-10-order-completion): the asker is named when an order is on; with none, the refusal asks nobody.
test("a farm with no clear plot anywhere names the asker only when an order is on (plan 2026-12-10-order-completion T5a)", async () => {
  const everywhere = { owner: "Tom", kind: "area", pending: false, dimension: "minecraft:overworld", min: { x: -60, y: 0, z: -60 }, max: { x: 60, y: 120, z: 60 }, sign: { x: -61, y: 65, z: -60 }, lines: ["Tom", "", "", ""] } as const;
  const inventory = [{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }];
  const asked = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(farmRuntime(inventory), { claims: [everywhere], requester: "Mira" }));
  assert.match(asked.status === "failed" ? asked.detail : "", /is clear of a place claimed by a sign .*; give the order up saying why: Mira hears your reason/u);
  const alone = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(farmRuntime(inventory), { claims: [everywhere] }));
  const detail = alone.status === "failed" ? alone.detail : "";
  assert.match(detail, /is clear of a place claimed by a sign/u);
  assert.doesNotMatch(detail, /Mira|whoever asked you|ask whoever/u);
});

test("a farm with no plot clear of another's claim nearby names the claim and ignore_claims; with ignore_claims it is made there (plan 2026-11-25-sign-claims T7b)", async () => {
  // Wider than the site search (16) around every offered spot: no plot beside the land is clear of it.
  const claim = { owner: "Tom", kind: "area", pending: false, dimension: "minecraft:overworld", min: { x: -25, y: 60, z: -25 }, max: { x: 25, y: 75, z: 25 }, sign: { x: 0, y: 65, z: 0 }, lines: ["Tom", "", "", ""] } as const;
  const inventory = [{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }];
  const kept = farmRuntime(inventory);
  const refused = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(kept, { claims: [claim] }));
  const detail = refused.status === "failed" ? refused.detail : "";
  assert.match(detail, /is clear of a place claimed by a sign \("Tom", sign at 0 65 0\)/u);
  assert.match(detail, /"ignore_claims":true/u);
  assert.deepEqual(kept.submitted, [], "nothing protected, nothing dug");

  const ignored = farmRuntime(inventory);
  const made = await runStep(stepSchema.parse({ skill: "farm", crop: "wheat_seeds", size: 5, ignore_claims: true }), contextFor(ignored, { claims: [claim] }));
  assert.equal(made.status, "done", JSON.stringify(made));
  assert.deepEqual([farmArea(ignored).min, farmArea(ignored).max], [{ x: -3, y: 62, z: 1 }, { x: 3, y: 65, z: 7 }]);
});

test("a farm plot inside another bot's area is refused naming it, with nothing protected or dug (plan 2026-11-25-sign-claims-a3 T14)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }]);
  // Wider than the site search (16) around every offered spot: no plot beside the land is clear of it.
  const area = { regionId: -1, holder: "Bruno", owner: "Bruno", label: "bruno's field", min: { x: -25, y: 60, z: -25 }, max: { x: 25, y: 75, z: 25 } };
  runtime.peers = [area];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /is clear of protected area "bruno's field" of another bot \(held by Bruno, owner Bruno\)/u);
  assert.doesNotMatch(detail, /ignore_claims/u);
  assert.deepEqual(runtime.submitted, [], "nothing protected, nothing dug");
});

test("a claim of the nether at the same columns blocks no farm in the overworld, and a stored area of the nether blocks none; a stored area of the overworld still refuses it (plan 2026-12-23-collab-s3-warehouse Task 6b)", async () => {
  const inventory = [{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }];
  // Wider than the site search (16) around every offered spot: in the overworld no plot beside the land is clear of it.
  const box = { min: { x: -25, y: 60, z: -25 }, max: { x: 25, y: 75, z: 25 } };
  const netherClaim = { owner: "Tom", kind: "area", pending: false, dimension: "minecraft:the_nether", ...box, sign: { x: 0, y: 65, z: 0 }, lines: ["Tom", "", "", ""] } as const;
  const claimed = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(farmRuntime(inventory), { claims: [netherClaim] }));
  assert.equal(claimed.status, "done", JSON.stringify(claimed));

  // A stored area of the nether (a row of this bot's own store, carrying its dimension) at the same columns.
  const netherArea = farmRuntime(inventory);
  netherArea.areas.push({ regionId: 9, owner: "Steve", label: "steve's nether field", dimension: "minecraft:the_nether", ...box });
  const areaHome = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(netherArea));
  assert.equal(areaHome.status, "done", JSON.stringify(areaHome));

  // Control: the same stored area with no dimension (this dimension) still refuses the farm with its words.
  const overArea = farmRuntime(inventory);
  overArea.areas.push({ regionId: 9, owner: "Steve", label: "steve's nether field", ...box });
  const refusedArea = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(overArea));
  assert.match(refusedArea.status === "failed" ? refusedArea.detail : "", /protected area #9 "steve's nether field" \(owned by Steve\)/u);
});

test("a farm site over a protected area and a claim never offers ignore_claims, which would not lift the area", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }]);
  // Both wider than the site search (16) around the plot, so no plot near is clear of either.
  runtime.areas.push({ regionId: 4, owner: "Steve", label: "steve's field", min: { x: -25, y: 60, z: -25 }, max: { x: 25, y: 75, z: 25 } });
  const claim = { owner: "Tom", kind: "area", pending: false, dimension: "minecraft:overworld", min: { x: -25, y: 60, z: -25 }, max: { x: 25, y: 75, z: 25 }, sign: { x: 0, y: 65, z: 0 }, lines: ["Tom", "", "", ""] } as const;
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { claims: [claim] }));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  // Main's assertion in the joined wording: level 6 places a farm beside the land, so no place is left, and both blockers are still named.
  assert.match(detail, /^no room for a farm touching your land: .*; in the way beside your land: protected area #4 "steve's field" \(owned by Steve\) and a place claimed by a sign \("Tom", sign at 0 65 0\)$/u);
  assert.doesNotMatch(detail, /ignore_claims/u);
  assert.deepEqual(runtime.submitted, [], "nothing protected, nothing dug");
});

test("a claim that appears between the site search and the making of the farm is still refused by makeFarm, nothing protected", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  const claims: SignClaimFact[] = [];
  const blockSources = runtime.blockSources.bind(runtime);
  // The agent refreshes its list in place: Tom's claim arrives after the site search, as the farm is about to be made
  // (the crop's source is read there).
  runtime.blockSources = async (items) => {
    if (claims.length === 0) claims.push({ owner: "Tom", kind: "structure", pending: false, dimension: "minecraft:overworld", min: { x: -3, y: 60, z: 0 }, max: { x: 3, y: 75, z: 8 }, sign: { x: -4, y: 65, z: 0 }, lines: ["Tom", "", "", ""] });
    return blockSources(items);
  };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { claims }));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /overlaps a place claimed by a sign \("Tom", sign at -4 65 0\); name another place/u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "protect_region").length, 0);
});
