// Tests of the light_zone skill (plan 2026-12-11-l6-light-at-home Task 4, spec D4): the refusals, the zones' calls, the re-read, a resume.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { planPen } from "../building/pen.ts";
import { planTemplate } from "../building/plan.ts";
import { templateFor, type ClassicSize } from "../building/templates.ts";
import type { HomeRecord } from "../mind.ts";
import type { BlockKind, CarriedStack, Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { plotBox } from "../../../src/world/plots.ts";
import { houseBox } from "../building/house-site.ts";
import { areaGrid, boxCells, lightSpacing, roomBox, roomCells, zoneSpots } from "./light-plan.ts";
import { readZone, zoneOutOfReach } from "./light-zone.ts";
import { contextFor } from "./skill-fixtures.test.ts";
import { farmPlot } from "../farming/plot.ts";
import { growthSite } from "../farming/site.ts";

const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const keyOf = ({ x, y, z }: Position) => `${x},${y},${z}`;
const DOOR = at(0, 64, 0);

/** A medieval house facing north, door at (0, 64, 0): the small one's room is x -1..1, z 1..3 (floor y 63), the medium one's 5 x 3. */
function homeOf(size: ClassicSize, dimension = "overworld"): HomeRecord {
  const { min, max } = houseBox(planTemplate(templateFor(`medieval-${size}`)!, { door: DOOR, facing: "north" }).batches.flat());
  return { name: "your home", door: DOOR, facing: "north", dimension, min, max, house: { size, style: "medieval", door: DOOR, facing: "north", materials: {} } };
}
const SMALL = homeOf("small");
const MEDIUM = homeOf("medium");

const own = (regionId: number, min: Position, max: Position, label = "farm plot", owner = "Xena"): ProtectedArea => ({ regionId, label, owner, min, max });
/** The plain boxes of the home's area: `areaGrid` without its heights and fields (the cells only). */
const areaBoxes = (...args: Parameters<typeof areaGrid>) => areaGrid(...args).map(({ min, max }) => ({ min, max }));
const carry = (name: string, count: number): CarriedStack => ({ name, count });

interface Rig {
  readonly runtime: FakeRuntime;
  readonly stale: { count: number };
  run(step: Record<string, unknown>, extra?: { signal?: AbortSignal }): Promise<SkillResult>;
}

/** A bot at `position` carrying `inventory`, with `home` as its home; a build places each block into the fake world and takes it from the inventory, as the game does. */
function rig(inventory: CarriedStack[], options: { position?: Position; home?: HomeRecord | null; lightBlock?: string; kinds?: Record<string, Partial<BlockKind>> } = {}): Rig {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: options.position ?? at(0, 64, -5), inventory };
  runtime.placesBuiltBlocks();
  // Invented blocks the fake has no data for (a boundary of the light given): the box read and the lookup both answer them.
  if (options.kinds !== undefined) runtime.blockKindOverrides = options.kinds;
  const stale = { count: 0 };
  const home = options.home === undefined ? SMALL : options.home;
  return {
    runtime, stale,
    run: (step, extra = {}) => runStep(stepSchema.parse({ skill: "light_zone", ...step }), contextFor(runtime, {
      self: "Xena", home: () => home, lightBlock: options.lightBlock ?? "torch", homeLightStale: () => { stale.count += 1; }, ...(extra.signal !== undefined && { signal: extra.signal }),
    })),
  };
}

const detailOf = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);
const builds = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "build_structure").map((call) => call.input as { blocks: { x: number; y: number; z: number; block_name: string }[]; remove_wrong_blocks: boolean });
const cellsOf = (runtime: FakeRuntime) => builds(runtime).flatMap((call) => call.blocks.map(({ x, y, z }) => at(x, y, z)));
const lightOf = (result: SkillResult) => (result as { light?: { zone: string; block: string; placed: Position[]; left: number } }).light;

