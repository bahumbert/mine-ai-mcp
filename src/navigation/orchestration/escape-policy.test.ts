import assert from "node:assert/strict";
import test from "node:test";
import { type FakeBot, createFakeBot } from "../../test-support/fake-bot/index.js";
import { loadLavaAtDiagonals, loadNamedBlock } from "../../test-support/layered-world.js";
import { FAILURE_A_START, WELL_FED, failureAScene, flatWorld, planningStart } from "../../test-support/navigation.js";
import { type GeneratedMovement, createMovementCatalogue } from "../movements/catalogue.js";
import type { MovementKind, PlannedStep } from "../movements/movement.js";
import { BREAK_OPENS_INTO_LIQUID, createMovementPolicy, type MovementPolicy } from "../movements/policy.js";
import { createMovements } from "../runtime.js";
import { digContextAt } from "../search/dig-context.js";
import { startWaterRegion } from "../search/start-water.js";
import { MemoryWorld } from "../world/memory-world.js";
import type { BlockPosition } from "../world/world.js";
import { RELAXED_DIG_STRAIGHT_DOWN, RELAXED_FLOWING_WATER, RELAXED_FALL_DAMAGE, RelaxedRulesUsed, isShutInByEscapableRefusals, relaxedForEscape } from "./escape-policy.js";
import type { NavigationCalculationFailure } from "./process-events.js";

const FEET = { x: 0, y: 63, z: 0 } as const;
const BELOW = { x: 0, y: 62, z: 0 } as const;
const BESIDE = { x: 1, y: 63, z: 0 } as const;

/** A step of a committed route: its moves and the cells it breaks first. */
function step(kind: MovementKind, to: BlockPosition, breaks: readonly BlockPosition[]): PlannedStep {
  return {
    id: `${kind}>${to.x},${to.y},${to.z}`, kind, from: FEET, to, validArrivals: [to], preconditions: [], effects: [],
    operations: [
      ...breaks.map((position) => ({ kind: "break" as const, position, expectedStateId: 1, toolType: null, brings: [] })),
      { kind: "move" as const, movement: kind, target: { x: to.x + 0.5, y: to.y, z: to.z + 0.5 } },
    ],
    cost: { expectedTicks: 10, breakPenalty: 0, placementPenalty: 0, hazardPenalty: 0, total: 10 },
  };
}

/** The bot's own policy: the dig down switched `digDown` (its persona), a break beside `flowing` water refused as the flood rule does. */
function ownPolicy(options: { digDown: boolean; floods?: "flowing" | "source" }): MovementPolicy {
  const floods = options.floods;
  return createMovementPolicy({
    allowDownward: options.digDown,
    ...(floods !== undefined && {
      evaluateBreak: (_block, _position) => ({
        decision: { kind: "prohibited", reason: BREAK_OPENS_INTO_LIQUID, cause: "opens_into_liquid" },
        tool: { itemType: null, expectedTicks: 20 },
      }),
      opensOnlyIntoFlowingWater: () => floods === "flowing",
    }),
  });
}

function rulesUsedBy(steps: readonly PlannedStep[], policy: MovementPolicy, world = flatWorld()): readonly string[] {
  const used = new RelaxedRulesUsed();
  used.note(steps, policy, world);
  return used.rules;
}

/** Rows of single-step routes: the rule each sets aside (none unless the bot's own policy forbids what the step does). */
function sideOpenWorld(): MemoryWorld {
  const world = flatWorld();
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) world.load({ x: dx, y: 62, z: dz }, { stateId: 0 });
  return world;
}

test("a single step sets aside only the rule its own policy forbids: dig down, flowing water, or nothing", () => {
  const cases: readonly { readonly name: string; readonly steps: readonly PlannedStep[]; readonly policy: MovementPolicy; readonly rules: readonly string[]; readonly world?: MemoryWorld }[] = [
    { name: "dig down the bot's own rule forbids: dig_straight_down, and nothing else", steps: [step("downward", BELOW, [BELOW])], policy: ownPolicy({ digDown: false }), rules: [RELAXED_DIG_STRAIGHT_DOWN] },
    { name: "dig down the bot's own rule allowed anyway", steps: [step("downward", BELOW, [BELOW])], policy: ownPolicy({ digDown: true }), rules: [] },
    { name: "dig down through a block standing free in open air: the rule never covered it", steps: [step("downward", BELOW, [BELOW])], policy: ownPolicy({ digDown: false }), world: sideOpenWorld(), rules: [] },
    { name: "a downward step that breaks nothing (a fall)", steps: [step("downward", BELOW, [])], policy: ownPolicy({ digDown: false }), rules: [] },
    { name: "a side dig letting in flowing water only: dig_next_to_flowing_water, with no word of digging down", steps: [step("walk", BESIDE, [BESIDE])], policy: ownPolicy({ digDown: true, floods: "flowing" }), rules: [RELAXED_FLOWING_WATER] },
    { name: "a side dig letting in a water source or lava was never let through", steps: [step("walk", BESIDE, [BESIDE])], policy: ownPolicy({ digDown: true, floods: "source" }), rules: [] },
    { name: "a side dig the bot's policy allows anyway", steps: [step("walk", BESIDE, [BESIDE])], policy: ownPolicy({ digDown: true }), rules: [] },
    { name: "a route that walks only, whatever the escape was allowed", steps: [step("walk", BESIDE, [])], policy: ownPolicy({ digDown: false, floods: "flowing" }), rules: [] },
  ];
  for (const { name, steps, policy, rules, world } of cases) assert.deepEqual(rulesUsedBy(steps, policy, world), rules, name);
});

