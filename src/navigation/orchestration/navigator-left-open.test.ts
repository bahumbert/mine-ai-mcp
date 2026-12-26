// A gate one navigator run leaves open is closed by the next run of that navigator, before its first step, at both server rates.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigateAction } from "../../actions/navigate/navigate.js";
import { createUseGateAction } from "../../actions/use-gate/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot, createFakeClock, flush, type FakeCell } from "../../test-support/fake-bot/index.js";
import { doorOpen, setDoor, startDoorNavigation, walkTo, type DoorBot } from "../../test-support/door-navigation.js";
import { observation } from "../../test-support/navigation.js";
import { exactBlockGoal } from "../goals/index.js";
import { createNavigationRuntime } from "../runtime.js";
import type { NavigationAdmission } from "./navigator.js";

/** The effects the bot is sent from now on, in order: the closing of a gate is one of them (`startEffect` is the only way a run acts on a door). */
function recordEffects(bot: DoorBot): Array<Parameters<DoorBot["startEffect"]>[0]> {
  const sent: Array<Parameters<DoorBot["startEffect"]>[0]> = [];
  const startEffect = bot.startEffect.bind(bot);
  bot.startEffect = (operation) => {
    sent.push(operation);
    return startEffect(operation);
  };
  return sent;
}

for (const rate of [20, 10]) {
  test(`a gate handed with keepLeftOpen is closed by the next run before its first step, at ${rate} tps`, async () => {
    const { clock, world, bot, navigator, policy } = startDoorNavigation(rate);
    using _timers = clock.install();
    setDoor(world, true);
    assert.equal(navigator.keepLeftOpen([{ x: 1, y: 63, z: 0 }]), 1, "an open gate is kept");
    const sent = recordEffects(bot);
    bot.current = observation(-1, 63, 0);
    const second = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (second.kind !== "started") assert.fail("busy");
    const outcome = await clock.settle(second.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed");
    assert.equal(outcome.evidence.inheritedClosed, 1, "the next run closed the gate handed to the navigator");
    assert.equal(doorOpen(world), false, "the gate is closed in the world");
    const first = sent[0];
    assert.equal(first?.kind, "activate", "the first effect of the run is the close");
    assert.deepEqual(first?.kind === "activate" ? first.position : null, { x: 1, y: 63, z: 0 });
  });

  test(`keepLeftOpen keeps only open gates, and the next run sends no use, at ${rate} tps`, async () => {
    const { clock, bot, navigator, policy } = startDoorNavigation(rate);
    using _timers = clock.install();
    assert.equal(navigator.keepLeftOpen([{ x: 1, y: 63, z: 0 }, { x: 0, y: 62, z: 0 }]), 0, "a shut gate and stone are not kept");
    const sent = recordEffects(bot);
    bot.current = observation(-1, 63, 0);
    const second = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (second.kind !== "started") assert.fail("busy");
    const outcome = await clock.settle(second.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed");
    assert.equal(outcome.evidence.inheritedClosed, 0);
    assert.deepEqual(sent.filter(({ kind }) => kind === "activate"), [], "no gate was handed, so no use is sent");
  });

  test(`a gate one run leaves open is closed by the next run before its first step, at ${rate} tps`, async () => {
    const { clock, world, bot, navigator, policy } = startDoorNavigation(rate);
    using _timers = clock.install();
    bot.current = observation(-1, 63, 0);
    const first = navigator.startRun({ goal: exactBlockGoal({ x: 1, y: 63, z: 0 }), policy });
    if (first.kind !== "started") assert.fail("busy");
    const firstOutcome = await clock.settle(first.handle.outcome, 60_000);
    if (firstOutcome.kind !== "completed") assert.fail(`the first run reaches its goal in the doorway, got ${firstOutcome.kind}`);
    assert.deepEqual(firstOutcome.evidence.unrestoredPassages.map(({ observation }) => observation), ["The bot still occupies the doorway."], "the run reads arrived and names the doorway it left open");
    assert.equal(doorOpen(world), true, "the first run left the gate open");

    bot.current = observation(-1, 63, 0);
    const second = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (second.kind !== "started") assert.fail("busy after the first run");
    const outcome = await clock.settle(second.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed");
    assert.equal(outcome.evidence.inheritedClosed, 1, "the next run closed the inherited gate");
    assert.deepEqual(outcome.evidence.unrestoredPassages, [], "the next run left no passage unrestored");
    assert.equal(doorOpen(world), false, "the gate is closed in the world");
    assert.equal(navigator.active, null);
  });

  test(`an entity standing in the doorway the bot has passed: the run reads arrived with the door open, and the next run shuts it, at ${rate} tps`, async () => {
    const { clock, world, bot, navigator, policy } = startDoorNavigation(rate);
    using _timers = clock.install();
    // A wall two high either side of the door, so the door is the only way through.
    for (let z = -5; z <= 5; z += 1) if (z !== 0) for (const y of [63, 64]) world.load({ x: 1, y, z }, { stateId: 1 });
    let entityInDoorway = true;
    const observed = bot.observe.bind(bot);
    // Once the feet stand at x 2 or more, a 0.6 by 1.8 entity stands in the doorway cell (1,63,0).
    bot.observe = () => {
      const now = observed();
      if (!entityInDoorway || now.position.x < 2) return now;
      return { ...now, entities: new Map([[42, { id: 42, position: { x: 1.5, y: 63, z: 0.5 }, width: 0.6, height: 1.8 }]]) };
    };
    bot.current = observation(-1, 63, 0);
    const first = navigator.startRun({ goal: exactBlockGoal({ x: 3, y: 63, z: 0 }), policy });
    if (first.kind !== "started") assert.fail("busy");
    const firstOutcome = await clock.settle(first.handle.outcome, 60_000);
    if (firstOutcome.kind !== "completed") assert.fail(`the bot is past the entity: the goal is reached, got ${firstOutcome.kind}`);
    assert.deepEqual(firstOutcome.evidence.unrestoredPassages.map(({ observation }) => observation), ["An entity occupies the doorway."]);
    assert.equal(doorOpen(world), true, "the entity holds the door open");

    entityInDoorway = false;
    bot.current = observation(-1, 63, 0);
    const second = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (second.kind !== "started") assert.fail("busy after the first run");
    const outcome = await clock.settle(second.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed");
    assert.equal(outcome.evidence.inheritedClosed, 1, "the next run closed the door the first run left open");
    assert.equal(doorOpen(world), false, "the door is shut in the world");
  });

  test(`a run that asks not to close inherited gates leaves the gate open, and the next run still closes it, at ${rate} tps`, async () => {
    const { clock, world, bot, navigator, policy } = startDoorNavigation(rate);
    using _timers = clock.install();
    bot.current = observation(-1, 63, 0);
    const first = navigator.startRun({ goal: exactBlockGoal({ x: 1, y: 63, z: 0 }), policy });
    if (first.kind !== "started") assert.fail("busy");
    await clock.settle(first.handle.outcome, 60_000);
    bot.current = observation(-1, 63, 0);
    const second = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy, closeLeftOpen: false });
    if (second.kind !== "started") assert.fail("busy after the first run");
    const outcome = await clock.settle(second.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed");
    assert.equal(outcome.evidence.inheritedClosed, 0);
    assert.equal(doorOpen(world), true, "the run that opted out did not close the gate");

    bot.current = observation(-1, 63, 0);
    const third = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (third.kind !== "started") assert.fail("busy after the run that opted out");
    const thirdOutcome = await clock.settle(third.handle.outcome, 60_000);
    assert.equal(thirdOutcome.kind, "completed");
    assert.equal(thirdOutcome.evidence.inheritedClosed, 1, "the registry still held the gate for the run after");
    assert.equal(doorOpen(world), false, "the later run closed the gate the opted-out run left open");
  });

  test(`an inherited gate whose close fails is forgotten and does not fail the next run, at ${rate} tps`, async () => {
    const { clock, world, bot, navigator, policy } = startDoorNavigation(rate);
    using _timers = clock.install();
    bot.current = observation(-1, 63, 0);
    const first = navigator.startRun({ goal: exactBlockGoal({ x: 1, y: 63, z: 0 }), policy });
    if (first.kind !== "started") assert.fail("busy");
    await clock.settle(first.handle.outcome, 60_000);
    bot.failClose = true;
    bot.current = observation(-1, 63, 0);
    const second = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (second.kind !== "started") assert.fail("busy after the first run");
    const outcome = await clock.settle(second.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed", "a close this run cannot make is not this run's failure");
    assert.equal(outcome.evidence.inheritedClosed, 0);
    assert.equal(doorOpen(world), true);
    assert.equal(navigator.active, null);

    // The forgotten entry is gone from the registry: a third run with no close to make inherits nothing.
    bot.failClose = false;
    bot.current = observation(-1, 63, 0);
    const third = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (third.kind !== "started") assert.fail("busy after the forgotten close");
    const thirdOutcome = await clock.settle(third.handle.outcome, 60_000);
    assert.equal(thirdOutcome.kind, "completed");
    assert.equal(thirdOutcome.evidence.inheritedClosed, 0, "the failed close's entry was forgotten, not kept for a later run");
    assert.equal(doorOpen(world), true, "no later run tried to close the forgotten gate");
  });

  test(`a run abandoned while its gate is open hands the gate to the run that starts at once, at ${rate} tps`, async () => {
    const { clock, world, bot, navigator, policy } = startDoorNavigation(rate);
    using _timers = clock.install();
    const admitted: NavigationAdmission[] = [];
    let abandoned = false;
    bot.current = observation(-1, 63, 0);
    // The step boundary after the door's activation (the goal lies past the doorway, so steps remain): the gate is
    // confirmed open and registered, and the run is still alive.
    const first = navigator.startRun({
      goal: exactBlockGoal({ x: 3, y: 63, z: 0 }),
      policy,
      routeAdmission: () => ({
        check: () => {
          if (abandoned || !doorOpen(world)) return null;
          abandoned = true;
          bot.current = observation(1, 63, 0);
          navigator.abandonActive("the owner stopped the run");
          // Started before the abandoned run's own outcome can hand off: only the hand-off in abandonActive can give this run the gate.
          bot.current = observation(-1, 63, 0);
          admitted.push(navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy }));
          return null;
        },
      }),
    });
    if (first.kind !== "started") assert.fail("busy");
    await clock.settle(first.handle.outcome, 60_000);
    assert.equal(abandoned, true, "the run reached a step boundary with its gate open");
    const second = admitted[0];
    if (second?.kind !== "started") assert.fail("the run started at the abandon was not admitted");
    const outcome = await clock.settle(second.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed");
    assert.equal(outcome.evidence.inheritedClosed, 1, "the run after the abandon closed the gate the abandoned run left open");
    assert.equal(doorOpen(world), false, "the gate is closed in the world");
    assert.equal(navigator.active, null);

    // The gate was handed on once: a later run finds nothing left to close and does not reopen it.
    bot.current = observation(-1, 63, 0);
    const third = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (third.kind !== "started") assert.fail("busy after the abandon");
    const thirdOutcome = await clock.settle(third.handle.outcome, 60_000);
    assert.equal(thirdOutcome.kind, "completed");
    assert.equal(thirdOutcome.evidence.inheritedClosed, 0, "the gate was counted once, by the run that closed it");
    assert.equal(doorOpen(world), false, "no later run reopened the gate");
  });

  test(`with the server stopped the inherited close expires on the clock and the next run still completes, at ${rate} tps`, async () => {
    const { clock, fake, bot, navigator, events, policy } = startDoorNavigation(rate);
    using _timers = clock.install();
    bot.current = observation(-1, 63, 0);
    const first = navigator.startRun({ goal: exactBlockGoal({ x: 1, y: 63, z: 0 }), policy });
    if (first.kind !== "started") assert.fail("busy");
    await clock.settle(first.handle.outcome, 60_000);
    fake.server.stop();
    bot.answer = false;
    bot.current = observation(-1, 63, 0);
    const second = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (second.kind !== "started") assert.fail("busy after the first run");
    await flush();
    const stoppedAge = fake.bot.time.age;
    await clock.advance(20_050, 25);
    assert.equal(fake.bot.time.age, stoppedAge, "the stopped server did not move the world age");
    // The close never answers, so the run can only settle once its confirmation deadline has passed on the clock.
    const outcome = await clock.settle(second.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed", "the expired inherited close does not fail the next run");
    assert.equal(outcome.evidence.inheritedClosed, 0, "an expired inherited close is forgotten, not counted as closed");
    assert.equal(events.some(event => event.kind === "step_failed"), false, "an expired inherited close is not reported as a step failure");
    assert.equal(navigator.active, null);
  });

  test(`with the server stopped the run's cancel ends the inherited close at once, at ${rate} tps`, async () => {
    const { clock, fake, world, bot, navigator, policy } = startDoorNavigation(rate);
    using _timers = clock.install();
    bot.current = observation(-1, 63, 0);
    const first = navigator.startRun({ goal: exactBlockGoal({ x: 1, y: 63, z: 0 }), policy });
    if (first.kind !== "started") assert.fail("busy");
    await clock.settle(first.handle.outcome, 60_000);
    fake.server.stop();
    bot.answer = false;
    bot.current = observation(-1, 63, 0);
    const second = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (second.kind !== "started") assert.fail("busy after the first run");
    await flush();
    const stoppedAge = fake.bot.time.age;
    second.handle.cancel("the owner stopped the run");
    // Settles without the clock moving to the confirmation deadline: the cancel, not the wait, ends the run.
    const outcome = await clock.settle(second.handle.outcome, 1_000);
    assert.equal(outcome.kind, "stopped", "the cancel ends the run");
    assert.equal(fake.bot.time.age, stoppedAge, "the stopped server did not move the world age");
    assert.equal(doorOpen(world), true, "the cancelled run did not close the gate");
    assert.equal(navigator.active, null);
  });

  test(`a run with closeLeftOpen false takes no gate, and a later ordinary run still closes it, at ${rate} tps`, async () => {
    const { clock, world, bot, navigator, policy } = startDoorNavigation(rate);
    using _timers = clock.install();
    bot.current = observation(-1, 63, 0);
    const first = navigator.startRun({ goal: exactBlockGoal({ x: 1, y: 63, z: 0 }), policy, closeLeftOpen: false });
    if (first.kind !== "started") assert.fail("busy");
    const firstOutcome = await clock.settle(first.handle.outcome, 60_000);
    if (firstOutcome.kind !== "completed") assert.fail(`the first run reaches its goal in the doorway, got ${firstOutcome.kind}`);
    assert.deepEqual(firstOutcome.evidence.unrestoredPassages.map(({ observation }) => observation), ["The bot still occupies the doorway."], "the run reads arrived and names the doorway it did not close");
    assert.equal(doorOpen(world), true, "the first run left the gate open");
    bot.current = observation(-1, 63, 0);
    const second = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy, closeLeftOpen: false });
    if (second.kind !== "started") assert.fail("busy after the first run");
    const outcome = await clock.settle(second.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed");
    assert.equal(outcome.evidence.inheritedClosed, 0, "a run that asks not to close inherited gates takes none");
    assert.equal(doorOpen(world), true, "the run that opted out left the gate open");

    bot.current = observation(-1, 63, 0);
    const third = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (third.kind !== "started") assert.fail("busy after the run that opted out");
    const thirdOutcome = await clock.settle(third.handle.outcome, 60_000);
    assert.equal(thirdOutcome.kind, "completed");
    assert.equal(thirdOutcome.evidence.inheritedClosed, 1, "the ordinary run after closes the gate the opted-out runs left open");
    assert.equal(doorOpen(world), false, "the gate is closed in the world");
  });

  test(`a closeLeftOpen false run abandoned with its gate open hands the gate to the run that starts at once, at ${rate} tps`, async () => {
    const { clock, world, bot, navigator, policy } = startDoorNavigation(rate);
    using _timers = clock.install();
    const admitted: NavigationAdmission[] = [];
    let abandoned = false;
    bot.current = observation(-1, 63, 0);
    // The same abandon as the case above, by a run that asked not to close inherited gates: the gate it opened is its own, so it is handed on.
    const first = navigator.startRun({
      goal: exactBlockGoal({ x: 3, y: 63, z: 0 }),
      policy,
      closeLeftOpen: false,
      routeAdmission: () => ({
        check: () => {
          if (abandoned || !doorOpen(world)) return null;
          abandoned = true;
          bot.current = observation(1, 63, 0);
          navigator.abandonActive("the owner stopped the run");
          bot.current = observation(-1, 63, 0);
          admitted.push(navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy }));
          return null;
        },
      }),
    });
    if (first.kind !== "started") assert.fail("busy");
    await clock.settle(first.handle.outcome, 60_000);
    assert.equal(abandoned, true, "the run reached a step boundary with its gate open");
    const second = admitted[0];
    if (second?.kind !== "started") assert.fail("the run started at the abandon was not admitted");
    const outcome = await clock.settle(second.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed");
    assert.equal(outcome.evidence.inheritedClosed, 1, "the run after the abandon closed the gate the opted-out run left open");
    assert.equal(doorOpen(world), false, "the gate is closed in the world");
    assert.equal(navigator.active, null);
  });

  test(`a closeLeftOpen false run cancelled at a step boundary with its gate open hands the gate to the run after it, at ${rate} tps`, async () => {
    const { clock, world, bot, navigator, policy } = startDoorNavigation(rate);
    using _timers = clock.install();
    let cancelled = false;
    let cancelRun: ((reason: string) => void) | null = null;
    bot.current = observation(-1, 63, 0);
    const first = navigator.startRun({
      goal: exactBlockGoal({ x: 3, y: 63, z: 0 }),
      policy,
      closeLeftOpen: false,
      routeAdmission: () => ({
        check: () => {
          if (cancelled || !doorOpen(world)) return null;
          cancelled = true;
          bot.current = observation(1, 63, 0);
          cancelRun?.("the owner stopped the run");
          return null;
        },
      }),
    });
    if (first.kind !== "started") assert.fail("busy");
    cancelRun = (reason) => first.handle.cancel(reason);
    const firstOutcome = await clock.settle(first.handle.outcome, 60_000);
    assert.equal(cancelled, true, "the run reached a step boundary with its gate open");
    assert.equal(firstOutcome.kind, "stopped", "the cancel ends the run");
    assert.equal(navigator.active, null);

    bot.current = observation(-1, 63, 0);
    const second = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (second.kind !== "started") assert.fail("busy after the cancel");
    const outcome = await clock.settle(second.handle.outcome, 60_000);
    assert.equal(outcome.kind, "completed");
    assert.equal(outcome.evidence.inheritedClosed, 1, "the run after the cancel closed the gate the cancelled run left open");
    assert.equal(doorOpen(world), false, "the gate is closed in the world");
  });
}

// ---- a use the server has not answered when its run ends (plan 2026-12-22-level6-d-fixes-runtime Task R4, review 2026-12-22-p4-level6-d s5 B1) -------

const DOOR = { x: 1, y: 63, z: 0 };

/** The rig with a server that answers a use one tick after it, and the bot two cells before the door. */
function promptDoorNavigation(rate: number) {
  const rig = startDoorNavigation(rate);
  rig.bot.answerTicks = 1;
  rig.bot.current = observation(-1, 63, 0);
  return rig;
}

for (const rate of [20, 10]) {
  for (const closeLeftOpen of [undefined, false] as const) for (const gapMs of [0, 25, 200]) {
    test(`a run stopped just after its OPEN was sent: the later walks shut the gate, the next one ${gapMs} ms later (closeLeftOpen ${closeLeftOpen}), at ${rate} tps`, async () => {
      const rig = promptDoorNavigation(rate);
      const { clock, world, bot } = rig;
      using _timers = clock.install();
      const first = await walkTo(rig, 5, {}, { bot, use: 1 });
      assert.deepEqual([first.kind, bot.uses, doorOpen(world)], ["stopped", 1, false], "the run is stopped before the server answers");
      await clock.advance(gapMs, 5);
      await walkTo(rig, -2, closeLeftOpen === false ? { closeLeftOpen } : {});
      await clock.advance(2_000, 25);
      await walkTo(rig, -1);
      await clock.advance(2_000, 25);
      assert.deepEqual([doorOpen(world), bot.uses], [false, 2], "one use opened it, one shut it");
    });
  }

  for (const gapMs of [0, 25, 200]) {
    test(`a run stopped just after its CLOSE was sent: no later run opens the gate again, the next one ${gapMs} ms later, at ${rate} tps`, async () => {
      const rig = promptDoorNavigation(rate);
      const { clock, world, bot } = rig;
      using _timers = clock.install();
      const first = await walkTo(rig, 5, {}, { bot, use: 2 });
      assert.deepEqual([first.kind, bot.uses, doorOpen(world)], ["stopped", 2, true], "the run is stopped before the close is answered");
      await clock.advance(gapMs, 5);
      await walkTo(rig, 3);
      await clock.advance(2_000, 25);
      await walkTo(rig, 4);
      await clock.advance(2_000, 25);
      assert.deepEqual([doorOpen(world), bot.uses], [false, 2], "no second close was sent for one still unanswered");
    });
  }

  test(`a close whose confirmation expired is waited for no more: it is sent again at once, at ${rate} tps`, async () => {
    const rig = promptDoorNavigation(rate);
    const { clock, world, bot } = rig;
    using _timers = clock.install();
    // The close (use 2) is never answered: the run waits out its confirmation, far past the use's 60 ticks.
    bot.onUse = (n) => { bot.answerTicks = n === 1 ? 100_000 : 1; };
    await walkTo(rig, 5);
    assert.deepEqual([doorOpen(world), bot.uses], [false, 3], "no second wait follows the expired one");
  });

  test(`a use still unanswered through a dimension change is judged back in its dimension, and the gate is shut there, at ${rate} tps`, async () => {
    const rig = promptDoorNavigation(rate);
    const { clock, world, bot, navigator, policy } = rig;
    using _timers = clock.install();
    const started = navigator.startRun({ goal: exactBlockGoal({ x: 5, y: 63, z: 0 }), policy });
    if (started.kind !== "started") return assert.fail("busy");
    bot.onUse = () => {
      bot.current = { ...bot.current, dimension: "the_nether" };
      navigator.terminateActive("dimension changed to the_nether");
    };
    await clock.advance(5, 5);
    await clock.settle(started.handle.outcome, 60_000);
    await clock.advance(10_000, 25);
    assert.equal(doorOpen(world), true, "the server opened it while the bot was away");
    bot.current = observation(-1, 63, 0);
    await walkTo(rig, -2);
    await clock.advance(2_000, 25);
    assert.equal(doorOpen(world), false, "the next walk in the gate's dimension shut it");
  });

  test(`a gate handed with an unanswered opening use is kept while it reads shut, and shut once it opens, at ${rate} tps`, async () => {
    const rig = promptDoorNavigation(rate);
    const { clock, world, bot, navigator } = rig;
    using _timers = clock.install();
    assert.equal(navigator.keepLeftOpen([{ ...DOOR, unanswered: "opening" }]), 1, "kept though it reads shut");
    const sent = recordEffects(bot);
    await walkTo(rig, -2);
    assert.deepEqual(sent, [], "it reads shut: no use is sent for it");
    // The caller's use is answered now.
    setDoor(world, true);
    const next = await walkTo(rig, -1);
    assert.equal(next.evidence.inheritedClosed, 1);
    assert.equal(doorOpen(world), false);
  });

  test(`a gate handed with an unanswered closing use gets no second use before the answer, at ${rate} tps`, async () => {
    const rig = promptDoorNavigation(rate);
    const { clock, world, bot, navigator } = rig;
    using _timers = clock.install();
    setDoor(world, true);
    assert.equal(navigator.keepLeftOpen([{ ...DOOR, unanswered: "closing" }]), 1);
    const sent = recordEffects(bot);
    await walkTo(rig, -2);
    assert.deepEqual(sent, [], "a second use would open it again");
    // The caller's use is answered now.
    setDoor(world, false);
    await walkTo(rig, -1);
    assert.deepEqual(sent, []);
    assert.equal(navigator.keepLeftOpen([{ ...DOOR, unanswered: "closing" }]), 0, "it reads shut: the close was answered, nothing to keep");
  });
}

// ---- what a sender of a use outside navigation asks (`awaitsUse`, `settle`; plan 2026-12-22-level6-e-fixes Task T1) ----------------------------

/** The rig with the open door handed to the navigator as unanswered on its close; the server's age is heard before the hand-over. */
async function handedClosingDoor(rate: number) {
  const rig = promptDoorNavigation(rate);
  const installed = rig.clock.install();
  setDoor(rig.world, true);
  await rig.clock.advance(2_000, 25);
  rig.navigator.keepLeftOpen([{ ...DOOR, unanswered: "closing" }]);
  return { ...rig, [Symbol.dispose]: () => installed[Symbol.dispose]() };
}

for (const rate of [20, 10]) {
  test(`awaitsUse says an unanswered close is awaited at its cell and in its dimension only, until the answer or 60 server ticks, at ${rate} tps`, async () => {
    using rig = await handedClosingDoor(rate);
    const { clock, world, bot, navigator } = rig;
    assert.equal(navigator.awaitsUse(DOOR), true);
    assert.equal(navigator.awaitsUse({ ...DOOR, x: 2 }), false, "another cell");
    bot.current = { ...bot.current, dimension: "the_nether" };
    assert.equal(navigator.awaitsUse(DOOR), false, "another dimension");
    bot.current = observation(-1, 63, 0);
    setDoor(world, false);
    assert.equal(navigator.awaitsUse(DOOR), false, "answered");
    setDoor(world, true);
    await clock.advance((90 * 1_000) / rate, 25);
    assert.equal(navigator.awaitsUse(DOOR), false, "past its 60 ticks");
  });

  test(`awaitsUse counts the server's ticks: a clock that stands still keeps the use awaited past the real-time backstop, at ${rate} tps`, async () => {
    using rig = await handedClosingDoor(rate);
    rig.fake.server.stop();
    await rig.clock.advance(30_000, 250);
    assert.equal(rig.navigator.awaitsUse(DOOR), true, "the use may still sit in the server's queue");
  });

  test(`settle drops an answered use, so a later toggle does not make it awaited again, and keeps an unanswered one, at ${rate} tps`, async () => {
    using rig = await handedClosingDoor(rate);
    const { world, navigator } = rig;
    navigator.settle(DOOR);
    assert.equal(navigator.awaitsUse(DOOR), true, "unanswered: kept");
    setDoor(world, false);
    navigator.settle(DOOR);
    setDoor(world, true);
    assert.equal(navigator.awaitsUse(DOOR), false, "answered, then somebody opened it");
  });

  test(`a run that took an unanswered close answers awaitsUse, and settling it there keeps it from being handed back, at ${rate} tps`, async () => {
    using rig = await handedClosingDoor(rate);
    const { clock, world, navigator, policy } = rig;
    const started = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy });
    if (started.kind !== "started") return assert.fail("busy");
    assert.equal(navigator.awaitsUse(DOOR), true, "the run holds the entry now");
    setDoor(world, false);
    navigator.settle(DOOR);
    setDoor(world, true);
    assert.equal(navigator.awaitsUse(DOOR), false);
    started.handle.cancel("test over");
    await clock.settle(started.handle.outcome, 60_000);
    assert.equal(navigator.awaitsUse(DOOR), false, "not handed back");
  });
}

