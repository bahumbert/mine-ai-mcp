/**
 * Tests of a farm that is at its largest size, or cannot grow (plan 2026-12-21-farm-grows Task G2, `whenFull`): the other
 * farm with room it names, the four farms it keeps in mind, the new farm it makes on the land, and each way that new
 * farm fails or stops. A 9x9 wheat farm stands around 0 63 0 on the land's farm plot (id 2), its home plot north of it;
 * the ground everywhere else is the fake's flat dirt. The fake's tend spends no seed here (`simulateInventory` off), as a
 * farm with no empty farmland spends none. The growth itself is in `farm-growth-ring.test.ts`. Under an order (one farm per
 * order, plan 2026-12-22-live-test-faults Task 3) a full or cannot-grow farm keeps its seeds and makes no farm: the tests
 * with `requester: "Tester2"` in their names.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { PLOT_CONTACT, plotBox, sharedSide } from "../../../src/world/plots.ts";
import type { KnownFarm } from "../memory.ts";
import { FakeRuntime } from "../testing.ts";
import { KNOWN, SICKLE, STONE_HOE, beforeSubmit, calls, farmScene, farmStep, tends } from "./farm-growth-scene.test.ts";
import { farmBox, farmPlot } from "./plot.ts";

const SEEDS = { name: "wheat_seeds", count: 30 };
const BUCKET = { name: "water_bucket", count: 1 };
/** The nearest place beside the land from where the bot stands: south of the farm's plot. */
const NEW_CENTRE = { x: 0, y: 63, z: 13 };
const FULL: KnownFarm = { ...KNOWN, size: 9 };
const STEP = { skill: "farm" } as const;

/** Another farm of the same crop, as the bot remembers it. */
const other = (x: number, z: number, size: number, extra: Partial<KnownFarm> = {}): KnownFarm => ({ ...KNOWN, size, centre: { x, y: 63, z }, ...extra });

/** What view_block_drops answers for wheat_seeds (as `farm-skill.test.ts` holds it): a new farm asks what it plants. */
const WHEAT_SOURCES = { wheat_seeds: [{ block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }] };

/** The full farm on its land, with a farm plot for each of `more`; the bot stands at 0 64 2 carrying `inventory`. */
async function fullScene(inventory: { name: string; count: number }[] = [STONE_HOE, SEEDS, BUCKET], more: readonly KnownFarm[] = []): Promise<FakeRuntime> {
  const runtime = new FakeRuntime();
  runtime.dropSources = WHEAT_SOURCES;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 2.5 }, inventory };
  runtime.seedLand({ home: { x: 0, y: 64, z: -20 }, farms: [FULL.centre, ...more.map((farm) => farm.centre)] });
  for (let x = -4; x <= 4; x += 1) for (let z = -4; z <= 4; z += 1) {
    runtime.world.set(`${x},63,${z}`, x === 0 && z === 0 ? "water" : "farmland");
    if (x !== 0 || z !== 0) runtime.world.set(`${x},64,${z}`, "wheat");
  }
  const box = farmBox(farmPlot(FULL.centre, 9));
  const held = await runtime.protectRegion({ min: box.min, max: box.max, label: "farm wheat_seeds", reason: "x", land: 2 });
  assert.equal(held.status, "succeeded", JSON.stringify(held));
  runtime.submitted.length = 0;
  runtime.tendAfter = { crops: { "wheat age 0": 80 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  return runtime;
}

/** A farm step on the scene: the bot has a house (the check of a new farm passes) and knows `farms`. */
const fullStep = (runtime: FakeRuntime, farms: KnownFarm[] = [FULL], extra: Parameters<typeof farmStep>[1] = {}) =>
  farmStep(runtime, { ownHouses: undefined, ...extra }, farms, STEP);

const detailOf = (result: Awaited<ReturnType<typeof farmStep>>["result"]) => (result.status === "done" ? result.detail : "");
const builtRequests = (runtime: FakeRuntime) => calls(runtime, "protect_region").filter((call) => call.input.land !== undefined);

test("n2 a 9x9 farm with seeds left makes a new 3x3 on a plot touching the land, and says so", async () => {
  const runtime = await fullScene();
  const areas = [...runtime.areas];
  const { result, remembered } = await fullStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /; it is 9x9, its largest, with 30 wheat_seeds left: made a 3x3 wheat_seeds farm around 0 63 13/u);
  assert.equal(result.status === "done" && result.built, true, "the farm a full one makes takes ground");
  assert.deepEqual(runtime.plotRequests.map((request) => [request.kind, request.centre]), [["farm", NEW_CENTRE]]);
  const box = plotBox("farm", NEW_CENTRE);
  assert.ok(areas.every((area) => area.max.x < box.min.x || area.min.x > box.max.x || area.max.z < box.min.z || area.min.z > box.max.z), "it overlaps no other area");
  assert.ok(sharedSide(box, plotBox("farm", FULL.centre)) >= PLOT_CONTACT, "it shares a side with the farm's plot");
  const plotId = runtime.areas.find((area) => area.plot?.centre.z === NEW_CENTRE.z)!.regionId;
  assert.deepEqual(builtRequests(runtime).map((call) => call.input.land), [plotId]);
  assert.equal(remembered.at(-1)?.size, 3);
});

