// The column rule of the village wall (spec D2): what one column of the line is, read from the world.
import assert from "node:assert/strict";
import test from "node:test";
import { kindOf } from "../../../src/actions/view-blocks/view-blocks.js";
import { createFakeBot } from "../../../src/test-support/fake-bot/index.js";
import { tagsOf } from "../../../src/world/block-tags.js";
import type { PlotBox } from "../../../src/world/plots.ts";
import { areaKey, type BlockArea } from "../runtime-client.ts";
import { blockKindSchema } from "../runtime-blocks.ts";
import { FakeRuntime } from "../testing.ts";
import { box, home } from "./wall-fixtures.test.ts";
import { gateColumns } from "./wall-gates.ts";
import { type Column, columnKey, plotEdges, type Stretch, stretches, wallLine } from "./wall-line.ts";
import { level, type NotedCell, opensThrough, type StretchState, surveyGate, surveyInner, surveyStretch } from "./wall-survey.ts";

/** The top of the flat ground, and the rows a read covers: 4 below a plot's centre row (64) to 8 above (spec D5). */
const GROUND = 63;
const FLOOR = 60;
const CEILING = 72;

/** Every block name the tests place; each gets the runtime's own game data for 1.21.4. */
const NAMES = [
  "air", "dirt", "cobblestone", "oak_planks", "oak_log", "oak_leaves", "glass_pane", "oak_door", "farmland", "wheat",
  "oak_fence", "oak_fence_gate", "chest", "torch", "poppy", "short_grass", "lantern", "oak_sign", "oak_sapling", "water",
  "lava", "wall_torch", "kelp", "conduit",
];

const GAME = createFakeBot({ version: "1.21.4" }).bot;

/** The blocks the light stands as, from game data: those that drop a torch (the floor torch and the wall torch). */
const LIGHT = new Set(Object.values(GAME.registry.blocksByName).filter((block) => block.drops?.includes(GAME.registry.itemsByName["torch"]!.id)).map((block) => block.name));

/** A flat world of dirt up to {@link GROUND}, read as the runtime's box read answers it. */
class Terrain {
  readonly runtime = new FakeRuntime();

  constructor() {
    this.runtime.groundTop = GROUND;
    this.runtime.blockKindOverrides = Object.fromEntries(NAMES.map((name) => [name, blockKindSchema.parse({ ...kindOf(GAME, name), tags: [] })]));
    this.runtime.blockTags = Object.fromEntries(NAMES.map((name) => [name, tagsOf(name, "1.21.4")]));
  }

  put(column: Column, y: number, ...names: string[]): this {
    names.forEach((name, up) => this.runtime.world.set(areaKey(column.x, y + up, column.z), name));
    return this;
  }

  /** Makes the ground of each column end at `top`: dirt up to it, air above, over every row read. */
  ground(top: number, ...columns: readonly Column[]): this {
    for (const column of columns) for (let y = FLOOR; y <= CEILING; y += 1) this.put(column, y, y <= top ? "dirt" : "air");
    return this;
  }

  /** A read of the rows {@link FLOOR} to {@link CEILING} over the boxes and one column around them. */
  read(...boxes: readonly PlotBox[]): Promise<BlockArea> {
    return this.runtime.blocksIn(
      { x: Math.min(...boxes.map((b) => b.min.x)) - 1, y: FLOOR, z: Math.min(...boxes.map((b) => b.min.z)) - 1 },
      { x: Math.max(...boxes.map((b) => b.max.x)) + 1, y: CEILING, z: Math.max(...boxes.map((b) => b.max.z)) + 1 },
    );
  }
}

/** The land of the one-column tests, its column on the north side, that column's inside and outside neighbours. */
const LAND = [box(0, 0, 8, 8)];
const AT = { x: 4, z: 0 };
const IN = [{ x: 3, z: 1 }, { x: 4, z: 1 }, { x: 5, z: 1 }];
const OUT = [{ x: 3, z: -1 }, { x: 4, z: -1 }, { x: 5, z: -1 }];
const [IN_WEST, IN_MID] = [IN[0]!, IN[1]!];
/** A house box over the three inside neighbours, not over the column itself; and one over the column too. */
const HOUSE_INSIDE = box(3, 1, 5, 3);
const HOUSE_HERE = box(3, 0, 5, 3);

