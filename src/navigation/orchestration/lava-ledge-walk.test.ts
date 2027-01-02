import assert from "node:assert/strict";
import test from "node:test";
import { describeBesideLava } from "../../actions/navigate/describe-escape.js";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { lavaAt } from "../../test-support/lava-world.js";
import { FakeNavigationBot, observation, onEvent, settle } from "../../test-support/navigation.js";
import { exactBlockGoal } from "../goals/index.js";
import type { PlannedStep } from "../movements/movement.js";
import type { MovementPolicy } from "../movements/policy.js";
import { createMovements } from "../runtime.js";
import type { NavigationEvent } from "../telemetry/index.js";
import { MemoryWorld } from "../world/memory-world.js";
import { createNavigator, type NavigationRequest } from "./navigator.js";

/**
 * Spec `2027-01-01-p5-routes`: beside lava at rest a route walks, and a price that costs the search its answer is taken back for
 * one more search. The scene is a 1-wide stone corridor along z = 0, walled at z = -1, with lava at level 6 (flowing, no source)
 * at z = 1 for x 2..6, so the cells (2..6, 63, 0) are beside lava and there is no way round.
 */
const LAVA_FROM = 2;
const LAVA_TO = 6;

function ledge(options: { lava?: boolean; deadEndAt?: number } = {}): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -2; x <= 10; x += 1) {
    for (const z of [-1, 0, 1]) {
      world.load({ x, y: 62, z }, { stateId: 1 });
      for (let y = 63; y <= 65; y += 1) world.load({ x, y, z }, { stateId: z === 0 && x !== options.deadEndAt ? 0 : 1 });
    }
    if (options.lava !== false && x >= LAVA_FROM && x <= LAVA_TO) lavaAt(world, { x, y: 63, z: 1 }, 6);
  }
  return world;
}

/** A U-shaped corridor from (0, 0) out to x = 2 and back along z = 2, with lava at level 6 beside the cell (1, 0). */
function uTurn(): MemoryWorld {
  const world = new MemoryWorld();
  const open = new Set(["0,0", "1,0", "2,0", "2,1", "2,2", "1,2", "0,2"]);
  for (let x = -2; x <= 4; x += 1) {
    for (let z = -2; z <= 4; z += 1) {
      world.load({ x, y: 62, z }, { stateId: 1 });
      for (let y = 63; y <= 65; y += 1) world.load({ x, y, z }, { stateId: open.has(`${x},${z}`) ? 0 : 1 });
    }
  }
  lavaAt(world, { x: 1, y: 63, z: -1 }, 6);
  return world;
}

/** The bot's own policy, walking only: the corridor's walls are stone it could otherwise dig or build past. */
const policyOfFakeBot = (): MovementPolicy => ({ ...createMovements(createFakeBot().bot), allowDigging: false, allowPlacing: false });

interface Walked {
  readonly outcome: string;
  /** Every committed route's steps in order, as `kind x` with `*` on a step that ends beside lava. */
  readonly steps: string[];
  /** The price each of those steps carries above its movement time. */
  readonly hazards: number[];
  readonly searches: number;
}

/** One navigation from `from` on z = 0 to `to`, a cell or an x on z = 0. */
async function walk(world: MemoryWorld, from: number, to: number | { x: number; z: number }, extra: Partial<NavigationRequest> = {},
  onEach?: (event: NavigationEvent) => void): Promise<Walked> {
  const goal = typeof to === "number" ? { x: to, y: 63, z: 0 } : { x: to.x, y: 63, z: to.z };
  const events: NavigationEvent[] = [];
  const nav = new FakeNavigationBot();
  nav.current = observation(from, 63, 0);
  const outcome = await settle(createNavigator({ world, bot: nav, telemetry: onEvent((event) => {
    events.push(event);
    onEach?.(event);
  }) }), { goal: exactBlockGoal(goal), policy: policyOfFakeBot(), ...extra });
  const described = (step: PlannedStep) => `${step.kind} ${step.to.x}${step.besideLava ? "*" : ""}`;
  const steps = events.flatMap((event) => (event.kind === "route_committed" ? event.plan.steps : []));
  return {
    outcome: outcome.kind === "failed" ? outcome.failure.kind : outcome.kind,
    steps: steps.map(described),
    hazards: steps.map((step) => step.cost.hazardPenalty),
    searches: events.filter((event) => event.kind === "search_started").length,
  };
}

const ledgeWalks = [
  { name: "the only way past lava is walked, never sprinted, from the step before the stretch to the step out of it",
    from: 0, to: 8, extra: {}, steps: ["walk 1", "walk 2*", "walk 3*", "walk 4*", "walk 5*", "walk 6*", "walk 7", "sprint 8"] },
  { name: "a run that weighs no harm sprints the same ledge: the scene tells the two apart",
    from: 0, to: 8, extra: { darkCost: false as const }, steps: [1, 2, 3, 4, 5, 6, 7, 8].map((x) => `sprint ${x}`) },
  { name: "a walk that starts on the ledge walks back off it",
    from: 4, to: 0, extra: {}, steps: ["walk 3*", "walk 2*", "walk 1", "sprint 0"] },
];
for (const { name, from, to, extra, steps } of ledgeWalks)
  test(name, async () => {
    const walked = await walk(ledge(), from, to, extra);
    assert.equal(walked.outcome, "completed");
    assert.deepEqual(walked.steps, steps);
  });