interface RefusedRow {
  readonly title: string;
  readonly inventory?: { name: string; count: number }[];
  readonly arrange?: (runtime: FakeRuntime) => void;
  readonly extra?: Parameters<typeof farmStep>[1];
  readonly told: RegExp;
  readonly plotRequests: number;
}

// Each row is a new farm that is not made: the step stays done and says why, and no box is protected for it.
const REFUSED: readonly RefusedRow[] = [
  { title: "n3 without a bucket, named as the step that fetches it, nothing reserved", inventory: [STONE_HOE, SEEDS], told: /left: a 3x3 wheat_seeds farm needs 1 bucket \(not carried\): fetch exactly those with get_items/u, plotRequests: 0 },
  { title: "n8 a new plot the store refuses, said with the store's text", arrange: (runtime) => runtime.refuseNextPlot("PLOT_NOT_TOUCHING"), told: /left: could not protect the site of a 3x3 wheat_seeds farm: \[PLOT_NOT_TOUCHING\]/u, plotRequests: 1 },
  { title: "n8b a bot with no house", extra: { ownHouses: () => [] }, told: /left: a new farm needs a house of your own first/u, plotRequests: 0 },
];

for (const row of REFUSED) {
  test(`${row.title}: no new farm`, async () => {
    const runtime = await fullScene(row.inventory);
    row.arrange?.(runtime);
    const { result } = await fullStep(runtime, [FULL], row.extra);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.match(detailOf(result), row.told);
    assert.equal(runtime.plotRequests.length, row.plotRequests);
    assert.equal(builtRequests(runtime).length, 0);
  });
}

test("n3b the next step after a missing bucket, with one carried, makes the farm", async () => {
  const runtime = await fullScene([STONE_HOE, SEEDS]);
  await fullStep(runtime);
  runtime.snapshot = { ...runtime.snapshot, inventory: [STONE_HOE, SEEDS, BUCKET] };
  const { result } = await fullStep(runtime);
  assert.match(detailOf(result), /left: made a 3x3 wheat_seeds farm/u);
});

