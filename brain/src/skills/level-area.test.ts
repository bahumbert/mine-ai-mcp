// Tests of level_area over a zone bigger than one leveling tile: the tiles, one tile a step, the zone held while it works.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { stepSchema } from "../actions.ts";
import { BodyDown } from "../body-down.ts";
import { levelTiles, type Zone } from "../building/terrain.ts";
import { ownGroundWay } from "../land/own-ground-way.ts";
import { landOutOfReach } from "../land/plots.ts";
import type { KnownFarm, KnownPen } from "../memory.ts";
import type { HomeRecord, KnownPlace, StepRecord } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { loopVerdict, type LoopState } from "../step-loop-rules.ts";
import { FakeRuntime } from "../testing.ts";
import { villageLand } from "../village/land.ts";
import { levelBlockers, levelZone, type LevelCounts } from "./level-zone.ts";
import { applyBuilds, builds, contextFor, levelingWorld, refusedBuild } from "./skill-fixtures.test.ts";

/** Radius 16 around Tom: x and z -16..16, four tiles (x -16..0 and 1..16, z the same); the bot stands in the tile x -16..0, z -16..0. */
const AROUND_TOM = stepSchema.parse({ skill: "level_area", around: "Tom", radius: 16 });

const levelingAreas = (runtime: FakeRuntime) => runtime.areas.filter((area) => area.label.startsWith("leveling "));
const detailOf = (result: { readonly status: string; readonly detail?: string }) => ("detail" in result ? result.detail : undefined);

test("levelTiles cuts a zone into near-equal tiles of at most 32 a side, z-major then x", () => {
  assert.deepEqual(levelTiles({ minX: 0, maxX: 31, minZ: 0, maxZ: 31 }), [{ minX: 0, maxX: 31, minZ: 0, maxZ: 31 }]);
  assert.deepEqual(levelTiles({ minX: 0, maxX: 32, minZ: 0, maxZ: 4 }), [{ minX: 0, maxX: 16, minZ: 0, maxZ: 4 }, { minX: 17, maxX: 32, minZ: 0, maxZ: 4 }]);
  assert.deepEqual(levelTiles({ minX: 0, maxX: 63, minZ: 0, maxZ: 63 }), [
    { minX: 0, maxX: 31, minZ: 0, maxZ: 31 },
    { minX: 32, maxX: 63, minZ: 0, maxZ: 31 },
    { minX: 0, maxX: 31, minZ: 32, maxZ: 63 },
    { minX: 32, maxX: 63, minZ: 32, maxZ: 63 },
  ]);
  assert.deepEqual(levelTiles({ minX: -5, maxX: 34, minZ: 7, maxZ: 7 }), [{ minX: -5, maxX: 14, minZ: 7, maxZ: 7 }, { minX: 15, maxX: 34, minZ: 7, maxZ: 7 }]);
});

test("level_area takes a zone up to 64 by 64 and refuses a wider one", async () => {
  const runtime = levelingWorld();
  const widest = await runStep(stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2: 63, z2: 63, y: 64 }), contextFor(runtime, { areas: [] }));
  assert.deepEqual(widest, { status: "done", detail:"the whole 64x64 (x 0..63, z 0..63) at y 64 zone is level" });
  // The width side is level-zone.test.ts's "65 by 4".
  const deeper = await runStep(stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2: 63, z2: 64, y: 64 }), contextFor(runtime, { areas: [] }));
  assert.deepEqual(deeper, { status: "failed", detail: "the zone is 64 by 65: at most 64 by 64 at a time" });
});

test("level_area between markers 64 apart finds all four from inside the zone, never a strip between two of them", async () => {
  const runtime = levelingWorld();
  // She stands by one edge: the far corners are 66 away, past the old 48-block reach (review of T4, 2026-12-01).
  for (const [x, z] of [[-31, -5], [32, -5], [-31, 58], [32, 58]] as const) runtime.world.set(`${x},64,${z}`, "gold_block");
  runtime.world.set("0,64,30", "dirt");
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [] }));
  assert.match(detailOf(result) ?? "", /^leveled tile \d of 4 \(x -31\.\.0, z 27\.\.58\) of 64x64 \(x -31\.\.32, z -5\.\.58\) at y 64: dug 1, filled 0; /u);
});

test("level_area names a one-tile zone by its corners in its result", async () => {
  const runtime = levelingWorld();
  // A ground top of 72 puts the walking level at 73, where nothing needs moving.
  runtime.groundTop = 72;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 21.5, y: 73, z: -49.5 } };
  runtime.world.set("21,74,-50", "dirt");
  const oneTile = await runStep(stepSchema.parse({ skill: "level_area", x1: 20, z1: -50, x2: 22, z2: -49, y: 73 }), contextFor(runtime, { areas: [] }));
  assert.deepEqual(oneTile, { status: "done", detail:"leveled 3x2 (x 20..22, z -50..-49) at y 73: dug 1, filled 0" });
});

test("level_area refuses markers that are not only the corners: five of the kind within reach, and no block moves", async () => {
  // Each row: five blocks of one kind within 91 of the bot (0.5, 64, 0.5), the five positions they list.
  const refusals = [
    { block: "gold_block", spots: [[5, 5], [10, -3], [-20, 8], [30, 30], [-40, -20]], listed: ["5 64 5", "10 64 -3", "-20 64 8", "30 64 30", "-40 64 -20"] },
    { block: "cobblestone", spots: [[-10, -10], [10, -10], [-10, 10], [10, 10], [30, 0]], listed: ["-10 64 -10", "10 64 -10", "-10 64 10", "10 64 10", "30 64 0"] },
    { block: "gold_block", spots: [[-31, -5], [32, -5], [-31, 58], [32, 58], [0, 30]], listed: ["-31 64 -5", "32 64 -5", "-31 64 58", "32 64 58", "0 64 30"] },
  ];
  for (const row of refusals) {
    const runtime = levelingWorld();
    for (const [x, z] of row.spots) runtime.world.set(`${x},64,${z}`, row.block);
    const result = await runStep(stepSchema.parse({ skill: "level_area", markers: row.block }), contextFor(runtime, { areas: [] }));
    assert.equal(result.status, "failed", row.block);
    assertMarkerRefusal(detailOf(result) ?? "", row.block, row.listed);
    assert.deepEqual(builds(runtime), [], `${row.block}: no block moves`);
  }
});