const one = (column: Column): Stretch => ({ id: `north ${columnKey(column)}`, side: "north", columns: [column] });

async function survey(world: Terrain, options: { foreign?: readonly PlotBox[]; houses?: readonly PlotBox[] } = {}): Promise<StretchState> {
  return surveyStretch(await world.read(...LAND), one(AT), LAND, wallLine(LAND), options.foreign ?? [], options.houses ?? [], LIGHT);
}

const cells = (...ys: number[]) => ys.map((y) => ({ x: AT.x, y, z: AT.z }));
const state = (part: Partial<StretchState>): StretchState => ({ id: "north 4,0", fill: [], clear: [], standing: [], gaps: [], unread: false, ...part });
const fill = (...ys: number[]) => state({ fill: cells(...ys) });
const standing = (bottom: number, top: number) => state({ standing: [{ ...AT, bottom, top }] });
const gap = (why: StretchState["gaps"][number]["why"], block?: string) => state({ gaps: [{ ...AT, why, ...(block !== undefined && { block }) }] });

/** One column case: the changes to the flat world, and what the survey of the column says. */
type Case = [name: string, build: (world: Terrain) => unknown, expected: StretchState];

/** Sinks the outside neighbours to `bed` and fills them with a fluid from there up to the flat ground's row. */
const flooded = (world: Terrain, bed: number, fluid = "water") => OUT.forEach((column) => world.ground(bed, column).put(column, bed + 1, ...Array<string>(GROUND - bed).fill(fluid)));

const HEIGHTS: Case[] = [
  ["flat ground is filled two high", () => {}, fill(64, 65)],
  ["a column one low with the outside two low is filled from its own top", (w) => w.ground(62, AT).ground(61, ...OUT), fill(63, 64, 65)],
  ["a column two below the inside is a drop, standing", (w) => w.ground(61, AT, ...OUT), standing(61, 61)],
  ["a column two below the inside is a drop with a level outside too", (w) => w.ground(61, AT), standing(61, 61)],
  ["a column two above the outside is standing", (w) => w.ground(61, ...OUT), standing(62, 63)],
  ["a one in one slope is not standing", (w) => w.ground(61, ...OUT).ground(62, AT), fill(63, 64, 65)],
  ["an outside two higher is filled four high", (w) => w.ground(65, ...OUT), fill(64, 65, 66, 67)],
  ["an outside three higher is too steep", (w) => w.ground(66, ...OUT), gap("steep")],
  ["the highest outside neighbour sets the height", (w) => w.ground(65, OUT[2]!), fill(64, 65, 66, 67)],
  ["a column with no ground in the rows read is steep", (w) => w.ground(FLOOR - 1, AT), gap("steep")],
  ["an inside neighbour with no ground in the rows read is steep", (w) => w.ground(FLOOR - 1, IN_MID), gap("steep")],
  ["an outside with no ground in the rows read is steep", (w) => w.ground(FLOOR - 1, ...OUT), gap("steep")],
  ["one outside neighbour below the rows read leaves the others to set the height", (w) => w.ground(FLOOR - 1, OUT[0]!), fill(64, 65)],
  ["a fill reaching the top row is read", (w) => w.ground(70, AT, ...IN, ...OUT), fill(71, 72)],
  ["a fill past the top row is steep", (w) => w.ground(71, AT, ...IN, ...OUT), gap("steep")],
  ["a built column two high is standing", (w) => w.put(AT, 64, "cobblestone", "cobblestone"), standing(64, 65)],
  ["a line neighbour a step up from outside, over a drop, is a stair: the column above it is filled", (w) => w.ground(61, ...OUT).ground(62, { x: 3, z: 0 }).ground(64, ...IN), fill(64, 65, 66)],
  ["a line neighbour a step up with no drop behind it is no stair: it is filled itself", (w) => w.ground(61, ...OUT).ground(62, { x: 3, z: 0 }), standing(62, 63)],
  ["a flight of stairs along the line: a stair two over this column's own outside still counts", (w) => w.ground(60, ...OUT).ground(61, { x: 2, z: -1 }, { x: 2, z: 0 }).ground(62, { x: 3, z: 0 }).ground(64, ...IN), fill(64, 65, 66)],
  ["built neighbours on the line change nothing", (w) => w.ground(65, { x: 3, z: 0 }, { x: 5, z: 0 }), fill(64, 65)],
  ["one inside neighbour two higher does not raise the fill or make a drop", (w) => w.ground(65, IN_MID), fill(64, 65)],
  ["three inside neighbours two higher make a drop", (w) => w.ground(65, ...IN), standing(63, 63)],
  ["a roof beside one inside neighbour raises nothing", (w) => w.put(IN_WEST, 66, "oak_planks"), fill(64, 65)],
  ["a pit three deep inside is filled as flat ground", (w) => w.ground(60, IN_MID), fill(64, 65)],
  ["a block floating over air is not the column's top", (w) => w.put(AT, 65, "cobblestone"), fill(64)],
  ["logs outside are no ground", (w) => OUT.forEach((c) => w.put(c, 64, "oak_log", "oak_log", "oak_log")), fill(64, 65)],
  ["leaves inside are no ground", (w) => IN.forEach((c) => w.put(c, 64, "oak_leaves", "oak_leaves")), fill(64, 65)],
  ["a trunk two high on the column is standing", (w) => w.put(AT, 64, "oak_log", "oak_log"), standing(64, 65)],
  ["water outside counts at its surface, so the column is filled", (w) => flooded(w, 61), fill(64, 65)],
  ["an outside of water with no ground in the rows read counts at its surface", (w) => flooded(w, FLOOR - 1), fill(64, 65)],
  ["water standing above the land outside raises the wall", (w) => w.put(AT, 64, "cobblestone", "cobblestone").put(OUT[1]!, 64, "water"), fill(66)],
  ["lava outside is no surface, so the column stands over the bed", (w) => flooded(w, 61, "lava"), standing(62, 63)],
  ["water on the inside neighbours is no ground", (w) => IN.forEach((c) => w.put(c, 64, "water", "water")), fill(64, 65)],
];

