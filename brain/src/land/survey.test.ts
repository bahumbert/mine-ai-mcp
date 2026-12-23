import assert from "node:assert/strict";
import test from "node:test";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { columnKey, type SurfaceArea } from "../runtime-types.ts";
import { FakeRuntime } from "../testing.ts";
import { buildLevel } from "./build-level.ts";
import { roomLine } from "./places.ts";
import { landNear, ownPlots, type Plot } from "./plots.ts";
import { countSpot, estimateSpot, levelWorkAt, SURVEY_TILES } from "./spot-work.ts";
import { LandSurvey, LAND_COUNTS } from "./survey.ts";
import { levelWork } from "../building/terrain.ts";
import { planLevelFor } from "../skills/level-zone.ts";

const DIM = "minecraft:overworld";
const ORIGIN: Position = { x: 0, y: 64, z: 0 };

/**
 * Columns of the zone a `kind` at `centre` covers: `solidTop` the height of the solid top (the column's `groundY` is one
 * above it), `wet` the columns whose water lies one row above the ground.
 */
function columnsFor(kind: "farm" | "pen", centre: Position, solidTop: (x: number, z: number) => number, wet: ReadonlySet<string> = new Set()): SurfaceArea {
  const zone = buildLevel(kind, centre, 9).zone;
  const columns = new Map<string, { groundY: number; surfaceY: number; topY: number; wet: boolean; lava: boolean; tree: boolean }>();
  for (let x = zone.minX; x <= zone.maxX; x += 1) for (let z = zone.minZ; z <= zone.maxZ; z += 1) {
    const top = solidTop(x, z);
    const isWet = wet.has(columnKey(x, z));
    columns.set(columnKey(x, z), { groundY: top + 1, surfaceY: isWet ? top + 2 : top + 1, topY: top, wet: isWet, lava: false, tree: false });
  }
  return columns;
}

/** The farm of the a2 example (plan 2026-12-21-land-plots-w2, amendment a2): water at 65 in the middle, x -4..-2 one row lower. */
function a2Columns(centre: Position): SurfaceArea {
  const water = new Set([columnKey(centre.x, centre.z)]);
  return columnsFor("farm", centre, (x) => (x - centre.x >= -4 && x - centre.x <= -2 ? 64 : 65), water);
}

const FARM_CENTRE: Position = { x: 0, y: 65, z: 0 };

test("a farm whose soil lies one row under the water keeps its ground (a2): 0 at 66, 31 at 67, the level of 66 kept", () => {
  const columns = a2Columns(FARM_CENTRE);
  assert.equal(levelWorkAt("farm", FARM_CENTRE, columns, 66), 0);
  assert.equal(levelWorkAt("farm", FARM_CENTRE, columns, 67), 31);
  assert.deepEqual(estimateSpot("farm", FARM_CENTRE, columns), { level: 66, work: 0 });
});

test("a pen spot's estimate is unchanged by the farm's lower rule: the 3 columns one row lower fill 1 each (39 of 13 x 13)", () => {
  const centre: Position = { x: 0, y: 64, z: 0 };
  const columns = columnsFor("pen", centre, (x) => (x <= -4 ? 64 : 65));
  assert.equal(levelWorkAt("pen", centre, columns, 66), 39);
});

test("a hill of 9 columns (x -4) one row higher is dug one block each, and its 4 side cells beside the water filled (9 + 4 = 13)", () => {
  const columns = columnsFor("farm", FARM_CENTRE, (x) => (x <= -4 ? 65 : 63));
  assert.deepEqual(estimateSpot("farm", FARM_CENTRE, columns), { level: 65, work: 13 });
});

test("a pit one row deep in 3 columns (x -4..-2, 27 of the farm's 81) fills one block each: 27 at the level 64", () => {
  const columns = columnsFor("farm", FARM_CENTRE, (x) => (x <= -2 ? 61 : 63));
  assert.deepEqual(estimateSpot("farm", FARM_CENTRE, columns), { level: 64, work: 27 });
});

