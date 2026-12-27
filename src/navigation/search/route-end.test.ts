// A whole navigation run whose goal already holds on the sideways entry into a vine (run vg5).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { WELL_FED, planningStart } from "../../test-support/navigation.js";
import type { Goal, ResolvedGoal } from "../goals/goal.js";
import { createMovements, createNavigationRuntime } from "../index.js";
import { createMovementCatalogue, type MovementCatalogue } from "../movements/catalogue.js";
import { createMovementPolicy } from "../movements/policy.js";
import type { MemoryBlock } from "../world/memory-world.js";
import { MemoryWorld } from "../world/memory-world.js";
import type { BlockPosition } from "../world/world.js";
import { partialMayEndAt } from "./route-end.js";
import { IncrementalSearch } from "./search.js";

/** Every cell of the column at x 1, z 0: the walk into it from the ledge already meets this goal. */
const COLUMN: Goal = {
  resolve: () => ({ kind: "active", revision: "column",
    heuristic: (node) => Math.abs(node.feet.x - 1) + Math.abs(node.feet.z),
    isSatisfied: (node) => node.feet.x === 1 && node.feet.z === 0 }),
};

for (const ticksPerSecond of [20, 10])
  test(`a run does not finish on the sideways entry into a vine: the climb step is walked, at ${ticksPerSecond} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    const cells: Record<string, string> = { "0,72,0": "stone" };
    for (let y = 68; y <= 76; y += 1) cells[`1,${y},0`] = "vine";
    const loadedColumns = [-1, 0].flatMap((x) => [-1, 0].map((z) => [x, z] as const));
    const { bot } = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.5, 73, 0.5), groundY: 63, cells, loadedColumns, server: { ticksPerSecond } });
    using _timers = clock.install();
    const navigation = createNavigationRuntime(bot);
    const walked: string[] = [];
    const off = navigation.onEvent((event) => { if (event.kind === "step_completed") walked.push(event.movement); });
    try {
      const outcome = await clock.settle(navigation.navigate({ goal: COLUMN, movements: createMovements(bot), signal: new AbortController().signal }), 120_000);
      assert.equal(outcome.status, "completed", JSON.stringify(outcome));
      assert.equal(walked.at(-1), "climb", walked.join(","));
    } finally {
      off();
      await clock.settle(navigation.close(), 10_000);
    }
  });

// The ledge by vine (plan 2026-12-27-l7-small-bugs-navigation, Task 2): a stone ledge at y 72 for x -6..0 and a vine
// column at x 1; the bot stands on the ledge. A search that only offers the sideways entry into the vine must not end there.
const NEVER_HOLDS = (heuristic: (node: { feet: { x: number; y: number; z: number } }) => number, revision: string): Goal => ({
  resolve: () => ({ kind: "active", revision, heuristic, isSatisfied: () => false }),
});

async function walkLedgeByVine(goal: Goal, ticksPerSecond: number, target: Goal) {
  const clock = createFakeClock({ mode: "mocked" });
  const cells: Record<string, string> = {};
  for (let x = -6; x <= 0; x += 1) cells[`${x},72,0`] = "stone";
  for (let y = 68; y <= 76; y += 1) cells[`1,${y},0`] = "vine";
  const loadedColumns = [-1, 0].flatMap((x) => [-1, 0].map((z) => [x, z] as const));
  const { bot } = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(-5.5, 73, 0.5), groundY: 63, cells, loadedColumns, server: { ticksPerSecond } });
  using _timers = clock.install();
  const navigation = createNavigationRuntime(bot);
  const failures: string[] = [];
  let lowest = Infinity;
  const off = navigation.onEvent((event) => { if (event.kind === "step_failed") failures.push(JSON.stringify(event)); });
  const onTick = () => { lowest = Math.min(lowest, bot.entity.position.y); };
  bot.on("physicsTick", onTick);
  try {
    const search = { maximumRadius: 8 };
    await clock.settle(navigation.navigate({ goal, movements: createMovements(bot), signal: new AbortController().signal, searchLimits: search }), 120_000);
    const second = await clock.settle(navigation.navigate({ goal: target, movements: createMovements(bot), signal: new AbortController().signal, searchLimits: search }), 120_000);
    return { second: second.status, failures, lowest };
  } finally {
    bot.off("physicsTick", onTick);
    off();
    await clock.settle(navigation.close(), 10_000);
  }
}

const STAND_AT_MINUS_FIVE: Goal = {
  resolve: () => ({ kind: "active", revision: "stand-at-minus-five",
    heuristic: (node) => Math.abs(node.feet.x + 5) + Math.abs(node.feet.z) + Math.abs(node.feet.y - 73),
    isSatisfied: (node) => node.feet.x === -5 && node.feet.z === 0 && node.feet.y === 73 }),
};

for (const { name, goal } of [
  { name: "a partial route toward a far goal does not end on the sideways entry into a vine",
    goal: NEVER_HOLDS((node) => Math.abs(node.feet.x - 30) + Math.abs(node.feet.z) + Math.abs(node.feet.y - 73), "far-73") },
  { name: "a search whose only progress is the closest vine cell does not end there",
    goal: NEVER_HOLDS((node) => (node.feet.x === 1 ? 9.9 : 10), "closest-vine") },
])
  for (const ticksPerSecond of [20, 10])
    test(`${name}: no step fails, the body stays at y 73 and the next walk back completes, at ${ticksPerSecond} tps`, async () => {
      const result = await walkLedgeByVine(goal, ticksPerSecond, STAND_AT_MINUS_FIVE);
      assert.deepEqual(result.failures, [], JSON.stringify(result));
      assert.equal(result.lowest, 73, JSON.stringify(result));
      assert.equal(result.second, "completed", JSON.stringify(result));
    });

const AIR: MemoryBlock = { stateId: 0 };
const STONE: MemoryBlock = { stateId: 1 };
const VINE: MemoryBlock = { stateId: 2, collisionShapes: [], traits: { climbable: true } };
const WATER: MemoryBlock = { stateId: 3, collisionShapes: [], traits: { liquid: "water", liquidSource: true } };
const LAVA: MemoryBlock = { stateId: 4, collisionShapes: [], traits: { liquid: "lava", liquidSource: true } };

/** A stone floor under x 1 at y 63 and air above it; `cells` overrides single cells, a `[x, y, z]` key is "x,y,z". */
function partialWorld(cells: Record<string, MemoryBlock>): MemoryWorld {
  const world = new MemoryWorld();
  for (let y = 60; y <= 80; y += 1) for (let x = -1; x <= 2; x += 1) world.load({ x, y, z: 0 }, AIR);
  world.load({ x: 1, y: 63, z: 0 }, STONE);
  for (const [key, block] of Object.entries(cells)) {
    const [x, y, z] = key.split(",").map(Number) as [number, number, number];
    world.load({ x, y, z }, block);
  }
  return world;
}

/** Vine column x 1 from y 70 to 73, air under it down to a stone at y 65 (three air cells under the lowest vine). */
const VINE_COLUMN = { "1,70,0": VINE, "1,71,0": VINE, "1,72,0": VINE, "1,73,0": VINE, "0,72,0": STONE };

const PARTIAL_CASES: Array<{ name: string; world: MemoryWorld; from: BlockPosition; to: BlockPosition; drop: number; expected: boolean }> = [
  { name: "a sideways entry into a hanging vine may not end, though sliding down would land", world: partialWorld({ "0,72,0": STONE, "1,73,0": VINE, "1,72,0": VINE, "1,71,0": STONE }), from: { x: 0, y: 73, z: 0 }, to: { x: 1, y: 73, z: 0 }, drop: 3, expected: false },
  { name: "a sideways entry along z into a hanging vine may not end", world: partialWorld({ "1,73,0": VINE, "1,72,0": VINE, "1,71,0": STONE }), from: { x: 1, y: 73, z: -1 }, to: { x: 1, y: 73, z: 0 }, drop: 3, expected: false },
  { name: "a column ending three air cells over the floor may end (drop 3)", world: partialWorld({ ...VINE_COLUMN, "1,66,0": STONE, "1,65,0": AIR, "1,64,0": AIR }), from: { x: 1, y: 71, z: 0 }, to: { x: 1, y: 70, z: 0 }, drop: 3, expected: true },
  { name: "a column ending four air cells over the floor may not end (drop 3)", world: partialWorld({ ...VINE_COLUMN, "1,65,0": STONE }), from: { x: 1, y: 71, z: 0 }, to: { x: 1, y: 70, z: 0 }, drop: 3, expected: false },
  { name: "a column over lava one deep may not end", world: partialWorld({ "1,70,0": VINE, "1,69,0": LAVA, "1,68,0": STONE }), from: { x: 1, y: 71, z: 0 }, to: { x: 1, y: 70, z: 0 }, drop: 3, expected: false },
  { name: "a vine over water may end", world: partialWorld({ "1,70,0": VINE, "1,69,0": WATER }), from: { x: 1, y: 71, z: 0 }, to: { x: 1, y: 70, z: 0 }, drop: 3, expected: true },
  { name: "a ladder standing on the floor may end, entered sideways", world: partialWorld({ "1,70,0": VINE, "1,69,0": STONE }), from: { x: 0, y: 70, z: 0 }, to: { x: 1, y: 70, z: 0 }, drop: 3, expected: true },
  { name: "a sideways step from a hanging cell onto the floor may end", world: partialWorld({ "1,69,0": STONE, "0,70,0": VINE }), from: { x: 0, y: 70, z: 0 }, to: { x: 1, y: 70, z: 0 }, drop: 3, expected: true },
];

for (const { name, world, from, to, drop, expected } of PARTIAL_CASES)
  test(`partialMayEndAt: ${name}`, () => {
    assert.equal(partialMayEndAt(world, from, to, drop), expected);
  });

/** The ledge by vine as a memory world: ledge x -6..0 at y 72, vine at x 1 from y 68 (on a stone) to y 84. */
function vineLedgeWorld(): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -6; x <= 2; x += 1) for (let y = 62; y <= 88; y += 1) world.load({ x, y, z: 0 }, AIR);
  for (let x = -6; x <= 0; x += 1) world.load({ x, y: 72, z: 0 }, STONE);
  world.load({ x: 1, y: 67, z: 0 }, STONE);
  for (let y = 68; y <= 84; y += 1) world.load({ x: 1, y, z: 0 }, VINE);
  return world;
}

test("a partial route cut short on the sideways entry into a vine, its climb step no longer holding, is stale", () => {
  const world = vineLedgeWorld();
  const real = createMovementCatalogue();
  const stoneOnceHighUp: MovementCatalogue = {
    generate: (state, context, digContext, routeFeet) => {
      // The climb out of (1,73,0) loses its head cell after the search stored the column above it.
      if (state.node.feet.y >= 80) world.load({ x: 1, y: 75, z: 0 }, STONE);
      return real.generate(state, context, digContext, routeFeet);
    },
  };
  const up: ResolvedGoal = { kind: "active", revision: "up-the-vine", heuristic: (node) => 100 - node.feet.y - node.feet.x, isSatisfied: () => false };
  const search = new IncrementalSearch({ id: "cut", start: planningStart({ x: 0, y: 73, z: 0 }), goal: up, now: () => 0,
    limits: { maximumRadius: 8 },
    context: { world, player: WELL_FED, catalogue: stoneOnceHighUp, policy: createMovementPolicy({ allowDigging: false, allowPlacing: false }) } });
  const result = search.advance({ maximumExpansions: 10_000, maximumMilliseconds: Infinity });
  assert.equal(result.kind, "stale", JSON.stringify(result.kind === "segment_ready" ? result.plan.steps.map((step) => step.to) : result.kind));
});

test("a partial route cut short on plain ground, a later move walled off, is still walked to the last move that holds", () => {
  const world = new MemoryWorld();
  for (let x = -2; x <= 20; x += 1) for (let y = 68; y <= 80; y += 1) world.load({ x, y, z: 0 }, y === 72 ? STONE : AIR);
  const real = createMovementCatalogue();
  const walledLater: MovementCatalogue = {
    generate: (state, context, digContext, routeFeet) => {
      if (state.node.feet.x >= 7) for (let y = 73; y <= 75; y += 1) world.load({ x: 4, y, z: 0 }, STONE);
      return real.generate(state, context, digContext, routeFeet);
    },
  };
  const east: ResolvedGoal = { kind: "active", revision: "east", heuristic: (node) => 100 - node.feet.x, isSatisfied: () => false };
  const search = new IncrementalSearch({ id: "cut-ground", start: planningStart({ x: 0, y: 73, z: 0 }), goal: east, now: () => 0,
    limits: { maximumRadius: 8 },
    context: { world, player: WELL_FED, catalogue: walledLater, policy: createMovementPolicy({ allowDigging: false, allowPlacing: false }) } });
  const result = search.advance({ maximumExpansions: 10_000, maximumMilliseconds: Infinity });
  assert.equal(result.kind, "segment_ready");
  assert.deepEqual(result.kind === "segment_ready" && result.plan.end, { x: 3, y: 73, z: 0 });
});

test("a goal met only on the sideways entry into a vine still gives its partial route when the search's time is up", () => {
  const goalCell = (feet: BlockPosition) => feet.x === 1 && feet.y === 73;
  const real = createMovementCatalogue();
  let spent = 0;
  const lateOnceBesideTheGoal: MovementCatalogue = {
    generate: (state, context, digContext, routeFeet) => {
      if (state.node.feet.x === 0 && state.node.feet.y === 73) spent = 1;
      return real.generate(state, context, digContext, routeFeet);
    },
  };
  // The goal cell's estimate is high and the ledge goes on to the west, so a ledge cell is taken next and the time
  // limit is met before the goal is.
  const world = vineLedgeWorld();
  for (let x = -20; x <= -7; x += 1) for (let y = 62; y <= 88; y += 1) world.load({ x, y, z: 0 }, y === 72 ? STONE : AIR);
  const goal: ResolvedGoal = { kind: "active", revision: "in-the-vine", heuristic: (node) => (goalCell(node.feet) ? 100 : 0),
    progress: (node) => 20 * node.feet.x, isSatisfied: (node) => goalCell(node.feet) };
  const search = new IncrementalSearch({ id: "late", start: planningStart({ x: -6, y: 73, z: 0 }), goal, now: () => spent,
    limits: { primaryTimeoutMs: 1 },
    context: { world, player: WELL_FED, catalogue: lateOnceBesideTheGoal,
      policy: createMovementPolicy({ allowDigging: false, allowPlacing: false }) } });
  const result = search.advance({ maximumExpansions: 10_000, maximumMilliseconds: Infinity });
  assert.equal(result.kind, "segment_ready");
  assert.deepEqual(result.kind === "segment_ready" && result.plan.end, { x: 1, y: 73, z: 0 });
});

test("a partial route up a pillar into a hanging vine climbs on: the vine's fall is read on the route's own blocks", () => {
  const world = new MemoryWorld();
  for (let y = 60; y <= 90; y += 1) world.load({ x: 0, y, z: 0 }, y <= 63 ? STONE : y >= 70 ? VINE : AIR);
  const up: ResolvedGoal = { kind: "active", revision: "up", heuristic: (node) => 100 - node.feet.y, isSatisfied: () => false };
  const search = new IncrementalSearch({ id: "pillar", start: planningStart({ x: 0, y: 64, z: 0 }, 16), goal: up, now: () => 0,
    limits: { maximumRadius: 12 },
    context: { world, player: WELL_FED, catalogue: createMovementCatalogue(),
      policy: createMovementPolicy({ allowDigging: false, scaffold: { itemType: 35, stateId: 1, reserve: 0 } }) } });
  const result = search.advance({ maximumExpansions: 10_000, maximumMilliseconds: Infinity });
  assert.equal(result.kind, "segment_ready");
  assert.equal(result.kind === "segment_ready" && result.plan.end.y > 70, true,
    JSON.stringify(result.kind === "segment_ready" && result.plan.steps.map((step) => [step.kind, step.to.y])));
});

for (const ticksPerSecond of [20, 10])
  test(`a ladder taller than the drop bound is still climbed by partial routes, at ${ticksPerSecond} tps`, async () => {
    const cells: Record<string, string> = {};
    for (let y = 64; y <= 90; y += 1) {
      cells[`-1,${y},0`] = "stone";
      cells[`0,${y},0`] = "ladder";
    }
    const clock = createFakeClock({ mode: "mocked" });
    const loadedColumns = [-1, 0].flatMap((x) => [-1, 0].map((z) => [x, z] as const));
    const { bot } = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(2.5, 64, 0.5), groundY: 63, cells, loadedColumns, server: { ticksPerSecond } });
    using _timers = clock.install();
    const navigation = createNavigationRuntime(bot);
    let highest = 0;
    const onTick = () => { highest = Math.max(highest, bot.entity.position.y); };
    bot.on("physicsTick", onTick);
    try {
      const up = NEVER_HOLDS((node) => Math.abs(node.feet.x) + Math.abs(node.feet.z) + Math.abs(node.feet.y - 120), "up-the-ladder");
      await clock.settle(navigation.navigate({ goal: up, movements: createMovements(bot), signal: new AbortController().signal, searchLimits: { maximumRadius: 12 } }), 120_000);
      assert.ok(highest > 80, `highest ${highest}`);
    } finally {
      bot.off("physicsTick", onTick);
      await clock.settle(navigation.close(), 10_000);
    }
  });