const CELLS: Case[] = [
  ["short grass is placed into, not cleared", (w) => w.put(AT, 64, "short_grass"), fill(64, 65)],
  ["a poppy is cleared first", (w) => w.put(AT, 64, "poppy"), state({ fill: cells(64, 65), clear: cells(64) })],
  ["the light block is cleared first", (w) => w.put(AT, 64, "torch"), state({ fill: cells(64, 65), clear: cells(64) })],
  ["the light on a wall is cleared first", (w) => w.put(AT, 64, "wall_torch"), state({ fill: cells(64, 65), clear: cells(64) })],
  ["kelp holds water and is no water: never placed into", (w) => w.put(AT, 64, "kelp"), gap("occupied", "kelp")],
  ["a conduit is never built on", (w) => w.put(AT, 64, "conduit"), gap("occupied", "conduit")],
  ["a lantern is never dug", (w) => w.put(AT, 64, "lantern"), gap("occupied", "lantern")],
  ["a sign is never dug", (w) => w.put(AT, 64, "oak_sign"), gap("occupied", "oak_sign")],
  ["a sapling is never dug", (w) => w.put(AT, 64, "oak_sapling"), gap("occupied", "oak_sapling")],
  ["a fence gets nothing on top", (w) => w.put(AT, 64, "oak_fence"), gap("occupied", "oak_fence")],
  ["a chest gets nothing on top", (w) => w.put(AT, 64, "chest"), gap("occupied", "chest")],
  ["farmland with a crop is kept", (w) => w.put(AT, 63, "farmland", "wheat"), gap("occupied", "farmland")],
  ["a poppy under a fence leaves the column whole", (w) => w.put(AT, 64, "poppy", "oak_fence"), gap("occupied", "oak_fence")],
  ["water one deep on the ground is filled", (w) => w.put(AT, 64, "water"), fill(64, 65)],
  ["water one deep in a hole is filled", (w) => w.ground(62, AT).put(AT, 63, "water"), fill(63, 64, 65)],
  ["water in a two deep hole is no drop", (w) => w.ground(61, AT).put(AT, 62, "water"), fill(62, 63, 64, 65)],
  ["water two deep stays open", (w) => w.ground(61, AT).put(AT, 62, "water", "water"), gap("water")],
  ["a raised column under water is still standing", (w) => w.ground(61, ...OUT).put(AT, 64, "water", "water"), standing(62, 63)],
  ["lava in a hole is no drop", (w) => w.ground(61, AT).put(AT, 62, "lava"), gap("lava")],
  ["lava above water stays open", (w) => w.put(AT, 64, "water", "lava"), gap("lava")],
  ["lava over an empty cell stays open", (w) => w.put(AT, 65, "lava"), gap("lava")],
  ["a block above the fill is a roof", (w) => w.put(AT, 66, "cobblestone"), gap("roofed")],
  ["a log above the fill is a roof", (w) => w.put(AT, 66, "oak_log"), gap("roofed")],
  ["a block in the top row is a roof", (w) => w.put(AT, CEILING, "cobblestone"), gap("roofed")],
  ["leaves above the fill are no roof", (w) => w.put(AT, 66, "oak_leaves"), fill(64, 65)],
  ["a door column under its roof is left", (w) => w.put(AT, 64, "oak_door", "oak_door", "oak_planks"), gap("roofed")],
  ["a window under its roof is left, nothing filled", (w) => w.put(AT, 64, "oak_planks", "glass_pane", "oak_planks"), gap("roofed")],
];