test("a spot with an unloaded column is not estimated", () => {
  const columns = new Map(columnsFor("farm", FARM_CENTRE, () => 63));
  columns.set(columnKey(1, 1), null);
  assert.equal(estimateSpot("farm", FARM_CENTRE, columns), null);
});

/** A survey's land of the fake: the home at the origin (the plot rows the fake seeds), judged for `kind` standing at the origin. */
async function judgedHome(runtime: FakeRuntime, kind: "farm" | "pen" = "farm"): Promise<{ survey: LandSurvey; land: readonly Plot[]; landId: number }> {
  runtime.seedLand({ home: ORIGIN });
  const areas: readonly ProtectedArea[] = await runtime.protectedRegions();
  const land = landNear(ownPlots(areas, "self", DIM), ORIGIN);
  const survey = new LandSurvey();
  await survey.judge(kind, runtime, land, areas, ORIGIN, "self");
  return { survey, land, landId: land[0]!.landId };
}

test("a flat place is 0 work: every counted place of a flat home is listed with work 0", async () => {
  const runtime = new FakeRuntime();
  const { survey, landId } = await judgedHome(runtime);
  const counted = survey.work("farm", landId).filter((row) => "spot" in row);
  assert.ok(counted.length > 0);
  assert.ok(counted.every((row) => "spot" in row && row.work === 0));
});

test("ground the levelling cannot take (stone on the water's row) is left out: no counted east place", async () => {
  const runtime = new FakeRuntime();
  for (let x = 13; x <= 21; x += 1) for (let z = -12; z <= 12; z += 1) runtime.world.set(`${x},63,${z}`, "stone");
  const { survey, landId } = await judgedHome(runtime);
  const rows = survey.work("farm", landId);
  // Left out: the east place has no counted spot and, with six places counted, no unread row either.
  assert.equal(rows.filter((row) => row.side === "east").length, 0);
});

test("work() never reads the world: the view reads stay the same", async () => {
  const runtime = new FakeRuntime();
  const { survey, landId } = await judgedHome(runtime);
  const before = { ...runtime.viewReads };
  survey.work("farm", landId);
  survey.work("pen", landId);
  assert.deepEqual(runtime.viewReads, before);
});

/** A land as an earlier run left it, judged for a farm by a new survey, the bot standing at `standing`. */
async function judgedLand(runtime: FakeRuntime, seed: Parameters<FakeRuntime["seedLand"]>[0], standing: Position = ORIGIN): Promise<{ survey: LandSurvey; land: readonly Plot[]; areas: readonly ProtectedArea[]; landId: number; judge: () => Promise<void> }> {
  runtime.seedLand(seed);
  const areas: readonly ProtectedArea[] = await runtime.protectedRegions();
  const land = landNear(ownPlots(areas, "self", DIM), ORIGIN);
  const survey = new LandSurvey();
  const judge = () => survey.judge("farm", runtime, land, areas, standing, "self");
  await judge();
  return { survey, land, areas, landId: land[0]!.landId, judge };
}

/** The farm spots (`x,z`) whose level read ran, in order: one read per count (two when it floats). */
function countedSpots(runtime: FakeRuntime): string[] {
  const spots: string[] = [];
  const read = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max) => {
    // The level read of a 9 x 9 farm starts one column outside its zone: 5 from the spot.
    spots.push(`${min.x + 5},${min.z + 5}`);
    return read(min, max);
  };
  return spots;
}

/** Fills the box with `name` (every bound inclusive). */
function fill(runtime: FakeRuntime, name: string, x: readonly [number, number], y: readonly [number, number], z: readonly [number, number]): void {
  for (let i = x[0]; i <= x[1]; i += 1) for (let j = y[0]; j <= y[1]; j += 1) for (let k = z[0]; k <= z[1]; k += 1) runtime.world.set(`${i},${j},${k}`, name);
}

const HOME_AND_PEN = { home: ORIGIN, pens: [{ x: 18, y: 64, z: 3 }] } as const;
/** The home and three pens on it: 12 places for a farm. */
const FOUR_PLOTS = { home: ORIGIN, pens: [{ x: 9, y: 64, z: 0 }, { x: 0, y: 64, z: 9 }, { x: -9, y: 64, z: 0 }] } as const;

