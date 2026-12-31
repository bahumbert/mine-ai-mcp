// Support dependency across the body footprint and stance.
import assert from "node:assert/strict";
import test from "node:test";
import type { MemoryBlock } from "./memory-world.js";
import { MemoryWorld } from "./memory-world.js";
import { breakWouldHurtByFall, bodyDependsOnBlock, digDropsBodyBesideFloor, floorBesideStrands, standsOverDropOnlyOn } from "./body-support.js";
import type { BlockPosition, Position3 } from "./world.js";

type Cell = [x: number, y: number, z: number];
const SOLID = { stateId: 1 };
const AIR: MemoryBlock = { stateId: 0 };
const OPEN_WATER = { stateId: 2, collisionShapes: [], traits: { empty: true, liquid: "water", liquidSource: true } } as const;
const OPEN_LAVA = { stateId: 3, collisionShapes: [], traits: { empty: true, liquid: "lava", liquidSource: true } } as const;
const SAND = { stateId: 4, traits: { falling: true } };
const LADDER = { stateId: 5, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 0.1875 }], traits: { empty: false, climbable: true } };

/** Two columns of air from `lowest` to 64 with the block to break at 0,62,0; every other cell unloaded. */
function shaft(extra: readonly (readonly [Cell, Parameters<MemoryWorld["load"]>[1]])[], lowest = 40): MemoryWorld {
  const world = new MemoryWorld();
  for (const x of [0, 1]) for (let y = lowest; y <= 64; y += 1) world.load({ x, y, z: 0 }, AIR);
  world.load({ x: 0, y: 62, z: 0 }, SOLID);
  for (const [[x, y, z], block] of extra) world.load({ x, y, z }, block);
  return world;
}

test("a break hurts by its fall only when it takes the body's last support over more than the longest dry fall", () => {
  const over = { x: 0.5, y: 63, z: 0.5 };
  const edge = { x: 1, y: 63, z: 0.5 };
  const rows: [name: string, expected: boolean, position: typeof over, extra: Parameters<typeof shaft>[0], lowest?: number][] = [
    ["ground 3 below the feet", false, over, [[[0, 59, 0], SOLID]]],
    ["ground 4 below the feet", true, over, [[[0, 58, 0], SOLID]]],
    ["deep water under a long fall", false, over, [[[0, 50, 0], OPEN_WATER], [[0, 49, 0], OPEN_WATER]]],
    ["one water cell on the floor of a long fall", true, over, [[[0, 50, 0], OPEN_WATER], [[0, 49, 0], SOLID]]],
    ["lava within the harmless height", true, over, [[[0, 60, 0], OPEN_LAVA]]],
    ["a body still falling onto the block", true, { x: 0.5, y: 63.4, z: 0.5 }, []],
    ["a body that lands on a block above it first", false, { x: 0.5, y: 65, z: 0.5 }, [[[0, 63, 0], SOLID]]],
    ["a body beside the block's column", false, { x: 1.5, y: 63, z: 0.5 }, []],
    ["at an edge, the other column carries", false, edge, [[[1, 62, 0], SOLID]]],
    ["at an edge, the other column catches the fall", false, edge, [[[1, 61, 0], SOLID]]],
    ["at an edge over a drop on both sides", true, edge, []],
    ["sand under the feet rests on the block", true, { x: 0.5, y: 64, z: 0.5 }, [[[0, 63, 0], SAND]]],
    ["sand on the block over ground", false, { x: 0.5, y: 64, z: 0.5 }, [[[0, 63, 0], SAND], [[0, 61, 0], SOLID]]],
    ["a ladder under the feet carries the body", true, over, [[[0, 62, 0], LADDER]]],
    ["a ladder the body hangs in carries it", true, { x: 0.5, y: 62.5, z: 0.5 }, [[[0, 62, 0], LADDER]]],
    ["an unloaded cell under the block counts as a deep fall", true, over, [], 61],
  ];
  for (const [name, expected, position, extra, lowest] of rows) {
    const world = shaft(extra, lowest);
    assert.equal(breakWouldHurtByFall(world, position, { x: 0, y: 62, z: 0 }, 3), expected, name);
  }
});