test("level_area with four gold corners and a fifth gold block beyond the reach still levels the zone", async () => {
  const runtime = levelingWorld();
  for (const [x, z] of [[-31, -5], [32, -5], [-31, 58], [32, 58], [100, 100]] as const) runtime.world.set(`${x},64,${z}`, "gold_block");
  runtime.world.set("0,64,30", "dirt");
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [] }));
  assert.match(detailOf(result) ?? "", /^leveled tile \d of 4 \(x -31\.\.0, z 27\.\.58\) of 64x64 \(x -31\.\.32, z -5\.\.58\) at y 64: dug 1, filled 0; /u);
});

test("level_area levels the nearest tile that moves blocks each step, and says so until the whole zone is level", async () => {
  const runtime = levelingWorld();
  runtime.world.set("-10,64,-10", "dirt");
  runtime.world.set("10,64,10", "dirt");
  const first = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(first, { status: "done", detail: "leveled tile 1 of 4 (x -16..0, z -16..0) of 33x33 (x -16..16, z -16..16) at y 64: dug 1, filled 0; 1 of 4 tiles checked: the others may still need leveling: send the same level_area step again until it says the whole zone is level", goesOn: "tile -16,-16" });
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks), [{ x: -10, y: 64, z: -10, block_name: "air" }], "the nearest tile only");
  applyBuilds(runtime);
  const second = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(second, { status: "done", detail: "leveled tile 4 of 4 (x 1..16, z 1..16) of 33x33 (x -16..16, z -16..16) at y 64: dug 1, filled 0; the whole 33x33 (x -16..16, z -16..16) at y 64 zone is level" });
  applyBuilds(runtime);
  // The new end state: the same step again finds nothing left to do.
  assert.deepEqual(await runStep(AROUND_TOM, contextFor(runtime, { areas: [] })), { status: "done", detail: "the whole 33x33 (x -16..16, z -16..16) at y 64 zone is level" });
  assert.deepEqual(levelingAreas(runtime), [], "the zone and every tile margin given back");
});

test("level_area refuses a zone another owner's area reaches into before any tile moves a block", async () => {
  const runtime = levelingWorld();
  runtime.world.set("-10,64,-10", "dirt");
  runtime.areas = [{ regionId: 9, label: "Steve's garden", owner: "Steve", min: { x: 12, y: 60, z: 12 }, max: { x: 16, y: 72, z: 16 } }];
  const result = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(result, { status: "failed", detail: "33x33 (x -16..16, z -16..16) at y 64 overlaps protected area #9 \"Steve's garden\" (owned by Steve): choose another zone clear of it" });
  const asked = await runStep(AROUND_TOM, contextFor(runtime, { areas: [], requester: "Tom" }));
  assert.deepEqual(asked, { status: "failed", detail: "33x33 (x -16..16, z -16..16) at y 64 overlaps protected area #9 \"Steve's garden\" (owned by Steve): choose another zone clear of it, or give the order up saying why: Tom hears your reason" }, "the asker is named when there is one (plan 2026-12-10-order-completion T5a)");
  assert.deepEqual(builds(runtime), []);
});

test("level_area refuses a zone over a member's community farm plot: it is not the bot's to level (move-in Task 7)", async () => {
  const runtime = levelingWorld();
  runtime.world.set("-10,64,-10", "dirt");
  runtime.areas = [{ regionId: 9, label: "Theo's farm", owner: "Theo", min: { x: 12, y: 59, z: 12 }, max: { x: 24, y: 73, z: 24 }, plot: { kind: "farm", centre: { x: 18, y: 63, z: 18 } }, landId: 9, dimension: "overworld", village: true }];
  const result = await runStep(AROUND_TOM, contextFor(runtime, { areas: [], self: "Ayla" }));
  assert.equal(result.status, "failed", detailOf(result) ?? "no detail");
  assert.match(detailOf(result) ?? "", /overlaps protected area #9 "Theo's farm" \(owned by "Theo"\)/u);
  assert.deepEqual(builds(runtime), []);
});

test("level_area between markers keeps the markers in every tile, nearest tile first", async () => {
  const runtime = levelingWorld();
  // A 40 x 10 zone x -39..0, z 0..9: tiles x -39..-20 and -19..0; the bot stands in the second one.
  for (const [x, z] of [[-39, 0], [0, 0], [-39, 9], [0, 9]] as const) runtime.world.set(`${x},64,${z}`, "gold_block");
  runtime.world.set("-30,64,5", "dirt");
  runtime.world.set("-10,64,5", "dirt");
  const markers = new Set(["-39,64,0", "0,64,0", "-39,64,9", "0,64,9"]);
  const step = stepSchema.parse({ skill: "level_area", markers: "gold_block" });
  const first = await runStep(step, contextFor(runtime, { areas: [] }));
  assert.match(detailOf(first) ?? "", /^leveled tile 1 of 2 \(x -19\.\.0, z 0\.\.9\) of 40x10 \(x -39\.\.0, z 0\.\.9\) at y 64: dug 1, filled 0; 1 of 2 tiles checked: /u);
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks), [{ x: -10, y: 64, z: 5, block_name: "air" }]);
  applyBuilds(runtime);
  const second = await runStep(step, contextFor(runtime, { areas: [] }));
  assert.deepEqual(second, { status: "done", detail: "leveled tile 2 of 2 (x -39..-20, z 0..9) of 40x10 (x -39..0, z 0..9) at y 64: dug 1, filled 0; the whole 40x10 (x -39..0, z 0..9) at y 64 zone is level" });
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks).filter((cell) => markers.has(`${cell.x},${cell.y},${cell.z}`)), [], "no marker cell is ever sent");
});

