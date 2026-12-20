// Site choice refuses unsafe terrain and boxes and stays within the home's light zone.
import assert from "node:assert/strict";
import test from "node:test";
import type { HomeRecord } from "../mind.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { FACING_VECTOR } from "./blueprint.ts";
import { planPen, type PenPlan } from "./pen.ts";
import { choosePenSite, penReadBox } from "./pen-site.ts";

const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const key = ({ x, y, z }: Position): string => `${x},${y},${z}`;
const home: HomeRecord = {
  name: "home", door: at(0, 64, 0), facing: "north", dimension: "overworld",
  min: at(-2, 63, 0), max: at(2, 68, 4),
  house: { size: "small", style: "medieval", door: at(0, 64, 0), facing: "north", materials: {} },
};
// The ground stage: every candidate inside the area and clear of the regions stopped at the ground (the cause nearest a site).
const refusal = { refused: "the ground within 16 blocks of your home is not flat, dry, clear and loaded" };

async function choose(runtime: FakeRuntime, regions: readonly ProtectedArea[] = [], h = home) {
  const box = penReadBox(h, 3);
  return choosePenSite(h, 3, await runtime.blocksIn(box.min, box.max), regions);
}

function expectPlan(result: ReturnType<typeof choosePenSite>): PenPlan {
  assert.ok("plan" in result, JSON.stringify(result));
  return result.plan;
}

function onlySite(plan: PenPlan): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.groundTop = 0;
  addSite(runtime, plan);
  return runtime;
}

function addSite(runtime: FakeRuntime, plan: PenPlan): void {
  for (let x = plan.box.min.x; x <= plan.box.max.x; x++) for (let z = plan.box.min.z; z <= plan.box.max.z; z++) {
    runtime.world.set(key(at(x, 63, z)), "grass_block");
  }
  for (const gate of plan.gates) runtime.world.set(key(outsideOf(gate, plan)), "grass_block");
}

/** The cell at the ground of a gate's outside: the one a gate is walked out of and shut from. */
function outsideOf(gate: Position, plan: PenPlan): Position {
  const [dx, dz] = FACING_VECTOR[plan.facing];
  return at(gate.x - dx, 63, gate.z - dz);
}

test("a site with two gates: both gates' outside cells are surveyed; a second one blocked is not chosen", async () => {
  const plan = planPen(at(0, 64, -2), "north", 3);
  assert.deepEqual(plan.gates, [at(0, 64, -2), at(1, 64, -2)]);
  const runtime = onlySite(plan);
  assert.deepEqual(expectPlan(await choose(runtime)).gates, plan.gates, "valid control");
  runtime.world.set(key(at(1, 64, -1)), "dirt"); // the second gate's outside feet: the cell the bot stands in to shut it
  assert.deepEqual(await choose(runtime), refusal);
});

for (const { name, cell, block } of [
  { name: "second outside ground", cell: at(1, 63, -1), block: "air" },
  { name: "second outside head", cell: at(1, 65, -1), block: "dirt" },
] as const) {
  test(`a two-gate site refuses ${name}`, async () => {
    const runtime = onlySite(planPen(at(0, 64, -2), "north", 3));
    assert.deepEqual(expectPlan(await choose(runtime)).gate, at(0, 64, -2), "valid control");
    runtime.world.set(key(cell), block);
    assert.deepEqual(await choose(runtime), refusal, name);
  });
}

test("flat ground beside the home chooses the nearest gate facing away without a home region", async () => {
  const runtime = new FakeRuntime();
  const plan = expectPlan(await choose(runtime));
  assert.deepEqual(plan.gate, at(0, 64, -1));
  assert.equal(plan.facing, "north");
  assert.deepEqual(plan.box, { min: at(-2, 63, -5), max: at(2, 65, -1) });
});

for (const [groundTop, gateY] of [[61, 62], [62, 63], [65, 66]] as const) {
  test(`flat ground at y ${groundTop} is chosen at gate y ${gateY}`, async () => {
    const runtime = new FakeRuntime();
    runtime.groundTop = groundTop;
    assert.deepEqual(expectPlan(await choose(runtime)).gate, at(0, gateY, -1));
  });
}

for (const groundTop of [60, 66]) {
  test(`ground at y ${groundTop} cannot place a gate within two levels of the door`, async () => {
    const runtime = new FakeRuntime();
    runtime.groundTop = groundTop;
    assert.deepEqual(await choose(runtime), refusal);
  });
}

test("equal horizontal candidates prefer lower y and still respect regions at each height", async () => {
  const runtime = new FakeRuntime();
  runtime.groundTop = 62;
  for (let x = -2; x <= 2; x++) for (let z = -5; z <= 0; z++) {
    runtime.world.set(key(at(x, 65, z)), "grass_block");
  }
  assert.deepEqual(expectPlan(await choose(runtime)).gate, at(0, 63, -1));
  const lower = { regionId: 1, label: "farm", owner: "Xena", min: at(-2, 62, -5), max: at(2, 64, -1) };
  assert.deepEqual(expectPlan(await choose(runtime, [lower])).gate, at(0, 66, -1));
});