test("body support follows footprint, alternate floor, height and floating stance", () => {
  const world = new MemoryWorld();
  const target = { x: 1, y: 62, z: 0 };
  const read = world.blockAt.bind(world);
  const cases = [
    { position: { x: 0.85, y: 63, z: 0.5 }, floating: false, expected: true },
    { position: { x: 0.7, y: 63, z: 0.5 }, floating: false, expected: false },
    { position: { x: 1.5, y: 63, z: -0.15 }, floating: false, expected: true },
    { position: { x: 0.85, y: 63, z: -0.15 }, floating: false, expected: true },
    { position: { x: 1.5, y: 63, z: 0.5 }, floating: false, expected: true },
    { position: { x: 0.85, y: 63.2, z: 0.5 }, floating: true, expected: false },
    { position: { x: 0.85, y: 63.2, z: 0.5 }, floating: false, expected: false },
    { position: { x: 0.85, y: 62.875, z: 0.5 }, floating: false, expected: true },
  ];
  for (const { position, floating, expected } of cases)
    assert.equal(bodyDependsOnBlock(position, floating, target, read), expected, JSON.stringify({ position, floating }));
  world.load({ x: 0, y: 62, z: 0 }, { stateId: 1, collisionShapes: [], traits: { empty: true } });
  assert.equal(bodyDependsOnBlock(cases[0]!.position, false, target, read), true, "air cannot carry the body");
  world.load({ x: 0, y: 62, z: 0 }, { stateId: 2, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 }], traits: { empty: false } });
  assert.equal(bodyDependsOnBlock(cases[0]!.position, false, target, read), false, "a safe alternate floor carries the body");
});

test("a body is on its own blocks over a drop when only they, or nothing yet, carry it there", () => {
  const over = { x: 0.5, y: 63, z: 0.5 };
  const own = (cell: { x: number; y: number }) => cell.x === 0 && cell.y === 62;
  const rows: [name: string, expected: boolean, position: typeof over, extra: Parameters<typeof shaft>[0]][] = [
    ["its own block alone", true, over, []],
    ["one foot on another block", false, { x: 1, y: 63, z: 0.5 }, [[[1, 62, 0], SOLID]]],
    ["its own block with ground within a harmless fall", false, over, [[[0, 60, 0], SOLID]]],
    ["no block yet, a drop below: a route would lay one there", true, { x: 1.5, y: 63, z: 0.5 }, []],
    ["no block yet, ground just below", false, { x: 1.5, y: 63, z: 0.5 }, [[[1, 61, 0], SOLID]]],
    ["another block as deep as a harmless fall", false, { x: 1.5, y: 63, z: 0.5 }, [[[1, 59, 0], SOLID]]],
    ["another block one deeper", true, { x: 1.5, y: 63, z: 0.5 }, [[[1, 58, 0], SOLID]]],
  ];
  for (const [name, expected, position, extra] of rows) assert.equal(standsOverDropOnlyOn(shaft(extra), position, own, 3), expected, name);
  // A route raises its pillar from the level the body stands on now: ground there makes a high stance no drop.
  assert.equal(standsOverDropOnlyOn(shaft([[[1, 50, 0], SOLID]]), { x: 1.5, y: 63, z: 0.5 }, own, 3, 51), false);
});

const STONE: MemoryBlock = { stateId: 1 };
const VINE: MemoryBlock = { stateId: 2, collisionShapes: [], traits: { climbable: true } };
const WATER: MemoryBlock = { stateId: 3, collisionShapes: [], traits: { liquid: "water", liquidSource: true } };
const LAVA: MemoryBlock = { stateId: 4, collisionShapes: [], traits: { liquid: "lava", liquidSource: true } };
const MAGMA: MemoryBlock = { stateId: 5, traits: { damaging: true } };
const FENCE: MemoryBlock = { stateId: 6, collisionShapes: [{ minX: 0.375, minY: 0, minZ: 0.375, maxX: 0.625, maxY: 1.5, maxZ: 0.625 }] };

/**
 * A stone floor the body (1.5,69,0.5) stands on at the dig target (1,68,0), a floor beside it at (0,68,0) on a stone column
 * (0,64..67,0), air at y 65..67 under the target and stone at 64. `null` leaves a cell unloaded.
 */
