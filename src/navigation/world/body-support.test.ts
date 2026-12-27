// Support dependency across the body footprint and stance.
import assert from "node:assert/strict";
import test from "node:test";
import type { MemoryBlock } from "./memory-world.js";
import { MemoryWorld } from "./memory-world.js";
import { bodyDependsOnBlock, digDropsBodyBesideFloor } from "./body-support.js";
import type { BlockPosition, Position3 } from "./world.js";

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

const AIR: MemoryBlock = { stateId: 0 };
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