test("the area lights an own pen region beside the home", async () => {
  const runtime = new FakeRuntime();
  runtime.groundTop = 0;
  for (let x = 14; x <= 18; x++) for (let z = -8; z <= -4; z++) runtime.world.set(keyOf(at(x, 63, z)), "grass_block");
  // The gates' outside cells: a two-gate pen needs ground behind each of its gates (pen-site.ts), so the row holds both sides.
  for (const x of [15, 16, 17]) runtime.world.set(keyOf(at(x, 63, -3)), "grass_block");
  // A size 3 pen on that ground, beside the home.
  const plan = planPen(at(16, 64, -4), "north", 3);
  const pen = own(1, plan.box.min, plan.box.max, "pen");
  // The home's land plot (a home reads its ring only when it has no land plot): the pen is on the same land.
  const homePlot: ProtectedArea = { regionId: 2, label: "home plot", owner: "Xena", min: at(-10, 50, -10), max: at(10, 80, 10), plot: { kind: "home", centre: DOOR }, landId: 1 };
  const boxes = areaBoxes(SMALL, [homePlot, pen], "Xena", DOOR);
  const read = await runtime.blocksIn(at(14, 62, -8), at(18, 65, -4));
  const spots = zoneSpots(read, boxCells(boxes), SMALL, "area", []);
  for (let x = 15; x <= 17; x++) for (let z = -7; z <= -5; z++) {
    assert.ok(spots.some((spot) => keyOf(spot) === keyOf(at(x, 64, z))));
  }
});

test("standing at a pen 54 blocks from the door, on its land: the pen's lines are offered (the area is the land's plots, nearest the bot first)", async () => {
  const runtime = new FakeRuntime();
  const homePlot: ProtectedArea = { regionId: 1, label: "home plot", owner: "Xena", ...plotBox("home", DOOR), plot: { kind: "home", centre: DOOR }, landId: 1 };
  const pen: ProtectedArea = { regionId: 2, label: "pen", owner: "xena", ...plotBox("pen", at(54, 64, 0)), plot: { kind: "pen", centre: at(54, 64, 0) }, landId: 1 };
  runtime.areas = [homePlot, pen];
  const plan = await readZone(runtime, SMALL, "area", "Xena", { name: "torch", emitLight: 14 }, lightSpacing(14), at(54, 64, 0));
  assert.ok(plan.uncovered.some((cell) => cell.x >= 50 && cell.x <= 58), "a line of the pen is offered");
});

test("the area's reach is the land's: 48 blocks past the pen's edge is accepted, 49 refused; the interior keeps the door's reach", async () => {
  const runtime = new FakeRuntime();
  const homePlot: ProtectedArea = { regionId: 1, label: "home plot", owner: "Xena", ...plotBox("home", DOOR), plot: { kind: "home", centre: DOOR }, landId: 1 };
  const pen: ProtectedArea = { regionId: 2, label: "pen", owner: "Xena", ...plotBox("pen", at(54, 64, 0)), plot: { kind: "pen", centre: at(54, 64, 0) }, landId: 1 };
  runtime.areas = [homePlot, pen];
  const status = (x: number) => ({ position: at(x, 64, 0), dimension: runtime.snapshot.dimension });
  assert.equal(await zoneOutOfReach(runtime, SMALL, "area", "Xena", status(109)), null, "109 is 48 past the pen's max x 61");
  assert.equal(await zoneOutOfReach(runtime, SMALL, "area", "Xena", status(110)), "your land is 49 blocks away (x=54 y=64 z=0): light_zone lights your home, never elsewhere; go there and send it there");
  assert.equal(await zoneOutOfReach(runtime, SMALL, "interior", "Xena", status(54)), "your home is 54 blocks away (door x=0 y=64 z=0): light_zone lights your home, never elsewhere; go there and send it there", "the interior is the home's reach, not the land's");
});

