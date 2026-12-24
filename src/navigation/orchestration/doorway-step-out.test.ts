// A run that arrives in a doorway it opened steps out of it and shuts it; a goal the bot already holds is never failed by the step (spec D2).
import assert from "node:assert/strict";
import test from "node:test";
import { openPassageAt, OpenedPassages } from "../execution/opened-passages.js";
import { exactBlockGoal, nearEntityGoal, nearGoal } from "../goals/index.js";
import type { Goal } from "../goals/goal.js";
import type { RoutePlan } from "../movements/movement.js";
import { createMovementPolicy } from "../movements/policy.js";
import { NavigationCancelledError, runNavigation } from "../navigate.js";
import { EMPTY_OVERLAY_IDENTITY } from "../search/planning-overlay.js";
import { DoorwayStepOut } from "./doorway-step-out.js";
import type { NavigationRequest } from "./navigator.js";
import type { MemoryWorld } from "../world/memory-world.js";
import type { BlockPosition, NavigationObservation } from "../world/world.js";
import { doorOpen, setDoor, startDoorNavigation, type DoorBot, type DoorRig } from "../../test-support/door-navigation.js";
import { flatWorld, gapStep, observation } from "../../test-support/navigation.js";

/** Stone two high across x 1 except the door's own cells at z 0: the door is the only way over the wall. */
function stoneWall(world: MemoryWorld): void {
  for (const y of [63, 64]) for (let z = -5; z <= 5; z += 1) if (z !== 0) world.load({ x: 1, y, z }, { stateId: 1 });
}

/**
 * Runs `act` when the step out is about to move, from the doorway at 1,63,0, the first time only. `act` answers "walk" to
 * let the step move as planned, or "refused" to fail it where the body stands. `attempts` counts every move from there.
 */
function atStepOut({ bot }: DoorRig, act: () => "walk" | "refused"): { attempts: number } {
  const counted = { attempts: 0 };
  const prepare = bot.prepareMovement.bind(bot);
  bot.prepareMovement = async (step, ...rest) => {
    if (step.from.x === 1 && step.from.y === 63 && step.from.z === 0) {
      counted.attempts += 1;
      if (counted.attempts === 1 && act() === "refused") return { kind: "failed", observation: "the step was refused by the test" } as const;
    }
    return prepare(step, ...rest);
  };
  return counted;
}

/** After a stop: with every deadline past, the run holds no timer, listener or admission, and sent nothing more. */
async function assertNothingLeft({ bot, clock, navigator, world }: DoorRig, uses: number): Promise<void> {
  await clock.advance(30_000, 25);
  assert.equal(clock.pendingGlobalTimers(), 0);
  assert.equal(bot.ticks.size, 0);
  assert.equal(world.listenerCount, 0);
  assert.equal(navigator.active, null);
  assert.equal(bot.uses, uses);
}

/** How many searches the run started. */
function searches({ events }: DoorRig): number {
  return events.filter((event) => event.kind === "search_started").length;
}

