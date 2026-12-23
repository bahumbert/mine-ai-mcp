// Site choice among the spots of a pen's plot: the flat test of an unjudged spot, a judged spot's level, the facing toward the land.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox, type PlotKind } from "../../../src/world/plots.ts";
import { plotPlaces } from "../land/places.ts";
import type { Plot } from "../land/plots.ts";
import { areaKey, type BlockArea, type Position, type ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { FACING_VECTOR, type Facing } from "./blueprint.ts";
import { planPen, type PenPlan } from "./pen.ts";
import { choosePenSite, penFacing, penSitesBox, penSpotsReadBox, supportsStay } from "./pen-site.ts";

const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const key = ({ x, y, z }: Position): string => `${x},${y},${z}`;
const plotAt = (kind: PlotKind, centre: Position, regionId: number): Plot => ({ regionId, kind, centre, landId: 1, ...plotBox(kind, centre) });
const HOME = plotAt("home", at(0, 64, 0), 1);
/** The middle of the size 3 pen whose gate is at 0 64 -2, pointing north, away from HOME. */
const NEAR = at(0, 64, -4);
/** The same pen four blocks farther north: its gate is at 0 64 -6. */
const FAR = at(0, 64, -8);
const refusal = { refused: "the ground at the places tried is not flat, dry, clear and loaded" };
const none = () => false;

async function choose(runtime: FakeRuntime, spots: readonly Position[] = [NEAR], judged: (spot: Position) => boolean = none, land: readonly Plot[] = [HOME]) {
  const box = penSpotsReadBox(spots, land, 3, judged);
  const area = box === null ? { blocks: new Map<string, string>(), kinds: {} } : await runtime.blocksIn(box.min, box.max);
  return choosePenSite(spots, land, 3, area, judged);
}

function expectPlan(result: ReturnType<typeof choosePenSite>): PenPlan {
  assert.ok("plan" in result, JSON.stringify(result));
  return result.plan;
}

/** The cell at the ground of a gate's outside: the one a gate is walked out of and shut from. */
function outsideOf(gate: Position, plan: PenPlan): Position {
  const [dx, dz] = FACING_VECTOR[plan.facing];
  return at(gate.x - dx, 63, gate.z - dz);
}

function addSite(runtime: FakeRuntime, plan: PenPlan): void {
  for (let x = plan.box.min.x; x <= plan.box.max.x; x++) for (let z = plan.box.min.z; z <= plan.box.max.z; z++) {
    runtime.world.set(key(at(x, 63, z)), "grass_block");
  }
  for (const gate of plan.gates) runtime.world.set(key(outsideOf(gate, plan)), "grass_block");
}

function onlySite(plan: PenPlan): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.groundTop = 0;
  addSite(runtime, plan);
  return runtime;
}

const SOLE = planPen(at(0, 64, -2), "north", 3);

test("a site with two gates: both gates' outside cells are surveyed; a second one blocked is not chosen", async () => {
  assert.deepEqual(SOLE.gates, [at(0, 64, -2), at(1, 64, -2)]);
  const runtime = onlySite(SOLE);
  assert.deepEqual(expectPlan(await choose(runtime)).gates, SOLE.gates, "valid control");
  runtime.world.set(key(at(1, 64, -1)), "dirt"); // the second gate's outside feet: the cell the bot stands in to shut it
  assert.deepEqual(await choose(runtime), refusal);
});

test("the spots are tried in the order given: on flat ground the first one is taken, its gate toward the land", async () => {
  const near = expectPlan(await choose(new FakeRuntime(), [NEAR, FAR]));
  assert.deepEqual([near.gate, near.facing, near.box], [at(0, 64, -2), "north", { min: at(-2, 63, -6), max: at(2, 65, -2) }]);
  assert.deepEqual(expectPlan(await choose(new FakeRuntime(), [FAR, NEAR])).gate, at(0, 64, -6));
});

for (const [groundTop, gateY] of [[61, 62], [62, 63], [65, 66]] as const) {
  test(`flat ground at y ${groundTop} is chosen at gate y ${gateY}`, async () => {
    const runtime = new FakeRuntime();
    runtime.groundTop = groundTop;
    assert.deepEqual(expectPlan(await choose(runtime)).gate, at(0, gateY, -2));
  });
}

for (const groundTop of [60, 66]) {
  test(`ground at y ${groundTop} cannot place a gate within two levels of the spot's row`, async () => {
    const runtime = new FakeRuntime();
    runtime.groundTop = groundTop;
    assert.deepEqual(await choose(runtime), refusal);
  });
}

test("of a spot's flat rows the lowest is taken", async () => {
  const runtime = new FakeRuntime();
  runtime.groundTop = 62;
  for (let x = -2; x <= 2; x++) for (let z = -6; z <= -1; z++) runtime.world.set(key(at(x, 65, z)), "grass_block");
  assert.deepEqual(expectPlan(await choose(runtime)).gate, at(0, 63, -2));
});