test("the second plot's places are judged against it: a hill east of the pen is 58 blocks, west of the home is flat", async () => {
  const runtime = new FakeRuntime();
  // 3 high over x 28..30: every spot east of the pen (x 32) digs 54 and fills its 4 side cells with its water one row up.
  fill(runtime, "dirt", [28, 30], [64, 66], [-8, 14]);
  // Tom's box over the south: 9 places are left, all counted.
  runtime.areas.push({ regionId: 99, label: "Tom's", owner: "Tom", min: { x: -40, y: 60, z: 15 }, max: { x: 40, y: 70, z: 40 }, dimension: DIM });
  const { survey, landId } = await judgedLand(runtime, HOME_AND_PEN);
  const rows = survey.work("farm", landId);
  const eastOfPen = rows.find((row) => row.beside.kind === "pen" && row.side === "east");
  const westOfHome = rows.find((row) => row.beside.kind === "home" && row.side === "west");
  assert.ok(eastOfPen !== undefined && "spot" in eastOfPen);
  assert.equal(eastOfPen.spot.x, 32);
  assert.equal(eastOfPen.work, 58);
  assert.ok(westOfHome !== undefined && "spot" in westOfHome);
  assert.equal(westOfHome.work, 0);
});

test("a spot two places hold is counted once, and both places carry it", async () => {
  const runtime = new FakeRuntime();
  const counts = countedSpots(runtime);
  const standing: Position = { x: 17, y: 64, z: -11 };
  const { survey, landId } = await judgedLand(runtime, HOME_AND_PEN, standing);
  assert.equal(counts.filter((spot) => spot === "17,-11").length, 1);
  const holding = survey.work("farm", landId).filter((row) => "spot" in row && row.spot.x === 17 && row.spot.z === -11);
  assert.deepEqual(holding.map((row) => `${row.side} of ${row.beside.kind}`).sort(), ["north of pen", "north-east of home"]);
});

test("a place gets its own best spot counted, also when a spot it shares was already counted", async () => {
  const runtime = new FakeRuntime();
  const counts = countedSpots(runtime);
  // (17,-11) is the nearest spot north of the pen, counted in the first round; the home's north-east has nearer ones.
  const { survey, landId } = await judgedLand(runtime, HOME_AND_PEN, { x: 10, y: 64, z: -20 });
  const northEast = survey.work("farm", landId).find((row) => row.beside.kind === "home" && row.side === "north-east");
  assert.ok(northEast !== undefined && "spot" in northEast);
  assert.deepEqual([northEast.spot.x, northEast.spot.z], [10, -17]);
  assert.ok(counts.includes("17,-11"));
});

test("a place whose levelling floats after the re-read is left out", async () => {
  const runtime = new FakeRuntime();
  const read = runtime.blocksIn.bind(runtime);
  // The ground east of the home is dug away between the surface read and the counts: nothing solid to fill against.
  runtime.blocksIn = async (min, max) => {
    const area = await read(min, max);
    return min.x >= 12 && min.z >= -12 && min.z <= 2 ? { ...area, blocks: new Map([...area.blocks.keys()].map((key) => [key, "air"])) } : area;
  };
  const { survey, landId } = await judgedLand(runtime, { home: ORIGIN });
  assert.equal(survey.work("farm", landId).filter((row) => row.side === "east").length, 0);
  assert.equal(survey.judged("farm", { x: 17, y: 63, z: 0 }), false);
});

test("a place whose every spot lies half on unloaded ground is unread, and has no spot", async () => {
  const runtime = new FakeRuntime();
  for (let x = 16; x <= 31; x += 1) for (let z = -32; z <= 31; z += 1) runtime.unloadedCells.add(`${x},63,${z}`);
  const { survey, landId, land } = await judgedLand(runtime, { home: ORIGIN });
  const east = survey.work("farm", landId).find((row) => row.side === "east");
  assert.ok(east !== undefined && "unread" in east);
  assert.equal(survey.spotOf("farm", { beside: land[0]!, side: "east" }), null);
});