/** A marker refusal: the kind, the five positions it lists (any order), and the fixed hint. */
function assertMarkerRefusal(detail: string, block: string, listed: string[]): void {
  const head = `found more than 4 ${block} within 91 blocks, the nearest at `;
  const tail = `: markers must be the only blocks of their kind around the zone; if 4 of these are the corners, or the order gave corners, use "x1","z1","x2","z2" with "y"`;
  assert.ok(detail.startsWith(head) && detail.endsWith(tail), detail);
  assert.deepEqual(detail.slice(head.length, detail.length - tail.length).split(", ").sort(), [...listed].sort(), detail);
}

/** Dirt over the box of cells (inclusive), `layers` high from the level 64. */
function pileDirt(runtime: FakeRuntime, zone: Zone, layers: number): void {
  for (let x = zone.minX; x <= zone.maxX; x += 1) for (let z = zone.minZ; z <= zone.maxZ; z += 1) {
    for (let y = 64; y < 64 + layers; y += 1) runtime.world.set(`${x},${y},${z}`, "dirt");
  }
}

/** Tile 2 in distance order around Tom (x 1..16, z -16..0): 272 blocks above the level, 16 a row of z. */
function bigSecondTile(): FakeRuntime {
  const runtime = levelingWorld();
  pileDirt(runtime, { minX: 1, maxX: 16, minZ: -16, maxZ: 0 }, 1);
  return runtime;
}

const corners = (x2: number, z2: number) => stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2, z2, y: 64 });

test("level_area levels a tile over the block budget in parts, one a step, until the whole zone is level", async () => {
  const runtime = bigSecondTile();
  const first = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(first, { status: "done", detail: "leveled tile 2 of 4 (x 1..16, z -16..0) of 33x33 (x -16..16, z -16..16) at y 64, part x 1..16 z -16..-1: dug 256, filled 0; about 16 blocks left in this tile, 1 of 4 tiles level before it: send the same level_area step again until it says the whole zone is level", goesOn: "tile 1,-16 part 1,-16,16,-1" });
  assert.equal(builds(runtime).flatMap((call) => call.blocks).length, 256);
  assert.deepEqual(levelingAreas(runtime), []);
  applyBuilds(runtime);
  const second = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(second, { status: "done", detail: "leveled tile 2 of 4 (x 1..16, z -16..0) of 33x33 (x -16..16, z -16..16) at y 64: dug 16, filled 0; 2 of 4 tiles checked: the others may still need leveling: send the same level_area step again until it says the whole zone is level", goesOn: "tile 1,-16" });
  applyBuilds(runtime);
  assert.deepEqual(await runStep(AROUND_TOM, contextFor(runtime, { areas: [] })), { status: "done", detail: "the whole 33x33 (x -16..16, z -16..16) at y 64 zone is level" });
});

test("level_area levels one tile over the budget in parts: the blocks left, then done, then already level", async () => {
  const runtime = levelingWorld();
  pileDirt(runtime, { minX: 0, maxX: 9, minZ: 0, maxZ: 9 }, 3);
  const first = await runStep(corners(9, 9), contextFor(runtime, { areas: [] }));
  assert.deepEqual(first, { status: "done", detail: "leveled 10x10 (x 0..9, z 0..9) at y 64, part x 0..9 z 0..7: dug 240, filled 0; about 60 blocks left to move in it: send the same level_area step again to go on", goesOn: "part 0,0,9,7" });
  applyBuilds(runtime);
  assert.deepEqual(await runStep(corners(9, 9), contextFor(runtime, { areas: [] })), { status: "done", detail: "leveled 10x10 (x 0..9, z 0..9) at y 64: dug 60, filled 0" });
  applyBuilds(runtime);
  assert.deepEqual(await runStep(corners(9, 9), contextFor(runtime, { areas: [] })), { status: "done", detail: "10x10 (x 0..9, z 0..9) at y 64 is already level" });
});

/** Every cell of `refused` is turned down by the runtime when a build sends it, as a cell the bot may not dig is. */
function refuseCells(runtime: FakeRuntime, refused: ReadonlySet<string>): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    const cells = tool === "build_structure" ? (input.blocks as { x: number; y: number; z: number }[]) : [];
    const turned = cells.filter((cell) => refused.has(`${cell.x},${cell.y},${cell.z}`));
    if (turned.length > 0) runtime.failNext.build_structure = refusedBuild(turned.map((cell) => ({ x: cell.x, y: cell.y, z: cell.z, detail: "movement policy prohibits breaking this block" })));
    return submit(tool, input, ...rest);
  };
}

test("level_area with a cell it may not dig in a part goes on to ever new parts, never the same one again", async () => {
  const runtime = levelingWorld();
  pileDirt(runtime, { minX: 0, maxX: 9, minZ: 0, maxZ: 9 }, 9);
  const refused = new Set(["3,64,1"]);
  refuseCells(runtime, refused);
  const [steps, carried]: [StepRecord[], string[]] = [[], []];
  const state: LoopState = { steps, carried, failing: { skill: "", count: 0 } };
  for (let step = 0; step < 8; step += 1) {
    const result = await runStep(corners(9, 9), contextFor(runtime, { areas: [] }));
    assert.ok(result.status === "done");
    const record: StepRecord = { step: "level the zone", outcome: "done", detail: result.detail ?? "", ...(result.goesOn !== undefined && { goesOn: result.goesOn }) };
    steps.push(record);
    carried.push("shovel:1");
    assert.equal(loopVerdict(state, record, "level_area", { maxSameStepInARow: 3, maxSkillFailuresInARow: 6, maxFruitlessExplores: 4 }), null, `step ${step + 1} is no loop`);
    applyBuilds(runtime, refused);
    if (result.goesOn === undefined) break;
  }
  // The refused cell keeps row z 1 the first one that moves: only the part's far side tells the parts apart.
  assert.deepEqual(steps.map((record) => record.goesOn), ["part 0,0,9,1", "part 0,1,9,3", "part 0,1,9,5", "part 0,1,9,7", undefined]);
  assert.equal(steps.at(-1)!.detail, "leveled 10x10 (x 0..9, z 0..9) at y 64: dug 180, filled 0 (left 1 cell it may not dig, leveled around)");
});