/** The feet cell of the bot, read from its observed position. */
function feetOf(bot: DoorBot): { x: number; y: number; z: number } {
  const at = bot.observe().position;
  return { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
}

/** One run from the bot's current place to `goal`, the clock moving in 5 ms steps (as `walkTo`). */
async function runTo({ clock, navigator, policy }: DoorRig, goal: Goal, options: { readonly onArrival?: NavigationRequest["onArrival"]; readonly closeLeftOpen?: false } = {}) {
  const started = navigator.startRun({ goal, policy, ...options });
  if (started.kind !== "started") return assert.fail("busy");
  await clock.advance(5, 5);
  return await clock.settle(started.handle.outcome, 60_000);
}

for (const rate of [20, 10]) {
  test(`a walk that arrives in its own doorway steps out and shuts it, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    let calls = 0;
    const outcome = await runTo(rig, nearGoal({ x: 2, y: 63, z: 0 }, 1), {
      onArrival: () => {
        calls += 1;
        return { kind: "completed" } as const;
      },
    });
    assert.equal(outcome.kind, "completed");
    assert.deepEqual(feetOf(rig.bot), { x: 2, y: 63, z: 0 }, "the bot stands beyond the doorway it stepped out of");
    assert.equal(doorOpen(rig.world), false, "the door is shut behind it");
    assert.equal(rig.bot.uses, 2, "one use to open, one to shut");
    assert.equal(outcome.evidence.unrestoredPassages.length, 0, "nothing is left owed");
    assert.equal(calls, 1, "onArrival is asked once, for the arrival that steps out, not again for the step");
  });

  test(`a walk that steps out reports steppedOut on its navigation result, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const pending = runNavigation(rig.navigator, { goal: nearGoal({ x: 2, y: 63, z: 0 }, 1), movements: rig.policy });
    const result = await rig.clock.settle(pending, 60_000);
    if (result.status !== "completed") return assert.fail(`the walk ${result.status} instead of completing`);
    assert.equal(result.steppedOut, true);
    assert.equal(doorOpen(rig.world), false, "the door is shut behind it");
  });

  for (const [beyond, lower, upper] of [
    ["stone", { stateId: 1 }, { stateId: 1 }],
    ["a second open door", { stateId: 3, traits: { activationGroup: "oak_door", openable: true, open: true, upperHalf: false } },
      { stateId: 3, traits: { activationGroup: "oak_door", openable: true, open: true, upperHalf: true } }],
  ] as const) {
    test(`a step out with ${beyond} right beyond the doorway is not taken, and the door is left open and named, at ${rate} tps`, async () => {
      const rig = startDoorNavigation(rate);
      using _timers = rig.clock.install();
      stoneWall(rig.world);
      rig.world.load({ x: 2, y: 63, z: 0 }, lower);
      rig.world.load({ x: 2, y: 64, z: 0 }, upper);
      rig.bot.current = observation(-1, 63, 0);
      const outcome = await runTo(rig, nearGoal({ x: 3, y: 63, z: 0 }, 2));
      assert.equal(outcome.kind, "completed");
      assert.deepEqual(feetOf(rig.bot), { x: 1, y: 63, z: 0 }, "the bot stays in the doorway");
      assert.equal(doorOpen(rig.world), true, "the door is left open");
      assert.equal(rig.bot.uses, 1, "no close was sent");
      assert.deepEqual(outcome.evidence.unrestoredPassages.map((p) => p.observation), ["The bot still occupies the doorway."]);
      assert.equal(searches(rig), 1, "no cell to step to: no search for a step");

      rig.bot.current = observation(-1, 63, 0);
      const next = await runTo(rig, exactBlockGoal({ x: -2, y: 63, z: 0 }));
      assert.equal(next.kind, "completed");
      assert.equal(next.evidence.inheritedClosed, 1, "the next walk out closes the door");
      assert.equal(doorOpen(rig.world), false);
    });
  }

  test(`an exact goal on a doorway cell completes in the doorway with one use and no search after arrival, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const outcome = await runTo(rig, exactBlockGoal({ x: 1, y: 63, z: 0 }));
    assert.equal(outcome.kind, "completed");
    assert.deepEqual(feetOf(rig.bot), { x: 1, y: 63, z: 0 });
    assert.equal(rig.bot.uses, 1);
    const arrived = rig.events.findIndex((event) => event.kind === "goal_arrived");
    assert.ok(arrived >= 0, "the run reported its arrival");
    assert.equal(rig.events.slice(arrived + 1).some((event) => event.kind === "search_started"), false, "no search after the arrival");
  });

  test(`a walk that arrives beyond the doorway takes no step, though the goal accepts the next cell, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const outcome = await runTo(rig, nearGoal({ x: 4, y: 63, z: 0 }, 2));
    assert.equal(outcome.kind, "completed");
    assert.deepEqual(feetOf(rig.bot), { x: 2, y: 63, z: 0 }, "the bot stops at the first cell the goal accepts");
    assert.equal(rig.bot.uses, 2);
    assert.equal(searches(rig), 1, "no search for a step");
  });

  test(`a run that leaves its gate open for the caller takes no step, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const outcome = await runTo(rig, nearGoal({ x: 2, y: 63, z: 0 }, 1), { closeLeftOpen: false });
    assert.equal(outcome.kind, "completed");
    assert.deepEqual(feetOf(rig.bot), { x: 1, y: 63, z: 0 }, "the bot stays in the doorway");
    assert.equal(rig.bot.uses, 1);
    assert.equal(outcome.evidence.unrestoredPassages.length, 1, "the door is named as left open");
  });

  test(`a failed close is left open and named, with no break or placement, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.failClose = true;
    rig.bot.current = observation(-1, 63, 0);
    const outcome = await runTo(rig, nearGoal({ x: 2, y: 63, z: 0 }, 1));
    assert.equal(outcome.kind, "completed");
    assert.deepEqual(feetOf(rig.bot), { x: 2, y: 63, z: 0 }, "the bot stepped out before the refused close");
    assert.equal(rig.bot.uses, 2, "the close was sent and refused");
    assert.equal(outcome.evidence.unrestoredPassages.length, 1);
    assert.equal(doorOpen(rig.world), true, "the door stays open");
    assert.equal(outcome.evidence.breaks, 0, "no block is broken to free the doorway");
    assert.equal(outcome.evidence.placements, 0, "no block is placed to shut it");

    rig.bot.failClose = false;
    const next = await runTo(rig, exactBlockGoal({ x: 3, y: 63, z: 0 }));
    assert.equal(next.kind, "completed");
    assert.equal(next.evidence.inheritedClosed, 1, "the next walk shuts it from where the step ended");
    assert.equal(doorOpen(rig.world), false);
    assert.equal(rig.bot.uses, 3);
  });

  test(`a cancel while the close is sent still completes the goal, and the next run has nothing to do, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const started = rig.navigator.startRun({ goal: nearGoal({ x: 2, y: 63, z: 0 }, 1), policy: rig.policy });
    if (started.kind !== "started") return assert.fail("busy");
    rig.bot.onUse = (n) => { if (n === 2) started.handle.cancel("retarget"); };
    await rig.clock.advance(5, 5);
    const outcome = await rig.clock.settle(started.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed", "the goal holds where the bot stands");
    await rig.clock.advance((rig.bot.answerTicks * 1_000) / rate + 100, 5);
    assert.equal(doorOpen(rig.world), false, "the close the bot sent still toggled the door shut");
    assert.equal(rig.bot.uses, 2);

    const next = await runTo(rig, exactBlockGoal({ x: 3, y: 63, z: 0 }));
    assert.equal(next.kind, "completed");
    assert.equal(next.evidence.inheritedClosed, 0, "nothing was handed on");
    assert.equal(rig.bot.uses, 2, "the next run completes with 0 further uses");
  });

  for (const [name, stop] of [
    ["a cancel with the body off the goal", ({ bot, navigator }: DoorRig) => {
      bot.current = observation(-3, 63, 0);
      navigator.cancelActive("retarget");
    }],
    // Mineflayer reports the new dimension by the time "respawn" fires (`navigation/runtime.ts` `botRespawned`); that the
    // position is then still the old one is (unverified). Old numbers in another dimension are not the goal.
    ["a dimension change", ({ bot, navigator }: DoorRig) => {
      bot.current = { ...bot.current, dimension: "the_nether" };
      navigator.terminateActive("dimension changed to the_nether");
    }],
  ] as const) {
    test(`${name} during the step reads stopped, never completed, at ${rate} tps`, async () => {
      const rig = startDoorNavigation(rate);
      using _timers = rig.clock.install();
      stoneWall(rig.world);
      rig.bot.current = observation(-1, 63, 0);
      atStepOut(rig, () => {
        stop(rig);
        return "refused";
      });
      const outcome = await runTo(rig, nearGoal({ x: 2, y: 63, z: 0 }, 1));
      assert.equal(outcome.kind, "stopped");
      assert.equal(rig.bot.uses, 1);
    });
  }

  test(`a step that fails once is tried once and the goal the bot holds still completes, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const step = atStepOut(rig, () => "refused");
    let arrivals = 0;
    const outcome = await runTo(rig, nearGoal({ x: 2, y: 63, z: 0 }, 1), {
      onArrival: () => {
        arrivals += 1;
        return { kind: "completed" } as const;
      },
    });
    assert.equal(outcome.kind, "completed");
    assert.equal(arrivals, 1, "a failed step does not run the caller's arrival work again");
    assert.equal(step.attempts, 1, "the step out was attempted once");
    assert.deepEqual(feetOf(rig.bot), { x: 1, y: 63, z: 0 });
    assert.equal(rig.bot.uses, 1, "no close was sent after the failed step");
    assert.equal(outcome.evidence.unrestoredPassages.length, 1);
    assert.equal(outcome.evidence.steppedOut, undefined, "a step that failed is not a walked step out");
  });

  test(`a step that moves the body out of the goal and fails walks back, and completes inside the goal, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const step = atStepOut(rig, () => {
      rig.bot.current = observation(-3, 63, 0);
      return "refused";
    });
    const outcome = await runTo(rig, nearGoal({ x: 2, y: 63, z: 0 }, 1));
    assert.equal(outcome.kind, "completed");
    assert.equal(step.attempts, 1, "the push back happened, and the walk back takes no second step");
    assert.deepEqual(feetOf(rig.bot), { x: 1, y: 63, z: 0 }, "the bot walked back into the doorway, not out of the goal");
    assert.equal(rig.bot.uses, 1, "the walk's own open is the only use");
  });

  test(`a server stopped before the close answers settles completed with the door named, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    rig.bot.onUse = (n) => {
      if (n !== 2) return;
      rig.bot.answer = false;
      rig.fake.server.stop();
    };
    const outcome = await runTo(rig, nearGoal({ x: 2, y: 63, z: 0 }, 1));
    assert.equal(outcome.kind, "completed");
    assert.equal(outcome.evidence.unrestoredPassages.length, 1, "the close that never answered leaves the door named");
    assert.equal(outcome.evidence.unrestoredPassages[0]?.observation, "Closing was issued but has not been confirmed.");
    assert.deepEqual(feetOf(rig.bot), { x: 2, y: 63, z: 0 }, "the step out happened before the close");
    assert.equal(rig.bot.uses, 2, "the close was sent");
    await assertNothingLeft(rig, 2);
  });

  test(`an abandoned run hands its open gate to the run started at once, which closes it, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const admitted: ReturnType<typeof rig.navigator.startRun>[] = [];
    const first = rig.navigator.startRun({ goal: nearGoal({ x: 2, y: 63, z: 0 }, 1), policy: rig.policy });
    if (first.kind !== "started") return assert.fail("busy");
    let usesAtAbandon = -1;
    rig.bot.onUse = (n) => {
      if (n !== 2) return;
      usesAtAbandon = rig.bot.uses;
      rig.navigator.abandonActive("the owner stopped the run");
      admitted.push(rig.navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy: rig.policy }));
    };
    await rig.clock.advance(5, 5);
    await rig.clock.settle(first.handle.outcome, 60_000);
    const second = admitted[0];
    if (second?.kind !== "started") return assert.fail("the run started at the abandon was not admitted");
    const outcome = await rig.clock.settle(second.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed");
    assert.equal(outcome.evidence.inheritedClosed, 1, "the run after the abandon closed the gate");
    assert.equal(doorOpen(rig.world), false);
    assert.equal(rig.bot.uses - usesAtAbandon, 2, "the run started at the abandon walked through and shut it; the old run sent nothing more");
    assert.equal(rig.navigator.active, null);
  });

  test(`a timeout during the step completes with the open doorway named, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const pending = runNavigation(rig.navigator, {
      goal: nearGoal({ x: 2, y: 63, z: 0 }, 1),
      movements: rig.policy,
      timeoutMs: (rig.bot.answerTicks * 1_000) / rate * 1.5,
    });
    const result = await rig.clock.settle(pending, 60_000);
    if (result.status !== "completed") return assert.fail(`the walk ${result.status} instead of completing`);
    assert.equal(rig.bot.uses, 2, "the close was sent before the timeout");
    assert.deepEqual(feetOf(rig.bot), { x: 2, y: 63, z: 0 }, "the step out happened before the timeout");
    assert.equal(result.steppedOut, true, "a step walked before the timeout is still a step out");
    assert.match(result.openDoorways ?? "", /Closing was issued but has not been confirmed/u);
    await assertNothingLeft(rig, 2);
  });

  test(`a cancel by signal during the step rejects, naming the door, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const controller = new AbortController();
    rig.bot.onUse = (n) => { if (n === 2) controller.abort(new Error("the owner stopped the walk")); };
    const pending = runNavigation(rig.navigator, {
      goal: nearGoal({ x: 2, y: 63, z: 0 }, 1),
      movements: rig.policy,
      signal: controller.signal,
      reportOpenDoorway: true,
    });
    const rejected = await rig.clock.settle(pending.then(() => null, (error: unknown) => error), 60_000);
    assert.ok(rejected instanceof NavigationCancelledError, "the cancel is reported as a cancelled walk");
    assert.match(rejected.message, /1,63,0/u);
    assert.equal(rig.bot.uses, 2, "the close was sent when the signal came");
    await assertNothingLeft(rig, 2);
  });

  test(`an onArrival that moves the body out of the doorway gives no step, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const outcome = await runTo(rig, nearGoal({ x: 2, y: 63, z: 0 }, 1), {
      onArrival: () => {
        rig.bot.current = observation(2, 63, 0);
        return { kind: "completed" } as const;
      },
    });
    assert.equal(outcome.kind, "completed");
    assert.equal(rig.bot.uses, 1, "the door was opened by the walk and never shut again by a step");
    assert.equal(rig.events.filter((event) => event.kind === "search_started").length, 1, "one search only: the walk's own");
  });

  test(`a walk that steps up into its doorway still steps out and shuts it, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    // The ground outside lies one block under the doorway, as before a house with a raised floor.
    for (let x = -5; x <= 0; x += 1)
      for (let z = -5; z <= 5; z += 1) {
        rig.world.load({ x, y: 62, z }, { stateId: 0 });
        rig.world.load({ x, y: 61, z }, { stateId: 1 });
      }
    rig.bot.current = observation(-1, 62, 0);
    const outcome = await runTo(rig, nearGoal({ x: 2, y: 63, z: 0 }, 1));
    assert.equal(outcome.kind, "completed");
    assert.deepEqual(feetOf(rig.bot), { x: 2, y: 63, z: 0 });
    assert.equal(doorOpen(rig.world), false, "the door is shut behind it");
    assert.equal(rig.bot.uses, 2);
  });

  for (const stop of ["cancelActive", "terminateActive"] as const) {
    test(`${stop} during the step, with the body at the goal, completes and the next walk out shuts the door, at ${rate} tps`, async () => {
      const rig = startDoorNavigation(rate);
      using _timers = rig.clock.install();
      stoneWall(rig.world);
      rig.bot.current = observation(-1, 63, 0);
      const step = atStepOut(rig, () => {
        rig.navigator[stop]("the owner stopped the walk");
        return "refused";
      });
      const outcome = await runTo(rig, nearGoal({ x: 2, y: 63, z: 0 }, 1));
      assert.equal(outcome.kind, "completed");
      assert.equal(outcome.evidence.steppedOut, undefined, "a step cut short in the doorway is not a walked step out");
      assert.equal(step.attempts, 1);
      assert.equal(rig.bot.uses, 1, "no close was sent");
      assert.equal(doorOpen(rig.world), true);
      assert.deepEqual(outcome.evidence.unrestoredPassages.map((p) => p.observation), ["The bot still occupies the doorway."]);
      assert.equal(rig.navigator.active, null);

      const next = await runTo(rig, exactBlockGoal({ x: -2, y: 63, z: 0 }));
      assert.equal(next.kind, "completed");
      assert.equal(next.evidence.inheritedClosed, 1);
      assert.equal(doorOpen(rig.world), false);
      assert.equal(rig.bot.uses, 2);
    });
  }

  test(`a cancel between the decision to step and the step's walk completes the goal the body holds, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const near = nearGoal({ x: 2, y: 63, z: 0 }, 1);
    let arrived = false;
    let cancel = () => {};
    // The goal is resolved once more after the arrival, to choose the step's cell: the cancel lands there.
    const goal: Goal = { resolve: (seen) => { if (arrived) cancel(); return near.resolve(seen); } };
    const started = rig.navigator.startRun({ goal, policy: rig.policy, onArrival: () => { arrived = true; return { kind: "completed" } as const; } });
    if (started.kind !== "started") return assert.fail("busy");
    cancel = () => started.handle.cancel("retarget");
    await rig.clock.advance(5, 5);
    const outcome = await rig.clock.settle(started.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed");
    assert.equal(searches(rig), 1, "the step was never searched");
    assert.equal(rig.bot.uses, 1);
  });

  test(`a reflex that takes the airborne body during the step reads stopped, sends nothing more, and its own walk is untouched, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    const step = atStepOut(rig, () => {
      rig.bot.current = { ...rig.bot.current, stance: "airborne" };
      rig.navigator.terminateActive("Footing recovery is taking control of the airborne body");
      return "refused";
    });
    const outcome = await runTo(rig, nearGoal({ x: 2, y: 63, z: 0 }, 1));
    assert.equal(outcome.kind, "stopped");

    rig.bot.current = observation(-2, 63, 0);
    const reflex = await runTo(rig, exactBlockGoal({ x: -3, y: 63, z: 0 }), { closeLeftOpen: false });
    assert.equal(reflex.kind, "completed");
    assert.equal(step.attempts, 1, "the old run moved the body no more");
    assert.equal(rig.bot.uses, 1, "the old run sent no use after the takeover");
    assert.equal(doorOpen(rig.world), true);

    const next = await runTo(rig, exactBlockGoal({ x: -2, y: 63, z: 0 }));
    assert.equal(next.kind, "completed");
    assert.equal(next.evidence.inheritedClosed, 1, "the next ordinary walk shuts it");
    assert.equal(doorOpen(rig.world), false);
  });

  test(`a goal that moves during the step ends the step and the run walks on to it, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    let target = { x: 2.5, y: 63, z: 0.5 };
    rig.bot.observe = () => ({ ...rig.bot.current, entities: new Map([[7, { id: 7, position: target, width: 0.6, height: 1.8 }]]) });
    rig.bot.current = observation(-1, 63, 0);
    const step = atStepOut(rig, () => {
      target = { x: -2.5, y: 63, z: 0.5 };
      return "walk";
    });
    const outcome = await runTo(rig, nearEntityGoal({ id: 7 }, 1));
    assert.equal(outcome.kind, "completed");
    assert.ok(feetOf(rig.bot).x <= -2, `the bot walked on to the moved goal, not ${feetOf(rig.bot).x}`);
    assert.equal(step.attempts, 2, "the step, then the walk back through the doorway");
    assert.equal(doorOpen(rig.world), false);
    assert.equal(rig.bot.uses, 4, "each way through: one open, one close");
  });

  test(`a gate an earlier run left open takes no step, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    await runTo(rig, exactBlockGoal({ x: 1, y: 63, z: 0 }));
    rig.bot.current = observation(-1, 63, 0);
    const outcome = await runTo(rig, nearGoal({ x: 2, y: 63, z: 0 }, 1));
    assert.equal(outcome.kind, "completed");
    assert.deepEqual(feetOf(rig.bot), { x: 1, y: 63, z: 0 }, "the run did not open this door: it stops where it arrived");
    assert.equal(rig.bot.uses, 1, "only the first run's open");
    assert.equal(doorOpen(rig.world), true);
  });

  test(`the step's one search stays within 2 blocks, prices no dig and asks no recovery, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    using _timers = rig.clock.install();
    stoneWall(rig.world);
    rig.bot.current = observation(-1, 63, 0);
    let priced = 0;
    let pricedAtArrival = -1;
    let recoveries = 0;
    const policy = createMovementPolicy({
      evaluateBreak: () => {
        priced += 1;
        return { decision: { kind: "allowed" }, tool: { itemType: 42, expectedTicks: 10 } };
      },
      // The one step beyond the doorway is refused, so the step's search has to give up.
      decideMovement: (_kind, from, to) => from.x === 1 && to.x === 2 ? { kind: "prohibited", reason: "refused by the test" } : { kind: "allowed" },
    });
    const started = rig.navigator.startRun({
      goal: nearGoal({ x: 2, y: 63, z: 0 }, 1),
      policy,
      onArrival: () => {
        pricedAtArrival = priced;
        return { kind: "completed" } as const;
      },
      onCalculationFailure: () => {
        recoveries += 1;
        return { kind: "completed" } as const;
      },
    });
    if (started.kind !== "started") return assert.fail("busy");
    await rig.clock.advance(5, 5);
    const outcome = await rig.clock.settle(started.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed");
    assert.deepEqual(feetOf(rig.bot), { x: 1, y: 63, z: 0 });
    const last = rig.events.filter((event) => event.kind === "search_finished").at(-1);
    assert.equal(searches(rig), 2);
    assert.equal(last?.exhausted, "radius", "the search gave up at its radius, not after the whole world");
    assert.equal(last?.limit?.kind === "radius" ? last.limit.limit : null, 2);
    assert.equal(rig.bot.uses, 1);
    assert.equal(priced, pricedAtArrival, "no dig is priced for the step");
    assert.equal(recoveries, 0, "the caller's calculation-failure recovery is not asked for the step");
    assert.equal(outcome.evidence.steppedOut, undefined, "no step was walked: the search found no plan");
  });
}

