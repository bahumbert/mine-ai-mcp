// A step holding for an unanswered use of its door sends nothing once its route is invalidated.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../test-support/fake-bot/index.js";
import { FakeNavigationBot, flatWorld, movementStep, routePlan } from "../../test-support/navigation.js";
import { ExpectedMutationLedger } from "./mutations.js";
import { OpenedPassages } from "./opened-passages.js";
import { RouteExecutor } from "./route-executor.js";

/**
 * A step out of a closed doorway whose open use an earlier use still awaits: the route is invalidated while it holds for that answer.
 * `answersWithInvalidation`: the look that invalidates also reads the answer, so the hold ends with the state it wants.
 */
async function invalidateWhileHoldingDoorOpen(answersWithInvalidation: boolean) {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const world = flatWorld();
  const lower = { x: 0, y: 63, z: 0 };
  const upper = { x: 0, y: 64, z: 0 };
  const load = (open: boolean) => {
    for (const position of [lower, upper])
      world.load(position, { stateId: open ? 3 : 2, traits: { activationGroup: "oak_door", openable: true, open, upperHalf: position === upper } });
  };
  load(false);
  const order: string[] = [];
  const bot = new FakeNavigationBot();
  bot.startEffect = (operation) => {
    order.push(operation.kind);
    return { issued: true, completion: Promise.resolve({ kind: "accepted" } as const), cancel: () => undefined };
  };
  const passages = new OpenedPassages(world, "overworld");
  let executor!: RouteExecutor;
  let holding = false;
  Object.defineProperty(passages, "awaitsUse", { value: () => (holding = true) });
  if (answersWithInvalidation) {
    const read = world.blockAt.bind(world);
    world.blockAt = (x, y, z) => {
      if (holding) {
        holding = false;
        load(true);
        executor.invalidate();
      }
      return read(x, y, z);
    };
  }
  const step = movementStep("walk", { x: 0, y: 63, z: 0 }, { x: 1, y: 63, z: 0 }, { id: "out-of-doorway", expectedTicks: 4 });
  executor = new RouteExecutor({
    context: { runId: "hold-invalidated", world, bot, ledger: new ExpectedMutationLedger(), signal: new AbortController().signal },
    passages,
    allowDoors: true,
    plan: routePlan([step]),
    stepStarted: () => undefined,
    phase: () => undefined,
    effectConfirmed: () => undefined,
    stepCompleted: () => "continue",
  });
  const running = executor.execute();
  if (!answersWithInvalidation) clock.after(100, () => executor.invalidate());
  const result = await clock.settle(running, 1_000);
  return { result, order, left: [bot.ticks.size, clock.pendingGlobalTimers()] };
}

for (const [when, answersWithInvalidation] of [["while the open use is awaited", false], ["as the awaited answer arrives", true]] as const) {
  test(`an invalidation ${when} sends no use, and the route ends invalidated`, async () => {
    const { result, order, left } = await invalidateWhileHoldingDoorOpen(answersWithInvalidation);
    assert.equal(result.kind, "invalidated");
    assert.deepEqual(order, [], "the held use was never sent");
    assert.deepEqual(left, [0, 0], "no tick subscriber and no timer is left");
  });
}
