// Tests the home hint's site survey: the chunks a bot has seen, ranked from its own bot data, with no walk.
import test from "node:test";
import assert from "node:assert/strict";
import { recordChunk, temporaryBotData } from "../../../src/test-support/bot-data.js";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { SqlBotData } from "../../../src/bot-data/sql-bot-data.js";
import { plotBox } from "../../../src/world/plots.ts";
import { homeSitesSql } from "../bot-data-sql.ts";
import { nearOthersZone } from "../land/plots.ts";
import { FakeRuntime } from "../testing.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { siteBox } from "./house-site.ts";
import { DIG_ROLE } from "./blueprint.ts";
import { planTemplate, siteAt, styleOrDefault } from "./plan.ts";
import { houseStands } from "./house-standing.ts";
import { classicTemplate, starterFor } from "./templates.ts";
import { HomeSurvey, SURVEY_CACHE_MS, homeHere, homeSites, type HomeSite } from "./site-survey.ts";

interface Ground { readonly groundY?: number; readonly spread?: number; readonly wet?: number; readonly lava?: number; readonly trees?: number }

/** One explored chunk of `dimension` with its ground row (the defaults: ground 64, flat, dry, no lava, no trees). */
function seedChunk(data: SqlBotData, chunk: { readonly x: number; readonly z: number; readonly dimension?: string } & Ground): void {
  // The scan and its ground row go to the world file, the bot's sighting to its own file: the bot reads them through its views.
  recordChunk(data, { dimension: chunk.dimension, chunkX: chunk.x, chunkZ: chunk.z, ground: { groundY: chunk.groundY ?? 64, spread: chunk.spread ?? 0, wet: chunk.wet ?? 0, lava: chunk.lava ?? 0, trees: chunk.trees ?? 0 } });
}

/** A brain runtime whose bot-data queries run on the real schema, with the bot at `position`. */
function surveyRuntime(data: SqlBotData, position: Position = { x: 8, y: 64, z: 8 }): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.queryBotData = async (sql) => data.transaction((database) => database.prepare(sql).all().map((row) => Object.values(row).map(Number)));
  runtime.snapshot = { ...runtime.snapshot, position };
  return runtime;
}

const style = styleOrDefault(undefined);
/** The box of the style family's starter at `door`, facing away from `toward` as `build` plans it (north when none). */
const starterBoxAt = (door: Position, toward: Position | null) => siteBox(planTemplate(starterFor(style.family)!, siteAt(door, toward)));
const doorOf = (site: HomeSite) => [site.door.x, site.door.y, site.door.z];

/** A built house at `door`: the north-facing starter's walls at both heights, filled with cobblestone. */
function buildHouseAt(runtime: FakeRuntime, door: Position): void {
  const plan = planTemplate(starterFor(style.family)!, siteAt(door, null), {}, {}, [], { door: false, sign: false });
  for (const cell of plan.cells) {
    if (cell.role !== DIG_ROLE && (cell.y === door.y || cell.y === door.y + 1)) runtime.world.set(`${cell.x},${cell.y},${cell.z}`, "cobblestone");
  }
}

test("sites rank by explored bad neighbours, then flatness, trees and distance; a wet site is last", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 1, z: 0, wet: 5 });
  seedChunk(data, { x: 1, z: 1, spread: 2 });
  seedChunk(data, { x: 2, z: 0, trees: 9 });
  seedChunk(data, { x: 9, z: 0 });
  const runtime = surveyRuntime(data);
  const sites = await homeSites(runtime, runtime.snapshot, [], style, "self", 4);
  // Explored bad neighbours (known minus room): the far open chunk has no explored neighbour (0); the sloped chunk (1, 1) and the
  // treed chunk (2, 0) each have the wet chunk (1, 0) as a bad one (1). Then the flatter one first (spread 0 before 2), then fewest
  // trees; the wet chunk ranks last whatever its room.
  assert.deepEqual(sites.map(doorOf), [[9 * 16 + 8, 64, 5], [2 * 16 + 8, 64, 5], [1 * 16 + 8, 64, 1 * 16 + 5], [1 * 16 + 8, 64, 5]]);
  assert.deepEqual(sites.map((site) => [site.spread, site.wet, site.trees]), [[0, 0, 0], [0, 0, 9], [2, 0, 0], [0, 5, 0]]);
});

