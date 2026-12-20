/**
 * A goal met reads done (plan 2026-12-20-goal-met-reads-done, Task 4): a night slept to the morning answers `succeeded`
 * when a stop (a reflex, an order) lands after she is out of bed with the night over, and the stop is `afterGoal`; a stop
 * with the server's clock stopped still throws (a stop in bed at night: `sleep-wait.test.ts` (f)). At 20 and 10 tps.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../navigation/index.js";
import { type FakeHarness } from "../../test-support/fake-bot/index.js";
import { startOwnPlacement } from "../../world/index.js";
import { SERVER_ANSWER_TICKS, waitForServerTicks } from "../../world/world-age.js";
import { takingBackBed } from "./own-beds.js";
import { type BedTakeBackOperations, bedTakeBackOperations } from "./bed-take-back.js";
import { type SleepResult, sleepOutcomes } from "./contract.js";
import { beginSleep, executeSleep, type SleepMemory } from "./sleep.js";
import {
  AT_HEAD, BED, DAY, FOOT, HEAD, NIGHT, RATES, SETTLE_MS, assertStayed, assertTaken, at, beforeAction, bedCells, carried,
  digStarts, fakeNavigation, holdDrop, leftNothing, leftoverCheck, ownBedNight, sleeper,
} from "./sleep-fixtures.test.js";
import { midDig, onceWhen, runSleep } from "./bed-take-back-fixtures.test.js";

const BED_FOOT = new Vec3(2, 64, 0);
/** The middle of the head cell, where a dropped bed item lies (`bed-take-back-resume.test.ts`'s planted drop). */
const AT_HEAD_CENTRE = HEAD.offset(0.5, 0.5, 0.5);
/** A time of day past the window's end (23458, `daylight.ts`) and past the sky the fake's server wakes a sleeper at. */
const DAWN = 23_500;
const NOT_TAKEN_BACK = (reason: string) => sleepOutcomes.takeBack.notTakenBack(reason);

/** A sleeper in a bed room at night on a server that never skips the night, at `ticksPerSecond`. */
function nightRoom(ticksPerSecond: number): FakeHarness {
  return sleeper({ cells: bedCells("red_bed", BED_FOOT), server: { timeOfDay: NIGHT, ticksPerSecond, playersSleepingPercentage: 101 } });
}

/**
 * The server breaks the bed on its next tick, once: both cells go to air, as a dig that was cut before its break was seen
 * leaves them. Set on the tick, never synchronously (a cell set to air before the wake's clear crashes the fake's `setOccupied`).
 */
function breakOnNextTick(h: FakeHarness): void {
  const remove = h.server.onTick(() => {
    remove();
    for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air");
  });
}