test("level_area whose part holds only cells it may not dig sets them aside and levels the next part in the same step", async () => {
  const runtime = levelingWorld();
  // Row z 0 is one block it may not dig; row z 1 is 256 blocks, so the two never fit one part.
  runtime.world.set("5,64,0", "dirt");
  pileDirt(runtime, { minX: 0, maxX: 31, minZ: 1, maxZ: 1 }, 8);
  const refused = new Set(["5,64,0"]);
  refuseCells(runtime, refused);
  const result = await runStep(corners(31, 1), contextFor(runtime, { areas: [] }));
  // Real work, the refused cell said in the text: the model judges. Then a step that moves nothing is not whole.
  assert.deepEqual(result, { status: "done", detail: "leveled 32x2 (x 0..31, z 0..1) at y 64: dug 256, filled 0 (left 1 cell it may not dig, leveled around)" });
  applyBuilds(runtime, refused);
  assert.deepEqual(await runStep(corners(31, 1), contextFor(runtime, { areas: [] })), { status: "done", detail: "leveled 32x2 (x 0..31, z 0..1) at y 64: dug 0, filled 0 (left 1 cell it may not dig, leveled around)" });
});

/** A 3x3 zone, three blocks high above the level, leveled with `budget` blocks a go. */
async function levelSmallPile(budget: number) {
  const runtime = levelingWorld();
  pileDirt(runtime, { minX: 0, maxX: 2, minZ: 0, maxZ: 2 }, 3);
  let counts: LevelCounts | undefined;
  const result = await levelZone(contextFor(runtime), { minX: 0, maxX: 2, minZ: 0, maxZ: 2 }, 64, "the zone", { below: 1, budget, part: true, report: (got) => { counts = got; } });
  return { runtime, result, counts };
}

test("levelZone in parts never passes the budget: a one-column part over it is refused with the budget's words", async () => {
  const over = await levelSmallPile(2);
  assert.deepEqual(over.result, { status: "failed", detail: "leveling the zone, part x 0..0 z 0..0 means moving 3 blocks (3 to dig, 0 to fill), up to 3 deep; at most 2 blocks are moved at a time: ask for a smaller area or a nearer height" });
  assert.deepEqual(builds(over.runtime), []);
  assert.deepEqual(levelingAreas(over.runtime), []);
  const fits = await levelSmallPile(3);
  assert.deepEqual(fits.result, { status: "done", detail: "leveled the zone, part x 0..0 z 0..0: dug 3, filled 0" });
  assert.deepEqual(fits.counts, { moved: 3, left: 0, rest: 24, part: { minX: 0, maxX: 0, minZ: 0, maxZ: 0 } });
});

const TEN = { minX: 0, maxX: 9, minZ: 0, maxZ: 9 };

/** Open air down to `ground` under a 10x10 zone at y 64, with a shore of dirt beside its far (z 9) side only. */
function overAir(ground: number): FakeRuntime {
  const runtime = levelingWorld([{ name: "dirt", count: 128 }]);
  runtime.groundTop = ground;
  for (let x = 0; x <= 9; x += 1) runtime.world.set(`${x},63,10`, "dirt");
  return runtime;
}

test("levelZone takes the part its fill can stand on: from the far shore, step after step, with no column", async () => {
  // Ground within the area read, or none within reach: the shore holds the zone's fill either way (review of T7).
  for (const ground of [55, 20]) {
    const runtime = overAir(ground);
    const step = () => levelZone(contextFor(runtime), TEN, 64, "the zone", { below: 1, budget: 30, part: true });
    assert.deepEqual(await step(), { status: "done", detail: "leveled the zone, part x 0..9 z 7..9: dug 0, filled 30" }, `ground ${ground}`);
    applyBuilds(runtime);
    assert.deepEqual(await step(), { status: "done", detail: "leveled the zone, part x 0..9 z 4..9: dug 0, filled 30" }, `ground ${ground}, the next step`);
    assert.deepEqual(builds(runtime).flatMap((call) => call.blocks).filter((cell) => cell.y !== 63), [], `ground ${ground}: no support column`);
  }
});

test("levelZone cuts a row over the budget from the end its fill can stand on", async () => {
  const runtime = overAir(20);
  for (let x = 0; x <= 9; x += 1) runtime.world.delete(`${x},63,10`);
  runtime.world.set("10,63,0", "dirt");
  const result = await levelZone(contextFor(runtime), { ...TEN, maxZ: 0 }, 64, "the zone", { below: 1, budget: 5, part: true });
  assert.deepEqual(result, { status: "done", detail: "leveled the zone, part x 5..9 z 0..0: dug 0, filled 5" });
});

