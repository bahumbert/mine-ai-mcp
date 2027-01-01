// The one permission to land on farmland: what opens and ends it, and which catalogue moves tell a search one was left out.
import assert from "node:assert/strict";
import test from "node:test";
import { flatWorld, planningStart, WELL_FED } from "../../test-support/navigation.js";
import { createMovementCatalogue } from "../movements/catalogue.js";
import type { MovementKind, PlannedStep, RoutePlan } from "../movements/movement.js";
import { createMovementPolicy, type MovementPolicy } from "../movements/policy.js";
import type { MemoryWorld } from "../world/memory-world.js";
import type { NavigationObservation, WorldView } from "../world/world.js";
import { FarmlandLastResort } from "./farmland-escape.js";
import type { NavigationCalculationFailure } from "./process-events.js";

const FARMLAND_STATE = 5;
const refused = { noLandingOn: new Set([FARMLAND_STATE]) } as unknown as MovementPolicy;
/** Farmland under every cell. */
const field = { blockAt: () => ({ kind: "loaded", stateId: FARMLAND_STATE }) } as unknown as WorldView;
const failed = (kind: string, refusedFarmland = true) =>
  ({ kind, search: { ...(refusedFarmland && { refusedFarmland }) } }) as unknown as NavigationCalculationFailure;
const feet = { x: 0, y: 63, z: 0 };
const cell = { x: 2, y: 63, z: 0 };
const step = (kind: MovementKind) => ({ kind, to: cell, validArrivals: [] }) as unknown as PlannedStep;
const supported = { stance: "supported", position: { x: 2.5, y: 62.9375, z: 0.5 } } as unknown as NavigationObservation;
const plan = (complete: boolean, ...steps: PlannedStep[]) => ({ complete, steps }) as unknown as RoutePlan;

function opened(revision = "first"): FarmlandLastResort {
  const resort = new FarmlandLastResort();
  assert.equal(resort.openFor(failed("no_path"), feet, revision), true);
  return resort;
}

test("only a search with no path that left a landing on farmland out opens the permission", () => {
  for (const failure of [failed("search_limit"), failed("no_path", false)]) {
    const resort = new FarmlandLastResort();
    assert.equal(resort.openFor(failure, feet, "first"), false);
    assert.equal(resort.open, false);
  }
});

test("a search that fails under the permission ends it; the first failure stands only from the same feet", () => {
  const second = failed("no_path", false);
  const same = new FarmlandLastResort(), first = failed("no_path");
  same.openFor(first, feet, "first");
  assert.equal(same.judged(second, feet), first);
  assert.equal(same.open, false);
  assert.equal(opened().judged(second, { ...feet, x: 3 }), second);
});

for (const kind of ["jump", "sprint_jump", "parkour", "drop", "bucket_drop", "downward"] as const)
  for (const seen of ["arrival", "look"] as const)
    test(`a ${kind} onto farmland ends the permission (seen at the ${seen})`, () => {
      const resort = opened();
      resort.stepStarted(step(kind), refused, field);
      if (seen === "arrival") resort.standsAt(cell);
      else resort.look(supported);
      assert.equal(resort.open, false);
      assert.deepEqual(resort.evidence(supported), { farmlandLanding: { x: 2, y: 62, z: 0 } });
    });

test("a walk onto farmland is no landing", () => {
  const resort = opened();
  resort.stepStarted(step("walk"), refused, field);
  resort.standsAt(cell);
  assert.equal(resort.open, true);
});

test("a later target refuses farmland again, and may open the permission on its own search", () => {
  const resort = opened("first");
  resort.look(supported, "first");
  assert.equal(resort.open, true);
  resort.look(supported, "second");
  assert.equal(resort.open, false);
  assert.equal(resort.openFor(failed("no_path"), feet, "second"), true);
});

test("a complete route with no landing ends the permission; a partial one or one that lands keeps it", () => {
  const partial = opened();
  partial.planned(plan(false, step("walk")), refused, field);
  assert.equal(partial.open, true);
  partial.planned(plan(true, step("walk"), step("drop")), refused, field);
  assert.equal(partial.open, true);
  partial.planned(plan(true, step("walk")), refused, field);
  assert.equal(partial.open, false);
  assert.equal(partial.openFor(failed("no_path"), feet, "first"), false, "the run had its one search");
});

/** Every move the catalogue offers from (0, 63, 0), and how many it told the search it left out for farmland. */
function generated(world: MemoryWorld, policy: Parameters<typeof createMovementPolicy>[0]) {
  let told = 0;
  const moves = createMovementCatalogue().generate(planningStart({ x: 0, y: 63, z: 0 }, 0),
    { world, policy: createMovementPolicy(policy), player: WELL_FED, stepField: null, refusedFarmland: () => { told++; } },
    { submergedAtEyes: false, onGround: true, aquaAffinity: false, effects: {}, breathesUnderWater: false, eyesWetStanding: false }).toArray();
  return { moves: moves.map(({ step }) => `${step.kind} ${step.to.x},${step.to.y},${step.to.z}`), told };
}

type Edit = readonly [number, number, number, "air" | "farmland"];
function edited(edits: readonly Edit[]): MemoryWorld {
  const world = flatWorld();
  for (const [x, y, z, what] of edits) world.load({ x, y, z }, what === "air" ? { stateId: 0 }
    : { stateId: FARMLAND_STATE, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 0.9375, maxZ: 1 }] });
  return world;
}

for (const [name, move, edits] of [
  ["drop", "drop 1,62,0", [[1, 62, 0, "air"], [1, 61, 0, "farmland"]]],
  ["descent", "drop 1,62,0", [[1, 61, 0, "farmland"]]],
  ["dig down", "downward 0,62,0", [[0, 61, 0, "farmland"]]],
  ["gap jump", "jump 2,63,0", [[1, 62, 0, "air"], [2, 62, 0, "farmland"], [0, 66, 0, "air"], [1, 66, 0, "air"], [2, 66, 0, "air"]]],
] as const)
  test(`a ${name} left out for farmland is told to the search`, () => {
    const world = edited(edits);
    const free = generated(world, {});
    assert.equal(free.moves.includes(move), true, `the fixture offers ${move} without the refusal: ${free.moves.join("; ")}`);
    assert.equal(free.told, 0);
    const kept = generated(world, { noLandingOn: new Set([FARMLAND_STATE]) });
    assert.equal(kept.moves.includes(move), false);
    assert.ok(kept.told > 0, "the search was told");
  });

test("the caller's word is asked with held as the failed search has it: five blocks from its start is held, six is not", () => {
  const asked: boolean[] = [];
  const word = (failure: { readonly held: boolean }) => {
    asked.push(failure.held);
    return true;
  };
  const farmlandFailure = (farthestVisited: number) =>
    ({ kind: "no_path", search: { refusedFarmland: true, farthestVisited } }) as unknown as NavigationCalculationFailure;
  new FarmlandLastResort().openFor(farmlandFailure(5), feet, "first", word);
  new FarmlandLastResort().openFor(farmlandFailure(6), feet, "first", word);
  assert.deepEqual(asked, [true, false]);
});