for (const [name, build, expected] of [...HEIGHTS, ...CELLS]) {
  test(`a column: ${name}`, async () => {
    const world = new Terrain();
    build(world);
    assert.deepEqual(await survey(world), expected);
  });
}

test("a house box's neighbours are left out of the inside ground", async () => {
  const world = new Terrain().ground(66, ...IN);
  // Counted, the roofs would be a drop; left out, the column has no inside neighbour and takes the outside's height.
  assert.deepEqual(await survey(world, { houses: [HOUSE_INSIDE] }), fill(64, 65));
});

test("a column two below the outside with no inside neighbour is no drop: it is filled four high", async () => {
  const world = new Terrain().ground(61, AT);
  assert.deepEqual(await survey(world, { houses: [HOUSE_INSIDE] }), fill(62, 63, 64, 65));
});

test("the land's outline is computed once for one land array, whatever is surveyed", async () => {
  let reads = 0;
  const counted: PlotBox = { max: LAND[0]!.max, get min() { reads += 1; return LAND[0]!.min; } };
  const land = [counted];
  const line = wallLine(land);
  const read = await new Terrain().read(...land);
  const isLevelAt = () => level(read, AT, land, line, [], []);
  reads = 0;
  isLevelAt();
  const once = reads;
  assert.ok(once > 0, "the first call reads the land");
  for (let call = 0; call < 6; call += 1) isLevelAt();
  surveyStretch(read, one(AT), land, line, [], [], LIGHT);
  surveyGate(read, AT, land, line, []);
  assert.equal(reads, once);
});

const HOUSE: Case[] = [
  ["a hole is a house gap, nothing filled or cleared", (w) => w.put(AT, 64, "poppy"), gap("house")],
  ["a column with no ground in the rows read is a house gap", (w) => w.ground(FLOOR - 1, AT), gap("house")],
  ["a wall two high is standing", (w) => w.put(AT, 64, "oak_planks", "oak_planks"), standing(64, 65)],
];

for (const [name, build, expected] of HOUSE) {
  test(`a column in a house box: ${name}`, async () => {
    const world = new Terrain();
    build(world);
    assert.deepEqual(await survey(world, { houses: [HOUSE_HERE] }), expected);
  });
}

test("a column in a foreign row is taken, built or not", async () => {
  const world = new Terrain();
  const foreign = [box(4, -2, 6, 0)];
  assert.deepEqual(await survey(world, { foreign }), gap("taken"));
  world.put(AT, 64, "cobblestone", "cobblestone");
  assert.deepEqual(await survey(world, { foreign }), gap("taken"));
});