test("the area's reach with a village row holds my farm joined to the host's home by contact (48 past it accepted, 49 refused)", async () => {
  const runtime = new FakeRuntime();
  const row = (regionId: number, kind: "home" | "farm", centre: Position, landId: number, owner: string): ProtectedArea => ({ regionId, label: kind, owner, ...plotBox(kind, centre), plot: { kind, centre }, landId });
  runtime.areas = [{ ...row(1, "home", DOOR, 1, "Ayla"), village: true }, row(2, "home", at(21, 64, 8), 1, "Xena"), row(3, "farm", at(-17, 64, 0), 3, "Xena")];
  const home = { ...SMALL, door: at(21, 64, 8) };
  const status = (x: number) => ({ position: at(x, 64, 0), dimension: runtime.snapshot.dimension });
  assert.equal(await zoneOutOfReach(runtime, home, "area", "Xena", status(-71)), null, "71 is 48 past my farm's min x -23");
  assert.equal(await zoneOutOfReach(runtime, home, "area", "Xena", status(-72)), "your land is 49 blocks away (x=-17 y=64 z=0): light_zone lights your home, never elsewhere; go there and send it there");
});

test("the area with a home plot refuses another dimension: no torch is placed in the Nether at the overworld land's x and z", async () => {
  const homePlot: ProtectedArea = { regionId: 1, label: "home plot", owner: "Xena", ...plotBox("home", DOOR), plot: { kind: "home", centre: DOOR }, landId: 1 };
  const nether = rig([carry("torch", 5)], { position: at(0, 64, -5) });
  nether.runtime.areas = [homePlot];
  nether.runtime.snapshot = { ...nether.runtime.snapshot, dimension: "minecraft:the_nether" };
  const result = await nether.run({ zone: "area" });
  assert.equal(result.status, "failed");
  assert.ok(detailOf(result).startsWith("your home is in another dimension"), detailOf(result));
  assert.deepEqual(builds(nether.runtime), []);
});

test("refusals before any read: no home, a home in another dimension, a door 49 blocks away (48 is accepted), a block not carried or too weak", async () => {
  const none = rig([carry("torch", 5)], { home: null });
  assert.deepEqual(await none.run({ zone: "interior" }), { status: "failed", detail: "you have no home: build one or set_home first" });
  const nether = rig([carry("torch", 5)], { home: homeOf("small", "the_nether") });
  assert.deepEqual(await nether.run({ zone: "interior" }), { status: "failed", detail: "your home is in another dimension (door x=0 y=64 z=0): light_zone lights your home, never elsewhere; go there and send it there" });
  const far = rig([carry("torch", 5)], { position: at(0, 64, -49) });
  assert.deepEqual(await far.run({ zone: "interior" }), { status: "failed", detail: "your home is 49 blocks away (door x=0 y=64 z=0): light_zone lights your home, never elsewhere; go there and send it there" });
  assert.deepEqual(builds(far.runtime), []);
  const edge = rig([carry("torch", 5)], { position: at(0, 64, -48) });
  assert.equal((await edge.run({ zone: "interior" })).status, "done", "48 blocks away is in range");
  assert.deepEqual(await rig([carry("cobblestone", 5)]).run({ zone: "interior" }), { status: "failed", detail: "you carry no torch" });
  assert.deepEqual(await rig([carry("torch", 5)]).run({ zone: "interior", block: "redstone_torch" }), { status: "failed", detail: "you carry no redstone_torch" });
  const solid = rig([carry("glowstone", 5)]);
  assert.deepEqual(await solid.run({ zone: "interior", block: "glowstone" }), { status: "failed", detail: "glowstone is a solid block: it would block the way" });
  assert.deepEqual(await rig([carry("cobblestone", 5)]).run({ zone: "interior", block: "cobblestone" }), { status: "failed", detail: "cobblestone gives light 0: too little to light a zone" });
  for (const refused of [solid, none, far]) assert.equal(refused.stale.count, 0, "nothing was placed: the home's light read stays");
});