test("the door sits at the chunk's local (8, 5) and the house box stays in the window", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: -6, z: 124, groundY: 70 });
  const runtime = surveyRuntime(data, { x: -88, y: 70, z: 1989 });
  const [site] = await homeSites(runtime, runtime.snapshot, [], style, "self");
  assert.deepEqual(doorOf(site!), [-88, 70, 1989]);
  const box = starterBoxAt(site!.door, null);
  // The chunk's local 3..12 on x and z: x -93..-84, z 1987..1996.
  assert.ok(box.min.x >= -93 && box.max.x <= -84, `x ${box.min.x}..${box.max.x} leaves the window`);
  assert.ok(box.min.z >= 1987 && box.max.z <= 1996, `z ${box.min.z}..${box.max.z} leaves the window`);
});

test("a site whose north-facing box overlaps a protected area is dropped; one overlapping only a box facing the bot is kept", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 0, z: 0 });
  const runtime = surveyRuntime(data);
  const door = { x: 8, y: 64, z: 5 };
  const north = starterBoxAt(door, null);
  const south = starterBoxAt(door, { x: door.x, y: door.y, z: door.z + 10 });
  // The areas are the bot's own (`self`): only their boxes count here, not the home plot another player's area would block.
  const area = (min: Position, max: Position): ProtectedArea => ({ regionId: 1, label: "house", owner: "self", min, max });
  assert.deepEqual(await homeSites(runtime, runtime.snapshot, [area(north.min, north.max)], style, "self"), []);
  // A cell of the south-facing box that the north-facing one does not cover.
  let cell: Position | null = null;
  for (let x = south.min.x; x <= south.max.x && cell === null; x += 1) {
    for (let y = south.min.y; y <= south.max.y && cell === null; y += 1) {
      for (let z = south.min.z; z <= south.max.z && cell === null; z += 1) {
        const inNorth = x >= north.min.x && x <= north.max.x && y >= north.min.y && y <= north.max.y && z >= north.min.z && z <= north.max.z;
        if (!inNorth) cell = { x, y, z };
      }
    }
  }
  assert.notEqual(cell, null, "the south box lies inside the north box: the test has no cell to use");
  assert.equal((await homeSites(runtime, runtime.snapshot, [area(cell!, cell!)], style, "self")).length, 1);
  // The survey is read only for the small-home hint (review 2026-12-24 level6-fixes s5 S1): a cell behind the starter's box,
  // which a normal house's box would cover, keeps the site.
  const behind = { x: door.x, y: door.y, z: siteBox(planTemplate(classicTemplate(style.id, "small")!, siteAt(door, null))).max.z };
  assert.ok(behind.z > north.max.z, "precondition: the cell is behind the starter's box");
  assert.equal((await homeSites(runtime, runtime.snapshot, [area(behind, behind)], style, "self")).length, 1);
});

test("a nether area over the same columns as a site drops no overworld site; an overworld one and an area with no dimension still drop it (plan 2026-12-23-collab-s3-warehouse Task 6b)", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 0, z: 0 });
  const runtime = surveyRuntime(data);
  const door = { x: 8, y: 64, z: 5 };
  const north = starterBoxAt(door, null);
  const area = (dimension?: string): ProtectedArea => ({ regionId: 1, label: "house", owner: "self", min: north.min, max: north.max, ...(dimension === undefined ? {} : { dimension }) });
  assert.equal((await homeSites(runtime, runtime.snapshot, [area("minecraft:the_nether")], style, "self")).length, 1);
  assert.deepEqual(await homeSites(runtime, runtime.snapshot, [area("minecraft:overworld")], style, "self"), []);
  assert.deepEqual(await homeSites(runtime, runtime.snapshot, [area()], style, "self"), []);
});