test("a stop heard as she wakes at the morning answers succeeded with the stop as afterGoal and leaves nothing, at both rates", async () => {
  for (const rate of RATES) {
    const h = nightRoom(rate);
    using _installed = h.clock.install();
    const started = beforeAction(h);
    const owner = new AbortController();
    const run = executeSleep(h.bot, fakeNavigation, {}, owner.signal);
    await h.clock.advance(2_000);
    assert.equal(h.bot.isSleeping, true, at(h, `${rate} tps, in bed`));

    // The abort lands in the wake event: the wait's poll has not seen the morning yet.
    h.bot.once("wake", () => owner.abort(new Error("hunger reflex")));
    h.server.setDayTime(DAWN);
    const result = await h.clock.settle(run, 20_000);

    assert.equal(result.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.equal(result.status === "succeeded" ? result.afterGoal : undefined, "hunger reflex", at(h, `${rate} tps`));
    assert.equal(result.sleep?.morning, true, at(h, `${rate} tps`));
    assert.equal(result.sleep?.asleep, false, at(h, `${rate} tps`));
    assert.equal("error" in result, false, at(h, `${rate} tps`));
    await h.clock.advance(60_000);
    leftNothing(h, started, `${rate} tps, the stop swallowed at the wake`);
  }
});

test("a stop with the server's clock stopped, in bed, still throws, at both rates", async () => {
  for (const rate of RATES) {
    const h = nightRoom(rate);
    using _installed = h.clock.install();
    const owner = new AbortController();
    const run = executeSleep(h.bot, fakeNavigation, {}, owner.signal);
    const rejected = assert.rejects(run, /order to stop/u);
    await h.clock.advance(2_000);
    h.server.stop();
    const frozenAge = h.bot.time.age;
    await h.clock.advance(10_000);
    assert.equal(h.bot.time.age, frozenAge, at(h, `${rate} tps, world age still`));
    owner.abort(new Error("order to stop"));
    await rejected;
    assert.equal(h.bot.isSleeping, true, at(h, `${rate} tps, aborted with the clock stopped`));
  }
});

test("a stop heard as she wakes in her own bed answers succeeded and says the bed was not taken back and how; the next day call takes it back", async () => {
  for (const rate of RATES) {
    const h = ownBedNight(rate, { server: { playersSleepingPercentage: 101 } });
    using _installed = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const owner = new AbortController();
    const run = executeSleep(h.bot, navigation, {}, owner.signal);
    await h.clock.advance(2_000);
    assert.equal(h.bot.isSleeping, true, at(h, `${rate} tps, in bed`));

    h.bot.once("wake", () => owner.abort(new Error("hunger reflex")));
    h.server.setDayTime(DAWN);
    const result = await h.clock.settle(run, SETTLE_MS);

    assert.equal(result.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.equal(result.status === "succeeded" ? result.afterGoal : undefined, NOT_TAKEN_BACK("hunger reflex"), at(h, `${rate} tps`));
    assert.equal(result.sleep?.bedTakeBack, undefined, at(h, `${rate} tps`));
    assertStayed(h, `${rate} tps, the bed stands after the answer`);

    // Next action from this end state: a later sleep call by day finds her own bed standing and takes it back.
    h.server.setDayTime(DAY);
    await h.clock.advance(1_000); // the server clears the bed's `occupied` a tick after the wake (`bed-wake-occupied`)
    const next = await h.clock.settle(executeSleep(h.bot, navigation, {}), SETTLE_MS);
    assertTaken(h, next, at(h, `${rate} tps, the next day call`));
    await assertNothingLeft(navigation);
  }
});

test("a reflex stop heard as she wakes, then the runner's resume of the same executor, takes the owed bed back inside the call, at both rates", async () => {
  for (const rate of RATES) {
    const h = ownBedNight(rate, { server: { playersSleepingPercentage: 101 } });
    using _installed = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const run = beginSleep(h.bot, navigation, {}, () => {});
    const reflex = new AbortController();
    const first = run({ signal: reflex.signal });
    await h.clock.advance(2_000);
    h.bot.once("wake", () => reflex.abort(new Error("hunger reflex")));
    h.server.setDayTime(DAWN);
    const stopped = await h.clock.settle(first, SETTLE_MS);
    assert.equal(stopped.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(stopped)}`));
    assertStayed(h, `${rate} tps, the bed stands when the reflex took the body`);

    // The runner calls the same executor again once the body is back: the owed take-back runs, the cached stop answer is not returned.
    await h.clock.advance(1_000);
    const resumed = await h.clock.settle(run({ signal: new AbortController().signal }), SETTLE_MS);
    assertTaken(h, resumed, at(h, `${rate} tps, the resumed call`));
    assert.equal(resumed.status === "succeeded" ? resumed.afterGoal : "wrong status", undefined, at(h, `${rate} tps`));
  }
});

test("a stop inside the take-back's first step after a slept night answers succeeded with the stop, the bed stays, and the next call takes it, at both rates", async () => {
  for (const rate of RATES) {
    const h = ownBedNight(rate, { server: { playersSleepingPercentage: 101 } });
    using _installed = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const owner = new AbortController();
    const memory: SleepMemory = startOwnPlacement();
    // The stop lands as the take-back starts, before any dig: the throw is the signal's reason, as `bed-take-back.ts` throws it.
    const stopFirst: BedTakeBackOperations = {
      takeBack: async () => {
        owner.abort(new Error("hunger reflex"));
        throw owner.signal.reason;
      },
    };
    const run = executeSleep(h.bot, navigation, {}, owner.signal, memory, stopFirst);
    await h.clock.advance(2_000);
    assert.equal(h.bot.isSleeping, true, at(h, `${rate} tps, in bed`));
    h.server.setDayTime(DAWN);
    const result = await h.clock.settle(run, SETTLE_MS);

    assert.equal(result.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.equal(result.status === "succeeded" ? result.afterGoal : undefined, NOT_TAKEN_BACK("hunger reflex"), at(h, `${rate} tps`));
    assert.equal(result.sleep?.morning, true, at(h, `${rate} tps`));
    assert.equal(result.sleep?.respawnSet, true, at(h, `${rate} tps`));
    assert.equal(result.sleep?.bedTakeBack, undefined, at(h, `${rate} tps`));
    assert.equal("error" in result, false, at(h, `${rate} tps`));
    assert.notEqual(memory.woke, undefined, at(h, `${rate} tps: the take-back is still owed`));
    assertStayed(h, `${rate} tps, the bed stands after the answer`);

    // Next action from this end state: the same request's next call runs only the owed take-back, with no stop.
    h.server.setDayTime(DAY);
    await h.clock.advance(1_000);
    const next = await h.clock.settle(executeSleep(h.bot, navigation, {}, undefined, memory), SETTLE_MS);
    assertTaken(h, next, at(h, `${rate} tps, the resumed call`));
    await assertNothingLeft(navigation);
  }
});

test("a stop as the dropped bed enters the inventory answers succeeded with the bed taken, and the next call takes nothing more, at both rates", async () => {
  for (const rate of RATES) {
    const h = ownBedNight(rate, { server: { playersSleepingPercentage: 101 } });
    using _installed = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const drop = holdDrop(h);
    onceWhen(h, drop.held, () => drop.put(h.bot.entity.position.clone()));
    const memory: SleepMemory = startOwnPlacement();
    const owner = new AbortController();
    const native = bedTakeBackOperations(h.bot, navigation);
    // The stop lands once the pickup has ended and before the take-back returns: the window is the operation's return itself,
    // so it does not depend on which server tick the item is read in (the tick order differs at 20 and 10 tps).
    const stopAfterPickup: BedTakeBackOperations = {
      takeBack: async (state, context) => {
        const done = await native.takeBack(state, context);
        owner.abort(new Error("cancel the take-back"));
        return done;
      },
    };
    const run = executeSleep(h.bot, navigation, {}, owner.signal, memory, stopAfterPickup);
    await h.clock.advance(2_000);
    h.server.setDayTime(DAWN);
    const answer = await h.clock.settle(run, SETTLE_MS);

    assertTaken(h, answer, at(h, `${rate} tps, the bed carried as the stop landed`));
    assert.equal(answer.status === "succeeded" ? answer.afterGoal : undefined, "cancel the take-back", at(h, `${rate} tps`));
    // The next call finds the bed already taken: it reads the same answer and does not take the bed again.
    const again = await h.clock.settle(executeSleep(h.bot, navigation, {}, undefined, memory, native), SETTLE_MS);
    assertTaken(h, again, at(h, `${rate} tps, the next call`));
    assert.equal(again.status === "succeeded" ? again.afterGoal : undefined, undefined, at(h, `${rate} tps, the next call`));
    await assertNothingLeft(navigation);
  }
});

test("a take-back that throws after the dropped bed is carried answers succeeded with the stop as afterGoal and the bed taken, at both rates", async () => {
  for (const rate of RATES) {
    const h = ownBedNight(rate, { server: { playersSleepingPercentage: 101 } });
    using _installed = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const drop = holdDrop(h);
    onceWhen(h, drop.held, () => drop.put(h.bot.entity.position.clone()));
    const memory: SleepMemory = startOwnPlacement();
    const owner = new AbortController();
    const native = bedTakeBackOperations(h.bot, navigation);
    // The take-back has carried the item, then the stop reaches it: it throws as `breakAndCarry` throws after a stop
    // (`throwIfAborted` after the carry), so the answer reads the state the carry left (branch "taken").
    const throwAfterCarry: BedTakeBackOperations = {
      takeBack: async (state, context) => {
        const done = await native.takeBack(state, context);
        if (done.outcome !== "taken") return done;
        owner.abort(new Error("cancel the take-back"));
        throw owner.signal.reason;
      },
    };
    const run = executeSleep(h.bot, navigation, {}, owner.signal, memory, throwAfterCarry);
    await h.clock.advance(2_000);
    h.server.setDayTime(DAWN);
    const answer = await h.clock.settle(run, SETTLE_MS);

    assertTaken(h, answer, at(h, `${rate} tps, the bed carried as the stop landed`));
    assert.equal(answer.status === "succeeded" ? answer.afterGoal : undefined, "cancel the take-back", at(h, `${rate} tps`));
    assert.equal(answer.sleep?.respawnSet, false, at(h, `${rate} tps`));
    assert.equal(carried(h), 1, at(h, `${rate} tps, one bed carried`));
    await assertNothingLeft(navigation);
  }
});

test("a stop in the dig before its break is seen answers succeeded with the dig cut, and the next call takes the bed back without a second dig, at both rates", async () => {
  for (const rate of RATES) {
    const h = ownBedNight(rate, { server: { playersSleepingPercentage: 101 } });
    using _installed = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const memory: SleepMemory = startOwnPlacement();
    const owner = new AbortController();
    const native = bedTakeBackOperations(h.bot, navigation);
    // The stop cuts the dig at its packet; the cells go to air on the server's next tick, so the break was not seen when it was cut.
    // That tick comes after the clear of the bed the wake left (`tellLeftBed`, registered first): air is planted only after it.
    const cutDig: BedTakeBackOperations = {
      takeBack: async (state, context) => {
        try {
          return await native.takeBack(state, context);
        } catch (cause) {
          breakOnNextTick(h);
          throw cause;
        }
      },
    };
    const stopDig = h.server.onPacket("block_dig", () => {
      stopDig();
      owner.abort(new Error("a reflex"));
    });
    const run = executeSleep(h.bot, navigation, {}, owner.signal, memory, cutDig);
    await h.clock.advance(2_000);
    h.server.setDayTime(DAWN);
    const cut = await h.clock.settle(run, SETTLE_MS);

    assert.equal(cut.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(cut)}`));
    assert.equal(cut.status === "succeeded" ? cut.afterGoal : undefined, sleepOutcomes.takeBack.digCut(BED, "a reflex"), at(h, `${rate} tps`));
    assert.equal(cut.sleep?.bedTakeBack, undefined, at(h, `${rate} tps`));
    assert.equal(cut.sleep?.respawnSet, true, at(h, `${rate} tps`));
    assert.equal("error" in cut, false, at(h, `${rate} tps`));
    assert.equal(digStarts(h), 1, at(h, `${rate} tps, one dig sent`));

    // Next action: the break is now read as the item lying at the head, and the same request takes it up.
    await h.clock.settle(waitForServerTicks(h.bot, SERVER_ANSWER_TICKS), SETTLE_MS);
    h.entities.spawn({ name: "item", position: AT_HEAD_CENTRE, item: { name: BED, count: 1 } });
    const next = await h.clock.settle(executeSleep(h.bot, navigation, {}, undefined, memory), SETTLE_MS);
    assertTaken(h, next, at(h, `${rate} tps, the next call`));
    assert.equal(digStarts(h), 1, at(h, `${rate} tps, no second dig`));
    assert.equal(next.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.taken(BED, AT_HEAD)}`, at(h, `${rate} tps`));
    await assertNothingLeft(navigation);
  }
});

test("a stop that cuts the dig before its break is seen says both things the bed may be, and a fresh call by day takes a standing bed back, at both rates", async () => {
  for (const rate of RATES) {
    const h = ownBedNight(rate, { server: { playersSleepingPercentage: 101 } });
    using _installed = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const owner = new AbortController();
    // The dig packet is cut and the server never breaks the bed: it still stands when the next request comes.
    const stopDig = h.server.onPacket("block_dig", () => {
      stopDig();
      owner.abort(new Error("a reflex"));
    });
    const run = executeSleep(h.bot, navigation, {}, owner.signal);
    await h.clock.advance(2_000);
    h.server.setDayTime(DAWN);
    const cut = await h.clock.settle(run, SETTLE_MS);

    // The words the bot reads: both states the bed may be in, and what to do in each.
    assert.equal(
      cut.status === "succeeded" ? cut.afterGoal : undefined,
      `a reflex; the dig was cut before its break was seen, so the ${BED} is either broken and lying where it stood (pick it up there) or still standing (stand beside it and call sleep again by day to take it back).`,
      at(h, `${rate} tps`),
    );
    assert.equal(digStarts(h), 1, at(h, `${rate} tps, one dig sent`));
    assert.equal(h.bot.blockAt(HEAD)?.name, BED, at(h, `${rate} tps, the head cell still holds the bed`));

    // Next action from this end state: a fresh request (no memory of the cut one) by day, beside the standing bed, takes it back.
    h.server.setDayTime(DAY);
    await h.clock.advance(1_000);
    const next = await h.clock.settle(executeSleep(h.bot, navigation, {}), SETTLE_MS);
    assertTaken(h, next, at(h, `${rate} tps, the fresh call by day`));
    await assertNothingLeft(navigation);
  }
});

test("a stop at the wake, a second call cut at the dig, and a third call on the same executor take the bed back, at both rates", async () => {
  for (const rate of RATES) {
    const h = ownBedNight(rate, { server: { playersSleepingPercentage: 101 } });
    using _installed = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const run = beginSleep(h.bot, navigation, {}, () => {});
    const reflex = new AbortController();
    const first = run({ signal: reflex.signal });
    await h.clock.advance(2_000);
    h.bot.once("wake", () => reflex.abort(new Error("hunger reflex")));
    h.server.setDayTime(DAWN);
    const stopped = await h.clock.settle(first, SETTLE_MS);
    assert.equal(stopped.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(stopped)}`));

    // The second call is cut at its dig; the planted air and item follow the cut on the server's next tick, after the wake's clear.
    const cut = new AbortController();
    const stopDig = h.server.onPacket("block_dig", () => {
      stopDig();
      cut.abort(new Error("a reflex"));
    });
    const second = await h.clock.settle(run({ signal: cut.signal }), SETTLE_MS);
    assert.equal(second.status === "succeeded" ? second.afterGoal : undefined, sleepOutcomes.takeBack.digCut(BED, "a reflex"), at(h, `${rate} tps, second call`));
    assert.equal(second.sleep?.bedTakeBack, undefined, at(h, `${rate} tps, second call`));
    breakOnNextTick(h);
    await h.clock.settle(waitForServerTicks(h.bot, SERVER_ANSWER_TICKS), SETTLE_MS);
    h.entities.spawn({ name: "item", position: AT_HEAD_CENTRE, item: { name: BED, count: 1 } });

    const third = await h.clock.settle(run({ signal: new AbortController().signal }), SETTLE_MS);
    assert.equal(third.sleep?.bedTakeBack?.outcome, "taken", at(h, `${rate} tps, third call: ${JSON.stringify(third)}`));
    assert.equal(digStarts(h), 1, at(h, `${rate} tps, no second dig`));
    await assertNothingLeft(navigation);
  }
});

