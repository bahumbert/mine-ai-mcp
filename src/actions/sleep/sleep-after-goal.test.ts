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
import { sleepOutcomes } from "./contract.js";
import { beginSleep, executeSleep } from "./sleep.js";
import {
  DAY, NIGHT, RATES, SETTLE_MS, at, assertStayed, assertTaken, beforeAction, bedCells, fakeNavigation, leftNothing, leftoverCheck, ownBedNight, sleeper,
} from "./sleep-fixtures.test.js";

const BED_FOOT = new Vec3(2, 64, 0);
/** A time of day past the window's end (23458, `daylight.ts`) and past the sky the fake's server wakes a sleeper at. */
const DAWN = 23_500;
const NOT_TAKEN_BACK = (reason: string) => sleepOutcomes.takeBack.notTakenBack(reason);

/** A sleeper in a bed room at night on a server that never skips the night, at `ticksPerSecond`. */
function nightRoom(ticksPerSecond: number): FakeHarness {
  return sleeper({ cells: bedCells("red_bed", BED_FOOT), server: { timeOfDay: NIGHT, ticksPerSecond, playersSleepingPercentage: 101 } });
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