test("the place beside a pond counts its fill: 27 water cells", async () => {
  const runtime = new FakeRuntime();
  fill(runtime, "water", [19, 21], [63, 63], [-24, 24]);
  const { survey, landId } = await judgedLand(runtime, { home: ORIGIN });
  const east = survey.work("farm", landId).find((row) => row.side === "east");
  assert.ok(east !== undefined && "spot" in east);
  assert.equal(east.work, 27);
});

test("a place keeps its spot of least work, the nearest of those", async () => {
  const runtime = new FakeRuntime();
  // A 2-high column at (21, 4): in the zone of the east spots with z 0..7, so z -1 is the nearest clean one to z 0.
  fill(runtime, "dirt", [21, 21], [64, 65], [4, 4]);
  const { survey, landId } = await judgedLand(runtime, { home: ORIGIN }, { x: 30, y: 64, z: 0 });
  const east = survey.work("farm", landId).find((row) => row.side === "east");
  assert.ok(east !== undefined && "spot" in east);
  assert.deepEqual([east.spot.x, east.spot.z, east.work], [17, -1, 0]);
});

test("the place of least estimate is counted first, whichever plot it is beside", async () => {
  const runtime = new FakeRuntime();
  // 2-high bumps over every zone beside the home: only spots east of the pen (x 32) have an estimate of 0.
  for (let x = -27; x <= 27; x += 3) for (let z = -27; z <= 27; z += 3) fill(runtime, "dirt", [x, x], [64, 65], [z, z]);
  const counts = countedSpots(runtime);
  await judgedLand(runtime, HOME_AND_PEN);
  assert.equal(counts[0]!.split(",")[0], "32", `first count at ${counts[0]}`);
});

test("a farm's estimate ties keep the lower row: 4 raised columns cost 4 at both levels", () => {
  const raised = new Set(["-4,-4", "-4,4", "4,-4", "4,4"]);
  const columns = columnsFor("farm", FARM_CENTRE, (x, z) => (raised.has(`${x},${z}`) ? 64 : 63));
  assert.deepEqual([levelWorkAt("farm", FARM_CENTRE, columns, 64), levelWorkAt("farm", FARM_CENTRE, columns, 65)], [4, 4]);
  assert.deepEqual(estimateSpot("farm", FARM_CENTRE, columns), { level: 64, work: 4 });
});

test("ten stone places and one dirt place: the first judge lists the dirt place unread and stays stale, the second counts it", async () => {
  const runtime = new FakeRuntime();
  fill(runtime, "stone", [-32, 31], [63, 63], [-32, 31]);
  // Dirt under the zones of the north-west spots of the last pen only (the 12th place in the rounds order).
  fill(runtime, "dirt", [-27, -19], [63, 63], [-18, -2]);
  fill(runtime, "dirt", [-27, -13], [63, 63], [-18, -10]);
  const counts = countedSpots(runtime);
  const { survey, landId, land, judge } = await judgedLand(runtime, FOUR_PLOTS);
  const northWest = () => survey.work("farm", landId).find((row) => row.beside.regionId === land[3]!.regionId && row.side === "north-west");
  assert.ok("unread" in northWest()!);
  assert.equal(survey.isStale("farm", landId), true);
  const first = new Set(counts);
  counts.length = 0;
  await judge();
  const row = northWest();
  assert.ok(row !== undefined && "spot" in row);
  assert.equal(row.work, 0);
  assert.deepEqual(counts.filter((spot) => first.has(spot)), []);
});

test("ground no farm takes: once every place was tried the survey is not stale, and one judge spends its 10 counts (plan 2026-12-22-level6-d-fixes-brain Task B6)", async () => {
  const runtime = new FakeRuntime();
  fill(runtime, "stone", [-32, 31], [63, 63], [-32, 31]);
  const { survey, landId } = await judgedLand(runtime, { home: ORIGIN });
  assert.equal(survey.isStale("farm", landId), false);
  assert.equal(runtime.viewReads.box, LAND_COUNTS);
});