test("a route that digs down, beside flowing water and falls used all three, listed in the rules' own order across routes", () => {
  const policy = ownPolicy({ digDown: false, floods: "flowing" });
  const used = new RelaxedRulesUsed();
  used.note([step("walk", BESIDE, [BESIDE])], policy, flatWorld());
  assert.deepEqual(used.rules, [RELAXED_FLOWING_WATER]);
  used.note([step("drop", { x: 1, y: 57, z: 0 }, [])], policy, flatWorld());
  assert.deepEqual(used.rules, [RELAXED_FLOWING_WATER], "committing a drop does not say it executed");
  used.noteExecutedHurtingDrop();
  used.noteExecutedHurtingDrop();
  used.note([step("downward", BELOW, [BELOW])], policy, flatWorld());
  assert.deepEqual(used.rules, [RELAXED_DIG_STRAIGHT_DOWN, RELAXED_FLOWING_WATER, RELAXED_FALL_DAMAGE]);
});

// ── Spreading lava around the start (plan p4-06b T7, spec D5) ───────────────────────────────────────────────────
/** Flat ground with lava in each diagonal cell of the start: every side cell (the four around FEET) has lava beside it. */
function worldWithLavaAtDiagonals(bot: FakeBot): MemoryWorld {
  const world = flatWorld();
  loadLavaAtDiagonals(world, bot, FEET);
  return world;
}

/** An exhausted search that visited only its start cell: the failure the run handles. */
const NEVER_LEFT_START: Extract<NavigationCalculationFailure, { readonly kind: "no_path" }> = {
  kind: "no_path",
  search: { queued: 0, visited: 1, farthestVisited: 0, generated: 1, slices: 1, computeMs: 1 },
  closest: { position: FEET, heuristic: 4, routeCost: 0, basis: "best_heuristic_search_node" },
};

test("every exit beside spreading lava: shut in by escapable refusals, the escape prices what lava is about to flow into", () => {
  const { bot } = createFakeBot();
  assert.equal(isShutInByEscapableRefusals(NEVER_LEFT_START, worldWithLavaAtDiagonals(bot), createMovements(bot), FEET), true);
});

// ── Digging off (plan 2026-11-16-p4-20-descents-a3 T1): the escape keeps the request's rule, so it is no escape case ──
test("a start shut in only by digging off is no escape case", () => {
  const failure = { kind: "no_path" as const, search: { queued: 0, visited: 2, farthestVisited: 1, generated: 2, slices: 1, computeMs: 1 },
    closest: { position: { x: 0, y: -55, z: -1 }, heuristic: 1, routeCost: 10, basis: "best_heuristic_search_node" as const } };
  const policy = createMovementPolicy({ allowDigging: false, allowDownward: false });
  assert.equal(isShutInByEscapableRefusals(failure, failureAScene(), policy, FAILURE_A_START), false);
});

test("an escape leg walks at the old prices: the relaxed policy carries no dark price (plan 2026-12-11-l5-death-trips-a2 Task 2)", () => {
  const { bot } = createFakeBot();
  const own = createMovements(bot);
  assert.equal(typeof own.darkStepPrice, "function", "the bot's own policy prices the dark");
  assert.equal(relaxedForEscape(own).darkStepPrice, undefined);
});

test("no lava near the start: nothing to relax, so no escape search is started", () => {
  const { bot } = createFakeBot();
  assert.equal(isShutInByEscapableRefusals(NEVER_LEFT_START, flatWorld(), createMovements(bot), FEET), false);
});

// ── A flooded hole under a dirt roof (plan 2026-12-28-fix-water-body Task 2; Task 1's geometry as a fake world) ───────
// The bot's feet are in falling water at (0,-60,0), its head in flowing water at (0,-59,0), the roof is dirt at
// (0,-58,0) with falling water over it. Stone walls the rest; `cells` replaces named cells ("x,y,z" -> block name).
const HOLE_FEET: BlockPosition = { x: 0, y: -60, z: 0 };
const FALLING = "water[level=8]";
const FLOWING = "water[level=1]";
const HOLE_DIVE = { origin: HOLE_FEET, airTicks: 300 };