test("n16 a full farm with seeds and no room touching the land says so and names no step (a tend that succeeded)", async () => {
  const runtime = await fullScene();
  runtime.areas.push({ regionId: 9, label: "tom", owner: "Tom", min: { x: -40, y: 40, z: -40 }, max: { x: 40, y: 90, z: 40 } });
  const { result } = await fullStep(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /: no room for a farm touching your land; no new farm was made \(/u);
  assert.doesNotMatch(detailOf(result), /build a house/u);
});

test("n4b the step at a farm named for its room tends and grows it", async () => {
  const roomy = other(13, 0, 5);
  const runtime = await fullScene(undefined, [roomy]);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 13.5, y: 64, z: 2.5 } };
  runtime.tendAfter = { crops: { "wheat age 0": 24 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  const { result, remembered } = await fullStep(runtime, [FULL, roomy]);
  assert.match(detailOf(result), /tended your wheat_seeds farm around 13 63 0.*; grew it to 7x7 /u);
  assert.equal(remembered.at(-1)?.size, 7);
});

/** Water on every cell of the 7x7's ring around `x 63 z`. */
function waterRing(runtime: FakeRuntime, x: number, z: number): void {
  for (let dx = -3; dx <= 3; dx += 1) for (let dz = -3; dz <= 3; dz += 1) {
    if (Math.max(Math.abs(dx), Math.abs(dz)) === 3) runtime.world.set(`${x + dx},63,${z + dz}`, "water");
  }
}

interface OtherRow {
  readonly title: string;
  readonly farms: readonly KnownFarm[];
  readonly arrange?: (runtime: FakeRuntime) => void;
  readonly full?: KnownFarm;
}

const EMPTY_CELLS = { state: { planted: 4, ripe: 0, empty: 4 } };

// Each row is another farm with no room for this step: a new farm is made.
const NO_ROOM: readonly OtherRow[] = [
  { title: "n4c a 5x5 whose next ring is water and with no empty farmland", farms: [other(13, 0, 5)], arrange: (runtime) => waterRing(runtime, 13, 0) },
  { title: "n4d a full 9x9 beside it, and a 5x5 with room 18 blocks away", farms: [other(13, 0, 9), other(13, 13, 5)] },
  { title: "n12a a farm of another crop with empty farmland", farms: [other(13, 0, 5, { ...EMPTY_CELLS, crop: "carrot" })] },
  { title: "n12b a farm of another dimension with empty farmland", farms: [other(13, 0, 5, { ...EMPTY_CELLS, dimension: "minecraft:the_nether" })] },
  { title: "n12c a farm whose plot is of another land (another land id, not touching)", farms: [other(15, 0, 5, EMPTY_CELLS)], arrange: (runtime) => {
    runtime.areas = runtime.areas.map((area) => (area.plot?.centre.x === 15 ? { ...area, landId: area.regionId } : area));
  } },
  { title: "n12d an old farm with no plot", farms: [other(13, 0, 5, EMPTY_CELLS)], arrange: (runtime) => {
    runtime.areas = runtime.areas.filter((area) => area.plot?.centre.x !== 13);
  } },
  { title: "n12e a farm with empty farmland in its note but stone for ground now", farms: [other(13, 0, 5, EMPTY_CELLS)], arrange: (runtime) => {
    for (let x = 11; x <= 15; x += 1) for (let z = -2; z <= 2; z += 1) runtime.world.set(`${x},63,${z}`, "stone");
  } },
  { title: "n12f the full farm's own note, which said empty farmland before this tend", farms: [], full: { ...FULL, ...EMPTY_CELLS } },
  { title: "n14b a 5x5 with room 17 blocks away, past the 16 that are near", farms: [other(17, 0, 5)] },
];

for (const row of NO_ROOM) {
  test(`${row.title} has no room: a new farm is made`, async () => {
    const runtime = await fullScene(undefined, row.farms);
    row.arrange?.(runtime);
    const { result } = await fullStep(runtime, [row.full ?? FULL, ...row.farms]);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.doesNotMatch(detailOf(result), /has room/u);
    assert.match(detailOf(result), /its largest, with 30 wheat_seeds left: made a 3x3 wheat_seeds farm/u);
  });
}

/** What a tend that made no farm ends with, with fewer than four farms kept. */
const NONE_MADE = 'no new farm was made (a new one takes "beside" and "side" of a place of the room line)';

/** The seeds of a bot too few for any ring of the farms named. */
const FEW_SEEDS = [STONE_HOE, { name: "wheat_seeds", count: 10 }, BUCKET];

interface RoomRow {
  readonly title: string;
  readonly farms: readonly KnownFarm[];
  readonly inventory?: { name: string; count: number }[];
  readonly told: RegExp;
}

// Each row is a farm the full one names: nothing is made.
const HAS_ROOM: readonly RoomRow[] = [
  { title: "n4 a 5x5 whose next ring fits", farms: [other(13, 0, 5)], told: /; your wheat_seeds farm around 13 63 0 has room: farm with "beside":"13 63 0" and no "side"; no new farm was made[^;]*$/u },
  { title: "n4e a full farm with empty farmland", farms: [other(13, 0, 9, EMPTY_CELLS)], told: /; your wheat_seeds farm around 13 63 0 has room: farm with "beside":"13 63 0" and no "side"; no new farm was made[^;]*$/u },
  { title: "n13c a farm with empty farmland, before one that waits for more seeds", farms: [other(13, 0, 7), other(0, 13, 9, EMPTY_CELLS)], inventory: FEW_SEEDS, told: /; your wheat_seeds farm around 0 63 13 has room: farm with "beside":"0 63 13" and no "side"; no new farm was made[^;]*$/u },
  { title: "n14 a farm 16 blocks away, still near", farms: [other(16, 0, 5)], told: /; your wheat_seeds farm around 16 63 0 has room: farm with "beside":"16 63 0" and no "side"; no new farm was made[^;]*$/u },
];

for (const row of HAS_ROOM) {
  test(`${row.title} is named, nothing is made`, async () => {
    const runtime = await fullScene(row.inventory, row.farms);
    const { result } = await fullStep(runtime, [FULL, ...row.farms]);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.match(detailOf(result), row.told);
    assert.equal(runtime.plotRequests.length, 0);
    assert.equal(calls(runtime, "protect_region").length, 0);
  });
}

test("n13 a farm whose next ring the seeds cannot fill is named with the seeds it takes, and nothing is made; n13b carried there, they grow it", async () => {
  const waiting = other(13, 0, 7);
  const runtime = await fullScene(FEW_SEEDS, [waiting]);
  const { result } = await fullStep(runtime, [FULL, waiting]);
  assert.match(detailOf(result), /; your wheat_seeds farm around 13 63 0 grows with 32 wheat_seeds: with that many, farm with "beside":"13 63 0" and no "side"; no new farm was made[^;]*$/u);
  assert.equal(runtime.plotRequests.length, 0);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 13.5, y: 64, z: 2.5 }, inventory: [STONE_HOE, { name: "wheat_seeds", count: 32 }] };
  runtime.tendAfter = { crops: { "wheat age 0": 48 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  const next = await fullStep(runtime, [FULL, waiting]);
  assert.equal(next.remembered.at(-1)?.size, 9, JSON.stringify(next.result));
});

test("under an order, n13 a farm whose next ring the seeds cannot fill keeps its note, and makes no farm", async () => {
  const waiting = other(13, 0, 7);
  const runtime = await fullScene(FEW_SEEDS, [waiting]);
  const { result } = await fullStep(runtime, [FULL, waiting], { requester: "Tester2" });
  assert.match(detailOf(result), /; your wheat_seeds farm around 13 63 0 grows with 32 wheat_seeds: with that many, farm with "beside":"13 63 0" and no "side"; no new farm was made[^;]*$/u);
  assert.equal(runtime.plotRequests.length, 0);
  assert.equal(builtRequests(runtime).length, 0);
});

test("n15 a new farm is made with what the hoe family holds, whatever its name", async () => {
  const runtime = await fullScene([SICKLE, SEEDS, BUCKET]);
  const { result } = await fullStep(runtime);
  assert.match(detailOf(result), /left: made a 3x3 wheat_seeds farm/u);
});

test("n5 a 3x3 that cannot grow at any size, with seeds left, makes a new farm and says it cannot grow", async () => {
  const water = [["2,63,0", "water"], ["3,63,0", "water"], ["4,63,0", "water"]] as const;
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }, BUCKET], water);
  runtime.dropSources = WHEAT_SOURCES;
  const { result } = await farmStep(runtime, { ownHouses: undefined });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /; it stays 3x3: the ring there is 1 water; it cannot grow, with 16 wheat_seeds left: made a 3x3 wheat_seeds farm/u);
});