test("a home with stone or water on all sides lists no place after two judges (plan 2026-12-22-level6-d-fixes-brain Task B6)", async () => {
  for (const name of ["stone", "water"] as const) {
    const runtime = new FakeRuntime();
    fill(runtime, name, [-32, 31], [63, 63], [-32, 31]);
    const { survey, landId, judge } = await judgedLand(runtime, { home: ORIGIN });
    await judge();
    assert.deepEqual(survey.work("farm", landId), [], name);
  }
});

test("a tree column digs down from its top, and liquid at or above the level counts twice", () => {
  const flat = new Map(columnsFor("farm", FARM_CENTRE, () => 63));
  // A tree of top 68 on the ground at 63: cells 64 to 68 are dug.
  flat.set(columnKey(-4, -4), { groundY: 64, surfaceY: 64, topY: 68, wet: false, lava: false, tree: true });
  assert.equal(levelWorkAt("farm", FARM_CENTRE, flat, 64), 5);
  // Lava two rows deep over the ground (cells 64 and 65): each filled, then dug.
  flat.set(columnKey(4, 4), { groundY: 64, surfaceY: 66, topY: 65, wet: false, lava: true, tree: false });
  assert.equal(levelWorkAt("farm", FARM_CENTRE, flat, 64), 9);
});

for (const [kind, centre] of [["farm", { x: 0, y: 63, z: 0 }], ["pen", { x: 0, y: 64, z: 0 }]] as const) {
  test(`a ${kind} spot with lava at its feet row is no counted spot: countSpot is null, and water there still counts (B2 T4)`, async () => {
    const lava = new FakeRuntime();
    lava.world.set("1,64,1", "lava");
    assert.equal(await countSpot(lava, kind, centre, undefined), null);
    const water = new FakeRuntime();
    water.world.set("1,64,1", "water");
    assert.equal(typeof (await countSpot(water, kind, centre, undefined)), "number");
  });
}

test("a place past the 10th has a spot that is not judged", async () => {
  const runtime = new FakeRuntime();
  const { survey, land } = await judgedLand(runtime, FOUR_PLOTS);
  assert.equal(survey.spotOf("farm", { beside: land[3]!, side: "north-west" })?.judged, false);
  assert.equal(survey.spotOf("farm", { beside: land[0]!, side: "north" })?.judged, true);
});

// A lone home has 8 places (8 counts and 2 leftovers); a bigger land costs no more counts.
for (const [plots, seed] of [["a lone home", { home: ORIGIN }], ["4 plots", FOUR_PLOTS], ["10 plots", { home: ORIGIN, pens: [9, 18, 27, 36, 45, 54, 63, 72, 81].map((x) => ({ x, y: 64, z: 0 })) }]] as const) {
  test(`${plots}: LAND_COUNTS counts, at most SURVEY_TILES surface reads`, async () => {
    const runtime = new FakeRuntime();
    await judgedLand(runtime, seed);
    assert.equal(runtime.viewReads.box, LAND_COUNTS);
    assert.ok(runtime.viewReads.surface <= SURVEY_TILES);
  });
}

test("the tiles between far plots that no spot touches are not read: the far plot's places are judged", async () => {
  const runtime = new FakeRuntime();
  const { survey, land } = await judgedLand(runtime, { home: ORIGIN, pens: [{ x: 700, y: 64, z: 0 }] });
  assert.ok(runtime.viewReads.surface <= SURVEY_TILES);
  assert.notEqual(survey.spotOf("farm", { beside: land[1]!, side: "east" }), null);
});

test("a land over more than 9 tiles reads the 9 nearest the bot: a place wholly outside them is unread", async () => {
  const runtime = new FakeRuntime();
  const pens = [200, 400, 600, 800, 1000, 1200, 1400].map((x) => ({ x, y: 64, z: 0 }));
  const { survey, landId, land } = await judgedLand(runtime, { home: ORIGIN, pens });
  assert.equal(runtime.viewReads.surface, SURVEY_TILES);
  const far = survey.work("farm", landId).filter((row) => row.beside.regionId === land.at(-1)!.regionId);
  assert.ok(far.length > 0 && far.every((row) => "unread" in row));
});