const BASE: Record<string, MemoryBlock | null> = {
  "1,68,0": STONE, "0,68,0": STONE, "0,67,0": STONE, "0,66,0": STONE, "0,65,0": STONE, "0,64,0": STONE,
  "1,67,0": AIR, "1,66,0": AIR, "1,65,0": AIR, "1,64,0": STONE,
  "0,69,0": AIR, "0,70,0": AIR, "1,70,0": AIR,
};
const BODY: Position3 = { x: 1.5, y: 69, z: 0.5 };
const TARGET = { x: 1, y: 68, z: 0 };

/** A world of `BASE` with `changes` applied; a `null` change is an unloaded cell. */
function worldOf(changes: Record<string, MemoryBlock | null>): MemoryWorld {
  const world = new MemoryWorld();
  for (const [key, block] of Object.entries({ ...BASE, ...changes })) {
    if (block === null) continue;
    const [x, y, z] = key.split(",").map(Number) as [number, number, number];
    world.load({ x, y, z }, block);
  }
  return world;
}

type CellPermit = (cell: BlockPosition) => boolean;
const ANY_CELL: CellPermit = () => true;
const dropCases: [string, Record<string, MemoryBlock | null>, Position3, boolean, CellPermit?][] = [
  ["a floor 4 under the target is beyond the drop of 3: the dig drops the body", {}, BODY, true],
  ["a floor 3 under the target stops the fall: the dig keeps the body", { "1,65,0": STONE }, BODY, false],
  ["water 2 under the target ends the fall: the dig keeps the body", { "1,66,0": WATER }, BODY, false],
  ["lava 1 under the target: the dig drops the body", { "1,67,0": LAVA, "1,66,0": STONE }, BODY, true],
  ["magma 1 under the target: the dig drops the body", { "1,67,0": MAGMA }, BODY, true],
  ["an unloaded cell under the target: the dig drops the body", { "1,64,0": null, "1,65,0": null, "1,66,0": null, "1,67,0": null }, BODY, true],
  ["a vine under the target over a deep drop: the dig drops the body", { "1,67,0": VINE, "1,64,0": null }, BODY, true],
  ["a vine reaching a block 3 under the target: the dig keeps the body", { "1,67,0": VINE, "1,66,0": VINE, "1,65,0": STONE }, BODY, false],
  ["no floor beside the body: the dig keeps the body as today", { "0,68,0": null }, BODY, false],
  ["a block in the cell beside the feet stops the floor beside: no floor", { "0,69,0": STONE }, BODY, false],
  ["the body at x 1.2 also rests on the floor beside: the dig keeps the body", {}, { x: 1.2, y: 69, z: 0.5 }, false],
  ["the body hanging in its own vine: the dig keeps the body", { "1,68,0": VINE, "1,69,0": VINE }, BODY, false],
  ["a floor 3 under the cell beside the feet is reached: the dig drops the body", { "0,68,0": AIR, "0,67,0": AIR, "0,66,0": AIR, "0,65,0": STONE }, BODY, true],
  ["a floor 4 under the cell beside the feet is beyond the drop: the dig keeps the body", { "0,68,0": AIR, "0,67,0": AIR, "0,66,0": AIR, "0,65,0": AIR, "0,64,0": STONE }, BODY, false],
  ["a block at head height in the cell beside the feet: the dig keeps the body", { "0,68,0": AIR, "0,67,0": AIR, "0,66,0": AIR, "0,65,0": STONE, "0,70,0": STONE }, BODY, false],
  ["the target's own column is not a floor beside it: the dig keeps the body", { "0,68,0": AIR, "0,67,0": AIR, "0,66,0": AIR, "0,65,0": AIR, "0,64,0": STONE, "1,69,0": AIR }, { x: 0.8, y: 69, z: 0.5 }, false],
  ["a floor 3 under the cell at +z of the feet is reached: the dig drops the body", { "0,69,0": STONE, "1,68,1": AIR, "1,67,1": AIR, "1,66,1": AIR, "1,65,1": STONE, "1,64,1": STONE, "1,69,1": AIR, "1,70,1": AIR }, BODY, true],
  ["a floor 4 under the cell at +z of the feet is beyond the drop: the dig keeps the body", { "0,69,0": STONE, "1,68,1": AIR, "1,67,1": AIR, "1,66,1": AIR, "1,65,1": AIR, "1,64,1": STONE, "1,69,1": AIR, "1,70,1": AIR }, BODY, false],
  ["a thin floor beside, air under it to y 64: the dig keeps the body", { "0,64,0": AIR, "0,65,0": AIR, "0,66,0": AIR, "0,67,0": AIR }, BODY, false],
  ["a floating floor beside two thick, air 3 under it: the dig keeps the body", { "0,64,0": AIR, "0,65,0": AIR, "0,66,0": AIR }, BODY, false],
  ["a floor beside hanging 3 over its foot, air between: the dig keeps the body", { "0,65,0": STONE, "0,66,0": AIR, "0,67,0": AIR }, BODY, false],
  ["a floor beside with one air cell under it, a column below: the dig keeps the body", { "0,67,0": AIR }, BODY, false],
  ["a water floor beside is a way down, and mayDig is not asked of it: the dig drops the body", { "0,68,0": WATER }, BODY, true, (cell) => cell.y !== 68],
  ["a body straddling the target with a column on the other side: the dig drops the body",
    { "0,68,0": AIR, "1,69,0": AIR, "-1,69,0": AIR, "-1,70,0": AIR, "-1,68,0": STONE, "-1,67,0": STONE, "-1,66,0": STONE, "-1,65,0": STONE, "-1,64,0": STONE },
    { x: 0.8, y: 69, z: 0.5 }, true],
  ["a floor beside hanging 4 over its foot: the dig keeps the body", { "0,65,0": AIR, "0,66,0": AIR, "0,67,0": AIR }, BODY, false],
  ["no cell may be dug: the dig keeps the body", {}, BODY, false, () => false],
  ["only the target's height may be dug: the dig keeps the body", {}, BODY, false, (cell) => cell.y === 68],
  ["every cell but the column's foot may be dug: the dig drops the body", {}, BODY, true, (cell) => !(cell.x === 0 && cell.y === 64 && cell.z === 0)],
  ["a fence beside the target's foot is no floor: the dig keeps the body", { "0,68,0": FENCE }, BODY, false],
  ["a vine above the target is not the fall's end: the dig keeps the body", { "1,67,0": VINE, "0,64,0": AIR, "0,65,0": AIR, "0,66,0": AIR }, BODY, false],
  ["a +z floor on air 3 under it, beside a floor that holds: the dig keeps the body", { "0,69,0": AIR, "1,68,1": STONE, "1,67,1": AIR, "1,66,1": AIR, "1,65,1": AIR, "1,69,1": AIR, "1,70,1": AIR }, BODY, false],
  ["both +z and -x floors stand on stone to y 64: the dig drops the body", { "1,68,1": STONE, "1,64,1": STONE, "1,65,1": STONE, "1,66,1": STONE, "1,67,1": STONE, "1,69,1": AIR, "1,70,1": AIR }, BODY, true],
];