test("under an order, a 9x9 farm with seeds left makes no new farm: the seeds stay with the bot", async () => {
  const runtime = await fullScene();
  const { result } = await fullStep(runtime, [FULL], { requester: "Tester2" });
  assert.match(detailOf(result), /; it is 9x9, its largest, with 30 wheat_seeds left: they stay with you for later; no new farm was made \(a new one takes "beside" and "side" of a place of the room line\)$/u);
  assert.equal(runtime.plotRequests.length, 0);
  assert.equal(builtRequests(runtime).length, 0);
  assert.notEqual(result.status === "done" && result.built, true);
});

test("under an order, a 3x3 that cannot grow keeps its seeds too, and the next tend of it makes nothing", async () => {
  const water = [["2,63,0", "water"], ["3,63,0", "water"], ["4,63,0", "water"]] as const;
  const runtime = await farmScene([STONE_HOE, { name: "wheat_seeds", count: 24 }, BUCKET], water);
  runtime.dropSources = WHEAT_SOURCES;
  const first = await farmStep(runtime, { ownHouses: undefined, requester: "Tester2" });
  assert.match(detailOf(first.result), /; it stays 3x3: the ring there is 1 water; it cannot grow, with 16 wheat_seeds left: they stay with you for later; no new farm was made \(a new one takes "beside" and "side" of a place of the room line\)$/u);
  assert.equal(runtime.plotRequests.length, 0);
  assert.notEqual(first.result.status === "done" && first.result.built, true);
  // The fake spends 8 more seeds on this tend; 24 again keeps 16 for the 5x5 that cannot be reached, so the guard runs.
  runtime.snapshot = { ...runtime.snapshot, inventory: [STONE_HOE, { name: "wheat_seeds", count: 24 }, BUCKET] };
  const next = await farmStep(runtime, { ownHouses: undefined, requester: "Tester2" });
  assert.equal(next.result.status, "done", JSON.stringify(next.result));
  assert.match(detailOf(next.result), /; it stays 3x3: the ring there is 1 water; it cannot grow, with 16 wheat_seeds left: they stay with you for later; no new farm was made/u);
  assert.equal(runtime.plotRequests.length, 0);
  assert.equal(builtRequests(runtime).length, 0);
});

