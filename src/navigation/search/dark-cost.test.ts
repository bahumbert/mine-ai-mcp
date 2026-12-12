/**
 * The dark price of a walk (plan 2026-12-11-l5-death-trips-a2 Task 2, owner 2026-12-12: "if light is 0 then the path is costlier, like twice").
 * Navigation-layer cases: the price a search is given, what the catalogue charges for it, the route it bends, and the goal weight chosen once
 * at the start. The light reading itself is `mineflayer/dark-step-price.test.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WELL_FED, flatWorld, observation, planningStart } from "../../test-support/navigation.js";
import { HORIZONTAL_TICKS_PER_BLOCK, exactBlockGoal } from "../goals/index.js";
import { type GeneratedMovement, createMovementCatalogue } from "../movements/catalogue.js";
import { createMovementPolicy } from "../movements/policy.js";
import type { DarkStepPrice } from "../step-field.js";
import { IncrementalSearch, type SearchUpdate } from "./search.js";
import type { BlockPosition } from "../world/world.js";

const FEET = { x: -4, y: 63, z: 0 };
const GOAL = { x: 4, y: 63, z: 0 };

/** A dark price over the cells `isDark` names: the owner's factor 2 as the plan states it (one more ordinary sprinted block). */
function darkOver(isDark: (x: number, z: number) => boolean, heuristicScale = 1): DarkStepPrice {
  return {
    costAt: (x, _y, z) => (isDark(x, z) ? HORIZONTAL_TICKS_PER_BLOCK : 0),
    fingerprint: `test:${heuristicScale}`,
    heuristicScale,
  };
}

function searchWith(darkPrice: DarkStepPrice | null, goal = GOAL, start = FEET, expansions?: { limitAt: number }) {
  const resolved = exactBlockGoal(goal).resolve(observation(start.x, start.y, start.z));
  if (resolved.kind !== "active") throw new Error(resolved.observation);
  let spent = 0;
  const catalogue = createMovementCatalogue();
  return new IncrementalSearch({
    id: "dark-cost",
    start: planningStart(start),
    goal: resolved,
    ...(expansions ? { limits: { failureTimeoutMs: expansions.limitAt - 1 } } : {}),
    now: expansions ? () => spent : () => 0,
    context: {
      world: flatWorld(),
      policy: createMovementPolicy(),
      player: WELL_FED,
      catalogue: expansions
        ? { generate: (state, context, digContext, routeFeet) => { spent += 1; return catalogue.generate(state, context, digContext, routeFeet); } }
        : catalogue,
      ...(darkPrice ? { darkPrice } : {}),
    },
  });
}

function routeOf(update: SearchUpdate): readonly BlockPosition[] {
  assert.ok(update.kind === "complete" || update.kind === "segment_ready", `the search ended ${update.kind}`);
  if (update.kind !== "complete" && update.kind !== "segment_ready") return [];
  return update.plan.steps.map((step) => step.to);
}

const BUDGET = { maximumExpansions: 5_000, maximumMilliseconds: Infinity } as const;

function generateInto(darkPrice: DarkStepPrice | null): GeneratedMovement[] {
  return createMovementCatalogue()
    .generate(
      planningStart({ x: 0, y: 63, z: 0 }),
      { world: flatWorld(), policy: createMovementPolicy(), player: WELL_FED, ...(darkPrice ? { darkPrice } : {}) },
      { submergedAtEyes: false, onGround: true, aquaAffinity: false, effects: {} },
    )
    .toArray();
}

const into = (x: number, z: number) => (movement: GeneratedMovement) => movement.step.to.x === x && movement.step.to.z === z && movement.step.to.y === 63;

test("a step into a dark cell costs one ordinary sprinted block more, in the cost and in the hazard", () => {
  const plain = generateInto(null).find(into(1, 0));
  const priced = generateInto(darkOver((x, z) => x === 1 && z === 0)).find(into(1, 0));
  assert.ok(plain && priced);
  assert.equal(priced.cost, plain.cost + HORIZONTAL_TICKS_PER_BLOCK, "the old code charged the step alone");
  assert.equal(priced.step.cost.hazardPenalty, plain.step.cost.hazardPenalty + HORIZONTAL_TICKS_PER_BLOCK);
  const elsewhere = generateInto(darkOver((x, z) => x === 1 && z === 0)).find(into(0, 1));
  assert.equal(elsewhere?.cost, generateInto(null).find(into(0, 1))?.cost, "a lit neighbour costs what it did");
});