test("levelZone reads deeper for a platform in the air, and counts the zone's blocks outside the part as the rest", async () => {
  const runtime = overAir(55);
  for (let x = 0; x <= 9; x += 1) runtime.world.delete(`${x},63,10`);
  let reads = 0;
  const blocksIn = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max) => {
    reads += 1;
    return blocksIn(min, max);
  };
  let counts: LevelCounts | undefined;
  const result = await levelZone(contextFor(runtime), TEN, 64, "the zone", { below: 1, budget: 30, part: true, report: (got) => { counts = got; } });
  assert.deepEqual(result, { status: "done", detail: "leveled the zone, part x 0..9 z 0..1: dug 0, filled 27 (7 of them a support column up from the ground)" });
  assert.equal(reads, 2);
  // The zone's plan holds 100 layer cells and a column of 7 under its middle, 20 of them in the part.
  assert.deepEqual(counts, { moved: 27, left: 0, rest: 87, part: { minX: 0, maxX: 9, minZ: 0, maxZ: 1 } });
});

/** A 3x4 zone filled 4 high, between ground walls 4 high on its low-z, west and east sides; `closed` walls the far side too. */
async function levelBetweenWalls(closed: boolean) {
  const runtime = levelingWorld();
  pileDirt(runtime, { minX: -1, maxX: 3, minZ: -1, maxZ: closed ? 4 : 3 }, 4);
  const result = await levelZone(contextFor(runtime), { minX: 0, maxX: 2, minZ: 0, maxZ: 3 }, 64, "the zone", { below: 1, budget: 24, part: true });
  return detailOf(result);
}

test("levelZone tells a pit by the whole zone, not by a part whose far wall is the zone still to level", async () => {
  assert.equal(await levelBetweenWalls(false), "leveled the zone, part x 0..2 z 0..1: dug 24, filled 0");
  assert.equal(await levelBetweenWalls(true), "leveled the zone, part x 0..2 z 0..1: dug 24, filled 0 (this digs a pit 4 deep)");
});

test("level_area aborted between a part set aside and the next one sends no further build", async () => {
  const runtime = levelingWorld();
  runtime.world.set("5,64,0", "dirt");
  pileDirt(runtime, { minX: 0, maxX: 31, minZ: 1, maxZ: 1 }, 8);
  refuseCells(runtime, new Set(["5,64,0"]));
  const controller = new AbortController();
  const status = runtime.status.bind(runtime);
  // The inventory read before the next part is chosen, once the refused one was sent.
  runtime.status = async () => {
    if (builds(runtime).length > 0) controller.abort();
    return status();
  };
  assert.deepEqual(await runStep(corners(31, 1), contextFor(runtime, { areas: [], signal: controller.signal })), { status: "stopped" });
  assert.equal(builds(runtime).length, 1);
  assert.deepEqual(levelingAreas(runtime), []);
});

test("level_area aborted in a build, of a whole tile or of a part, stops and gives back the tile margin and the zone", async () => {
  const oneBlock = levelingWorld();
  oneBlock.world.set("10,64,-10", "dirt");
  for (const [what, runtime] of [["a whole tile", oneBlock], ["a part", bigSecondTile()]] as const) {
    const controller = new AbortController();
    const submit = runtime.submit.bind(runtime);
    runtime.submit = async (tool, input, ...rest) => {
      if (tool === "build_structure") controller.abort();
      return submit(tool, input, ...rest);
    };
    const result = await runStep(AROUND_TOM, contextFor(runtime, { areas: [], signal: controller.signal }));
    assert.deepEqual(result, { status: "stopped" }, what);
    assert.equal(builds(runtime).length, 1, what);
    assert.deepEqual(builds(runtime)[0]!.blocks.filter((cell) => cell.x < 1 || cell.z > 0), [], `${what}: tile 1 was level, no build for it`);
    assert.deepEqual(levelingAreas(runtime), [], what);
  }
});

test("level_area aborted while a level tile is looked at stops before the next tile sends a build", async () => {
  const runtime = levelingWorld();
  runtime.world.set("10,64,-10", "dirt");
  const controller = new AbortController();
  const blocksIn = runtime.blocksIn.bind(runtime);
  // The first tile's read: the tile itself is level, so nothing in it checks the signal.
  runtime.blocksIn = async (min, max) => {
    controller.abort();
    return blocksIn(min, max);
  };
  const result = await runStep(AROUND_TOM, contextFor(runtime, { areas: [], signal: controller.signal }));
  assert.deepEqual(result, { status: "stopped" });
  assert.deepEqual(builds(runtime), []);
  const held = runtime.submitted.filter((call) => call.tool === "protect_region").map((call) => String(call.input.label));
  assert.deepEqual(held, ["leveling zone 33x33", "leveling 17x17"], "no next tile is set aside after the abort");
  assert.deepEqual(levelingAreas(runtime), []);
});

test("level_area whose tile read throws gives back the zone; a zone the runtime will not hold sends no build", async () => {
  const thrown = levelingWorld();
  thrown.world.set("10,64,10", "dirt");
  thrown.blocksIn = async () => {
    throw new Error("[NOT_CONNECTED] the body is down");
  };
  await assert.rejects(runStep(AROUND_TOM, contextFor(thrown, { areas: [] })), /NOT_CONNECTED/u);
  assert.deepEqual(levelingAreas(thrown), [], "the zone and the tile margin given back");

  const refused = levelingWorld();
  refused.world.set("-10,64,-10", "dirt");
  const protect = refused.protectRegion.bind(refused);
  refused.protectRegion = async (request) => (request.label.startsWith("leveling zone") ? { status: "failed", error: "[REGION_LIMIT] too many protected regions" } : protect(request));
  assert.deepEqual(await runStep(AROUND_TOM, contextFor(refused, { areas: [] })), { status: "failed", detail: "could not set the zone aside: [REGION_LIMIT] too many protected regions" });
  assert.deepEqual(builds(refused), []);
});