test("a named block gives light 3 or more: light 2 is refused, light 3 accepted with a spacing of 1; the persona block is judged the same", async () => {
  const kinds = { dim_lamp: { emitLight: 2, solid: false, fullCube: false }, bright_lamp: { emitLight: 3, solid: false, fullCube: false } };
  assert.deepEqual(await rig([carry("dim_lamp", 5)], { kinds }).run({ zone: "interior", block: "dim_lamp" }), { status: "failed", detail: "dim_lamp gives light 2: too little to light a zone" });
  assert.deepEqual(await rig([carry("dim_lamp", 5)], { kinds, lightBlock: "dim_lamp" }).run({ zone: "interior" }), { status: "failed", detail: "dim_lamp gives light 2: too little to light a zone" });
  const bright = rig([carry("bright_lamp", 20)], { kinds });
  assert.equal((await bright.run({ zone: "interior", block: "bright_lamp" })).status, "done");
  // Spacing 1: a point at every cell, a light of 3 covers itself and the cells beside it; the room of 3 x 3 needs more than one lamp.
  assert.ok(cellsOf(bright.runtime).length > 1);
});

test("with no name the persona's block is placed, never another light block carried: a solid light block beside the torches stays in the inventory", async () => {
  const kinds = { stove: { emitLight: 15, solid: true, fullCube: true } };
  const run = rig([carry("stove", 3), carry("torch", 5)], { kinds });
  const result = await run.run({ zone: "interior" });
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(builds(run.runtime)[0]!.blocks.map((block) => block.block_name), ["torch"]);
});

test("interior of a small house: one build_structure call with one torch in the room, remove_wrong_blocks false, the re-read shows it", async () => {
  const run = rig([carry("torch", 5)]);
  const result = await run.run({ zone: "interior" });
  assert.deepEqual(result, { status: "done", detail: "lit your home's inside: placed 1 torch", light: { zone: "interior", block: "torch", placed: [at(-1, 64, 1)], left: 0 } });
  assert.deepEqual(builds(run.runtime), [{ blocks: [{ x: -1, y: 64, z: 1, block_name: "torch" }], remove_wrong_blocks: false }]);
  assert.ok(roomCells(SMALL).some((cell) => keyOf(cell) === "-1,64,1"));
  assert.equal(run.stale.count, 1, "the home's light read is marked stale");
});

test("area of a plain home: every cell of the call lies in the ring of 8, none in the home's footprint columns, and the torches are 6 apart", async () => {
  const run = rig([carry("torch", 40)]);
  const result = await run.run({ zone: "area" });
  assert.equal(result.status, "done", detailOf(result));
  const cells = cellsOf(run.runtime);
  assert.ok(cells.length > 1);
  for (const cell of cells) {
    assert.ok(cell.x >= SMALL.min.x - 8 && cell.x <= SMALL.max.x + 8 && cell.z >= SMALL.min.z - 8 && cell.z <= SMALL.max.z + 8, `${keyOf(cell)} in the ring`);
    assert.ok(!(cell.x >= SMALL.min.x && cell.x <= SMALL.max.x && cell.z >= SMALL.min.z && cell.z <= SMALL.max.z), `${keyOf(cell)} outside the footprint`);
    assert.equal(cell.y, 64);
  }
  const corner = cells.find((cell) => cell.x === SMALL.min.x - 8 && cell.z === SMALL.min.z - 8);
  assert.ok(corner !== undefined, "the grid starts at the zone's min corner");
  assert.ok(cells.some((cell) => cell.x === corner.x && cell.z === corner.z + 12), "the next uncovered point is 12 along: a torch covers its neighbours 6 away");
  assert.equal(lightOf(result)!.left, 0);
});