test("a site is dropped when its 9 x 9 starter plot overlaps a home plot: 14 blocks off a normal home, kept at 15 (spec 2026-12-24-small-homes D7)", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 0, z: 0 });
  const runtime = surveyRuntime(data);
  const door = { x: 8, y: 64, z: 5 };
  // A normal home's 21 x 21 plot west of the site's door, the house boxes apart: the two plots overlap at 14 blocks, only touch at 15.
  const homeAt = (blocks: number): ProtectedArea => {
    const centre = { x: door.x - blocks, y: door.y, z: door.z };
    return { regionId: 1, label: "home", owner: "self", min: plotBox("home", centre).min, max: plotBox("home", centre).max, plot: { kind: "home", centre }, landId: null };
  };
  const listed = async (blocks: number) => (await homeSites(runtime, runtime.snapshot, [homeAt(blocks)], style, "self")).map(doorOf);
  assert.deepEqual(await listed(15), [[8, 64, 5]]);
  assert.deepEqual(await listed(14), []);
  // What the home hint reads, through the runtime's protected regions.
  runtime.protectedRegions = async () => [homeAt(15)];
  assert.deepEqual((await new HomeSurvey(() => {}).sites(runtime, runtime.snapshot, style, "self")).sites.map(doorOf), [[8, 64, 5]]);
});

test("a spot with a house on it is no site: with a house at the first of three rows, homeSites returns the other two", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  for (let x = 1; x <= 3; x += 1) seedChunk(data, { x, z: 0 });
  const runtime = surveyRuntime(data);
  assert.deepEqual((await homeSites(runtime, runtime.snapshot, [], style, "self")).map(doorOf), [[24, 64, 5], [40, 64, 5], [56, 64, 5]], "no house: the three rows");
  buildHouseAt(runtime, { x: 24, y: 64, z: 5 });
  assert.deepEqual((await homeSites(runtime, runtime.snapshot, [], style, "self")).map(doorOf), [[40, 64, 5], [56, 64, 5]]);
});

test("a house that appears after a cached read is marked, and the next read names another spot", async (t) => {
  using _timers = createFakeClock({ mode: "mocked" }).install();
  const data = temporaryBotData({ closeAfter: t });
  for (let x = 1; x <= 3; x += 1) seedChunk(data, { x, z: 0 });
  const runtime = surveyRuntime(data);
  const survey = new HomeSurvey(() => {});
  assert.deepEqual((await survey.sites(runtime, runtime.snapshot, style, "self")).sites.map(doorOf), [[24, 64, 5], [40, 64, 5], [56, 64, 5]]);
  const door = { x: 24, y: 64, z: 5 };
  buildHouseAt(runtime, door);
  assert.equal(await houseStands(runtime, runtime.snapshot.dimension, door), true, "the house is seen and marked");
  const after = (await survey.sites(runtime, runtime.snapshot, style, "self")).sites.map(doorOf);
  assert.equal(after.some((site) => site[0] === door.x && site[2] === door.z), false, "the house's spot is no longer named");
  assert.deepEqual(after, [[40, 64, 5], [56, 64, 5]], "only the two other seeded rows remain");
});

test("among equally dry, flat and treeless ground the nearer chunk comes first", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  // The far chunk's key ("overworld|-9|0") sorts before the near one's ("overworld|2|1"), so a scan without a distance key returns it first.
  seedChunk(data, { x: -9, z: 0 });
  seedChunk(data, { x: 2, z: 1 });
  const runtime = surveyRuntime(data);
  const sites = await homeSites(runtime, runtime.snapshot, [], style, "self");
  assert.deepEqual(sites.map(doorOf), [[2 * 16 + 8, 64, 1 * 16 + 5], [-9 * 16 + 8, 64, 5]]);
});