/** A step-out asked at the doorway 1,63,0 of a door the run opened, with `flatWorld` around it. */
function askStepOut(asked: {
  readonly from?: BlockPosition | null;
  readonly stance?: NavigationObservation["stance"];
  readonly closes?: boolean;
  readonly goal?: Goal;
  readonly prepare?: (world: MemoryWorld) => void;
} = {}) {
  const world = flatWorld();
  setDoor(world, true);
  asked.prepare?.(world);
  const passages = new OpenedPassages(world, "overworld");
  passages.remember(openPassageAt(world, { x: 1, y: 63, z: 0 }));
  const seen = { ...observation(1, 63, 0), stance: asked.stance ?? "supported" };
  const resolved = (asked.goal ?? nearGoal({ x: 2, y: 63, z: 0 }, 1)).resolve(seen);
  if (resolved.kind !== "active") return assert.fail("the goal is not active");
  const node = { feet: { x: 1, y: 63, z: 0 }, remainingScaffolds: 0, overlayId: EMPTY_OVERLAY_IDENTITY };
  const stepOut = new DoorwayStepOut();
  const from = asked.from === undefined ? { x: 0, y: 63, z: 0 } : asked.from;
  if (from !== null) stepOut.cameFrom(from);
  const start = () => stepOut.start({ passages, closes: asked.closes ?? true, goal: resolved, node, observation: seen, world });
  return { stepOut, start, goal: resolved, node, world };
}