for (const [name, column] of [["of the column", AT], ["of an inside neighbour", IN_MID], ["of an outside neighbour", OUT[1]!]] as const) {
  test(`an unread cell ${name} leaves the column unread, nothing filled`, async () => {
    const world = new Terrain().put(column, 66, "unloaded");
    assert.deepEqual(await survey(world), state({ unread: true }));
  });
}

test("a column the read does not cover is unread", async () => {
  const read = await new Terrain().read(box(0, 4, 8, 8));
  assert.deepEqual(surveyStretch(read, one(AT), LAND, wallLine(LAND), [], [], LIGHT), state({ unread: true }));
});

test("a read of nothing leaves the column unread", () => {
  const nothing = { blocks: new Map(), kinds: {} };
  assert.deepEqual(surveyStretch(nothing, one(AT), LAND, wallLine(LAND), [], [], LIGHT), state({ unread: true }));
  assert.deepEqual(surveyGate(nothing, AT, LAND, wallLine(LAND), []), { state: "unread" });
  assert.deepEqual(surveyInner(nothing, RUN, EDGES), { barriers: [], unread: true });
});

test("one column taken does not stop the other columns of the stretch", async () => {
  const stretch: Stretch = { id: "north 3,0", side: "north", columns: [{ x: 3, z: 0 }, AT] };
  const read = await new Terrain().read(...LAND);
  const got = surveyStretch(read, stretch, LAND, wallLine(LAND), [box(3, -1, 3, 0)], [], LIGHT);
  assert.deepEqual(got, state({ id: "north 3,0", fill: cells(64, 65), gaps: [{ x: 3, z: 0, why: "taken" }] }));
});

/** Surveys every stretch of the land's line over one read. */
async function surveyLine(world: Terrain, land: readonly PlotBox[]): Promise<StretchState[]> {
  const read = await world.read(...land);
  const line = wallLine(land);
  return stretches(land, line, []).map((stretch) => surveyStretch(read, stretch, land, line, [], [], LIGHT));
}

const SHAPES: [name: string, land: PlotBox[]][] = [
  ["one plot with its outer corners", [box(0, 0, 8, 8)]],
  ["an L with its concave corner", [box(0, 0, 10, 10), box(11, 0, 20, 4)]],
  ["two plots a column apart", [box(0, 0, 6, 6), box(8, 0, 14, 6)]],
  ["two plots two columns apart", [box(0, 0, 6, 6), box(9, 0, 15, 6)]],
  ["a strip with no inside column", [box(0, 0, 1, 6)]],
];

for (const [name, land] of SHAPES) {
  test(`${name}: every column is filled once, then stands`, async () => {
    const world = new Terrain();
    const first = await surveyLine(world, land);
    const filled = first.flatMap((s) => s.fill);
    assert.deepEqual(filled.map((c) => `${columnKey(c)},${c.y}`).sort(), wallLine(land).flatMap((c) => [`${columnKey(c)},64`, `${columnKey(c)},65`]).sort());
    assert.deepEqual(await surveyLine(world, land), first);
    for (const cell of filled) world.put(cell, cell.y, "cobblestone");
    const built = await surveyLine(world, land);
    assert.deepEqual(built.flatMap((s) => [...s.fill, ...s.gaps, ...s.clear]), []);
    assert.equal(built.flatMap((s) => s.standing).length, wallLine(land).length);
    assert.deepEqual(await surveyLine(world, land), built);
  });
}

test("an outer corner's one inside neighbour is its inside ground", async () => {
  const corner = { x: 0, z: 0 };
  const read = await new Terrain().ground(65, { x: 1, z: 1 }).read(...LAND);
  assert.deepEqual(surveyStretch(read, one(corner), LAND, wallLine(LAND), [], [], LIGHT).standing, [{ ...corner, bottom: 63, top: 63 }]);
});

test("a concave corner reads the outside it touches by a diagonal only", async () => {
  const land = [box(0, 0, 10, 10), box(11, 0, 20, 4)];
  const corner = { x: 10, z: 4 };
  const read = await new Terrain().ground(61, { x: 11, z: 5 }).read(...land);
  assert.deepEqual(surveyStretch(read, one(corner), land, wallLine(land), [], [], LIGHT).standing, [{ ...corner, bottom: 62, top: 63 }]);
});

