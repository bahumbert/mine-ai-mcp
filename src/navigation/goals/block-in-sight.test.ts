import assert from "node:assert/strict";
import test from "node:test";
import { observation, planningStart } from "../../test-support/navigation.js";
import type { BlockPosition, NavigationObservation } from "../world/world.js";
import type { MemoryBlock } from "../world/memory-world.js";
import { MemoryWorld } from "../world/memory-world.js";
import type { Goal, ResolvedGoal } from "./goal.js";
import { blockInSightGoal, seesBlockFrom, standingSpotSees } from "./block-in-sight.js";

const chest: BlockPosition = { x: 0, y: 63, z: 3 };
const chestBlock: MemoryBlock = {
  stateId: 100,
  collisionShapes: [{ minX: 0.0625, minY: 0, minZ: 0.0625, maxX: 0.9375, maxY: 0.875, maxZ: 0.9375 }],
  traits: { interactive: true, safeToBreak: true },
};
/** An observation no node of these tests stands on, so no node is the start node. */
const elsewhere = observation(-4, 63, -4);

/**
 * The sight world: floor y 62 and air above it over x -1..1, z -1..9, the chest at `(0,63,3)` (`null` leaves that cell
 * unloaded), and a full wall at z 2 over x -1..1, y 63..64. flatWorld loads only x and z -5..5, so the lines of sight from
 * z 6..8 would stop at unloaded cells without this.
 */
function sightWorld(block: MemoryBlock | null = chestBlock): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -1; x <= 1; x += 1)
    for (let z = -1; z <= 9; z += 1)
      for (let y = 62; y <= 65; y += 1) {
        if (x === chest.x && y === chest.y && z === chest.z) continue;
        world.load({ x, y, z }, { stateId: y === 62 ? 1 : 0 });
      }
  if (block !== null) world.load(chest, block);
  for (let x = -1; x <= 1; x += 1) for (let y = 63; y <= 64; y += 1) world.load({ x, y, z: 2 }, { stateId: 1 });
  return world;
}

function activeGoal(goal: Goal, at: NavigationObservation = elsewhere) {
  const resolved: ResolvedGoal = goal.resolve(at);
  if (resolved.kind !== "active") throw new Error("Expected an active block-in-sight goal.");
  return resolved;
}

function nodeAt(x: number, y: number, z: number) {
  return planningStart({ x, y, z }).node;
}

test("a cell behind the wall does not see the chest, a cell beside it does", () => {
  const goal = activeGoal(blockInSightGoal(chest, 4.5));
  const world = sightWorld();
  assert.equal(goal.isSatisfied(nodeAt(0, 63, 0), world), false);
  assert.equal(goal.isSatisfied(nodeAt(0, 63, 4), world), true);
});

test("the reach ends between 7 and 8 blocks from the chest's top face", () => {
  const goal = activeGoal(blockInSightGoal(chest, 4.5));
  const world = sightWorld();
  assert.equal(goal.isSatisfied(nodeAt(0, 63, 7), world), true);
  assert.equal(goal.isSatisfied(nodeAt(0, 63, 8), world), false);
});

test("the start node is judged where the bot stands, any other node at its cell centre", () => {
  const world = sightWorld();
  const atWall = { ...observation(0, 63, 8), position: { x: 0.5, y: 63, z: 8 } };
  const start = activeGoal(blockInSightGoal(chest, 4.6), atWall);
  assert.equal(start.isSatisfied(nodeAt(0, 63, 8), world), true);
  const other = activeGoal(blockInSightGoal(chest, 4.6));
  assert.equal(other.isSatisfied(nodeAt(0, 63, 8), world), false);
  const airborne = { ...observation(0, 63, 8), position: { x: 0.5, y: 63, z: 8 }, stance: "airborne" as const };
  assert.equal(activeGoal(blockInSightGoal(chest, 4.6), airborne).isSatisfied(nodeAt(0, 63, 8), world), false);
});

test("an unloaded chest and an air cell in its place are never in sight", () => {
  const goal = activeGoal(blockInSightGoal(chest, 4.5));
  assert.equal(goal.isSatisfied(nodeAt(0, 63, 4), sightWorld(null)), false);
  assert.equal(goal.isSatisfied(nodeAt(0, 63, 4), sightWorld({ stateId: 0 })), false);
});

test("the heuristic is zero within reach and positive beyond it", () => {
  const goal = activeGoal(blockInSightGoal(chest, 4.5));
  assert.equal(goal.heuristic(nodeAt(0, 63, 4)), 0);
  assert.ok(goal.heuristic(nodeAt(0, 63, 20)) > 0);
});

test("a doorway cell that sees the chest is no end, the cell past it is", () => {
  const world = sightWorld();
  const door = { stateId: 5, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 0.1875 }], traits: { openable: true } };
  world.load({ x: 1, y: 63, z: 4 }, door);
  world.load({ x: 1, y: 64, z: 4 }, { ...door, traits: { openable: true, upperHalf: true } });
  const goal = activeGoal(blockInSightGoal(chest, 4.5));
  assert.equal(goal.isSatisfied(nodeAt(1, 63, 4), world), false);
  assert.equal(goal.isSatisfied(nodeAt(0, 63, 4), world), true);
});

test("standingSpotSees refuses an openable feet or head cell even when the line is clear", () => {
  const world = sightWorld();
  world.load({ x: 0, y: 63, z: 4 }, { stateId: 5, traits: { openable: true } });
  const read = world.blockAt.bind(world);
  assert.equal(standingSpotSees(read, { x: 0.5, y: 63, z: 4.5 }, chest, 4.5), false);
  assert.equal(seesBlockFrom(read, { x: 0.5, y: 63, z: 4.5 }, chest, 4.5), true);
});