test("home, farm and pen on flat ground: the line names all three", async () => {
  const runtime = new FakeRuntime();
  const { survey, landId, land } = await judgedLand(runtime, { ...HOME_AND_PEN, farms: [{ x: 0, y: 63, z: 17 }] });
  const line = roomLine("farm", land, survey.work("farm", landId)) ?? "";
  for (const name of ["of your home", "of your farm", "of your pen"]) assert.ok(line.includes(name), line);
});

test("work() of another land is empty", async () => {
  const runtime = new FakeRuntime();
  const { survey, landId } = await judgedHome(runtime);
  assert.ok(survey.work("farm", landId).length > 0);
  assert.deepEqual(survey.work("farm", landId + 1000), []);
});

test("heldSpot: a spot is held when every place it lies in is held, and not when none lies there", async () => {
  const runtime = new FakeRuntime();
  const { survey, land } = await judgedLand(runtime, HOME_AND_PEN);
  const shared: Position = { x: 17, y: 64, z: -11 };
  assert.equal(survey.heldSpot("farm", land, shared), false);
  // A spot of the home's north-east place only, one of the two places `shared` lies in: `shared` is not held by it.
  const homeOnly: Position = { x: 8, y: 64, z: -17 };
  survey.hold("farm", land, homeOnly);
  assert.equal(survey.heldSpot("farm", land, homeOnly), true);
  assert.equal(survey.heldSpot("farm", land, shared), false);
  survey.hold("farm", land, shared);
  assert.equal(survey.heldSpot("farm", land, shared), true);
  // No place of the land lies at this centre: not held.
  assert.equal(survey.heldSpot("farm", land, { x: 200, y: 64, z: 200 }), false);
});

test("a counted spot is judged, spotOf gives it with judged true, and judged() finds its centre", async () => {
  const runtime = new FakeRuntime();
  const { survey, landId, land } = await judgedHome(runtime);
  const row = survey.work("farm", landId).find((entry) => "spot" in entry);
  assert.ok(row !== undefined && "spot" in row);
  assert.equal(survey.judged("farm", row.spot), true);
  const place = { beside: land[0]!, side: row.side };
  assert.deepEqual(survey.spotOf("farm", place), { spot: row.spot, judged: true });
});

/**
 * The a2 world of plan 2026-12-21-land-plots-w2 (Task 4b-1, the terrain tests' farm one row up: water at 65, the level 66) at
 * `centre`: the zone's west three columns (x -4..-2) lie at 64 (dirt to 64, air above: one row under the water's row), the
 * rest of the zone at 65 (dirt to 65), the water at the middle; the ground outside the zone is dirt to 63 (a walk-in step).
 */
async function a2World(centre: Position): Promise<{ readonly runtime: FakeRuntime; readonly work: number | null }> {
  const runtime = new FakeRuntime();
  for (let x = centre.x - 4; x <= centre.x + 4; x += 1) for (let z = centre.z - 4; z <= centre.z + 4; z += 1) {
    const west = x - centre.x >= -4 && x - centre.x <= -2;
    const top = west ? 64 : 65;
    for (let y = 63; y <= top; y += 1) runtime.world.set(`${x},${y},${z}`, "dirt");
    for (let y = top + 1; y <= 65; y += 1) runtime.world.delete(`${x},${y},${z}`);
  }
  runtime.world.set(`${centre.x},65,${centre.z}`, "water");
  const built = buildLevel("farm", centre, 9);
  const counted = await planLevelFor(runtime, built.zone, built.level, built.options);
  return { runtime, work: levelWork(counted.plan, counted.area) };
}

test("the a2 world's work at its level is 0 at the origin and off it: the lowered west columns, the water's x and z not swapped", async () => {
  const origin = await a2World({ x: 0, y: 65, z: 0 });
  assert.equal(origin.work, 0);
  // (2, 0): the swapped water (0, 2) puts side cells (0, 1) and (0, 3) into the lowered band, so a swap changes the work.
  const off = await a2World({ x: 2, y: 65, z: 0 });
  assert.equal(off.work, 0);
});
