// Support dependency across the body footprint and stance.
import assert from "node:assert/strict";
import test from "node:test";
import { MemoryWorld } from "./memory-world.js";
import { breakWouldHurtByFall, bodyDependsOnBlock, standsOverDropOnlyOn } from "./body-support.js";

type Cell = [x: number, y: number, z: number];
const SOLID = { stateId: 1 };
const AIR = { stateId: 0 };
const WATER = { stateId: 2, collisionShapes: [], traits: { empty: true, liquid: "water", liquidSource: true } } as const;
const LAVA = { stateId: 3, collisionShapes: [], traits: { empty: true, liquid: "lava", liquidSource: true } } as const;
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
    ["deep water under a long fall", false, over, [[[0, 50, 0], WATER], [[0, 49, 0], WATER]]],
    ["one water cell on the floor of a long fall", true, over, [[[0, 50, 0], WATER], [[0, 49, 0], SOLID]]],
    ["lava within the harmless height", true, over, [[[0, 60, 0], LAVA]]],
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