for (const [name, lava, searches] of [
  ["a failed search that paid the lava price searches once more without it, and no more than once", true, 2],
  ["a failed search that saw no lava is not searched again", false, 1],
] as const)
  test(name, async () => {
    const walked = await walk(ledge({ lava, deadEndAt: 3 }), 0, 8);
    assert.equal(walked.outcome, "no_path");
    assert.equal(walked.searches, searches);
  });

/** The bot's policy where a search started with `slow` set runs out of time at its first lava reading. */
function slowOnDemand(clock: ReturnType<typeof createFakeClock>) {
  const policy = policyOfFakeBot();
  const state = { slow: false };
  const slowPolicy: MovementPolicy = { ...policy, touchesLava: (x, y, z, view) => {
    // Just past the limit: several slow searches must not add up to a planning stall.
    if (state.slow) clock.spend(600);
    state.slow = false;
    return policy.touchesLava!(x, y, z, view);
  } };
  return { state, extra: { policy: slowPolicy, searchLimits: { failureTimeoutMs: 500 } } };
}

test("a knock during the unpriced search leaves it owed: the walk still completes", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { state, extra } = slowOnDemand(clock);
  state.slow = true;
  const nav = new FakeNavigationBot();
  nav.current = observation(0, 63, 0);
  let finished = 0;
  // The body is shown one cell on as the second search answers, then back: that answer is thrown away.
  const outcome = await settle(createNavigator({ world: uTurn(), bot: nav, telemetry: onEvent((event) => {
    if (event.kind !== "search_finished" || ++finished !== 2) return;
    const home = nav.current;
    nav.current = observation(1, 63, 0);
    queueMicrotask(() => { nav.current = home; });
  }) }), { goal: exactBlockGoal({ x: 0, y: 63, z: 2 }), ...extra });
  assert.equal(outcome.kind, "completed");
});

test("the unpriced search is owed again when its route was thrown away before its first step", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { state, extra } = slowOnDemand(clock);
  const world = uTurn();
  let started = 0, changed = false;
  const walked = await walk(world, 0, { x: 0, z: 2 }, extra, (event) => {
    if (event.kind === "search_started") state.slow = ++started % 2 === 1;
    if (event.kind !== "route_committed" || changed) return;
    changed = true;
    world.load({ x: 1, y: 62, z: 0 }, { stateId: 2 }); // the floor of the first step becomes another solid block
  });
  assert.equal(walked.outcome, "completed");
  assert.equal(walked.searches, 4, "priced and unpriced, twice");
});

test("a goal that moves with every unpriced search costs one priced and one unpriced search a move, and no more", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { state, extra } = slowOnDemand(clock);
  const moves = 3;
  let moved = 0, started = 0;
  const goal = { resolve: (seen: Parameters<ReturnType<typeof exactBlockGoal>["resolve"]>[0]) => {
    const resolved = exactBlockGoal({ x: moved % 2, y: 63, z: 2 }).resolve(seen);
    return resolved.kind === "active" ? { ...resolved, revision: `move-${moved}` } : resolved;
  } };
  const walked = await walk(uTurn(), 0, { x: 0, z: 2 }, { ...extra, goal }, (event) => {
    if (event.kind === "search_started") state.slow = ++started % 2 === 1;
    if (event.kind === "search_finished" && event.result === "complete" && moved < moves) moved += 1;
  });
  assert.equal(walked.outcome, "completed");
  assert.equal(walked.searches, 2 * (moves + 1));
});

test("the walk's lava line counts one step in the singular", () => {
  assert.match(describeBesideLava({ steps: 1, damage: 19 }), /\(1 step\):/);
  assert.match(describeBesideLava({ steps: 2, damage: 19 }), /\(2 steps\):/);
});

test("a priced search that runs out of time is answered by the unpriced one, whose route is still walked beside the lava", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  // The first reading of the lava takes all of the first search's time, before any cell near the goal is known.
  const { state, extra } = slowOnDemand(clock);
  state.slow = true;
  // The corridor first leads away from the goal, so a search cut short holds no segment worth walking and reports its limit.
  const answers: string[] = [];
  const walked = await walk(uTurn(), 0, { x: 0, z: 2 }, extra, (event) => {
    if (event.kind === "search_finished") answers.push(event.result);
  });
  assert.deepEqual(answers, ["limit", "complete"]);
  assert.equal(walked.outcome, "completed");
  assert.deepEqual(walked.steps, ["walk 1*", "walk 2", "sprint 2", "sprint 2", "sprint 1", "sprint 0"]);
  assert.deepEqual(walked.hazards, [0, 0, 0, 0, 0, 0], "the step into the stretch carries no price");
});
