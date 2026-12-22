// A gate one navigator run leaves open is closed by the next run of that navigator, before its first step, at both server rates.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, createFakeClock, flush, type FakeHarness } from "../../test-support/fake-bot/index.js";
import { FakeNavigationBot, flatWorld, observation, onEvent } from "../../test-support/navigation.js";
import type { NavigationEvent } from "../telemetry/index.js";
import type { EffectHandle } from "../bot.js";
import { exactBlockGoal } from "../goals/index.js";
import type { PlannedOperation } from "../movements/movement.js";
import { createMovementPolicy } from "../movements/policy.js";
import type { MemoryWorld } from "../world/memory-world.js";
import { createNavigator, type NavigationAdmission } from "./navigator.js";

/**
 * Answers each door activation `answerTicks` server ticks after it, toggling the two-cell door it names. The use is sent by `startEffect`, so a cancel
 * after it does not call the answer off: the game toggles a use it was sent, cancelled or not.
 * Stopgaps (unverified on the server; `.agent/claude/rules/code-changes.md`, a fake answers only what the game was measured to answer): the answer's timing,
 * which `animal-pen-gate-measures.md` measured for the pen gate only (6 of 6, 0 or 1 tick); the toggle moving both halves
 * and the failed close's text "The gate would not close." are not measured. Each waits for a contract check of a gate's
 * use and close answers (`tests/minecraft/contract/`), run on the fake and the real 1.21.4 server, then the fake.
 */
class DoorBot extends FakeNavigationBot {
  answer = true;
  failClose = false;
  answerTicks = 60;
  uses = 0;
  /** Run once the use `n` (from 1) is sent: a test cancels a run at it. */
  onUse: (n: number) => void = () => {};
  constructor(readonly world: MemoryWorld, readonly fake: FakeHarness, readonly rate: number) { super(); }
  worldAge() { return this.fake.bot.time.age; }
  override startEffect(operation: Exclude<PlannedOperation, { kind: "move" }>): EffectHandle {
    let finish!: (result: { kind: "accepted" } | { kind: "failed"; observation: string }) => void;
    const completion = new Promise<Parameters<typeof finish>[0]>(resolve => { finish = resolve; });
    this.fake.clock.after((this.answerTicks * 1_000) / this.rate, () => {
      if (!this.answer) return;
      if (operation.kind === "activate") {
        if (this.failClose && doorOpen(this.world)) return finish({ kind: "failed", observation: "The gate would not close." });
        setDoor(this.world, !doorOpen(this.world));
      }
      this.current = { ...this.current, worldRevision: this.world.revision };
      finish({ kind: "accepted" });
    });
    const n = ++this.uses;
    queueMicrotask(() => this.onUse(n));
    return { issued: true, completion, cancel: () => finish({ kind: "failed", observation: "cancelled" }) };
  }
}

function setDoor(world: MemoryWorld, open: boolean): void {
  for (const y of [63, 64])
    world.load({ x: 1, y, z: 0 }, { stateId: open ? 3 : 2, traits: { activationGroup: "oak_door", openable: true, open, upperHalf: y === 64 } });
}

function doorOpen(world: MemoryWorld): boolean {
  const block = world.blockAt(1, 63, 0);
  return block.kind === "loaded" && block.traits.open;
}

function startDoorNavigation(rate: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const fake = createFakeBot({ clock, server: { ticksPerSecond: rate } });
  const world = flatWorld();
  setDoor(world, false);
  const bot = new DoorBot(world, fake, rate);
  const events: NavigationEvent[] = [];
  const navigator = createNavigator({ bot, world, telemetry: onEvent(event => events.push(event)) });
  const policy = createMovementPolicy({
    evaluateBreak: () => ({ decision: { kind: "allowed" }, tool: { itemType: 42, expectedTicks: 10 } }),
  });
  return { clock, fake, world, bot, navigator, events, policy };
}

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
    if (firstOutcome.kind !== "failed") assert.fail(`the first run should fail in its doorway, got ${firstOutcome.kind}`);
    assert.equal(firstOutcome.failure.kind, "restoration_incomplete", "the first run ends in its doorway, unable to close the gate");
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
    if (firstOutcome.kind !== "failed") assert.fail(`the first run should fail in its doorway, got ${firstOutcome.kind}`);
    assert.equal(firstOutcome.failure.kind, "restoration_incomplete", "the first run ends in its doorway, unable to close its own gate");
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

type Rig = ReturnType<typeof startDoorNavigation>;
const DOOR = { x: 1, y: 63, z: 0 };

/** One run to `x` to its end, the clock moving in 5 ms steps (a coarse step would let the server answer before the next run starts). */
async function walkTo({ clock, navigator, policy }: Rig, x: number, options: { readonly closeLeftOpen?: false } = {}, cancel?: { readonly bot: DoorBot; readonly use: number }) {
  const started = navigator.startRun({ goal: exactBlockGoal({ x, y: 63, z: 0 }), policy, ...options });
  if (started.kind !== "started") return assert.fail("busy");
  if (cancel) cancel.bot.onUse = (n) => { if (n === cancel.use) started.handle.cancel("retarget"); };
  await clock.advance(5, 5);
  return await clock.settle(started.handle.outcome, 60_000);
}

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
    // The close (use 2) is never answered: the run waits out its confirmation, far past the use's 40 ticks.
    bot.onUse = (n) => { bot.answerTicks = n === 1 ? 100_000 : 1; };
    await walkTo(rig, 5);
    assert.deepEqual([doorOpen(world), bot.uses], [false, 3], "no second 40-tick wait follows the expired one");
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
