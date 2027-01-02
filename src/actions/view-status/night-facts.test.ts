import assert from "node:assert/strict";
import test from "node:test";
import { type FakeHarness, createFakeBot } from "../../test-support/fake-bot/index.js";
import { hearActionBarLine, hearSleepCount } from "../../test-support/fake-bot/fake-bot-sleep.js";
import { nightFactsOf, watchNightFacts } from "./night-facts.js";

/** The server tick rates the facts are tested at (`test-writing` T4: a night's length is in server ticks). */
const RATES = [20, 10] as const;
/** The day time the nights start from: an hour before the bed window opens at 12542. */
const BEFORE_BED = 12_000;
/** Sunrise: where a skipped night ends (`setDayTime` is the skip's answer). */
const SUNRISE = 0;
/** The ticks from `BEFORE_BED` to the window's first tick (12542). */
const TICKS_TO_BED = 542;

/** A fake server at `ticksPerSecond` with the clock at `timeOfDay`, and the night facts watching it from its first tick. */
function watchedServer(ticksPerSecond: number, timeOfDay: number): FakeHarness {
  const harness = createFakeBot({ server: { ticksPerSecond, timeOfDay } });
  watchNightFacts(harness.bot);
  return harness;
}

/** Run `ticks` server ticks at `ticksPerSecond`: the fake clock moves one tick per `1000 / ticksPerSecond` ms. */
async function runTicks(harness: FakeHarness, ticksPerSecond: number, ticks: number): Promise<void> {
  await harness.clock.advance((ticks * 1000) / ticksPerSecond);
}

/** A night the sleep skips: the window opens at its first tick, runs `ticks`, then the server sets the morning at once. */
async function skippedNight(harness: FakeHarness, ticksPerSecond: number, ticks: number): Promise<void> {
  harness.server.setDayTime(BEFORE_BED);
  await runTicks(harness, ticksPerSecond, TICKS_TO_BED);
  await runTicks(harness, ticksPerSecond, ticks);
  harness.server.setDayTime(SUNRISE);
  await runTicks(harness, ticksPerSecond, 1);
}

test("a sleep line is read only when its key is the count line and its second argument a whole number of at least 1", () => {
  // Each line on a fresh watch: a refused line leaves the last count read, so the lines are tried one at a time.
  const needed = (key: string, args: readonly string[]) => {
    const harness = watchedServer(20, BEFORE_BED);
    hearActionBarLine(harness.bot, key, args);
    return nightFactsOf(harness.bot)?.sleepersNeeded;
  };
  assert.equal(needed("sleep.players_sleeping", ["1", "1"]), 1, "1 is the smallest count read");
  assert.equal(needed("sleep.players_sleeping", ["1", "0"]), undefined, "0 needed is refused");
  assert.equal(needed("sleep.players_sleeping", ["1", "x"]), undefined, "a non-number is refused");
  assert.equal(needed("sleep.players_sleeping", ["1", "-2"]), undefined, "a negative count is refused");
  assert.equal(needed("sleep.skipping_night", ["1", "2"]), undefined, "another key is ignored");
  assert.equal(needed("sleep.players_sleeping", ["1", "10"]), 10, "ten needed is read whole");
});

for (const ticksPerSecond of RATES) {
  test(`heard 1/2 gives 2 sleepers needed (${ticksPerSecond} tps)`, async () => {
    const harness = watchedServer(ticksPerSecond, BEFORE_BED);
    hearSleepCount(harness.bot, 1, 2);
    assert.equal(nightFactsOf(harness.bot)?.sleepersNeeded, 2);
  });

  test(`a night the clock jumps into records no night (${ticksPerSecond} tps)`, async () => {
    const harness = watchedServer(ticksPerSecond, BEFORE_BED);
    // The server sends its time every 20 ticks: each step runs 20, so each sample is heard.
    await runTicks(harness, ticksPerSecond, 20);
    // A `time set` to 18000 is 5458 ticks past the window's first tick: the start is not seen, so the morning records nothing.
    harness.server.setDayTime(18_000);
    await runTicks(harness, ticksPerSecond, 20);
    harness.server.setDayTime(SUNRISE);
    await runTicks(harness, ticksPerSecond, 20);
    assert.deepEqual(nightFactsOf(harness.bot)?.lastNightsMinutes, []);
  });

  test(`a join or leave forgets the sleepers needed (${ticksPerSecond} tps)`, async () => {
    const harness = watchedServer(ticksPerSecond, BEFORE_BED);
    hearSleepCount(harness.bot, 1, 2);
    const joined = harness.otherPlayers.join("Alex", harness.bot.entity.position.offset(2, 0, 0));
    await runTicks(harness, ticksPerSecond, 1);
    assert.equal(nightFactsOf(harness.bot)?.sleepersNeeded, undefined, "a join forgets the count");
    hearSleepCount(harness.bot, 1, 2);
    joined.leave();
    await runTicks(harness, ticksPerSecond, 1);
    assert.equal(nightFactsOf(harness.bot)?.sleepersNeeded, undefined, "a leave forgets the count");
  });

  test(`no line heard leaves the sleepers needed absent (${ticksPerSecond} tps)`, async () => {
    const harness = watchedServer(ticksPerSecond, BEFORE_BED);
    await runTicks(harness, ticksPerSecond, TICKS_TO_BED);
    assert.equal(nightFactsOf(harness.bot)?.sleepersNeeded, undefined);
  });

  test(`a night of 10916 ticks gives [9.1] (${ticksPerSecond} tps)`, async () => {
    const harness = watchedServer(ticksPerSecond, BEFORE_BED);
    await runTicks(harness, ticksPerSecond, TICKS_TO_BED);
    // 10916 ticks is the bed window from 12542 to 23458; 21 more ticks pass the window's end by the time they are run.
    await runTicks(harness, ticksPerSecond, 10_916 + 21);
    assert.deepEqual(nightFactsOf(harness.bot)?.lastNightsMinutes, [9.1]);
  });

  test(`a skipped night of 1200 ticks gives [1] (${ticksPerSecond} tps)`, async () => {
    const harness = watchedServer(ticksPerSecond, BEFORE_BED);
    await skippedNight(harness, ticksPerSecond, 1200);
    assert.deepEqual(nightFactsOf(harness.bot)?.lastNightsMinutes, [1]);
  });

  test(`joined mid-night records nothing (${ticksPerSecond} tps)`, async () => {
    const harness = watchedServer(ticksPerSecond, 14_000);
    // From 14000 the window ends at 23458, and the day comes on past 24000: the connection saw no start.
    await runTicks(harness, ticksPerSecond, 10_000);
    assert.deepEqual(nightFactsOf(harness.bot)?.lastNightsMinutes, []);
  });

  test(`the 4th night drops the oldest, newest first (${ticksPerSecond} tps)`, async () => {
    const harness = watchedServer(ticksPerSecond, BEFORE_BED);
    // Four skipped nights of 1200, 2400, 3600 and 6000 ticks: the oldest (1 min) is dropped; 5, 3 and 2 minutes remain.
    for (const ticks of [1200, 2400, 3600, 6000]) await skippedNight(harness, ticksPerSecond, ticks);
    assert.deepEqual(nightFactsOf(harness.bot)?.lastNightsMinutes, [5, 3, 2]);
  });
}