test("an old wall two high on the inner edge beside the line raises nothing", async () => {
  const land = [box(0, 0, 8, 8), box(9, 0, 17, 8)];
  const world = new Terrain();
  for (let z = 1; z <= 7; z += 1) for (const x of [8, 9]) world.put({ x, z }, 64, "cobblestone", "cobblestone");
  const read = await world.read(...land);
  for (const column of [{ x: 7, z: 0 }, { x: 8, z: 0 }, { x: 9, z: 0 }]) {
    const got = surveyStretch(read, one(column), land, wallLine(land), [], [], LIGHT);
    assert.deepEqual(got.fill, [{ x: column.x, y: 64, z: 0 }, { x: column.x, y: 65, z: 0 }], columnKey(column));
    assert.deepEqual(got.standing, [], columnKey(column));
  }
});

async function isLevel(build: (world: Terrain) => unknown, options: { foreign?: readonly PlotBox[]; houses?: readonly PlotBox[] } = {}): Promise<boolean> {
  const world = new Terrain();
  build(world);
  return level(await world.read(...LAND), AT, LAND, wallLine(LAND), options.foreign ?? [], options.houses ?? []);
}

test("level: flat dry ground with two free cells, short grass included", async () => {
  assert.equal(await isLevel(() => {}), true);
  assert.equal(await isLevel((w) => w.put(AT, 64, "short_grass")), true);
});

const NOT_LEVEL: [name: string, build: (world: Terrain) => unknown, options?: { foreign?: PlotBox[]; houses?: PlotBox[] }][] = [
  ["a higher inside", (w) => w.ground(64, ...IN)],
  ["a lower inside neighbour", (w) => w.ground(62, IN_MID)],
  ["a higher outside", (w) => w.ground(64, OUT[0]!)],
  ["a higher column", (w) => w.ground(64, AT)],
  ["water outside over a lower ground", (w) => flooded(w, 61)],
  ["one free cell only", (w) => w.put(AT, 65, "cobblestone")],
  ["a block in the first cell", (w) => w.put(AT, 64, "torch")],
  ["water in a free cell", (w) => w.put(AT, 65, "water")],
  ["a house box holding the column", () => {}, { houses: [HOUSE_HERE] }],
  ["a foreign row holding the column", () => {}, { foreign: [box(4, 0, 4, 0)] }],
  ["an unread cell", (w) => w.put(AT, 64, "unloaded")],
];

for (const [name, build, options] of NOT_LEVEL) {
  test(`level: not with ${name}`, async () => {
    assert.equal(await isLevel(build, options), false);
  });
}

test("a house column takes no gate: the gate goes to the plot's edge beside the house", async () => {
  const origin = { x: 0, y: 64, z: 0 };
  const house = box(11, -2, 15, 2);
  const land = [home(origin), house];
  const line = wallLine(land);
  const read = await new Terrain().read(...land);
  const gate = (houses: readonly PlotBox[]) => gateColumns({
    boxes: land, line, doors: [{ x: 14, z: 0 }], wanting: [], standing: [], barriers: new Set(), homeDoor: { x: 0, z: 0 },
    levels: new Set(line.filter((column) => level(read, column, land, line, [], houses)).map(columnKey)),
  }).map((g) => g.id);
  assert.equal(level(read, { x: 15, z: 0 }, land, line, [], [house]), false);
  assert.deepEqual(gate([house]), ["gate east 10,-3"]);
  assert.deepEqual(gate([]), ["gate east 15,0"]);
});

async function gateState(build: (world: Terrain) => unknown) {
  const world = new Terrain();
  build(world);
  return surveyGate(await world.read(...LAND), AT, LAND, wallLine(LAND), []);
}

test("a gate: a fence gate stands at its row", async () => {
  // Shut or open is a block state: the box read carries the name alone.
  assert.deepEqual(await gateState((w) => w.put(AT, 64, "oak_fence_gate")), { state: "standing", y: 64 });
});

