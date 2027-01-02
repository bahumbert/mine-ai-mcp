// A movement that carries past its destination may end one cell on only where the movement policy would let it step.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { type Cell, generateFrom } from "../../test-support/generate-movements.js";
import { createMineflayerMovementPolicy } from "../mineflayer/movement-policy.js";
import { MemoryWorld } from "../world/memory-world.js";

const ORIGIN: Cell = { x: 0, y: 63, z: 0 };
const SOLID = { stateId: 1 } as const;
const AIR = { stateId: 0 } as const;
const LAVA = { stateId: 10, collisionShapes: [], traits: { empty: true, liquid: "lava" as const, safeToBreak: false } };
const WATER = { stateId: 11, collisionShapes: [], traits: { empty: true, liquid: "water" as const, liquidSource: true, safeToBreak: false } };

/** A one-deep gap east of the takeoff, level ground past it. */
function gap(): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -3; x <= 12; x += 1)
    for (let z = -6; z <= 6; z += 1)
      for (let y = 58; y <= 67; y += 1) world.load({ x, y, z }, y <= (x === 1 ? 61 : 62) ? SOLID : AIR);
  return world;
}

/** The cells the jump from the origin over the gap may arrive on, under the production step rules. */
function arrivalsOfTheJump(world: MemoryWorld): number[] {
  const { decideStep } = createMineflayerMovementPolicy(createFakeBot().bot);
  const jump = generateFrom(world, ORIGIN, { policy: { decideStep } })
    .find((movement) => movement.step.kind === "jump" && movement.step.to.x === 2 && movement.step.to.z === 0);
  assert.ok(jump);
  return jump.step.validArrivals.map((cell) => cell.x);
}

test("a dry free cell past a jump's landing is a second arrival", () => {
  assert.deepEqual(arrivalsOfTheJump(gap()), [2, 3]);
});

test("a second cell lava is about to flow into is no arrival", () => {
  const world = gap();
  world.load({ x: 3, y: 63, z: 1 }, LAVA);
  assert.deepEqual(arrivalsOfTheJump(world), [2]);
});

test("a second cell in deep open water is no arrival", () => {
  const world = gap();
  for (let x = 3; x <= 12; x += 1)
    for (let z = -6; z <= 6; z += 1) for (let y = 59; y <= 63; y += 1) world.load({ x, y, z }, y === 59 ? SOLID : WATER);
  assert.deepEqual(arrivalsOfTheJump(world), [2]);
});
