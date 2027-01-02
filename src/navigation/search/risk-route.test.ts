// A search and a step whose possible miss is weighed: what it reports as refused, and where a partial route stops.
import assert from "node:assert/strict";
import test from "node:test";
import { WELL_FED, flatWorld, planningStart } from "../../test-support/navigation.js";
import { type GeneratedMovement, type MovementCatalogue, createMovementCatalogue } from "../movements/catalogue.js";
import { movementList } from "../movements/movement-candidates.js";
import { createMovementPolicy } from "../movements/policy.js";
import { MemoryWorld } from "../world/memory-world.js";
import type { SearchLimits } from "./search-result.js";
import { SearchRefusals } from "./search-result.js";
import { IncrementalSearch, type SearchUpdate } from "./search.js";

const ORIGIN = { x: 0, y: 63, z: 0 };

/** One walk east per cell; the step onto `riskAt` needs the caller's consent. */
function corridor(riskAt: number): MovementCatalogue {
  return {
    generate: (state) => {
      const from = state.node.feet;
      const to = { ...from, x: from.x + 1 };
      const movement: GeneratedMovement = {
        step: {
          id: `${to.x}`, kind: "walk", from, to, validArrivals: [to], preconditions: [], effects: [],
          operations: [{ kind: "move", movement: "walk", target: { x: to.x + 0.5, y: to.y, z: to.z + 0.5 } }],
          cost: { expectedTicks: 1, breakPenalty: 0, placementPenalty: 0, hazardPenalty: 0, total: 1 },
          ...(to.x === riskAt && { risk: { blocks: 4, damage: 2, kind: "fall" as const, needsAccepted: true as const } }),
        },
        to, cost: 1, remainingScaffolds: 0, state: { node: { ...state.node, feet: to }, overlay: state.overlay },
      };
      return movementList([movement]);
    },
  };
}

function search(catalogue: MovementCatalogue, goalX: number, limits?: SearchLimits, world = flatWorld()): SearchUpdate {
  return new IncrementalSearch({
    id: "risk", start: planningStart(ORIGIN), now: () => 0, ...(limits && { limits }),
    goal: { kind: "active", revision: "east", heuristic: (node) => goalX - node.feet.x, isSatisfied: (node) => node.feet.x === goalX },
    context: { world, policy: createMovementPolicy(), player: WELL_FED, catalogue },
  }).advance();
}

const planned = (update: SearchUpdate) => {
  assert.ok(update.kind === "segment_ready" || update.kind === "complete", update.kind);
  return update.plan;
};

test("a partial route stops before a step that needed the consent", () => {
  const plan = planned(search(corridor(7), 30, { maximumRadius: 10 }));
  assert.equal(plan.end.x, 6);
  assert.equal(plan.steps.length, 6);
});

test("a partial route whose first step needs the consent is not walked at all", () => {
  assert.equal(search(corridor(1), 30, { maximumRadius: 10 }).kind, "limit");
});

test("a complete route keeps the step that needed the consent", () => {
  const plan = planned(search(corridor(7), 10));
  assert.equal(plan.complete, true);
  assert.equal(plan.steps.length, 10);
});

test("the search keeps the least damaging refused risk apart from the refused drop", () => {
  const refusals = new SearchRefusals();
  const landing = ORIGIN;
  refusals.refusedRisk({ blocks: 9, damage: 5, landing, kind: "fall" });
  refusals.refusedDrop({ blocks: 6, damage: 3, landing, into: "ground" });
  refusals.refusedRisk({ blocks: 7, damage: 4, landing, kind: "fall" });
  refusals.refusedRisk({ blocks: 8, damage: 19, landing, kind: "lava" });
  assert.equal(refusals.evidence().refusedRisk?.damage, 4);
  assert.equal(refusals.evidence().refusedDrop?.damage, 3);
});

/** A corridor with a consented step at x=4 and, at `hurtAt`, a hurting drop the route cannot pass. */
function hurtingEnd(hurtAt: number): MovementCatalogue {
  const straight = corridor(4);
  return {
    generate: (state, ...rest) => {
      if (state.node.feet.x >= hurtAt) return movementList([]);
      const [movement] = straight.generate(state, ...rest).toArray();
      if (movement!.to.x !== hurtAt) return movementList([movement!]);
      const node = { ...movement!.state.node, hurtDrops: 1 as const };
      return movementList([{ ...movement!, state: { ...movement!.state, node }, step: { ...movement!.step, hurtingDrop: { blocks: 5, damage: 2 } } }]);
    },
  };
}

test("the best hurting route of an exhausted search stops before the consented step too", () => {
  const plan = planned(search(hurtingEnd(7), 30));
  assert.equal(plan.end.x, 3);
  assert.equal(plan.steps.length, 3);
});

test("the cut end of the best hurting route is no sideways hang on a climbable", () => {
  // The cell before the consented step is a ladder with nothing under it: a route may not stop there.
  const world = flatWorld();
  world.load({ x: 3, y: ORIGIN.y - 1, z: 0 }, { stateId: 0 });
  world.load({ x: 3, y: ORIGIN.y, z: 0 }, { stateId: 12, collisionShapes: [], traits: { climbable: true, empty: true } });
  assert.equal(search(hurtingEnd(7), 30, undefined, world).kind, "no_path");
});

test("a complete route whose last move no longer holds is cut before the consented step", () => {
  const straight = corridor(4);
  let lastAsked = 0;
  // The last move is offered while searching and gone when the route is rebuilt.
  const catalogue: MovementCatalogue = {
    generate: (state, ...rest) => state.node.feet.x === 9 && ++lastAsked > 1 ? movementList([]) : straight.generate(state, ...rest),
  };
  const plan = planned(search(catalogue, 10));
  assert.equal(plan.complete, false);
  assert.equal(plan.end.x, 3);
});

/** A corridor cut by a one-wide pit six deep, with a floor: no way round. */
function flooredPit(): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -3; x <= 6; x += 1)
    for (let y = 50; y <= 67; y += 1) world.load({ x, y, z: 0 }, { stateId: y <= (x === 1 ? 56 : 62) ? 1 : 0 });
  return world;
}

test("a held walk over a floored pit reports the jump's risk as well as the drop", () => {
  const rule = { safe: 3, multiplier: 1 };
  const update = new IncrementalSearch({
    id: "pit", start: planningStart(ORIGIN), now: () => 0,
    goal: { kind: "active", revision: "over", heuristic: (node) => 4 - node.feet.x, isSatisfied: (node) => node.feet.x === 4 },
    context: {
      world: flooredPit(), player: WELL_FED, catalogue: createMovementCatalogue(),
      policy: createMovementPolicy({
        allowDigging: false, allowPlacing: false, hurtingDrop: { budget: 0, rule },
        bodyHarm: { rule, margin: -7, lavaDamage: 19, maxHealth: 20, accepted: 0 },
      }),
    },
  }).advance();
  assert.equal(update.kind, "no_path");
  assert.equal(update.evidence.refusedDrop?.damage, 3);
  assert.equal(update.evidence.refusedRisk?.damage, 5);
});