test("a step out starts for a supported body that came in one block on the same row, once", () => {
  const { start } = askStepOut();
  assert.equal(start(), true);
  assert.equal(start(), false, "a run starts one step out");
});

for (const [name, asked] of [
  ["a body with no known last step", { from: null }],
  ["a last step two blocks long", { from: { x: -1, y: 63, z: 0 } }],
  ["a last step that came in diagonally", { from: { x: 0, y: 63, z: 1 } }],
  ["a swimming body", { stance: "swimming" }],
  ["a climbing body", { stance: "climbing" }],
  ["an airborne body", { stance: "airborne" }],
  ["a run that leaves doors to its caller", { closes: false }],
] as const) {
  test(`no step out for ${name}`, () => {
    assert.equal(askStepOut(asked).start(), false);
  });
}

for (const [name, target, prepare] of [
  ["one block down", { x: 2, y: 62, z: 0 }, (world: MemoryWorld) => {
    world.load({ x: 2, y: 62, z: 0 }, { stateId: 0 });
    world.load({ x: 2, y: 61, z: 0 }, { stateId: 1 });
  }],
  ["one block up", { x: 2, y: 64, z: 0 }, (world: MemoryWorld) => world.load({ x: 2, y: 63, z: 0 }, { stateId: 1 })],
] as const) {
  test(`a step out takes the cell beyond the doorway ${name}`, () => {
    const { stepOut, start, goal, node, world } = askStepOut({ goal: exactBlockGoal(target), prepare });
    assert.equal(start(), true);
    assert.equal(stepOut.goal(goal).isSatisfied({ ...node, feet: target }, world), true);
  });
}