test("the limit keeps the best few; one read holds at most 64 rows", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  for (let x = 1; x <= 5; x += 1) seedChunk(data, { x, z: 0 });
  const runtime = surveyRuntime(data);
  // Every chunk here has no explored bad neighbour (0), so the nearer comes first: chunk 1 is the bot's neighbour.
  assert.deepEqual((await homeSites(runtime, runtime.snapshot, [], style, "self", 4)).map(doorOf), [[24, 64, 5], [40, 64, 5], [56, 64, 5], [72, 64, 5]]);
  assert.deepEqual((await homeSites(runtime, runtime.snapshot, [], style, "self")).map(doorOf), [[24, 64, 5], [40, 64, 5], [56, 64, 5]], "the default limit is 3");

  // A 9 x 9 grid of chunks, all inside the radius: the read takes the 64 nearest, so the farthest chunk, (8, 8), is past it.
  const grid = temporaryBotData({ closeAfter: t });
  for (let x = 0; x <= 8; x += 1) for (let z = 0; z <= 8; z += 1) seedChunk(grid, { x, z });
  const gridRuntime = surveyRuntime(grid);
  const many = await homeSites(gridRuntime, gridRuntime.snapshot, [], style, "self", 100);
  assert.equal(many.length, 64);
  assert.equal(many.some((site) => site.door.x === 8 * 16 + 8 && site.door.z === 8 * 16 + 5), false, "corner chunk (8, 8), the farthest, is past the read");
});

test("no site in another dimension or with lava", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 1, z: 0, dimension: "the_nether" });
  seedChunk(data, { x: 2, z: 0, lava: 1 });
  seedChunk(data, { x: 3, z: 0 });
  const runtime = surveyRuntime(data);
  const sites = await homeSites(runtime, runtime.snapshot, [], style, "self");
  assert.deepEqual(sites.map(doorOf), [[3 * 16 + 8, 64, 5]]);
});

test("the radius bound: a chunk middle exactly SURVEY_RADIUS away is kept, one chunk farther is not", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  // The bot at (8, 8): chunk 16 of x has its middle 256 blocks east; chunk 17 has it 272 (chunk middles are 16 apart).
  // Chunk (16, 1) is off-axis: its middle is 256 east and 16 south, 256.5 blocks, so a radius of 257 would keep it (65 792 > 65 536).
  seedChunk(data, { x: 16, z: 0 });
  seedChunk(data, { x: 16, z: 1 });
  seedChunk(data, { x: 17, z: 0 });
  const runtime = surveyRuntime(data);
  const sites = await homeSites(runtime, runtime.snapshot, [], style, "self");
  assert.deepEqual(sites.map(doorOf), [[16 * 16 + 8, 64, 5]]);
});

test("the site cache keeps one read for under 60 s and under 16 blocks of walking, and reads again past either", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  let reads = 0;
  const runtime = surveyRuntime(temporaryBotData({ closeAfter: t }));
  runtime.queryBotData = async (sql) => {
    // One survey read runs a sites query (ORDER BY) and a here query: count the sites query, once per read.
    if (sql.includes("ORDER BY")) reads += 1;
    return [];
  };
  const at = (x: number) => ({ ...runtime.snapshot, position: { x, y: 64, z: 8 } });
  const survey = new HomeSurvey(() => {});
  await survey.sites(runtime, runtime.snapshot, style, "self");
  await clock.advance(59_999);
  await survey.sites(runtime, runtime.snapshot, style, "self");
  assert.equal(reads, 1, "59 999 ms: cached");
  await clock.advance(1);
  await survey.sites(runtime, runtime.snapshot, style, "self");
  assert.equal(reads, 2, "60 000 ms: read again");
  await survey.sites(runtime, at(8 + 15), style, "self");
  assert.equal(reads, 2, "15 blocks from the read: cached");
  await survey.sites(runtime, at(8 + 16), style, "self");
  assert.equal(reads, 3, "16 blocks from the read: read again");
});