test("under an order, a full farm with four farms in mind keeps its names and makes nothing", async () => {
  const farms = [other(13, 0, 9), other(0, 13, 9), other(13, 13, 9)];
  const runtime = await fullScene(undefined, farms);
  const { result } = await fullStep(runtime, [FULL, ...farms], { requester: "Tester2" });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /; you keep 4 farms in mind: tend those: wheat_seeds farm around 0 63 0, wheat_seeds farm around 13 63 0, wheat_seeds farm around 0 63 13, wheat_seeds farm around 13 63 13; farm with "beside" one's position and no "side" to tend it; no new farm was made$/u);
  assert.equal(runtime.plotRequests.length, 0);
});

test("a full farm's next farm left part-planted is never told as no new farm", async () => {
  const runtime = await fullScene([STONE_HOE, { name: "wheat_seeds", count: 3 }, BUCKET]);
  beforeSubmit(runtime, "tend_crops", 2, () => { runtime.tendSkipped = { "no wheat_seeds left": [{ x: 1, z: 13 }] }; });
  const { result } = await fullStep(runtime);
  assert.match(detailOf(result), /made a 3x3 wheat_seeds farm[^;]*, partly: /u);
  assert.doesNotMatch(detailOf(result), /no new farm/u);
});

test("n6 a 9x9 farm with no seeds left answers as its tend does, with nothing more", async () => {
  const runtime = await fullScene([STONE_HOE, BUCKET]);
  const { result } = await fullStep(runtime);
  assert.deepEqual(result, { status: "done", whole: true, detail: `tended your wheat_seeds farm around 0 63 0: 80 planted, 0 ripe, 0 farmland empty; ${NONE_MADE}` });
  assert.equal(runtime.submitted.length, 1);
});

// Spec 2026-12-26-l7-goal-end D1: the tend's `whole` does not cover the work the step did after it.
test("a full or grown farm's tend is not whole once the step goes on: a new farm made or refused, a ring grown or part done, a hoe still lacking", async () => {
  const rows: { name: string; inventory: { name: string; count: number }[]; size: number; told: RegExp; arrange?: (runtime: FakeRuntime) => void }[] = [
    { name: "a new farm refused for want of a bucket", inventory: [STONE_HOE, SEEDS], size: 9, told: /needs 1 bucket \(not carried\): fetch exactly those with get_items/u },
    { name: "a ring tended part done", inventory: [STONE_HOE, { name: "wheat_seeds", count: 40 }, BUCKET], size: 7, told: /; it stays 7x7 for now: the new ring was tended part done/u, arrange: (runtime) => beforeSubmit(runtime, "tend_crops", 2, () => { runtime.tendSkipped = { "unreachable: no path": [{ x: 4, z: 4 }] }; }) },
    { name: "a new farm made with the seeds left", inventory: [STONE_HOE, SEEDS, BUCKET], size: 9, told: /made a 3x3 wheat_seeds farm/u },
    { name: "a ring grown", inventory: [STONE_HOE, { name: "wheat_seeds", count: 40 }, BUCKET], size: 7, told: /; grew it to 9x9 /u },
    { name: "a ring left for want of a hoe", inventory: [SEEDS, BUCKET], size: 3, told: /with a hoe: get_items wooden_hoe 1/u },
  ];
  for (const { name, inventory, size, told, arrange } of rows) {
    const runtime = await fullScene(inventory);
    arrange?.(runtime);
    const { result } = await fullStep(runtime, [{ ...FULL, size }]);
    assert.match(detailOf(result), told, name);
    assert.equal(result.status === "done" ? result.whole : "not done", undefined, name);
  }
});