/*
 * The yard of the rows below: a stone wall across x 2 (y 64 to 66, z -12 to 12) with one fence gate cell at (2, 64, 0), the bot at
 * (0.5, 64, 0.5). A walk or a use is one run of the real action on the real navigation runtime; the server answers on the fake, at `tps`.
 * The rows that stop the server assume that a use sent before the stop is answered once the server runs on, in the order sent (the server's
 * queue). That is not measured for a gate use across a stopped server **(unverified on the real server)**: the rows show what the bot does
 * with the answer the fake gives, not that the real server gives it.
 */
const YARD_GATE = { x: 2, y: 64, z: 0 };
const yardGate = (open: boolean) => ({ name: "oak_fence_gate", properties: { facing: "east", open, powered: false, in_wall: false } });

function yard(tps: number, open: boolean) {
  const clock = createFakeClock({ mode: "mocked" });
  const cells: Record<string, FakeCell> = { "2,64,0": yardGate(open) };
  for (let z = -12; z <= 12; z += 1) if (z !== 0) for (const y of [64, 65, 66]) cells[`2,${y},${z}`] = "stone";
  const harness = createFakeBot({
    clock,
    position: new Vec3(0.5, 64, 0.5),
    groundY: 63,
    simulatePhysics: true,
    server: { ticksPerSecond: tps },
    cells,
  });
  const nav = createNavigationRuntime(harness.bot);
  const runner = new ActionRunner();
  const settled = <T>(run: Promise<T>) => clock.settle(run, 200_000);
  return {
    clock,
    server: harness.server,
    world: harness.world,
    nav,
    /** One walk to x, its status. */
    async walk(x: number, signal?: AbortSignal): Promise<string> {
      const run = runner.run(createNavigateAction(harness.bot, nav), { x, y: 64, z: 0, range: 0, dig: false, scaffold: false }, signal);
      return (await settled(run)).result.status;
    },
    /** One walk to x that keeps the gates an earlier run left (`closeLeftOpen` false, as a flee runs), its status. */
    async flee(x: number): Promise<string> {
      const keeping = new Proxy(nav, {
        get: (target, key) =>
          key === "navigate"
            ? (...[options, ...rest]: Parameters<typeof nav.navigate>) => target.navigate({ ...options, closeLeftOpen: false }, ...rest)
            : Reflect.get(target, key, target),
      }) as typeof nav;
      const run = runner.run(createNavigateAction(harness.bot, keeping), { x, y: 64, z: 0, range: 0, dig: false, scaffold: false });
      return (await settled(run)).result.status;
    },
    /** One use_gate of the yard's gate: `open` asked. */
    async use(open: boolean, signal?: AbortSignal): Promise<string> {
      const run = runner.run(createUseGateAction(harness.bot, nav), { ...YARD_GATE, open }, signal);
      return (await settled(run)).result.status;
    },
    gateOpen: (): boolean => harness.bot.blockAt(new Vec3(2, 64, 0))?.getProperties().open === true,
    /** The gate uses (`block_place` packets) sent so far. */
    uses: (): number => harness.server.packets.filter(({ name }) => name === "block_place").length,
    /** Stops the server as the `nth` gate use goes out, and runs `then` with it (the run in progress is cut there, or nothing is). */
    stopAtUse(nth: number, then?: () => void): void {
      let sent = 0;
      const off = harness.server.onPacket("block_place", () => {
        sent += 1;
        if (sent < nth) return;
        harness.server.stop();
        then?.();
        off();
      });
    },
    /** Stops the server and aborts the run in progress when the `nth` gate use goes out: the run is cut as that use is sent. */
    cutAtUse(nth = 1): AbortController {
      const cut = new AbortController();
      this.stopAtUse(nth, () => cut.abort(new Error("reflex takeover")));
      return cut;
    },
    async [Symbol.asyncDispose]() {
      await nav[Symbol.asyncDispose]();
    },
  };
}