test("a throwing survey read gives no sites and is logged once for a streak of failures", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const logs: string[] = [];
  const runtime = surveyRuntime(temporaryBotData({ closeAfter: t }));
  runtime.queryBotData = async () => {
    throw new Error("database is locked");
  };
  const survey = new HomeSurvey((line) => logs.push(line));
  assert.deepEqual(await survey.sites(runtime, runtime.snapshot, style, "self"), { sites: [], here: null });
  await clock.advance(SURVEY_CACHE_MS);
  assert.deepEqual(await survey.sites(runtime, runtime.snapshot, style, "self"), { sites: [], here: null });
  assert.equal(logs.length, 1, logs.join("\n"));
});

test("the cache re-reads when the bot changes dimension within 60 s", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 1, z: 0 });
  seedChunk(data, { x: 2, z: 0, dimension: "the_nether" });
  const runtime = surveyRuntime(data);
  const survey = new HomeSurvey(() => {});
  assert.deepEqual((await survey.sites(runtime, runtime.snapshot, style, "self")).sites.map(doorOf), [[24, 64, 5]]);
  await clock.advance(1);
  const nether = { ...runtime.snapshot, dimension: "minecraft:the_nether" };
  assert.deepEqual((await survey.sites(runtime, nether, style, "self")).sites.map(doorOf), [[40, 64, 5]], "the Nether bot gets Nether sites, not the overworld's");
});

test("the cache re-reads when a move's partner is named or gone within 60 s", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 1, z: 0 });
  const runtime = surveyRuntime(data);
  runtime.areas.push(aylaHome({ x: 50, y: 64, z: 8 }));
  const survey = new HomeSurvey(() => {});
  const sites = async (partner?: string) => (await survey.sites(runtime, runtime.snapshot, style, "Tom", partner)).sites.map(doorOf);
  assert.deepEqual(await sites(), [], "too near Ayla's land");
  assert.deepEqual(await sites("Ayla"), [[24, 64, 5]], "beside the partner");
  assert.deepEqual(await sites(), []);
});

// Room to grow: the dry explored neighbours whose ground lies within 4 blocks of the site's (a plains neighbour counts,
// a slope's does not). Unexplored neighbours are unknown, not bad.
const neighbours = (x: number, z: number): [number, number][] =>
  [[x - 1, z - 1], [x, z - 1], [x + 1, z - 1], [x - 1, z], [x + 1, z], [x - 1, z + 1], [x, z + 1], [x + 1, z + 1]];
const siteAtChunk = (sites: readonly HomeSite[], x: number, z: number) => sites.find((site) => site.door.x === x * 16 + 8 && site.door.z === z * 16 + 5);

test("a flat site at a mountain's foot ranks after a flat site in a plain", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  // The foot, nearer to the bot: flat and dry, two flat neighbours, six on the slope 26 blocks up.
  seedChunk(data, { x: 1, z: 0 });
  seedChunk(data, { x: 2, z: 0 });
  seedChunk(data, { x: 1, z: 1 });
  for (const [x, z] of neighbours(1, 0).filter(([nx, nz]) => !(nx === 2 && nz === 0) && !(nx === 1 && nz === 1))) seedChunk(data, { x, z, groundY: 90 });
  // The plain, farther away: flat and dry with eight flat neighbours.
  seedChunk(data, { x: 9, z: 0 });
  for (const [x, z] of neighbours(9, 0)) seedChunk(data, { x, z });
  const runtime = surveyRuntime(data);
  const sites = await homeSites(runtime, runtime.snapshot, [], style, "self", 100);
  const foot = siteAtChunk(sites, 1, 0)!;
  const plain = siteAtChunk(sites, 9, 0)!;
  assert.equal(foot.room, 2, "two flat dry neighbours on the foot");
  assert.equal(plain.room, 8, "eight flat dry neighbours in the plain");
  assert.ok(sites.indexOf(plain) < sites.indexOf(foot), "the plain ranks before the foot, though the foot is nearer");
});