for (const [name, changes, position, expected, mayDig = ANY_CELL] of dropCases) {
  test(`digDropsBodyBesideFloor: ${name}`, () => {
    const world = worldOf(changes);
    assert.equal(digDropsBodyBesideFloor(position, TARGET, 3, world.blockAt.bind(world), mayDig), expected);
  });
}

const strandCases: [string, Record<string, MemoryBlock | null>, boolean, { mayDig?: CellPermit; comesDown?: CellPermit }?][] = [
  ["a column beside down to the fall's end is a way down", {}, false],
  ["a column no cell of which may be dug strands the body", {}, true, { mayDig: () => false }],
  ["a floor beside with one air cell under it strands the body", { "0,67,0": AIR }, true],
  ["that floor, itself to come down, does not count", { "0,67,0": AIR }, false, { comesDown: (cell) => cell.x === 0 && cell.y === 68 }],
  ["no floor beside", { "0,68,0": null }, false],
  ["one way down and one floating floor: that one strands the body", { "1,68,1": STONE, "1,67,1": AIR, "1,69,1": AIR, "1,70,1": AIR }, true],
];

for (const [name, changes, expected, { mayDig = ANY_CELL, comesDown = () => false } = {}] of strandCases) {
  test(`floorBesideStrands: ${name}`, () => {
    const world = worldOf(changes);
    assert.equal(floorBesideStrands(BODY, TARGET, 3, world.blockAt.bind(world), mayDig, comesDown), expected);
  });
}
