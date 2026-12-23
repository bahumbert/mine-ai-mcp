// A gate whose use is still unanswered gets no second use from the next walk, which holds for the answer and sends nothing, at both server rates.
import assert from "node:assert/strict";
import test from "node:test";
import { flush } from "../../test-support/fake-bot/index.js";
import { doorOpen, setDoor, startDoorNavigation, walkTo, type DoorRig } from "../../test-support/door-navigation.js";
import { observation } from "../../test-support/navigation.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { exactBlockGoal } from "../goals/index.js";
import type { NavigationEvent } from "../telemetry/index.js";

/** What each failed step observed, in order. */
function stepFailures(events: readonly NavigationEvent[]): string[] {
  return events.flatMap((event) => (event.kind === "step_failed" ? [event.observation] : []));
}

/** No physics tick subscriber and no global timer of an ended run. */
function assertNothingLeft({ bot, clock }: DoorRig): void {
  assert.deepEqual([bot.ticks.size, clock.pendingGlobalTimers()], [0, 0], "no tick subscriber and no timer is left");
}

for (const rate of [20, 10]) {
  // 30: inside the unanswered use's own 60 ticks (the one rule: 40 from the send, plus the queue's 20). 80: past them with one time packet late
  // (the one rule's 60 ticks, as the packet that shows them arrives 20 late), inside the held step's confirmation deadline (100 ticks on a
  // cached age, so 81 at least).
  for (const answerTicks of [30, 80]) {
    test(`a walk through a gate whose OPEN is answered ${answerTicks} ticks after it sends no second use and crosses, at ${rate} tps`, async () => {
      const rig = startDoorNavigation(rate);
      const { clock, world, bot } = rig;
      using _timers = clock.install();
      bot.answerTicks = answerTicks;
      bot.current = observation(-1, 63, 0);
      const first = await walkTo(rig, 5, {}, { bot, use: 1 });
      assert.deepEqual([first.kind, bot.uses, doorOpen(world)], ["stopped", 1, false], "the run is stopped before the OPEN is answered");
      const second = await walkTo(rig, 5);
      assert.equal(second.kind, "completed", "the walk waits for the answer and then crosses");
      // One use opened the gate, the walk crossed it, and the run shut it behind: 2 uses. Before the fix the walk sent a use while the OPEN was
      // unanswered, which shut the gate under it and sent 4 uses in all.
      assert.deepEqual([bot.uses, doorOpen(world)], [2, false], "two uses: open while crossed, shut after");
      assert.equal(second.evidence.activations, 1, "the close is this walk's only activation: the open it waited for was not its use");
      assertNothingLeft(rig);
    });
  }

  test(`a walk holding for an OPEN that is never answered sends nothing, fails as an expired use does, and a later walk crosses, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    const { clock, bot, events } = rig;
    using _timers = clock.install();
    bot.current = observation(-1, 63, 0);
    const first = await walkTo(rig, 5, {}, { bot, use: 1 });
    assert.deepEqual([first.kind, bot.uses], ["stopped", 1]);
    const firstAge = bot.worldAge();
    const sent: Array<{ readonly ticks: number; readonly failures: readonly string[] }> = [];
    bot.onUse = () => sent.push({ ticks: bot.worldAge() - firstAge, failures: stepFailures(events) });
    bot.answer = false;
    const second = await walkTo(rig, 5);
    assert.equal(second.kind, "failed", "the walk ends, not hangs");
    // The held step sends nothing and ends expired; the replanned step sends the walk's one use, which expires too.
    assert.deepEqual(sent.map(({ failures }) => failures), [["Server confirmation deadline elapsed."]], "one use, sent after the held step failed");
    assert.ok(sent[0]!.ticks >= 100, `nothing is sent inside the held step's confirmation deadline, sent ${sent[0]!.ticks} ticks after the first use`);
    assertNothingLeft(rig);

    bot.answer = true;
    bot.answerTicks = 1;
    bot.current = observation(-1, 63, 0);
    assert.equal((await walkTo(rig, 5)).kind, "completed", "a walk after the failed one crosses");
  });

  test(`a walk through a gate already open sends no use to open it, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    const { clock, world, bot } = rig;
    using _timers = clock.install();
    setDoor(world, true);
    bot.current = observation(-1, 63, 0);
    const walk = await walkTo(rig, 5);
    assert.deepEqual([walk.kind, bot.uses, doorOpen(world)], ["completed", 0, true], "the gate is left as it was found");
  });

  test(`a walk that takes no gate sends no second use while the OPEN is unanswered, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    const { clock, world, bot } = rig;
    using _timers = clock.install();
    bot.answerTicks = 30;
    bot.current = observation(-1, 63, 0);
    const first = await walkTo(rig, 5, {}, { bot, use: 1 });
    assert.deepEqual([first.kind, bot.uses, doorOpen(world)], ["stopped", 1, false], "the run is stopped before the OPEN is answered");
    const second = await walkTo(rig, 5, { closeLeftOpen: false });
    assert.equal(second.kind, "completed", "the walk that takes no gate crosses once the OPEN is answered");
    assert.deepEqual([bot.uses, doorOpen(world)], [1, true], "it sent no use: the gate stays open, as the walk left it");
  });

  test(`a run cancelled while it holds for an unanswered OPEN sends no second use, and the next walk completes, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    const { clock, bot, navigator, policy } = rig;
    using _timers = clock.install();
    bot.current = observation(-1, 63, 0);
    const first = await walkTo(rig, 5, {}, { bot, use: 1 });
    assert.deepEqual([first.kind, bot.uses], ["stopped", 1], "the run is stopped before the OPEN is answered");
    bot.current = observation(-1, 63, 0);
    const started = navigator.startRun({ goal: exactBlockGoal({ x: 5, y: 63, z: 0 }), policy });
    if (started.kind !== "started") assert.fail("busy");
    await clock.advance(1_000, 5);
    assert.equal(bot.uses, 1, "the walk holds at the gate while the OPEN is unanswered");
    started.handle.cancel("the owner stopped the run");
    const outcome = await clock.settle(started.handle.outcome, 1_000);
    assert.equal(outcome.kind, "stopped", "the cancel ends the held step at once");
    assert.equal(bot.uses, 1, "the cancelled hold sent no second use");
    assert.equal(navigator.active, null);
    assertNothingLeft(rig);
    const next = await walkTo(rig, 5);
    assert.equal(next.kind, "completed", "a walk after the cancelled one completes");
  });

  test(`with the server stopped, a walk holding for an unanswered OPEN sends nothing until the clock is given up on, and ends bounded, at ${rate} tps`, async () => {
    const rig = startDoorNavigation(rate);
    const { clock, fake, world, bot, navigator, events, policy } = rig;
    using _timers = clock.install();
    bot.current = observation(-1, 63, 0);
    const first = await walkTo(rig, 5, {}, { bot, use: 1 });
    assert.deepEqual([first.kind, bot.uses], ["stopped", 1]);
    fake.server.stop();
    bot.answer = false;
    bot.current = observation(-1, 63, 0);
    const started = navigator.startRun({ goal: exactBlockGoal({ x: 5, y: 63, z: 0 }), policy });
    if (started.kind !== "started") assert.fail("busy");
    await flush();
    const stoppedAge = fake.bot.time.age;
    await clock.advance(SERVER_CLOCK_STOPPED_MS - 100, 25);
    assert.equal(bot.uses, 1, "the held step sends nothing to a server whose clock stands still");
    const outcome = await clock.settle(started.handle.outcome, 60_000);
    assert.equal(fake.bot.time.age, stoppedAge, "the stopped server did not move the world age");
    assert.equal(outcome.kind, "failed", "the walk ends on the client's clock");
    // The held step ends expired with nothing sent; the replanned step holds for the same unanswered use and ends expired too, sending nothing.
    assert.deepEqual(stepFailures(events), ["Server confirmation deadline elapsed.", "Server confirmation deadline elapsed."]);
    assert.equal(bot.uses, 1, "C1: the held walk sends nothing while the server is stopped, so only the first walk's one use is in all");
    assertNothingLeft(rig);

    fake.server.resume();
    bot.answer = true;
    bot.answerTicks = 1;
    bot.current = observation(-1, 63, 0);
    const later = await walkTo(rig, 5);
    assert.deepEqual([later.kind, doorOpen(world)], ["completed", false], "a later walk crosses and shuts the gate");
  });
}