test("uneven ground skips the nearest site", async () => {
  const runtime = new FakeRuntime();
  runtime.world.set(key(at(0, 64, -4)), "dirt");
  assert.notDeepEqual(expectPlan(await choose(runtime)).gate, at(0, 64, -1));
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
  { name: "ring headroom", cell: at(-2, 65, -3), block: "unloaded" },
] as const;
for (const { name, cell, block } of terrainCases) {
  test(`sole site refuses ${name}`, async () => {
    const runtime = onlySite(planPen(at(0, 64, -2), "north", 3));
    assert.deepEqual(expectPlan(await choose(runtime)).gate, at(0, 64, -2), "valid control");
    runtime.world.set(key(cell), block);
    assert.deepEqual(await choose(runtime), refusal, name);
  });
}

test("known air without placement tags remains free on older game versions", async () => {
  const runtime = onlySite(planPen(at(0, 64, -2), "north", 3));
  runtime.blockTags = { ...runtime.blockTags, air: ["parrots_spawnable_on"] };
  assert.deepEqual(expectPlan(await choose(runtime)).gate, at(0, 64, -2));
});

test("a farm, foreign region or leveling margin skips the nearest site", async () => {
  for (const [label, owner] of [["farm", "Xena"], ["pen", "Other"], ["leveling work", "Xena"]]) {
    const regions = [{ regionId: 1, label: label!, owner: owner!, min: at(0, 63, -4), max: at(0, 65, -4) }];
    const result = expectPlan(await choose(new FakeRuntime(), regions));
    assert.ok(!(result.box.min.x <= 0 && result.box.max.x >= 0 && result.box.min.z <= -4 && result.box.max.z >= -4), label);
  }
});

test("the light clip accepts its far edge but refuses one block beyond", async () => {
  const widerHome = { ...home, max: { ...home.max, x: 4 } };
  const edge = planPen(at(21, 64, -2), "north", 3);
  assert.equal(expectPlan(await choose(onlySite(edge), [], widerHome)).box.max.x, 23);
  const beyond = planPen(at(22, 64, -2), "north", 3);
  assert.deepEqual(await choose(onlySite(beyond), [], widerHome), refusal);
});

test("the negative light clip accepts -24 but not -25", async () => {
  const widerHome = { ...home, min: { ...home.min, x: -5 } };
  const edge = planPen(at(-22, 64, -2), "north", 3);
  assert.equal(expectPlan(await choose(onlySite(edge), [], widerHome)).box.min.x, -24);
  assert.deepEqual(await choose(onlySite(planPen(at(-23, 64, -2), "north", 3)), [], widerHome), refusal);
});

test("the home gap accepts 16 on each axis, including diagonal, but not 17", async () => {
  const h: HomeRecord = { ...home, door: at(4, 64, 4), min: at(-2, 63, 0), max: at(6, 68, 6) };
  const cases = [
    { gate: at(22, 64, 2), facing: "east" as const, accepted: true },
    { gate: at(23, 64, 2), facing: "east" as const, accepted: false },
    { gate: at(3, 64, 22), facing: "south" as const, accepted: true },
    { gate: at(3, 64, 23), facing: "south" as const, accepted: false },
    { gate: at(22, 64, 24), facing: "east" as const, accepted: true },
  ];
  for (const { gate, facing, accepted } of cases) {
    const result = await choose(onlySite(planPen(gate, facing, 3)), [], h);
    if (accepted) assert.deepEqual(expectPlan(result).gate, gate);
    else assert.deepEqual(result, refusal);
  }
});

test("equidistant gates choose lower x and then lower z", async () => {
  const x = onlySite(planPen(at(-3, 64, -2), "north", 3));
  addSite(x, planPen(at(3, 64, -2), "north", 3));
  assert.deepEqual(expectPlan(await choose(x)).gate, at(-3, 64, -2));
  const z = onlySite(planPen(at(0, 64, -5), "north", 3));
  addSite(z, planPen(at(0, 64, 5), "south", 3));
  assert.deepEqual(expectPlan(await choose(z)).gate, at(0, 64, -5));
});

test("a gate that points toward the home is not chosen even beside it", async () => {
  const inward = planPen(at(-3, 64, -3), "east", 3);
  assert.deepEqual(await choose(onlySite(inward)), refusal);
});

test("replaceable dry cells are usable but replaceable fluids are refused", async () => {
  const plan = planPen(at(0, 64, -2), "north", 3);
  const runtime = onlySite(plan);
  runtime.world.set(key(at(0, 64, -4)), "short_grass");
  assert.deepEqual(expectPlan(await choose(runtime)).gate, plan.gate);
  runtime.world.set(key(at(0, 64, -4)), "water");
  runtime.blockTags = { ...runtime.blockTags, water: ["replaceable"] };
  assert.deepEqual(await choose(runtime), refusal);
});

test("a refusal names the overlap cause when a protected region covers every spot inside the area", async () => {
  const everything = [{ regionId: 1, label: "someone's field", owner: "Tom", min: at(-60, 0, -60), max: at(60, 120, 60) }];
  assert.deepEqual(await choose(new FakeRuntime(), everything), { refused: "every spot within 16 blocks of your home is covered by your home or a protected area" });
});

test("a refusal names the area cause when no candidate lies inside the home's area", async () => {
  const wide = { ...home, min: at(-50, 63, -50), max: at(50, 68, 50) };
  assert.deepEqual(await choose(new FakeRuntime(), [], wide), { refused: "no spot within 16 blocks of your home lies inside its area" });
});

test("the read box covers every checked row and the outside gate cell", () => {
  assert.deepEqual(penReadBox(home, 3), { min: at(-23, 61, -21), max: at(23, 67, 25) });
});

test("invalid pen sizes are rejected even when no gate can be enumerated", () => {
  for (const size of [2, 10, 3.5, Number.NaN]) {
    assert.throws(() => choosePenSite(home, size, { blocks: new Map(), kinds: {} }, []), /\[PEN_SIZE\]/);
  }
});