test("level_area over one tile holds no zone area", async () => {
  const runtime = levelingWorld();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: { x: 10.4, y: 64, z: -3.6 } }] };
  runtime.world.set("12,64,-2", "dirt");
  // Its result is level-zone.test.ts's "leveled 5x5 (x 8..12, z -6..-2) at y 64: dug 1, filled 0".
  assert.equal((await runStep(stepSchema.parse({ skill: "level_area", around: "tom", radius: 2 }), contextFor(runtime))).status, "done");
  const labels = runtime.submitted.filter((call) => call.tool === "protect_region").map((call) => String(call.input.label));
  assert.deepEqual(labels, ["leveling 5x5"]);
});

test("level_area counts a tile left with only cells it may not dig as level and goes on to the next", async () => {
  const runtime = levelingWorld([{ name: "wooden_shovel", count: 1 }, { name: "wooden_axe", count: 1 }]);
  runtime.world.set("-10,64,-10", "crafting_table");
  runtime.world.set("10,64,10", "dirt");
  const refused = new Set(["-10,64,-10"]);
  refuseCells(runtime, refused);
  const first = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(first, { status: "done", detail: "leveled tile 4 of 4 (x 1..16, z 1..16) of 33x33 (x -16..16, z -16..16) at y 64: dug 1, filled 0; the whole 33x33 (x -16..16, z -16..16) at y 64 zone is level except 1 cell it may not dig" });
  applyBuilds(runtime, refused);
  assert.deepEqual(await runStep(AROUND_TOM, contextFor(runtime, { areas: [] })), { status: "done", detail: "the whole 33x33 (x -16..16, z -16..16) at y 64 zone is level except 1 cell it may not dig" });
});

test("level_area holds the whole zone while a later tile fetches its fill, so no fill is dug from a tile leveled before", async () => {
  const runtime = levelingWorld();
  runtime.simulateInventory = true;
  runtime.world.set("-10,64,-10", "dirt");
  assert.equal((await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }))).status, "done");
  applyBuilds(runtime);
  // Tile 2 has a hole under the level and she carries no dirt.
  runtime.world.set("10,63,-10", "air");
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }] };
  // The id the runtime gave the zone, to find its release.
  const zoneIds: number[] = [];
  const protect = runtime.protectRegion.bind(runtime);
  runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    if (outcome.status === "succeeded" && request.label === "leveling zone 33x33") zoneIds.push(outcome.area.regionId);
    return outcome;
  };
  const start = runtime.submitted.length;
  const second = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.match(detailOf(second) ?? "", /^leveled tile 2 of 4 \(x 1\.\.16, z -16\.\.0\) of 33x33 \(x -16\.\.16, z -16\.\.16\) at y 64: dug 0, filled 1; /u);
  const calls = runtime.submitted.map((call, index) => ({ ...call, index })).slice(start);
  const order = JSON.stringify(calls.map((call) => call.tool));
  const held = calls.findIndex((call) => call.tool === "protect_region" && call.input.label === "leveling zone 33x33");
  const gathering = calls.findIndex((call) => !["protect_region", "unprotect_region", "build_structure"].includes(call.tool));
  const released = calls.findIndex((call) => call.tool === "unprotect_region" && call.input.region_id === zoneIds[0]);
  assert.ok(held !== -1 && gathering !== -1 && released !== -1, order);
  assert.ok(held < gathering && gathering < released, `the zone is held while the fill is fetched: ${order}`);
  assert.deepEqual(levelingAreas(runtime), []);
});

test("levelBlockers releases a stale leveling area of hers over the zone, but not one the caller holds", async () => {
  const zone = { minX: 0, maxX: 4, minZ: 0, maxZ: 4 };
  const stale = { regionId: 7, owner: "self", label: "leveling 5x5", min: { x: -4, y: 56, z: -4 }, max: { x: 8, y: 79, z: 8 } };
  const held = new FakeRuntime();
  held.areas = [stale];
  assert.equal(await levelBlockers(contextFor(held, { self: "self" }), zone, 64, "5x5 at y 64", {}, [7]), null);
  assert.deepEqual(held.areas.map((area) => area.regionId), [7], "the caller's own area is kept");
  const left = new FakeRuntime();
  left.areas = [stale];
  assert.equal(await levelBlockers(contextFor(left, { self: "self" }), zone, 64, "5x5 at y 64", {}), null);
  assert.deepEqual(left.areas, [], "a stale one is released");
});

// The refusal names the own ground a farm or a pen step would lay now, last in the detail (plan 2026-12-24-r64-houses-and-pens T5, spec D4).
const OWN = "self";
const DOOR: Position = { x: 0, y: 64, z: 0 };
const HOUSE: NonNullable<KnownPlace["house"]> = { size: "small", style: "medieval", door: DOOR, facing: "south", materials: { wall: "dirt" } };
const HUT: KnownPlace = { name: "your house", detail: "door 0 64 0 facing south", own: true, house: HOUSE };
const HOME: HomeRecord = { name: "home", door: DOOR, facing: "south", dimension: "overworld", min: { x: -4, y: 63, z: -8 }, max: { x: 4, y: 70, z: 0 }, house: HOUSE };
const PEN: KnownPen = {
  state: "ready", box: { min: { x: 20, y: 64, z: 20 }, max: { x: 24, y: 66, z: 24 } }, gate: { x: 22, y: 64, z: 19 }, gates: 2,
  facing: "north", size: 5, dimension: "overworld", madeAt: "t0", homeDoor: DOOR,
};
const FARM_WORDS = "; for a farm send the farm step itself, not level_area: it levels its own ground beside your land";
const PEN_WORDS = "; for a pen send the pen step itself, not level_area: it levels its own ground beside your land";
const BOTH_WORDS = "; for a farm or a pen send the farm or pen step itself, not level_area: it levels its own ground beside your land";

/** The bot's land (a home plot at the door, and farm plots at `farms`), owned by OWN, and an own house's box over the zone's middle. */
function ownGround(farms: readonly Position[] = []): FakeRuntime {
  const runtime = levelingWorld();
  runtime.seedLand({ home: DOOR, farms, owner: OWN });
  runtime.areas.push({ regionId: 900, label: "your house", owner: OWN, min: { x: -2, y: 60, z: -2 }, max: { x: 2, y: 70, z: 2 } });
  return runtime;
}