test("uneven ground skips the first spot for the next", async () => {
  const runtime = new FakeRuntime();
  runtime.world.set(key(at(0, 64, -4)), "dirt");
  assert.deepEqual(expectPlan(await choose(runtime, [NEAR, FAR])).gate, at(0, 64, -6));
});

const terrainCases = [
  { name: "raised inside", cell: at(0, 64, -4), block: "dirt" },
  { name: "water support", cell: at(0, 63, -4), block: "water" },
  { name: "leaves support", cell: at(0, 63, -4), block: "oak_leaves" },
  { name: "air support", cell: at(0, 63, -4), block: "air" },
  { name: "unloaded support", cell: at(0, 63, -4), block: "unloaded" },
  { name: "outside ground", cell: at(0, 63, -1), block: "air" },
  { name: "outside feet", cell: at(0, 64, -1), block: "dirt" },
  { name: "outside head", cell: at(0, 65, -1), block: "dirt" },
  { name: "second outside ground", cell: at(1, 63, -1), block: "air" },
  { name: "second outside head", cell: at(1, 65, -1), block: "dirt" },
  { name: "ring headroom", cell: at(-2, 65, -3), block: "unloaded" },
  { name: "a fence on the ring", cell: at(-2, 64, -3), block: "oak_fence" },
] as const;
for (const { name, cell, block } of terrainCases) {
  test(`sole site refuses ${name}`, async () => {
    const runtime = onlySite(SOLE);
    assert.deepEqual(expectPlan(await choose(runtime)).gate, at(0, 64, -2), "valid control");
    runtime.world.set(key(cell), block);
    assert.deepEqual(await choose(runtime), refusal, name);
  });
}

test("known air without placement tags remains free on older game versions", async () => {
  const runtime = onlySite(SOLE);
  runtime.blockTags = { ...runtime.blockTags, air: ["parrots_spawnable_on"] };
  assert.deepEqual(expectPlan(await choose(runtime)).gate, at(0, 64, -2));
});

test("replaceable dry cells are usable but replaceable fluids are refused", async () => {
  const runtime = onlySite(SOLE);
  runtime.world.set(key(at(0, 64, -4)), "short_grass");
  assert.deepEqual(expectPlan(await choose(runtime)).gate, SOLE.gate);
  runtime.world.set(key(at(0, 64, -4)), "water");
  runtime.blockTags = { ...runtime.blockTags, water: ["replaceable"] };
  assert.deepEqual(await choose(runtime), refusal);
});

test("a judged spot is taken at its own level with no flat test, and nothing is read for it", async () => {
  const runtime = new FakeRuntime();
  runtime.groundTop = 0;
  const result = choosePenSite([NEAR, FAR], [HOME], 3, { blocks: new Map(), kinds: {} }, (spot) => key(spot) === key(NEAR));
  assert.deepEqual([expectPlan(result).gate, "plan" in result && result.judged], [at(0, 64, -2), true]);
  assert.equal(penSpotsReadBox([NEAR, FAR], [HOME], 3, () => true), null);
});

test("an unjudged spot ahead of a judged one is flat-tested first; refused, the judged one is taken", async () => {
  const runtime = new FakeRuntime();
  runtime.world.set(key(at(0, 64, -4)), "dirt");
  const judged = (spot: Position) => key(spot) === key(FAR);
  assert.deepEqual(await choose(runtime, [NEAR, FAR], judged).then((result) => [expectPlan(result).gate, "plan" in result && result.judged]), [at(0, 64, -6), true]);
});

test("the read covers each unjudged spot's pen box, its gates' outside cells and every row tried; spots behind a judged one are not read", () => {
  // Size 3, pointing north: box x -2..2, z -6..-2, outside row z -1; rows 64 +- 2, one below and one above.
  assert.deepEqual(penSpotsReadBox([NEAR], [HOME], 3, none), { min: at(-2, 61, -6), max: at(2, 67, -1) });
  assert.deepEqual(penSpotsReadBox([NEAR, FAR], [HOME], 3, none), { min: at(-2, 61, -10), max: at(2, 67, -1) });
  assert.deepEqual(penSpotsReadBox([NEAR, FAR], [HOME], 3, (spot) => key(spot) === key(FAR)), { min: at(-2, 61, -6), max: at(2, 67, -1) });
});

test("the pen points from the nearest plot of the land toward its middle, on the larger axis", () => {
  const rows: { middle: Position; facing: Facing }[] = [
    { middle: at(0, 64, -18), facing: "north" },
    { middle: at(0, 64, 18), facing: "south" },
    { middle: at(18, 64, 0), facing: "east" },
    { middle: at(-18, 64, 0), facing: "west" },
    { middle: at(18, 64, -7), facing: "east" },
    { middle: at(-7, 64, 18), facing: "south" },
    // A tie: the x axis.
    { middle: at(18, 64, 18), facing: "east" },
    { middle: at(-18, 64, 18), facing: "west" },
  ];
  for (const { middle, facing } of rows) assert.equal(penFacing([HOME], middle), facing, key(middle));
  // A farm south of the home is nearer to a pen south of it: the pen points away from the farm, not from the home.
  const farm = plotAt("farm", at(0, 64, 17), 2);
  assert.equal(penFacing([HOME, farm], at(11, 64, 19)), "east");
  assert.equal(penFacing([HOME], at(11, 64, 19)), "south", "control: from the home alone");
});