test("the way over lit ground wins while it costs less than the dark way doubled", () => {
  // A dark band three cells wide across the line, two cells of lit ground either side of it: seven dark cells straight on,
  // four more cells of walking round. Cost: 7 x 4 extra ticks against about 4 x 4.
  const dark = darkOver((x, z) => x >= -3 && x <= 3 && z >= -1 && z <= 1);
  const way = routeOf(searchWith(dark).advance(BUDGET));
  assert.deepEqual(way.at(-1), GOAL, "the route still arrives");
  assert.equal(way.filter((cell) => cell.x >= -3 && cell.x <= 3 && Math.abs(cell.z) <= 1).length, 0, `the route crossed the dark band: ${JSON.stringify(way)}`);
  const unpriced = routeOf(searchWith(null).advance(BUDGET));
  assert.ok(unpriced.some((cell) => cell.z === 0 && cell.x === 0), "with no price the straight way is taken: the test sees the price bend it");
});

test("the dark way is still taken when the lit way costs more than the dark one doubled (a price, not a ban)", () => {
  // Dark on every row of the world but the last: the lit lane is five rows away on both sides of a 9-cell run.
  const dark = darkOver((x, z) => x >= -3 && x <= 3 && z >= -4 && z <= 4);
  const way = routeOf(searchWith(dark).advance(BUDGET));
  assert.deepEqual(way.at(-1), GOAL);
  assert.ok(way.some((cell) => cell.x === 0 && Math.abs(cell.z) <= 4), `the route did not cross the dark band: ${JSON.stringify(way)}`);
});

test("a search whose start is dark, with the goal estimate scaled by 2, visits about as many nodes as an unpriced one; at 1 it spreads", () => {
  // Open ground, every cell dark: each step costs 8 against the estimate's 4 a block (`goals/index.ts`), so unscaled the estimate under-promises by half.
  const goal = { x: 4, y: 63, z: 4 };
  const start = { x: -4, y: 63, z: -4 };
  const everywhere = (heuristicScale: number) => darkOver(() => true, heuristicScale);
  const visited = (price: DarkStepPrice | null) => {
    const update = searchWith(price, goal, start).advance(BUDGET);
    routeOf(update);
    return update.kind === "complete" ? update.evidence.visited : -1;
  };
  const baseline = visited(null);
  const scaled = visited(everywhere(2));
  const unscaled = visited(everywhere(1));
  assert.ok(unscaled > baseline * 2, `unscaled ${unscaled} nodes against ${baseline} unpriced: the spread the scale exists to remove`);
  assert.ok(scaled <= baseline * 1.25, `scaled ${scaled} nodes against ${baseline} unpriced`);
});

test("a partial route over dark ground is no shorter than over lit ground (every coefficient of the family still reaches)", () => {
  // The goal is far off the loaded ground, so the search ends on its failure limit with a segment toward it. Strict coefficients (1.5, 2) charge a
  // step's cost nearly whole: at 8 ticks a dark block against a 4-tick estimate gain they pick nothing unless the estimate is scaled with the cost.
  const far = { x: 400, y: 63, z: 0 };
  const segment = (price: DarkStepPrice | null) => {
    const update = searchWith(price, far, FEET, { limitAt: 60 }).advance({ maximumExpansions: 1_000, maximumMilliseconds: Infinity });
    assert.equal(update.kind, "segment_ready", `the search ended ${update.kind}`);
    return update.kind === "segment_ready" ? update.plan.end.x - FEET.x : -1;
  };
  const lit = segment(null);
  const dark = segment(darkOver(() => true, 2));
  assert.ok(lit >= 5, `the lit segment is a real one: ${lit} blocks`);
  assert.ok(dark >= lit, `dark segment ${dark} blocks against ${lit} lit`);
  const unscaled = segment(darkOver(() => true, 1));
  assert.ok(unscaled < lit, `without the scale the dark segment is shorter (${unscaled} against ${lit}): the case the scale answers`);
});