for (const rate of [20, 10]) {
  // R1 (the walk cut as its opening goes out): the registry must keep the owed close, not lose it to a server stopped past the wall backstop.
  for (const stopMs of [3_000, 8_000, 10_000, 15_000, 25_000]) {
    test(`a walk cut as its opening goes out, then a walk in reach after the server stopped ${stopMs} ms, shuts the gate, at ${rate} tps`, async () => {
      await using y = yard(rate, false);
      using _timers = y.clock.install();
      const cut = y.cutAtUse();
      assert.equal(await y.walk(4, cut.signal), "cancelled");
      await y.clock.advance(stopMs);
      await y.walk(-1);
      y.server.resume();
      await y.clock.advance(5_000);
      await y.walk(0);
      await y.clock.advance(5_000);
      assert.deepEqual([y.gateOpen(), y.uses()], [false, 2], "the walk in reach shut the gate its cut opening left owed: one opening, one close");
    });
  }

  // R2 (a walk cut as its close goes out, handed over unanswered): no second close while the server is stopped; the answer shuts it.
  for (const stopMs of [10_000, 15_000, 25_000]) {
    test(`a walk cut as its close goes out, then a walk back through the gate with the server stopped ${stopMs} ms, sends no second use, at ${rate} tps`, async () => {
      await using y = yard(rate, false);
      using _timers = y.clock.install();
      const cut = y.cutAtUse(2);
      assert.equal(await y.walk(4, cut.signal), "cancelled", "the walk is cut as its own close goes out");
      assert.equal(y.uses(), 2, "its opening and its close were sent");
      await y.clock.advance(stopMs);
      const before = y.uses();
      const started = y.clock.now();
      await y.walk(-1);
      assert.ok(y.clock.now() - started < 60_000, "the walk ends within its own bound");
      assert.equal(y.uses(), before, "no second use is sent while the server is stopped");
      y.server.resume();
      await y.clock.advance(5_000);
      assert.deepEqual([y.gateOpen(), y.uses()], [false, 2], "after the server runs on, the close is answered: the gate reads shut, no use sent since");
    });
  }

  // R3 (a walk that must pass an opening still awaited on a stopped server): it ends bounded and releases the body; the next walk succeeds.
  test(`a walk through a gate whose opening is awaited on a stopped server ends failed within 45 s of the clock, at ${rate} tps`, async () => {
    await using y = yard(rate, false);
    using _timers = y.clock.install();
    const cut = y.cutAtUse();
    assert.equal(await y.walk(4, cut.signal), "cancelled");
    y.server.stop();
    await y.walk(-1);
    const started = y.clock.now();
    assert.equal(await y.walk(4), "failed", "the walk through the awaited opening ends failed on the clock");
    assert.ok(y.clock.now() - started <= 45_000, "the walk gives up within 45 s of the clock");
    assert.equal(y.uses(), 1, "the walk sent no second use of the gate");
    y.server.resume();
    await y.clock.advance(5_000);
    assert.equal(await y.walk(4), "succeeded", "after resume the next walk through the gate succeeds");
  });

  // R4 (an owed opening, answered, then forgotten by settle and re-toggled by another player): the owed close is not dropped.
  test(`an answered owed opening, settled, then shut and opened by another player, is still closed by the next walk in reach, at ${rate} tps`, async () => {
    await using y = yard(rate, false);
    using _timers = y.clock.install();
    const cut = y.cutAtUse();
    assert.equal(await y.walk(4, cut.signal), "cancelled");
    y.server.resume();
    await y.clock.advance(1_000);
    assert.equal(y.gateOpen(), true, "the opening is answered");
    y.nav.settle(YARD_GATE);
    y.world.setCell(new Vec3(2, 64, 0), yardGate(false));
    y.world.setCell(new Vec3(2, 64, 0), yardGate(true));
    await y.walk(0);
    await y.clock.advance(5_000);
    assert.equal(y.gateOpen(), false, "the walk in reach shut the gate the navigator still owes");
  });

  // R5 (an opening the navigator is told of but owes no close for): awaited until answered, then the walk through leaves it open.
  test(`an opening that is not owed is awaited until answered, and a walk through the gate then sends no use and leaves it open, at ${rate} tps`, async () => {
    await using y = yard(rate, false);
    using _timers = y.clock.install();
    const cut = y.cutAtUse();
    assert.equal(await y.use(true, cut.signal), "cancelled", "a use_gate open cut as its use goes out");
    assert.equal(y.nav.keepLeftOpen([{ ...YARD_GATE, unanswered: "opening", owed: false }]), 1, "the unanswered opening is kept");
    y.server.resume();
    await y.clock.advance(1_000);
    assert.equal(y.gateOpen(), true, "the opening is answered");
    assert.equal(await y.walk(4), "succeeded", "a walk through the gate is not held once the opening is answered");
    await y.clock.advance(5_000);
    assert.deepEqual([y.gateOpen(), y.uses()], [true, 1], "the walk through an opening that is not owed closes nothing: one use in all");
  });

  // R8 (settle after the gate reads shut): once a close is answered and settled, a later walk leaves the gate another player opened alone.
  for (const owed of ["walk opening", "plain entry"] as const) {
    test(`a gate the navigator owed, settled while shut and answered, is left open by the next walk when another player opens it (${owed}), at ${rate} tps`, async () => {
      await using y = yard(rate, owed === "plain entry");
      using _timers = y.clock.install();
      if (owed === "walk opening") {
        const cut = y.cutAtUse();
        assert.equal(await y.walk(4, cut.signal), "cancelled");
        y.server.resume();
        await y.clock.advance(1_000);
      } else {
        y.nav.keepLeftOpen([YARD_GATE]);
      }
      y.nav.settle(YARD_GATE);
      y.world.setCell(new Vec3(2, 64, 0), yardGate(false));
      y.nav.settle(YARD_GATE);
      y.world.setCell(new Vec3(2, 64, 0), yardGate(true));
      const before = y.uses();
      assert.equal(await y.walk(-1), "succeeded");
      await y.clock.advance(5_000);
      assert.deepEqual([y.gateOpen(), y.uses()], [true, before], "the gate the navigator forgot is left open: no second use");
    });
  }

  // R9 (a flee at a door whose opening is awaited on a stopped server): it takes no gate, sends no use of it, and ends on the clock's bound.
  test(`a flee (closeLeftOpen false) at a door whose opening is awaited on a stopped server ends, body released, no use sent, at ${rate} tps`, async () => {
    await using y = yard(rate, false);
    using _timers = y.clock.install();
    const cut = y.cutAtUse();
    assert.equal(await y.walk(4, cut.signal), "cancelled");
    const started = y.clock.now();
    await y.flee(4);
    assert.ok(y.clock.now() - started <= 45_000, "the flee gives up within 45 s of the clock");
    assert.equal(y.uses(), 1, "the flee sent no use of the awaited gate");
    y.server.resume();
    await y.clock.advance(5_000);
    assert.equal(await y.walk(4), "succeeded", "after resume the next action walks through the gate");
  });

  // FIX 1 (an inherited gate whose close the walk could not make, on a stopped server): forgetting it keeps the close it sent awaited, so
  // a use_gate from outside sends no second close, and the one answer shuts the gate.
  test(`an inherited gate whose close is sent to a stopped server gets no second close from use_gate, and the answer shuts it, at ${rate} tps`, async () => {
    await using y = yard(rate, true);
    using _timers = y.clock.install();
    assert.equal(y.nav.keepLeftOpen([YARD_GATE]), 1, "the open gate is kept as left open");
    y.server.stop();
    await y.walk(-1);
    assert.equal(y.uses(), 1, "the walk sent its one close");
    await y.use(false);
    assert.equal(y.uses(), 1, "use_gate sent no second close while the first is unanswered");
    y.server.resume();
    await y.clock.advance(5_000);
    assert.deepEqual([y.gateOpen(), y.uses()], [false, 1], "the one answer shuts the gate: no second toggle is left to reopen it");
  });

  // R7 (the walk's own use expired on a stopped server, then the server ran on): no second use is sent for it, and the answer is what the
  // gate reads. Without the expired use's own record (`issued` and not expired, route-executor.ts) the next walk sends a second toggle.
  test(`a walk whose own close is never answered sends no second use while the server is stopped, and after resume the gate reads shut, at ${rate} tps`, async () => {
    await using y = yard(rate, false);
    using _timers = y.clock.install();
    y.stopAtUse(2);
    await y.walk(4);
    assert.equal(y.uses(), 2, "its opening and its close were sent");
    await y.clock.advance(25_000);
    assert.equal(y.uses(), 2, "the stopped server answers nothing and no use is sent after the close");
    y.server.resume();
    await y.clock.advance(5_000);
    assert.equal(await y.walk(4), "succeeded", "a walk on the far side, where the bot stands, is not held");
    await y.clock.advance(5_000);
    assert.deepEqual([y.gateOpen(), y.uses()], [false, 2], "the close was answered and is not sent again: the gate reads shut, two uses in all");
  });

  test(`a walk whose own opening is never answered holds the next walk without a second opening while the server is stopped, at ${rate} tps`, async () => {
    await using y = yard(rate, false);
    using _timers = y.clock.install();
    y.stopAtUse(1);
    await y.walk(4);
    assert.equal(y.uses(), 1, "its opening was sent");
    await y.clock.advance(25_000);
    await y.walk(4);
    assert.equal(y.uses(), 1, "the next walk holds for the unanswered opening: no second opening while the server is stopped");
    y.server.resume();
    await y.clock.advance(5_000);
    // The walk back crosses the gate its answered opening left open: it closes it behind, so one close is the second use.
    assert.equal(await y.walk(0), "succeeded", "after resume the walk back through the gate succeeds");
    await y.clock.advance(5_000);
    assert.deepEqual([y.gateOpen(), y.uses()], [false, 2], "the walk back closed the gate its opening left open: one opening and one close");
  });

  // FIX 3a (a gate the caller says is not owed): an open gate not owed is not kept, so no run closes it; one still owed, an open gate the
  // caller says is awaited to open, is kept, and the walk in reach shuts it.
  test(`an open gate the caller says is not owed is not kept, so a walk through it sends no use and leaves it open, at ${rate} tps`, async () => {
    await using y = yard(rate, true);
    using _timers = y.clock.install();
    assert.equal(y.nav.keepLeftOpen([{ ...YARD_GATE, owed: false }]), 0, "an open gate that is not owed is not kept");
    assert.equal(await y.walk(4), "succeeded");
    await y.clock.advance(5_000);
    assert.deepEqual([y.gateOpen(), y.uses()], [true, 0], "nothing closes the gate: no use is sent");
  });

  test(`an open gate kept as owed with an unanswered opening is shut by the walk in reach, at ${rate} tps`, async () => {
    await using y = yard(rate, true);
    using _timers = y.clock.install();
    assert.equal(y.nav.keepLeftOpen([{ ...YARD_GATE, unanswered: "opening" }]), 1, "the open gate is kept as owed");
    assert.equal(await y.walk(-1), "succeeded", "the walk in reach runs");
    await y.clock.advance(5_000);
    assert.deepEqual([y.gateOpen(), y.uses()], [false, 1], "the walk in reach shut the gate the registry owed: one close");
  });
}