test("one spacing for both zones, from the light of the block placed: the medium room (5 x 3) takes one torch of either block, the area a grid of 6 for a torch and of 3 for a redstone torch; the persona's block gives the same grid as a named one", async () => {
  const room = roomBox(MEDIUM);
  // A redstone torch (7) covers a point 3 away (3 + 3 <= 6), so the room's second grid point (3 along) needs none.
  for (const block of ["redstone_torch", "torch"]) {
    const run = rig([carry(block, 6)], { home: MEDIUM });
    assert.equal((await run.run({ zone: "interior", block })).status, "done");
    assert.deepEqual(cellsOf(run.runtime), [at(room.min.x, 64, room.min.z)], block);
  }
  const grid = async (step: Record<string, unknown>, lightBlock?: string) => {
    const area = rig([carry("redstone_torch", 90)], { ...(lightBlock !== undefined && { lightBlock }) });
    await area.run({ zone: "area", ...step });
    return cellsOf(area.runtime);
  };
  const named = await grid({ block: "redstone_torch" });
  const first = named.find((cell) => cell.x === SMALL.min.x - 8 && cell.z === SMALL.min.z - 8)!;
  assert.ok(named.some((cell) => cell.x === first.x && cell.z === first.z + 6), "the point 3 along is covered by the first torch, the one 6 along is not");
  assert.ok(!named.some((cell) => cell.x === first.x && cell.z === first.z + 3));
  assert.deepEqual(await grid({}, "redstone_torch"), named, "the persona's block");
});

test("already covered: done with no call; a room all furnished says how many spots have no place to stand a torch, no spacing", async () => {
  const lit = rig([carry("torch", 5)]);
  lit.runtime.world.set("0,64,2", "torch");
  assert.deepEqual(await lit.run({ zone: "interior" }), { status: "done", detail: "your home's inside already has light", light: { zone: "interior", block: "torch", placed: [], left: 0 } });
  assert.deepEqual(builds(lit.runtime), []);
  assert.equal(lit.stale.count, 0, "nothing was placed");
  const furnished = rig([carry("torch", 5)]);
  for (const cell of roomCells(SMALL)) furnished.runtime.world.set(keyOf(cell), "chest");
  const result = await furnished.run({ zone: "interior" });
  assert.equal(detailOf(result), "your home's inside already has light; 1 spots with no place to stand a torch");
  assert.deepEqual(builds(furnished.runtime), []);
});

test("fewer torches than uncovered spots: the nearest to the bot are sent, the text counts the rest and says none is left", async () => {
  const position = at(-14, 64, -12);
  const probe = rig([carry("torch", 40)], { position });
  const plan = await readZone(probe.runtime, SMALL, "area", "Xena", { name: "torch", emitLight: 14 }, lightSpacing(14), at(0, 64, -5));
  const distance = (cell: Position) => (cell.x - position.x) ** 2 + (cell.z - position.z) ** 2;
  const nearest = [...plan.uncovered].sort((a, b) => distance(a) - distance(b) || a.x - b.x || a.z - b.z);
  assert.ok(nearest.length >= 5, "the plain area needs 5 or more torches");
  assert.ok(distance(nearest[1]!) < distance(nearest[2]!), "no tie at the 2nd and 3rd: the choice is the nearest, not an order of the list");
  const run = rig([carry("torch", 2)], { position });
  const result = await run.run({ zone: "area" });
  assert.deepEqual(cellsOf(run.runtime).map(keyOf).sort(), nearest.slice(0, 2).map(keyOf).sort());
  assert.equal(detailOf(result), `lit your home's area: placed 2 torch; ${nearest.length - 2} spots still without light (no torch left)`);
  assert.equal(lightOf(result)!.left, nearest.length - 2);
});

test("the cell the bot stands on is left out of the call and counted left; a second call with the bot moved places it, then nothing is left (a resume from the world)", async () => {
  const spot = at(SMALL.min.x - 8, 64, SMALL.min.z - 8);
  const run = rig([carry("torch", 40)], { position: spot });
  const first = await run.run({ zone: "area" });
  assert.equal(first.status, "done");
  assert.ok(!cellsOf(run.runtime).some((cell) => keyOf(cell) === keyOf(spot)), "the feet cell is not sent");
  assert.ok(lightOf(first)!.left >= 1, "and it is counted left");
  assert.match(detailOf(first), /spots still without light/u);
  run.runtime.snapshot = { ...run.runtime.snapshot, position: at(0, 64, -5) };
  const second = await run.run({ zone: "area" });
  assert.equal(second.status, "done");
  assert.ok(lightOf(second)!.placed.some((cell) => keyOf(cell) === keyOf(spot)), "the second call places it");
  assert.equal(detailOf(await run.run({ zone: "area" })), "your home's area already has light");
  // The head cell too: standing one block down puts the head where the spot is.
  const head = rig([carry("torch", 40)], { position: at(spot.x, 63, spot.z) });
  await head.run({ zone: "area" });
  assert.ok(!cellsOf(head.runtime).some((cell) => keyOf(cell) === keyOf(spot)), "the head cell is not sent");
});