function floodedHole(bot: FakeBot, cells: Readonly<Record<string, string>> = {}): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -2; x <= 2; x += 1) for (let z = -2; z <= 2; z += 1) {
    for (let y = -62; y <= -56; y += 1) loadNamedBlock(world, bot, { x, y, z }, "stone");
    for (let y = -55; y <= -50; y += 1) loadNamedBlock(world, bot, { x, y, z }, "air");
  }
  const named: Record<string, string> = {
    "0,-60,0": FALLING, "0,-59,0": FLOWING, "0,-58,0": "dirt", "0,-57,0": FALLING, "0,-56,0": FALLING, "0,-55,0": "water",
    "1,-60,0": "dirt", "1,-59,0": FALLING, "1,-58,0": FALLING, "1,-57,0": FALLING, "1,-56,0": FALLING, "1,-55,0": "water",
    "0,-59,1": "dirt", ...cells,
  };
  for (const [key, name] of Object.entries(named)) {
    const [x, y, z] = key.split(",").map(Number) as [number, number, number];
    loadNamedBlock(world, bot, { x, y, z }, name);
  }
  return world;
}

/** The bot's own policy as production builds it, with the dive it would hold in this hole. */
function ownHolePolicy(bot: FakeBot): MovementPolicy {
  return { ...createMovements(bot), dive: HOLE_DIVE } as MovementPolicy;
}

/** Every movement offered from the hole's feet, the head under water as the bot's own eyes are. */
function holeMoves(world: MemoryWorld, policy: MovementPolicy): GeneratedMovement[] {
  const context = { world, policy, player: WELL_FED, startWater: startWaterRegion(world, policy, HOLE_FEET) };
  const state = planningStart(HOLE_FEET);
  return createMovementCatalogue().generate(state, context, digContextAt(context, state)).toArray();
}

const HOLE_ROOF: BlockPosition = { x: 0, y: -58, z: 0 };

const breaks = ({ x, y, z }: BlockPosition) => (movement: GeneratedMovement) =>
  movement.step.operations.some((operation) => operation.kind === "break" && operation.position.x === x && operation.position.y === y && operation.position.z === z);

test("the flooded hole's roof is dug by no move of the bot's own policy", () => {
  const { bot } = createFakeBot();
  assert.equal(holeMoves(floodedHole(bot), ownHolePolicy(bot)).filter(breaks(HOLE_ROOF)).length, 0);
});

test("the escape digs the flooded hole's roof, and every such move ends at y -59 or above", () => {
  const { bot } = createFakeBot();
  const digs = holeMoves(floodedHole(bot), relaxedForEscape(ownHolePolicy(bot))).filter(breaks(HOLE_ROOF));
  assert.ok(digs.length > 0, "the escape offers a move that digs the roof");
  assert.ok(digs.every((movement) => movement.step.to.y >= -59), "the move ends at y -59 or above");
});

// The same mark reaches a floor: a bot standing in flowing water may dig the block under its feet (spec D1, "the cell").
test("the escape digs a floor under flowing water", () => {
  const { bot } = createFakeBot();
  const world = new MemoryWorld();
  for (let x = -2; x <= 2; x += 1) for (let z = -2; z <= 2; z += 1) {
    for (let y = -63; y <= -61; y += 1) loadNamedBlock(world, bot, { x, y, z }, "dirt");
    for (let y = -60; y <= -55; y += 1) loadNamedBlock(world, bot, { x, y, z }, "air");
  }
  loadNamedBlock(world, bot, HOLE_FEET, FLOWING);
  assert.ok(holeMoves(world, relaxedForEscape(ownHolePolicy(bot))).some((movement) => movement.step.kind === "downward"));
});

/** Digs the escape must leave alone: the cells each row sets in the hole, and the cell it must not break. */
const REFUSED_DIGS: ReadonlyArray<readonly [string, Readonly<Record<string, string>>, BlockPosition]> = [
  ["the escape digs no roof with a water source above it", { "0,-57,0": "water", "0,-56,0": "water" }, HOLE_ROOF],
  ["the escape digs no roof with lava above it", { "0,-57,0": "lava", "0,-56,0": "lava" }, HOLE_ROOF],
  ["the escape digs no roof that falls: gravel as the roof under water", { "0,-58,0": "gravel" }, HOLE_ROOF],
  ["the escape digs no roof under a waterlogged block, even beside flowing water", { "0,-57,0": "oak_leaves[waterlogged=true]", "-1,-58,0": FLOWING }, HOLE_ROOF],
  // No roof here: a dirt cell in the wall east of the head, with gravel and water over it, in sight of the bot's eyes. A
  // gravel cell straight over the roof would be refused by the dig's line of sight, whatever the liquid rule says.
  ["the escape digs no falling column under water: the wall's dirt with gravel between it and the water",
    { "0,-58,0": FALLING, "1,-59,0": "dirt", "1,-58,0": "gravel", "1,-59,1": FLOWING }, { x: 1, y: -59, z: 0 }],
];
for (const [title, cells, kept] of REFUSED_DIGS) {
  test(title, () => {
    const { bot } = createFakeBot();
    assert.equal(holeMoves(floodedHole(bot, cells), relaxedForEscape(ownHolePolicy(bot))).filter(breaks(kept)).length, 0);
  });
}