test("a death during the take-back's dig answers succeeded with the death as afterGoal and leaves nothing, at both rates", async () => {
  for (const rate of RATES) {
    const h = ownBedNight(rate);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const { runner, pending } = runSleep(h, navigation);
    onceWhen(h, midDig(h), () => void runner.cancelActive("bot died", { kind: "death" }));
    const output = await h.clock.settle(pending, SETTLE_MS);
    const result = output.result as SleepResult;

    assert.equal(result.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.match(result.status === "succeeded" ? (result.afterGoal ?? "") : "", /bot died/, at(h, `${rate} tps`));
    assert.equal(takingBackBed(h.bot), false, at(h, `${rate} tps`));
    await h.clock.advance(60_000);
    await assertNothingLeft(navigation);
  }
});

test("a take-back that throws with no stop on the signal still rejects with its error, at both rates", async () => {
  for (const rate of RATES) {
    const h = ownBedNight(rate, { server: { playersSleepingPercentage: 101 } });
    using _installed = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const boom: BedTakeBackOperations = { takeBack: async () => { throw new Error("boom"); } };
    const run = executeSleep(h.bot, navigation, {}, undefined, startOwnPlacement(), boom);
    await h.clock.advance(2_000);
    h.server.setDayTime(DAWN);
    await h.clock.settle(assert.rejects(run, /boom/), SETTLE_MS);
  }
});

test("a day take-back cut by a stop still rejects with the stop, at both rates", async () => {
  for (const rate of RATES) {
    const h = ownBedNight(rate, { server: { timeOfDay: DAY } });
    using _installed = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const owner = new AbortController();
    const cut: BedTakeBackOperations = { takeBack: async () => { owner.abort(new Error("order to stop")); throw owner.signal.reason; } };
    const run = executeSleep(h.bot, navigation, {}, owner.signal, startOwnPlacement(), cut);
    await h.clock.settle(assert.rejects(run, /order to stop/), SETTLE_MS);
  }
});