test("only feet-cell spots left: failed with the way out, nothing sent", async () => {
  const run = rig([carry("torch", 5)], { position: at(-1, 64, 1) });
  const result = await run.run({ zone: "interior" });
  assert.deepEqual(result, { status: "failed", detail: "the only spot left to light is where you stand: step aside and send light_zone again", light: { zone: "interior", block: "torch", placed: [], left: 1 } });
  assert.deepEqual(builds(run.runtime), []);
  // Next action from this end state: step aside and send it again.
  run.runtime.snapshot = { ...run.runtime.snapshot, position: at(0, 64, -5) };
  assert.deepEqual(await run.run({ zone: "interior" }), { status: "done", detail: "lit your home's inside: placed 1 torch", light: { zone: "interior", block: "torch", placed: [at(-1, 64, 1)], left: 0 } });
});

test("40 chosen cells are re-read as 32 and 8, all credited; a cell answering unloaded is neither placed nor left", async () => {
  const run = rig([carry("redstone_torch", 40)]);
  // More than 41 torches are needed: the plain area plus an own farm beside it, the redstone torch's grid of 3.
  const homePlot: ProtectedArea = { regionId: 2, label: "home plot", owner: "Xena", min: at(-10, 50, -10), max: at(10, 80, 10), plot: { kind: "home", centre: DOOR }, landId: 1 };
  run.runtime.areas = [homePlot, { ...own(1, at(13, 62, -10), at(33, 64, 30)), plot: { kind: "farm", centre: at(23, 64, 10) }, landId: 1 }];
  const uncovered = (await readZone(run.runtime, SMALL, "area", "Xena", { name: "redstone_torch", emitLight: 7 }, lightSpacing(7), at(0, 64, -5))).uncovered;
  assert.ok(uncovered.length > 41, `a zone of more than 41 torches (${uncovered.length})`);
  const position = run.runtime.snapshot.position;
  const nearest = [...uncovered].sort((a, b) => (a.x - position.x) ** 2 + (a.z - position.z) ** 2 - (b.x - position.x) ** 2 - (b.z - position.z) ** 2 || a.x - b.x || a.z - b.z);
  run.runtime.unloadedCells.add(keyOf(nearest[0]!));
  const result = await run.run({ zone: "area", block: "redstone_torch" });
  assert.deepEqual(run.runtime.cellsRead.map((read) => read.length), [32, 8], "two reads");
  assert.equal(lightOf(result)!.placed.length, 39, "31 + 8 credited, the unloaded cell not");
  assert.equal(lightOf(result)!.left, uncovered.length - 40, "and not counted left");
});

test("an aborted signal during the call: stopped, with the cells the re-read finds placed", async () => {
  const run = rig([carry("torch", 40)]);
  const controller = new AbortController();
  const place = run.runtime.succeedEffects.build_structure!;
  run.runtime.succeedEffects.build_structure = (input) => {
    // A new order arrives (or the death watch fires) when two cells are placed: the rest stays empty.
    place({ ...input, blocks: (input.blocks as unknown[]).slice(0, 2) });
    controller.abort();
  };
  const result = await run.run({ zone: "area" }, { signal: controller.signal });
  assert.equal(result.status, "stopped");
  assert.equal(lightOf(result)!.placed.length, 2);
  assert.ok(lightOf(result)!.left >= 1);
  assert.equal(run.stale.count, 1, "a stopped step that placed some marks the light read stale");
  // Next action from this end state: the same step again, with a fresh signal, places the rest from the world.
  run.runtime.succeedEffects.build_structure = place;
  assert.equal((await run.run({ zone: "area" })).status, "done");
  assert.equal(detailOf(await run.run({ zone: "area" })), "your home's area already has light");
});

