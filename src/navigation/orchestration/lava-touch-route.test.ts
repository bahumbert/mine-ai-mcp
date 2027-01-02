import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { lavaAt } from "../../test-support/lava-world.js";
import { loadLavaAtDiagonals } from "../../test-support/layered-world.js";
import { FakeNavigationBot, flatWorld, observation, onEvent, settle } from "../../test-support/navigation.js";
import { exactBlockGoal } from "../goals/index.js";
import type { MovementPolicy } from "../movements/policy.js";
import { createNavigator, type NavigationRequest } from "./navigator.js";
import { createMovements } from "../runtime.js";
import type { NavigationEvent } from "../telemetry/index.js";
import type { MemoryWorld } from "../world/memory-world.js";

/**
 * Spec `2027-01-01-p5-routes`, "One weighing": a step that carries the route into a stretch beside lava pays one price for the
 * stretch. The scene is `flatWorld` (floor y 62) with one lava source at (2, 63, 0) at level 6: flowing lava with no source, which
 * does not spread here, so its cells stay open to walk past. The cells beside it at feet height are (1, 63, 0), (3, 63, 0), (2, 63, 1)
 * and (2, 63, -1); the cell (1, 63, 1) is diagonal only and is clear.
 */
const TOUCHING = new Set(["1,63,0", "3,63,0", "2,63,1", "2,63,-1"]);
const START = { x: 0, y: 63, z: 0 };
const GOAL = { x: 4, y: 63, z: 0 };

function scene(): MemoryWorld {
  const world = flatWorld();
  lavaAt(world, { x: 2, y: 63, z: 0 }, 6);
  return world;
}

/** The cells the committed route steps onto, in order, or null when no route was committed. */
async function committedSteps(policy: MovementPolicy, extra: Partial<NavigationRequest> = {}): Promise<string[] | null> {
  const events: NavigationEvent[] = [];
  const nav = new FakeNavigationBot();
  nav.current = observation(START.x, START.y, START.z);
  await settle(
    createNavigator({ world: scene(), bot: nav, telemetry: onEvent((event) => events.push(event)) }),
    { goal: exactBlockGoal(GOAL), policy, ...extra },
  );
  const committed = events.find((event) => event.kind === "route_committed");
  if (committed?.kind !== "route_committed") return null;
  return committed.plan.steps.map((step) => `${step.to.x},${step.to.y},${step.to.z}`);
}

/** The policy of the bot in the fake world, with or without the lava reader (`touchesLava`). */
function policyWith(reader: boolean): MovementPolicy {
  const { bot } = createFakeBot();
  const policy = createMovements(bot);
  return reader ? policy : { ...policy, touchesLava: undefined };
}

test("a route past a lava source steps onto no cell beside it, though a way round is free", async () => {
  const steps = await committedSteps(policyWith(true));
  assert.ok(steps !== null, "a route was committed");
  assert.equal(steps.at(-1), "4,63,0", "the route reaches the goal");
  const beside = steps.filter((cell) => TOUCHING.has(cell));
  assert.deepEqual(beside, [], `the route steps beside the lava at ${steps.join(" ")}`);
});

test("the same scene without the lava reader crosses the cells beside the lava: the scene tells the two routes apart", async () => {
  const steps = await committedSteps(policyWith(false));
  assert.ok(steps !== null, "a route was committed");
  assert.ok(steps.some((cell) => TOUCHING.has(cell)), `the unpriced route ${steps.join(" ")} crosses no cell beside the lava`);
});

test("a run that opted out of dark costs walks the route it walks without the lava price", async () => {
  const priced = await committedSteps(policyWith(true), { darkCost: false });
  const plain = await committedSteps(policyWith(false), { darkCost: false });
  assert.deepEqual(priced, plain);
});

test("a run that set its own rules aside to leave a pocket walks the route it walks without the lava price", async () => {
  // Every cell beside the start has lava about to flow into it, so the first search has no route and the run relaxes its rules.
  const relaxedRoute = async (reader: boolean) => {
    const events: NavigationEvent[] = [];
    const nav = new FakeNavigationBot();
    nav.current = observation(START.x, START.y, START.z);
    const world = flatWorld();
    loadLavaAtDiagonals(world, createFakeBot().bot, START);
    await settle(createNavigator({ world, bot: nav, telemetry: onEvent((event) => events.push(event)) }),
      { goal: exactBlockGoal({ x: 3, y: 63, z: 0 }), policy: policyWith(reader) });
    assert.equal(events.filter((event) => event.kind === "escape_relaxed").length, 1, "the run relaxed its rules");
    const committed = events.find((event) => event.kind === "route_committed");
    if (committed?.kind !== "route_committed") return assert.fail("no route after the relaxation");
    return committed.plan.steps.map((step) => ({ to: `${step.to.x},${step.to.y},${step.to.z}`, price: step.cost.total }));
  };
  assert.deepEqual(await relaxedRoute(true), await relaxedRoute(false));
});

test("an escape run walks the route it walks without the lava price", async () => {
  const priced = await committedSteps(policyWith(true), { escape: true });
  const plain = await committedSteps(policyWith(false), { escape: true });
  assert.deepEqual(priced, plain);
});
