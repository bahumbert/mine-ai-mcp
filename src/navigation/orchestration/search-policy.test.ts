// One search's policy hands the catalogue the body it weighs a missed jump against, and the price of a miss into lava.
import assert from "node:assert/strict";
import test from "node:test";
import { generateFrom } from "../../test-support/generate-movements.js";
import { createMovementPolicy } from "../movements/policy.js";
import { MemoryWorld } from "../world/memory-world.js";
import { LavaPriceWaiver, bodyHarmOf, searchPolicyOf } from "./search-policy.js";

const ORIGIN = { x: 0, y: 63, z: 0 };
const LAVA = { stateId: 10, collisionShapes: [], traits: { empty: true, liquid: "lava" as const, safeToBreak: false } };

/** A one-wide gap three deep with lava at the bottom. */
function lavaGap(): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -3; x <= 6; x += 1)
    for (let y = 55; y <= 67; y += 1) world.load({ x, y, z: 0 }, { stateId: y <= (x === 1 ? 59 : 62) ? 1 : 0 });
  world.load({ x: 1, y: 60, z: 0 }, LAVA);
  return world;
}

/** The jump over the gap as one search of a body with `health` offers it, against a danger line of 8. */
function jumpAt(health: number, world: MemoryWorld, waiver: LavaPriceWaiver, unpriced = false) {
  const rule = { safe: 3, multiplier: 1 };
  const policy = createMovementPolicy({
    touchesLava: () => false,
    hurtingDropNow: () => ({ health, criticalHealth: 8, budget: null, rule, maxHealth: 20 }),
  });
  const search = searchPolicyOf(policy, {
    relaxed: false, guarded: false, opensFarmland: false, hurtingDrop: null, failedEdges: undefined,
    harm: bodyHarmOf(policy, true), world, waiver, unpriced,
  });
  return generateFrom(world, ORIGIN, { policy: search }).find((movement) => movement.step.kind === "jump" && movement.step.to.x === 2);
}

test("a search of a body at its line is not offered the jump over lava; a full one takes it at the price, charged to the waiver", () => {
  assert.equal(jumpAt(8, lavaGap(), new LavaPriceWaiver()), undefined);
  const waiver = new LavaPriceWaiver();
  waiver.searchStarts();
  const jump = jumpAt(20, lavaGap(), waiver);
  assert.equal(jump?.step.cost.hazardPenalty, 100);
  assert.equal(waiver.openFor(true, ORIGIN), true, "a failed search that paid it is owed one more");
  waiver.searchStarts();
  assert.equal(jumpAt(20, lavaGap(), waiver)?.step.cost.hazardPenalty, 0, "the owed search pays nothing");
});

test("a search that looks for a held jump pays no lava price and charges nothing to the waiver", () => {
  const waiver = new LavaPriceWaiver();
  waiver.searchStarts();
  assert.equal(jumpAt(20, lavaGap(), waiver, true)?.step.cost.hazardPenalty, 0);
  assert.equal(waiver.openFor(false, ORIGIN), false);
  assert.equal(waiver.waived, false);
});