test("n7 the next step, standing on the new farm, tends the new farm", async () => {
  const runtime = await fullScene();
  const first = await fullStep(runtime);
  runtime.submitted.length = 0;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 13.5 } };
  runtime.tendAfter = { crops: { "wheat age 0": 8 }, emptyFarmland: 0, dryFarmland: 0, water: 1 };
  const { result } = await fullStep(runtime, [FULL, first.remembered.at(-1)!], { rememberFarm: () => undefined });
  assert.match(detailOf(result), /^tended your wheat_seeds farm around 0 63 13/u);
  const tend = tends(runtime)[0]!.input;
  assert.deepEqual([tend.x1, tend.z1, tend.x2, tend.z2], [-1, 12, 1, 14]);
});

test("n8c an old farm with no plot is only tended, at any size: never full, so no new farm", async () => {
  const old = await fullScene();
  // The bot has a home plot, and this farm was made before farms had one.
  old.areas = old.areas.filter((area) => area.plot?.kind !== "farm");
  const { result } = await fullStep(old);
  assert.deepEqual(result, { status: "done", whole: true, detail: `tended your wheat_seeds farm around 0 63 0: 80 planted, 0 ripe, 0 farmland empty; ${NONE_MADE}` });
  assert.equal(old.plotRequests.length, 0);
});

test("n9 an abort during the new farm's leveling says so and gives its plot and box back", async () => {
  const runtime = await fullScene();
  // One plant on the new field, so the leveling has a dig to be stopped at.
  runtime.world.set("1,64,14", "short_grass");
  const controller = new AbortController();
  beforeSubmit(runtime, "build_structure", 1, () => controller.abort());
  const { result, remembered } = await fullStep(runtime, [FULL], { signal: controller.signal });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /; making a new farm stopped$/u);
  const released = calls(runtime, "unprotect_region").map((call) => call.input.region_id);
  assert.equal(released.length, 3, "the leveling margin, the new box and the new plot");
  assert.equal(new Set(released).size, 3);
  assert.ok(runtime.areas.every((area) => area.max.z < 7), "nothing of the new farm is left protected");
  assert.equal(remembered.filter((farm) => farm.centre.z === NEW_CENTRE.z).length, 0);
});

test("n9b an abort while the growth of a full farm reads the land makes no new farm", async () => {
  const runtime = await fullScene();
  const controller = new AbortController();
  const read = runtime.protectedRegions.bind(runtime);
  runtime.protectedRegions = () => {
    if (tends(runtime).length === 1) controller.abort();
    return read();
  };
  const { result } = await fullStep(runtime, [FULL], { signal: controller.signal });
  // No new farm is even started: the tend's answer stands alone.
  assert.deepEqual(result, { status: "done", whole: true, detail: "tended your wheat_seeds farm around 0 63 0: 80 planted, 0 ripe, 0 farmland empty" });
  assert.equal(runtime.plotRequests.length, 0);
  assert.equal(runtime.submitted.length, 1);
});

test("n10 with four farms in mind no new one is made and none is pointed at for room: they are named", async () => {
  const farms = [other(13, 0, 9), other(0, 13, 9), other(13, 13, 9)];
  const runtime = await fullScene(undefined, farms);
  const { result } = await fullStep(runtime, [FULL, ...farms]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /; you keep 4 farms in mind: tend those: wheat_seeds farm around 0 63 0, wheat_seeds farm around 13 63 0, wheat_seeds farm around 0 63 13, wheat_seeds farm around 13 63 13; farm with "beside" one's position and no "side" to tend it; no new farm was made$/u);
  assert.equal(runtime.submitted.length, 1);
  // The next step, at one of them, tends that one.
  runtime.snapshot = { ...runtime.snapshot, position: { x: 13.5, y: 64, z: 2.5 } };
  const next = await fullStep(runtime, [FULL, ...farms]);
  assert.match(detailOf(next.result), /^tended your wheat_seeds farm around 13 63 0/u);
});