/** The context of an own house with a home record; `extra` replaces any of it. */
const ownContext = (runtime: FakeRuntime, extra: Partial<SkillContext> = {}): SkillContext =>
  contextFor(runtime, { self: OWN, ownHouses: () => [HUT], home: () => HOME, ...extra });

/** A planted 5 x 5 farm around `centre`: farmland under wheat, water in the middle (farm-take-up's `field`). */
function plantedFarm(runtime: FakeRuntime, centre: Position): void {
  for (let dx = -2; dx <= 2; dx += 1) for (let dz = -2; dz <= 2; dz += 1) {
    const middle = dx === 0 && dz === 0;
    runtime.world.set(`${centre.x + dx},${centre.y},${centre.z + dz}`, middle ? "water" : "farmland");
    runtime.world.set(`${centre.x + dx},${centre.y + 1},${centre.z + dz}`, middle ? "air" : "wheat");
  }
}

const farmNote = (centre: Position): KnownFarm => ({ crop: "wheat_seeds", size: 5, centre, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } });

test("level_area's refusal over an own house names both kinds, last, when a farm and a pen would lay new ground", async () => {
  const runtime = ownGround();
  const result = await runStep(AROUND_TOM, ownContext(runtime, { areas: [] }));
  assert.equal(result.status, "failed");
  assert.ok(detailOf(result)?.endsWith(BOTH_WORDS), detailOf(result) ?? "");
  assert.deepEqual(builds(runtime), [], "no block moves");
});

/** The kinds the refusal names, one row per guard of ownGroundWay: a row names its words, or none. */
const GUARD_ROWS: readonly (readonly [string, () => Promise<string | undefined>, string | null])[] = [
  ["a noted pen leaves the farm", async () => detailOf(await runStep(AROUND_TOM, ownContext(ownGround(), { areas: [], pen: () => PEN }))), FARM_WORDS],
  ["a pen home in another dimension leaves the farm", async () => detailOf(await runStep(AROUND_TOM, ownContext(ownGround(), { areas: [], home: () => ({ ...HOME, dimension: "the_nether" }) }))), FARM_WORDS],
  ["four farms kept leave the pen", async () => {
    const four: Position[] = [{ x: 17, y: 63, z: 0 }, { x: -17, y: 63, z: 0 }, { x: 0, y: 63, z: 17 }, { x: 30, y: 63, z: 0 }];
    const runtime = ownGround(four);
    for (const centre of four) plantedFarm(runtime, centre);
    return detailOf(await runStep(AROUND_TOM, ownContext(runtime, { areas: [], farms: four.map(farmNote) })));
  }, PEN_WORDS],
  ["no own house names no kind", async () => detailOf(await runStep(AROUND_TOM, ownContext(ownGround(), { areas: [], ownHouses: () => [] }))), null],
  ["no land names no kind", async () => {
    const runtime = levelingWorld();
    runtime.areas.push({ regionId: 900, label: "your house", owner: OWN, min: { x: -2, y: 60, z: -2 }, max: { x: 2, y: 70, z: 2 } });
    return detailOf(await runStep(AROUND_TOM, ownContext(runtime, { areas: [] })));
  }, null],
  ["land out of reach names no pen", async () => {
    const runtime = ownGround();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 1000, y: 64, z: 0 } };
    return detailOf(await runStep(AROUND_TOM, ownContext(runtime, { areas: [] })));
  }, null],
  ["no room for a plot names no kind", async () => {
    const runtime = ownGround();
    runtime.areas.push({ regionId: 901, label: "Tom's farm", owner: "Tom", min: { x: -100, y: 50, z: -100 }, max: { x: 100, y: 90, z: 100 } });
    return detailOf(await runStep(AROUND_TOM, ownContext(runtime, { areas: [] })));
  }, null],
];

for (const [why, refusal, words] of GUARD_ROWS) {
  test(`level_area's refusal over an own house: ${why}`, async () => {
    const detail = (await refusal()) ?? "";
    if (words === null) assert.doesNotMatch(detail, /; for a /u);
    else assert.ok(detail.endsWith(words), detail);
  });
}

test("a failed read names no own ground, and a body that is down goes on", async () => {
  const runtime = ownGround();
  runtime.protectedRegions = async () => { throw new Error("read failed"); };
  assert.equal(await ownGroundWay(ownContext(runtime)), "");
  runtime.protectedRegions = async () => { throw new BodyDown(null, new Error("body down")); };
  await assert.rejects(ownGroundWay(ownContext(runtime)), BodyDown);
});

test("level_area's refusal keeps another owner's overlap free of words", async () => {
  const others = levelingWorld();
  others.seedLand({ home: DOOR, owner: OWN });
  others.areas.push({ regionId: 900, label: "Steve's garden", owner: "Steve", min: { x: 12, y: 60, z: 12 }, max: { x: 16, y: 72, z: 16 } });
  assert.deepEqual(await runStep(AROUND_TOM, ownContext(others, { areas: [] })), { status: "failed", detail: "33x33 (x -16..16, z -16..16) at y 64 overlaps protected area #900 \"Steve's garden\" (owned by Steve): choose another zone clear of it" });
});