test("a gate: a door or air is missing, at the row above the ground", async () => {
  assert.deepEqual(await gateState((w) => w.put(AT, 64, "oak_door", "oak_door")), { state: "missing", y: 64 });
  assert.deepEqual(await gateState(() => {}), { state: "missing", y: 64 });
});

test("a gate: a missing one goes on the column's own top, not on an overhang above it", async () => {
  assert.deepEqual(await gateState((w) => w.put(AT, 68, "cobblestone")), { state: "missing", y: 64 });
  assert.deepEqual(await gateState((w) => w.put(AT, 64, "oak_leaves")), { state: "missing", y: 65 });
});

test("a gate: a column with no ground in the rows read is missing at no row", async () => {
  assert.deepEqual(await gateState((w) => w.ground(FLOOR - 1, AT)), { state: "missing" });
});

test("a gate: water outside does not stand in for ground, so a gate with no ground outside is missing at no row", async () => {
  assert.deepEqual(await gateState((w) => flooded(w, FLOOR - 1)), { state: "missing" });
});

test("a gate: an unloaded or uncovered column is unread", async () => {
  assert.deepEqual(await gateState((w) => w.put(AT, 68, "unloaded")), { state: "unread" });
  assert.deepEqual(await gateState((w) => w.put(IN_MID, 68, "unloaded")), { state: "unread" });
  assert.deepEqual(surveyGate(await new Terrain().read(box(0, 4, 8, 8)), AT, LAND, wallLine(LAND), []), { state: "unread" });
});

/** Two plots side by side, and columns of the shared, inner edge: x 8 of the west plot and x 9 of the east one. */
const PAIR = [box(0, 0, 8, 8), box(9, 0, 17, 8)];
const EDGES = new Set(plotEdges(PAIR).map(columnKey));
const RUN = [{ x: 8, z: 3 }, { x: 8, z: 4 }];

async function inner(build: (world: Terrain) => unknown, run: readonly Column[] = RUN) {
  const world = new Terrain();
  build(world);
  const got = surveyInner(await world.read(...PAIR), run, EDGES);
  return { barriers: got.barriers.map(columnKey), unread: got.unread };
}

/** A run read whole, with these barriers. */
const read = (...barriers: string[]) => ({ barriers, unread: false });

const walled = (world: Terrain, ...columns: readonly Column[]) => columns.forEach((column) => world.put(column, 64, "cobblestone", "cobblestone"));

test("an inner run: a standing old wall is a barrier, both of a double wall", async () => {
  assert.deepEqual(await inner((w) => walled(w, ...RUN)), read("8,3", "8,4"));
  const double = [...RUN, { x: 9, z: 3 }, { x: 9, z: 4 }];
  assert.deepEqual(await inner((w) => walled(w, ...double), double), read("8,3", "8,4", "9,3", "9,4"));
});

test("an inner run: water lying beside an old wall leaves it a barrier", async () => {
  const flood = (w: Terrain) => [2, 3, 4, 5].forEach((z) => w.put({ x: 7, z }, 64, "water"));
  assert.deepEqual(await inner((w) => { walled(w, ...RUN); flood(w); }), read("8,3", "8,4"));
});

test("an inner run: bare ground and a wall one high are no barrier", async () => {
  assert.deepEqual(await inner(() => {}), read());
  assert.deepEqual(await inner((w) => RUN.forEach((c) => w.put(c, 64, "cobblestone"))), read());
});

test("an inner run: a standing fence gate is an opening", async () => {
  // The ground beside it is two lower, so without the gate the column would be a barrier.
  const lower = (w: Terrain) => w.ground(61, { x: 7, z: 3 });
  assert.deepEqual(await inner((w) => lower(w), [RUN[0]!]), read("8,3"));
  assert.deepEqual(await inner((w) => lower(w).put(RUN[0]!, 64, "oak_fence_gate"), [RUN[0]!]), read());
});

test("an inner run: other plot edge columns do not set the ground it is measured from", async () => {
  assert.deepEqual(await inner((w) => w.ground(61, { x: 9, z: 3 })), read());
});