test("invalid pen sizes are rejected even when there is no spot", () => {
  for (const size of [2, 10, 3.5, Number.NaN]) {
    assert.throws(() => choosePenSite([], [HOME], size, { blocks: new Map(), kinds: {} }, none), /\[PEN_SIZE\]/);
  }
});

/** The pen spots the land offers with `regions` standing, the bot at the home's middle. */
const offered = (regions: readonly ProtectedArea[], self = "self"): Position[] =>
  plotPlaces("pen", [HOME], regions, HOME.centre, self).flatMap((place) => place.spots).sort((a, b) => Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z) || a.x - b.x || a.z - b.z);

test("regions are kept out by the spots the land offers: the pen goes to the first spot no region blocks", async () => {
  // Flat ground: the west spot (-18, 0) is the first, the north one (0, -18) the next.
  assert.deepEqual(expectPlan(await choose(new FakeRuntime(), offered([]))).gate, at(-16, 64, 0), "control: no region");
  const west = (label: string, owner: string): ProtectedArea => ({ regionId: 7, label, owner, min: at(-30, 50, -1), max: at(-12, 90, 1) });
  for (const region of [west("farm", "Xena"), west("pen", "Other"), west("shed", "self")]) {
    const chosen = expectPlan(await choose(new FakeRuntime(), offered([region])));
    assert.ok(chosen.box.min.x > -12 || chosen.box.max.z < -1 || chosen.box.min.z > 1, `${region.owner} ${region.label}: ${JSON.stringify(chosen.box)}`);
  }
  const cube = (owner: string): ProtectedArea => ({ regionId: 41, label: "protect area", owner, min: at(-30, 50, -30), max: at(30, 90, 30) });
  assert.deepEqual(expectPlan(await choose(new FakeRuntime(), offered([cube("self")]))).gate, at(-16, 64, 0), "an own box holding the whole plot does not block");
  assert.deepEqual(offered([cube("Xena")]), [], "another owner's cube blocks every spot");
  assert.deepEqual(offered([cube("self")], ""), [], "with no name the cube blocks as another's");
});

/** The read of the sole site's box: the ground `supportsStay` is given for the pen. */
async function soleRead(runtime: FakeRuntime): Promise<BlockArea> {
  const box = penSitesBox([SOLE])!;
  return runtime.blocksIn(box.min, box.max);
}

const filledSet = (cells: readonly Position[]): ReadonlySet<string> => new Set(cells.map(({ x, y, z }) => areaKey(x, y, z)));

test("supportsStay: a fence-row cell over stairs is refused, over ground it is kept", async () => {
  const runtime = onlySite(SOLE);
  assert.equal(supportsStay(await soleRead(runtime), SOLE, filledSet([])), true, "valid control");
  runtime.world.set(key(at(-2, 63, -3)), "oak_stairs"); // under the ring cell (-2,64,-3)
  assert.equal(supportsStay(await soleRead(runtime), SOLE, filledSet([])), false);
});

test("supportsStay: air under a fence-row cell is refused, unless levelling fills that cell", async () => {
  const runtime = onlySite(SOLE);
  runtime.world.set(key(at(-2, 63, -3)), "air");
  assert.equal(supportsStay(await soleRead(runtime), SOLE, filledSet([])), false);
  assert.equal(supportsStay(await soleRead(runtime), SOLE, filledSet([at(-2, 63, -3)])), true, "filled: the plan puts ground there");
});

test("supportsStay: leaves under a fence-row cell are refused", async () => {
  const runtime = onlySite(SOLE);
  runtime.world.set(key(at(-2, 63, -3)), "oak_leaves");
  assert.equal(supportsStay(await soleRead(runtime), SOLE, filledSet([])), false);
});

test("supportsStay: a cell whose ground is not read is kept", async () => {
  const runtime = onlySite(SOLE);
  runtime.world.set(key(at(-2, 63, -3)), "unloaded");
  assert.equal(supportsStay(await soleRead(runtime), SOLE, filledSet([])), true);
});

test("supportsStay: stairs under a gate's outside cell are refused", async () => {
  const runtime = onlySite(SOLE);
  runtime.world.set(key(at(0, 63, -1)), "oak_stairs"); // under the outside cell (0,64,-1) of the gate (0,64,-2)
  assert.equal(supportsStay(await soleRead(runtime), SOLE, filledSet([])), false);
});