test("a partial build that placed 1 of 2 carried torches does not say none is left; the bot still carries one (review F1)", async () => {
  const some = rig([carry("torch", 2)]);
  const place = some.runtime.succeedEffects.build_structure!;
  // The build places the first of the two cells it is sent (the skill reads the world, not the status).
  some.runtime.succeedEffects.build_structure = (input) => place({ ...input, blocks: (input.blocks as unknown[]).slice(0, 1) });
  const result = await some.run({ zone: "area" });
  assert.equal(result.status, "done");
  assert.doesNotMatch(detailOf(result), /no torch left/u);
  assert.match(detailOf(result), /spots still without light/u);
  // The boundary on the other side: every carried torch placed and spots remain.
  const all = rig([carry("torch", 2)]);
  assert.match(detailOf(await all.run({ zone: "area" })), /spots still without light \(no torch left\)$/u);
});

test("a build that stops early with some torches placed is done with the rest left; one that placed none is failed with the runtime's words", async () => {
  const some = rig([carry("torch", 40)]);
  const place = some.runtime.succeedEffects.build_structure!;
  some.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 2 cells could not be placed", effect: () => place({ blocks: [{ x: -12, y: 64, z: -10, block_name: "torch" }] }) };
  const partial = await some.run({ zone: "area" });
  assert.equal(partial.status, "done");
  assert.equal(lightOf(partial)!.placed.length, 1);
  const none = rig([carry("torch", 5)]);
  none.runtime.failNext.build_structure = { error: "[PLACE_REFUSED] no support" };
  const failed = await none.run({ zone: "interior" });
  assert.equal(failed.status, "failed");
  assert.match(detailOf(failed), /\[PLACE_REFUSED\] no support/u);
  assert.deepEqual(lightOf(failed), { zone: "interior", block: "torch", placed: [], left: 1 });
  assert.equal(none.stale.count, 0);
});

/** A farm plot of the land 1 around `centre`, the plot rows of the game (`plotBox`). */
const farmRow = (regionId: number, centre: Position): ProtectedArea => ({ regionId, label: "farm plot", owner: "Xena", ...plotBox("farm", centre), plot: { kind: "farm", centre }, landId: 1 });
/** The home plot of the land 1 (21 x 21 around the door). */
const homePlotRow: ProtectedArea = { regionId: 1, label: "home plot", owner: "Xena", ...plotBox("home", DOOR), plot: { kind: "home", centre: DOOR }, landId: 1 };

/**
 * The plot's columns stand on ground whose top is `top`: stone below, grass on it, air above (the fake's own ground is dirt
 * to 63). A farm's 9 x 9 field around its centre stands on `soilTop`, the row of the centre (`farming/plot.ts`: the soil
 * level). The fake's own ground is dirt to 63.
 */
function standOn(runtime: FakeRuntime, plot: ProtectedArea, top: number, soilTop = top): void {
  const centre = plot.plot?.centre;
  for (let x = plot.min.x; x <= plot.max.x; x += 1) for (let z = plot.min.z; z <= plot.max.z; z += 1) {
    const ground = plot.plot?.kind === "farm" && centre !== undefined && Math.abs(x - centre.x) <= 4 && Math.abs(z - centre.z) <= 4 ? soilTop : top;
    for (let y = plot.min.y - 1; y <= plot.max.y + 1; y += 1) runtime.world.set(keyOf(at(x, y, z)), y < ground ? "stone" : y === ground ? "grass_block" : "air");
  }
}