test("an inner run: a column with no ground is no barrier", async () => {
  assert.deepEqual(await inner((w) => w.ground(FLOOR - 1, ...RUN)), read());
});

test("an inner run: an unloaded column or neighbour leaves the run unread", async () => {
  assert.deepEqual(await inner((w) => { walled(w, ...RUN); w.put(RUN[0]!, 70, "unloaded"); }), { barriers: ["8,4"], unread: true });
  assert.deepEqual(await inner((w) => w.put({ x: 7, z: 3 }, 70, "unloaded"), [RUN[0]!]), { barriers: [], unread: true });
  assert.deepEqual(surveyInner(await new Terrain().read(box(0, 0, 3, 3)), RUN, EDGES), { barriers: [], unread: true });
});

/** The noted cells of the walled column AT: two cobblestones the bot placed. */
const NOTED_WALL: NotedCell[] = [{ x: 4, y: 64, z: 0, block: "cobblestone" }, { x: 4, y: 65, z: 0, block: "cobblestone" }];

/** The neighbours of AT, all on the flat ground 63 (the column's own ground), and the read that covers them. */
const BESIDE_AT = [{ x: 3, z: 0 }, { x: 5, z: 0 }, { x: 4, z: -1 }, { x: 4, z: 1 }];

/** The neighbour keys AT opens onto, sorted, over a world built by `build`, with `noted` the cells the bot placed. */
async function opensOf(build: (world: Terrain) => void, noted: readonly NotedCell[] = NOTED_WALL): Promise<string[]> {
  const world = new Terrain().ground(GROUND, AT, ...BESIDE_AT);
  build(world);
  return [...opensThrough(await world.read(box(2, -2, 6, 2)), AT, noted)].sort();
}

/** Each opensThrough case: the world (`build`), the cells the bot noted (default NOTED_WALL), and the neighbours AT opens onto. */
const OPENS_CASES: ReadonlyArray<readonly [string, (world: Terrain) => void, readonly NotedCell[] | undefined, string[]]> = [
  ["a walled column opens onto each neighbour with the same ground and two free cells", (w) => walled(w, AT), undefined, ["3,0", "4,-1", "4,1", "5,0"]],
  ["a block above the noted wall that no note covers keeps the column closed", (w) => { walled(w, AT); w.put(AT, 66, "cobblestone"); }, undefined, []],
  ["a wall cell that no note covers is not dug", (w) => walled(w, AT), [NOTED_WALL[1]!], []],
  ["a wall cell that holds another block than its note is not dug", (w) => { walled(w, AT); w.put(AT, 65, "oak_planks"); }, undefined, []],
  ["a neighbour walled two high is left out of the set", (w) => { walled(w, AT); walled(w, { x: 3, z: 0 }); }, undefined, ["4,-1", "4,1", "5,0"]],
  ["a wall cell under the noted one that is gone keeps the column closed (the gate's lowest cell must stand on ground)", (w) => { walled(w, AT); w.put(AT, 64, "air"); }, undefined, []],
  ["a player's block on the column or on a neighbour's cells above the wall keeps them closed", (w) => { walled(w, AT); for (const c of [AT, { x: 3, z: 0 }, { x: 5, z: 0 }]) w.put(c, 67, "oak_planks"); }, undefined, []],
  ["a fence in the column's upper cell keeps the column closed", (w) => { walled(w, AT); w.put(AT, 65, "oak_fence"); }, undefined, []],
  ["a fence in a neighbour's lower cell leaves that neighbour out", (w) => { walled(w, AT); w.put({ x: 3, z: 0 }, 64, "oak_fence"); }, undefined, ["4,-1", "4,1", "5,0"]],
  ["a fence in a neighbour's upper cell leaves that neighbour out", (w) => { walled(w, AT); w.put({ x: 5, z: 0 }, 65, "oak_fence"); }, undefined, ["3,0", "4,-1", "4,1"]],
];

test("opensThrough: a walled column opens onto a neighbour only with the same ground, two free cells, and its held cells on that ground", async () => {
  for (const [label, build, noted, expected] of OPENS_CASES) assert.deepEqual(await opensOf(build, noted), expected, label);
});