test("a wet site still ranks after a dry one, whatever its room (regression guard: passes on the old order too)", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 1, z: 0 });
  seedChunk(data, { x: 9, z: 0, wet: 5 });
  for (const [x, z] of neighbours(9, 0)) seedChunk(data, { x, z });
  const runtime = surveyRuntime(data);
  const sites = await homeSites(runtime, runtime.snapshot, [], style, "self", 100);
  assert.ok(sites.indexOf(siteAtChunk(sites, 1, 0)!) < sites.indexOf(siteAtChunk(sites, 9, 0)!), "the dry site first");
});

test("an unexplored neighbour counts as unknown, not as bad: 5 dry neighbours explored, 3 unexplored", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 5, z: 0 });
  for (const [x, z] of neighbours(5, 0).slice(3, 8)) seedChunk(data, { x, z });
  const runtime = surveyRuntime(data);
  const site = siteAtChunk(await homeSites(runtime, runtime.snapshot, [], style, "self", 100), 5, 0)!;
  assert.equal(site.room, 5, "the five explored dry neighbours are room");
  assert.equal(site.known, 5, "the three unexplored neighbours are not known");
});

test("here is judged the same way: room and known around the bot's own chunk", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 0, z: 0 });
  seedChunk(data, { x: 1, z: 0 });
  seedChunk(data, { x: 0, z: 1 });
  seedChunk(data, { x: -1, z: 0 });
  seedChunk(data, { x: 1, z: 1, wet: 3 });
  const runtime = surveyRuntime(data);
  assert.deepEqual(await homeHere(runtime, runtime.snapshot), { room: 3, known: 4 });
  const bare = surveyRuntime(data, { x: 200, y: 64, z: 200 });
  assert.equal(await homeHere(bare, bare.snapshot), null, "an unexplored own chunk has no here");
});

// The room bounds, each on both sides: a neighbour counts when it is dry, lava-free, in the overworld, its spread at most 4
// and its ground within 4 blocks of the site's. Each row: the neighbour east of the site; the site is room 1 or 0 by the row.
const BOUND_ROWS: readonly { readonly name: string; readonly neighbour: Ground & { readonly dimension?: string }; readonly room: number; readonly known: number }[] = [
  { name: "a ground 4 blocks up counts", neighbour: { groundY: 68 }, room: 1, known: 1 },
  { name: "a ground 5 blocks up does not", neighbour: { groundY: 69 }, room: 0, known: 1 },
  { name: "a ground 4 blocks down counts", neighbour: { groundY: 60 }, room: 1, known: 1 },
  { name: "a ground 5 blocks down does not", neighbour: { groundY: 59 }, room: 0, known: 1 },
  { name: "a spread of 4 counts", neighbour: { spread: 4 }, room: 1, known: 1 },
  { name: "a spread of 5 does not", neighbour: { spread: 5 }, room: 0, known: 1 },
  { name: "a wet column does not", neighbour: { wet: 1 }, room: 0, known: 1 },
  { name: "a lava column does not", neighbour: { lava: 1 }, room: 0, known: 1 },
  { name: "a neighbour in another dimension is not a neighbour", neighbour: { dimension: "the_nether" }, room: 0, known: 0 },
];
for (const [cx, cz] of [[5, 5], [-5, -5]] as const) {
  for (const row of BOUND_ROWS) {
    test(`room bounds at chunk (${cx}, ${cz}): ${row.name}`, async (t) => {
      const data = temporaryBotData({ closeAfter: t });
      seedChunk(data, { x: cx, z: cz });
      seedChunk(data, { x: cx + 1, z: cz, ...row.neighbour });
      const runtime = surveyRuntime(data, { x: cx * 16 + 8, y: 64, z: cz * 16 + 8 });
      const site = siteAtChunk(await homeSites(runtime, runtime.snapshot, [], style, "self", 100), cx, cz);
      assert.ok(site, "the site is listed");
      assert.equal(site.room, row.room, "room");
      assert.equal(site.known, row.known, "known");
    });
  }
}