// What the code does now, no spec decides it: the refusal's words read the bot's own plots (`ownPlots`), the pen step the
// village land (`villageLand`). Theo's village pen plot (x 59..73) is on the land of the bot's home, 49 blocks from its
// own home plot (x -10..10): one more than the 48 a land is worked from.
test("level_area's refusal, standing on a member's village pen plot on the bot's land: the village land is in reach, the own plots are not, and no pen is named; a zone over that plot is refused as the member's with no words of own ground (the join of main's own-ground words and the collaboration track's village land)", async () => {
  const runtime = ownGround();
  const home = runtime.areas.find((area) => area.plot?.kind === "home")!;
  const centre: Position = { x: 66, y: 64, z: 0 };
  runtime.areas.push({ regionId: 950, label: "Theo's pen", owner: "Theo", ...plotBox("pen", centre), plot: { kind: "pen", centre }, landId: home.regionId, dimension: "overworld", village: true });
  const overPen = stepSchema.parse({ skill: "level_area", x1: 62, z1: -2, x2: 70, z2: 2, y: 64 });
  assert.deepEqual(await runStep(overPen, ownContext(runtime, { areas: [] })), { status: "failed", detail: `9x5 (x 62..70, z -2..2) at y 64 overlaps protected area #950 "Theo's pen" (owned by "Theo"): choose another zone clear of it` });
  // The control: from beside its own home plot both kinds are named.
  assert.ok(detailOf(await runStep(AROUND_TOM, ownContext(runtime, { areas: [] })))?.endsWith(BOTH_WORDS));
  runtime.snapshot = { ...runtime.snapshot, position: { x: 66.5, y: 64, z: 0.5 } };
  assert.equal(landOutOfReach(villageLand(runtime.areas, OWN, "overworld", DOOR), runtime.snapshot, ""), null, "the land the pen step reads is in reach");
  const detail = detailOf(await runStep(AROUND_TOM, ownContext(runtime, { areas: [] }))) ?? "";
  assert.ok(detail.endsWith(`"your house" (yours: leveling would dig it up): ${OWN_BUILD}${FARM_WORDS}`), detail);
});

test("a one-tile zone over an own house names the kinds too", async () => {
  const one = stepSchema.parse({ skill: "level_area", x1: -8, z1: -8, x2: 8, z2: 8, y: 64 });
  const result = await runStep(one, ownContext(ownGround(), { areas: [] }));
  assert.equal(result.status, "failed");
  assert.ok(detailOf(result)?.endsWith(BOTH_WORDS), detailOf(result) ?? "");
});

/** The words a zone over the bot's own build gets (plan 2026-12-28-fix-shared-homes T6, spec D5). */
const OWN_BUILD = "your own build stays as it is, and any zone over it is refused, a bigger one too; level only ground clear of it";

for (const [why, zone] of [
  ["an 11 by 11 zone", { x1: -5, z1: -5, x2: 5, z2: 5 }],
  ["a 51 by 51 zone, tiled", { x1: -25, z1: -25, x2: 25, z2: 25 }],
] as const) test(`levelling over the own house says it stays: ${why} (plan 2026-12-28-fix-shared-homes T6)`, async () => {
  const detail = detailOf(await runStep(stepSchema.parse({ skill: "level_area", ...zone, y: 64 }), ownContext(ownGround(), { areas: [] }))) ?? "";
  assert.match(detail, /overlaps protected area #\d+ "your house" \(yours: leveling would dig it up\): /u);
  assert.ok(detail.includes(`: ${OWN_BUILD}`), detail);
  assert.ok(detail.endsWith(BOTH_WORDS), detail);
  assert.doesNotMatch(detail, /choose another zone/u);
});

test("levelling over the bot's own farm box, with no house, says it stays (plan 2026-12-28-fix-shared-homes T6)", async () => {
  const runtime = levelingWorld();
  runtime.seedLand({ home: DOOR, owner: OWN });
  runtime.areas.push({ regionId: 902, label: "your farm", owner: OWN, min: { x: -20, y: 60, z: -20 }, max: { x: -14, y: 70, z: -14 } });
  const detail = detailOf(await runStep(stepSchema.parse({ skill: "level_area", x1: -18, z1: -18, x2: -16, z2: -16, y: 64 }), ownContext(runtime, { areas: [], ownHouses: () => [] }))) ?? "";
  assert.match(detail, /overlaps protected area #902 "your farm" \(yours: leveling would dig it up\): /u);
  assert.ok(detail.endsWith(OWN_BUILD), detail);
});

test("levelling over the own house and another's area keeps today's words (plan 2026-12-28-fix-shared-homes T6)", async () => {
  const runtime = ownGround();
  runtime.areas.push({ regionId: 901, label: "Steve's garden", owner: "Steve", min: { x: 12, y: 60, z: 12 }, max: { x: 16, y: 72, z: 16 } });
  const detail = detailOf(await runStep(AROUND_TOM, ownContext(runtime, { areas: [] }))) ?? "";
  assert.match(detail, /: choose another zone clear of them/u);
  assert.doesNotMatch(detail, /stays as it is/u);
});

test("levelling over the own house with a requester keeps the asker clause after the own words (plan 2026-12-28-fix-shared-homes T6)", async () => {
  const context = ownContext(ownGround(), { areas: [], requester: "Steve" });
  const zone = { minX: -5, maxX: 5, minZ: -5, maxZ: 5 };
  const blocked = await levelBlockers(context, zone, 64, "the zone", { ownWay: async () => "" });
  assert.equal(blocked?.status, "failed");
  assert.ok(detailOf(blocked)?.endsWith(`${OWN_BUILD}, or give the order up saying why: Steve hears your reason`), detailOf(blocked) ?? "");
});

test("a caller without ownWay keeps today's words over the own house (plan 2026-12-28-fix-shared-homes T6)", async () => {
  const zone = { minX: -5, maxX: 5, minZ: -5, maxZ: 5 };
  const blocked = await levelBlockers(ownContext(ownGround(), { areas: [] }), zone, 64, "the zone", {});
  assert.equal(blocked?.status, "failed");
  assert.match(detailOf(blocked) ?? "", /: choose another zone clear of it$/u);
  assert.doesNotMatch(detailOf(blocked) ?? "", /stays as it is/u);
});