for (const centreY of [57, 56, 54, 71, 72, 74]) {
  const rows = centreY - DOOR.y;
  test(`a farm plot whose centre is ${Math.abs(rows)} rows ${rows < 0 ? "under" : "over"} the door is lit once, nothing is left on the replan, no torch is in its 9 x 9 field, and every column is within 13 of a light (review s10 S2, s11 S2)`, async () => {
    const r = rig([carry("torch", 40)]);
    const farm = farmRow(2, at(17, centreY, 0));
    r.runtime.areas = [homePlotRow, farm];
    standOn(r.runtime, farm, centreY);
    const first = await r.run({ zone: "area" });
    assert.equal(first.status, "done", detailOf(first));
    assert.equal(lightOf(first)?.left, 0, "every spot planned is sent");
    const second = await r.run({ zone: "area" });
    assert.equal(detailOf(second), "your home's area already has light", "the replan has nothing to place");
    const torches = cellsOf(r.runtime);
    assert.equal(torches.some((cell) => Math.abs(cell.x - 17) <= 4 && Math.abs(cell.z) <= 4), false, "no torch in the field of 9 x 9");
    for (let x = farm.min.x; x <= farm.max.x; x += 1) for (let z = farm.min.z; z <= farm.max.z; z += 1) {
      const nearest = Math.min(...torches.map((cell) => Math.abs(cell.x - x) + Math.abs(cell.y - centreY) + Math.abs(cell.z - z)));
      assert.ok(nearest <= 13, `column ${x},${z} is ${nearest} from a light`);
    }
  });
}

// Uneven ground (review s10 blocking, T10): the field stands on the soil row (63), the outer rows on `outer`. A torch on the
// outer rows covers the centre point only from one row above the soil's ground to three below; past that no spot covers it,
// and the replan must add nothing (before the covering filter each call added one torch on the outer rows).
for (const outer of [64, 65, 60, 59]) {
  test(`a farm whose outer ground top is ${outer} (soil 63): a second and a third light_zone add no torch, the centre point is no spot it cannot reach (review s10 blocking, T10)`, async () => {
    const r = rig([carry("torch", 40)]);
    const farm = farmRow(2, at(17, 63, 0));
    r.runtime.areas = [homePlotRow, farm];
    standOn(r.runtime, farm, outer, 63);
    await r.run({ zone: "area" });
    const afterFirst = cellsOf(r.runtime).length;
    for (const call of [2, 3]) {
      await r.run({ zone: "area" });
      assert.equal(cellsOf(r.runtime).length, afterFirst, `call ${call} adds no torch`);
    }
  });
}

test("after light_zone area the farm at 17 63 0 still grows to 5, 7 and 9 (review s11 S2, P3)", async () => {
  const r = rig([carry("torch", 40)]);
  const farm = farmRow(2, at(17, 63, 0));
  r.runtime.areas = [homePlotRow, farm];
  for (let x = 16; x <= 18; x += 1) for (let z = -1; z <= 1; z += 1) r.runtime.world.set(keyOf(at(x, 63, z)), "farmland");
  for (let x = 16; x <= 18; x += 1) for (let z = -1; z <= 1; z += 1) if (x !== 17 || z !== 0) r.runtime.world.set(keyOf(at(x, 64, z)), "wheat");
  r.runtime.world.set(keyOf(at(17, 63, 0)), "water");
  r.runtime.world.set(keyOf(at(17, 64, 0)), "air");
  for (let x = 11; x <= 23; x += 1) for (let z = -6; z <= 6; z += 1) {
    if (Math.abs(x - 17) > 1 || Math.abs(z) > 1) r.runtime.world.set(keyOf(at(x, 63, z)), "grass_block");
  }
  const first = await r.run({ zone: "area" });
  assert.equal(first.status, "done", detailOf(first));
  const torches = cellsOf(r.runtime);
  assert.ok(torches.some((cell) => cell.x >= 11 && cell.x <= 23 && Math.abs(cell.z) <= 6), "torches stand on the farm plot");
  assert.equal(torches.some((cell) => cell.x >= 13 && cell.x <= 21 && Math.abs(cell.z) <= 4), false, "none in the 9 x 9 field");
  for (const size of [5, 7, 9] as const) {
    const found = await growthSite(r.runtime, farmPlot(at(17, 63, 0), size), undefined);
    assert.ok("plot" in found, `size ${size}: ${"refusal" in found ? found.refusal : ""}`);
  }
});