/** Ayla's home plot row around `centre`: a base of others to any other bot. */
function aylaHome(centre: Position): ProtectedArea {
  const { min, max } = plotBox("home", centre);
  return { regionId: 1, label: "home", owner: "Ayla", min, max, plot: { kind: "home", centre }, landId: 1 };
}

test("homeSitesSql leaves out a door 70 blocks from a land's edge and keeps one 71 blocks away, on x and on z, as nearOthersZone says", async (t) => {
  // Chunk (5, 0) has its door at (88, 64, 5); chunk (0, 5) at (8, 64, 85).
  for (const [chunk, boxAt] of [
    [{ x: 5, z: 0 }, (away: number) => ({ min: { x: 0, y: 60, z: -6 }, max: { x: 88 - away, y: 70, z: 6 } })],
    [{ x: 0, z: 5 }, (away: number) => ({ min: { x: -6, y: 60, z: 0 }, max: { x: 6, y: 70, z: 85 - away } })],
    // The box east, then south, of the door: the statement's lower bound at its limit.
    [{ x: 5, z: 0 }, (away: number) => ({ min: { x: 88 + away, y: 60, z: -6 }, max: { x: 108 + away, y: 70, z: 6 } })],
    [{ x: 0, z: 5 }, (away: number) => ({ min: { x: -6, y: 60, z: 85 + away }, max: { x: 6, y: 70, z: 105 + away } })],
  ] as const) {
    const data = temporaryBotData({ closeAfter: t });
    seedChunk(data, chunk);
    const runtime = surveyRuntime(data);
    const door = { x: chunk.x * 16 + 8, y: 64, z: chunk.z * 16 + 5 };
    for (const [away, kept] of [[70, 0], [71, 1]] as const) {
      const closed = boxAt(away);
      const rows = await runtime.queryBotData(homeSitesSql(runtime.snapshot.position, 256, "overworld", 64, [closed])!);
      assert.equal(rows.length, kept, `${away} from the edge`);
      const base: ProtectedArea = { regionId: 1, label: "home", owner: "Ayla", seen: true, ...closed };
      assert.equal(nearOthersZone([base], plotBox("home", door)).length, 1 - kept, `nearOthersZone at ${away}`);
    }
  }
});

test("a survey of 100 better chunks all beside another's land still lists the one outside it", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  // Ayla's home at (88, 88): doors x 8..168 and z 8..168 are too close, chunks 0..9 by 1..10.
  for (let x = 0; x < 10; x += 1) for (let z = 1; z <= 10; z += 1) seedChunk(data, { x, z });
  seedChunk(data, { x: 12, z: 1, spread: 2 });
  const runtime = surveyRuntime(data);
  const sites = await homeSites(runtime, runtime.snapshot, [aylaHome({ x: 88, y: 64, z: 88 })], style, "Tom");
  assert.deepEqual(sites.map(doorOf), [[12 * 16 + 8, 64, 1 * 16 + 5]]);
});

test("a row the query let through is checked again: a site too close to another's land is not listed", async () => {
  const runtime = new FakeRuntime();
  runtime.queryBotData = async () => [[5, 0, 64, 0, 0, 0, 0, 0]];
  const near = aylaHome({ x: 18, y: 64, z: 5 });
  assert.deepEqual(await homeSites(runtime, runtime.snapshot, [near], style, "Tom"), []);
  // Her own land is no base of hers, nor is land of another dimension.
  assert.equal((await homeSites(runtime, runtime.snapshot, [{ ...near, owner: "Tom" }], style, "Tom")).length, 1);
  assert.equal((await homeSites(runtime, runtime.snapshot, [{ ...near, dimension: "the_nether" }], style, "Tom")).length, 1);
});