for (const [name, y] of [["up", 62], ["down", 64]] as const) {
  test(`a step out starts for a body that came ${name} into its doorway`, () => {
    assert.equal(askStepOut({ from: { x: 0, y, z: 0 } }).start(), true);
  });
}

test("no step out over a hole beyond the doorway", () => {
  const { start } = askStepOut({ prepare: (world) => world.load({ x: 2, y: 62, z: 0 }, { stateId: 0 }) });
  assert.equal(start(), false);
});

test("the policy allows no dig and no placing while the step out is active, and is the request's own otherwise", () => {
  const { stepOut, start } = askStepOut();
  const policy = createMovementPolicy();
  assert.equal(stepOut.policy(policy), policy);
  start();
  assert.deepEqual([stepOut.policy(policy).allowDigging, stepOut.policy(policy).allowPlacing], [false, false]);
  stepOut.end();
  assert.equal(stepOut.policy(policy), policy);
});

test("a step out walks only a complete plan of one step", () => {
  const { stepOut } = askStepOut();
  const plan = (complete: boolean, ...spans: number[]): Pick<RoutePlan, "complete" | "steps"> => ({ complete, steps: spans.map((span) => gapStep("jump", span)) });
  assert.equal(stepOut.walks(plan(true, 1) as RoutePlan), true);
  assert.equal(stepOut.walks(plan(false, 1) as RoutePlan), false);
  assert.equal(stepOut.walks(plan(true, 1, 2) as RoutePlan), false);
});
