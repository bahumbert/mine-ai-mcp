// Failed steps are counted in the bed window they failed in: a by-day refusal does not stop a night step.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { dayPhase } from "../../../src/world/daylight.ts";
import type { LastDeath } from "../last-death.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { stepKey } from "../actions.ts";
import { FailedSteps, failureWindowOf, sameWalk, type HeldDropRecord, type WalkTo } from "./failed-steps.ts";
import { OSKAR_DEATHS, OSKAR_TRIPS, type OskarTrip } from "./fixtures/pile-trips-r57b-oskar.ts";
import { carriedOf } from "./work.ts";

const DAY_TICK = 6000;
const BEDTIME_TICK = 12_542;
const HERE: Position = { x: 0, y: 64, z: 0 };
const objective = { text: "sleep in a bed", requester: "Bob", purpose: null };

/** A snapshot at the given clock tick (the bed window is read from the clock). */
function snapshotAt(timeOfDay: number): BotSnapshot {
  return { ...new FakeRuntime().snapshot, position: HERE, clock: { phase: dayPhase(timeOfDay), minutesUntilChange: null, timeOfDay, sleeping: false } };
}

const day = snapshotAt(DAY_TICK);
const bedtime = snapshotAt(BEDTIME_TICK);

// Each row: the bed window of each failure in order (null: unknown), the window the bot is in now, and what `earlier` says.
const rows: [string, (boolean | null)[], BotSnapshot, number, boolean][] = [
  ["two failures by day are counted by day", [false, false], day, 2, false],
  ["two failures by day are not counted at bedtime, and the window change is a change", [false, false], bedtime, 0, true],
  ["two failures by day, one at bedtime: count 1 at bedtime, so not refused", [false, false, true], bedtime, 1, false],
  ["an unknown bed window is counted by day", [null, null], day, 2, false],
  ["an unknown bed window is counted at bedtime and is never a change", [null, null], bedtime, 2, false],
  // Each failure's window is checked against the earlier ones: a window change drops the failures of the other window.
  ["flip: by day, bedtime, by day leaves only the last by-day failure", [false, true, false], day, 1, false],
  ["flip: by day then unknown: the unknown one counts by day too", [false, null], day, 2, false],
  ["flip: unknown then at bedtime: the unknown one counts at bedtime too", [null, true], bedtime, 2, false],
];

for (const [name, windows, now, count, changed] of rows) {
  test(`failure windows: ${name}`, () => {
    const failed = new FailedSteps();
    for (const window of windows) failed.remember(objective, "sleep", "sleep-key", "refused", null, HERE, { inWindow: window });
    const [entry] = failed.earlier(now);
    assert.equal(entry?.count, count);
    assert.equal(entry?.changed, changed);
  });
}

// Pile trips (plan 2026-12-11-l5-death-trips-a2 Task 4): a second trip to one pile from the same place with the same things carried is refused, the first never.
const PILE = { dimension: "overworld", position: { x: 50, y: 64, z: 0 }, observedAt: "2026-12-12T10:00:00Z", minutesAgo: 1, cause: null, worldTicksAgo: null, carried: [{ item: "stone", count: 4 }] as { item: string; count: number }[] | null };
const UNREACHABLE = "[RECOVERY_SITE_UNREACHABLE] No route to the death site.";
/** The respawn state a trip starts from: at `at`, carrying `inventory`, `pile` the one to recover (nothing of it is back). */
function atPile(inventory: BotSnapshot["inventory"] = [], at: Position = HERE, pile: LastDeath = PILE): BotSnapshot {
  return { ...snapshotAt(DAY_TICK), position: at, inventory, lastDeath: pile, recentDeaths: [pile] };
}
const REFUSED = (end: string, minutes = 1) => `[RECOVERY_TRY_REPEATED] You tried this pile, 4 items at 50 64 0, from here with the same things carried; it ended "${end}" ${minutes} min ago. It is tried again when what you carry or where you stand changes; you died at that place.`;
/** One trip from `from`, begun and ended as a step record ends it (`detail`; `died` when the death watch ended the step). */
function tried(failed: FailedSteps, from: BotSnapshot, end: SkillResult, died = false): void {
  failed.beginPileTrip(from);
  failed.endPileTrip(end, died);
}
/** The state an Oskar trip started from (the bag is empty). */
function oskarStart(trip: OskarTrip): BotSnapshot {
  return { ...snapshotAt(DAY_TICK), position: trip.from, inventory: [], lastDeath: trip.lastDeath, recentDeaths: [...trip.recentDeaths] };
}
/** Replays one Oskar trip as `recoverItems` does after its refusal check: begun, then ended (a death or a set-aside stop). */
function replayOskar(failed: FailedSteps, trip: OskarTrip): void {
  failed.beginPileTrip(oskarStart(trip));
  failed.endPileTrip({ status: "stopped" }, trip.end === "died");
}
/** Begins an Oskar trip and leaves it running: its step has not ended when the next snapshot shows the death it caused. */
function replayOskarRunning(failed: FailedSteps, trip: OskarTrip): void {
  failed.beginPileTrip(oskarStart(trip));
}

test("pile trips: a second try after RECOVERY_SITE_UNREACHABLE from the same place with the same bag is refused with the text", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  assert.equal(failed.pileTripRefusal(atPile()), REFUSED("RECOVERY_SITE_UNREACHABLE"));
  assert.equal(failed.pileTried(PILE, atPile()), true);
});

test("pile trips: after a death on the trip, an empty bag at the same respawn point is refused", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "stopped" }, true);
  assert.equal(failed.pileTripRefusal(atPile()), REFUSED("died"));
  assert.equal(failed.pileTried(PILE, atPile()), true);
});

test("pile trips: a trip still running with no death since its start is not tried: the respawn menu offers it and the refusal does not name it", () => {
  // Set 58 (r58f Theo, r58g Rosa, r58h Mira): the work call starts recover_items 0.3 to 1.7 s before the respawn question.
  const failed = new FailedSteps();
  failed.beginPileTrip(atPile());
  assert.equal(failed.pileTried(PILE, atPile()), false, "the running trip is the one the menu offers, not a tried one");
  assert.equal(failed.pileTripRefusal(atPile()), null);
});

test("pile trips: a running trip that has just killed the bot is tried (the respawn menu is raised before the step ends)", () => {
  const failed = new FailedSteps();
  failed.beginPileTrip(atPile());
  const death: LastDeath = { ...PILE, observedAt: "2026-12-12T10:05:00Z" };
  const after = { ...atPile([], HERE, death), recentDeaths: [death, PILE] };
  assert.equal(failed.pileTried(death, after), true, "its death is the one the trip caused");
  assert.match(failed.pileTripRefusal(after) ?? "", /^\[RECOVERY_TRY_REPEATED\] You tried this pile, 4 items at 50 64 0, from here/u);
});

test("pile trips: the same pile with a sword carried now, or from 20 blocks away, is tried", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  assert.equal(failed.pileTripRefusal(atPile([{ name: "iron_sword", count: 1 }])), null);
  assert.equal(failed.pileTried(PILE, atPile([{ name: "iron_sword", count: 1 }])), false);
  assert.equal(failed.pileTripRefusal(atPile([], { x: 20, y: 64, z: 0 })), null, "20 blocks away");
});

test("pile trips: 7.9 blocks from the earlier start is still the same place, 8 is not (MOVED_BLOCKS)", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  assert.equal(failed.pileTripRefusal(atPile([], { x: 7.9, y: 64, z: 0 })), REFUSED("RECOVERY_SITE_UNREACHABLE"));
  assert.equal(failed.pileTripRefusal(atPile([], { x: 8, y: 64, z: 0 })), null);
});

test("pile trips: every other end (items not seen, done, hostile contact, stopped) blocks nothing", () => {
  const ends: [string, SkillResult][] = [
    ["items not seen", { status: "failed", detail: "[DEATH_ITEMS_NOT_SEEN] No dropped item is seen within 16 blocks." }],
    ["done", { status: "done", detail: "recovered stone +4; observed 1, collected 1" }],
    ["hostile contact", { status: "failed", detail: "[HOSTILE_CONTACT] a creeper is close" }],
    ["stopped", { status: "stopped" }],
  ];
  for (const [name, end] of ends) {
    const failed = new FailedSteps();
    tried(failed, atPile(), end);
    assert.equal(failed.pileTripRefusal(atPile()), null, name);
    assert.equal(failed.pileTried(PILE, atPile()), false, name);
  }
});

test("pile trips: a trip from a new start that is then stopped leaves the fatal record of the first start", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "stopped" }, true);
  tried(failed, atPile([], { x: 20, y: 64, z: 0 }), { status: "stopped" });
  assert.equal(failed.pileTripRefusal(atPile()), REFUSED("died"));
});

test("pile trips: r57b Oskar replayed: the first trip goes, the second from the same respawn spot is refused, the respawn menu hides that offer", () => {
  const failed = new FailedSteps();
  const first = oskarStart(OSKAR_TRIPS.A);
  assert.equal(failed.pileTripRefusal(first), null, "the first trip to lost items always goes");
  replayOskar(failed, OSKAR_TRIPS.A);
  const second = oskarStart(OSKAR_TRIPS.B);
  assert.match(failed.pileTripRefusal(second) ?? "", /^\[RECOVERY_TRY_REPEATED\] You tried this pile, 341 items at -2309 69 -1674, from here with the same things carried; it ended "died" 1 min ago\./u);
  assert.equal(failed.pileTried(OSKAR_DEATHS.D2, second), true);
});

test("pile trips: a trip still running when its death shows joins the pile (the respawn menu is raised before the step ends)", () => {
  const failed = new FailedSteps();
  replayOskarRunning(failed, OSKAR_TRIPS.A);
  const second = oskarStart(OSKAR_TRIPS.B);
  assert.equal(failed.pileTried(OSKAR_DEATHS.D2, second), true, "trip A is still running: its death D2 is the one it caused");
});

test("pile trips: a death on a trip from a new start joins the first start's pile (Oskar A, C, then D)", () => {
  // C's death (D3) is a death of a trip of this bot from a later start: D, begun from spawn, is refused by A's record.
  const failed = new FailedSteps();
  for (const trip of [OSKAR_TRIPS.A, OSKAR_TRIPS.C]) {
    assert.equal(failed.pileTripRefusal(oskarStart(trip)), null);
    replayOskar(failed, trip);
  }
  assert.match(failed.pileTripRefusal(oskarStart(OSKAR_TRIPS.D)) ?? "", /^\[RECOVERY_TRY_REPEATED\]/u);
});

test("pile trips: a running trip with no new death joins nothing", () => {
  const failed = new FailedSteps();
  failed.beginPileTrip(atPile());
  const nearby = { ...PILE, observedAt: "2026-12-12T10:40:00Z", position: { x: 55, y: 64, z: 0 } };
  assert.equal(failed.pileTried(nearby, atPile()), false, "no death since the trip's start: nothing to join");
});

test("pile trips: a trip death 16 blocks from the pile joins it, 16.1 and 17 do not", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "stopped" }, true);
  // The trip's death at `x` on the pile's line (PILE is at x 50): the newest death the next snapshot shows.
  const deathAt = (x: number): LastDeath => ({ ...PILE, observedAt: "2026-12-12T10:05:00Z", position: { x, y: 64, z: 0 }, carried: [{ item: "stone", count: 4 }] });
  const afterDeath = (x: number): BotSnapshot => ({ ...atPile([], HERE, deathAt(x)), recentDeaths: [deathAt(x), PILE] });
  assert.match(failed.pileTripRefusal(afterDeath(66)) ?? "", /RECOVERY_TRY_REPEATED/u, "16.0 blocks: joined");
  assert.equal(failed.pileTripRefusal(afterDeath(66.1)), null, "16.1 blocks: not joined");
});

test("pile trips: an unrelated later death at a fatal place is a first trip to new items", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "stopped" }, true);
  const trip1Death = { ...PILE, observedAt: "2026-12-12T10:20:00Z", carried: [{ item: "stone", count: 4 }] };
  const trip2Death = { ...PILE, observedAt: "2026-12-12T11:00:00Z", carried: [{ item: "stone", count: 4 }] };
  const later = { ...atPile([], HERE, trip2Death), recentDeaths: [trip2Death, trip1Death, PILE] };
  assert.equal(failed.pileTripRefusal(later), null, "a death after the trip's own death, at the same place, is not a trip death");
  assert.equal(failed.pileTried(trip2Death, later), false);
});

test("pile trips: a trip death in another dimension never joins", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "stopped" }, true);
  const nether = { ...PILE, dimension: "the_nether", observedAt: "2026-12-12T10:20:00Z", carried: [{ item: "stone", count: 4 }] };
  const after = { ...atPile([], HERE, nether), recentDeaths: [nether, PILE] };
  assert.equal(failed.pileTripRefusal(after), null);
});

test("pile trips: a different pile is tried", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  const other = { ...PILE, observedAt: "2026-12-12T10:30:00Z" };
  assert.equal(failed.pileTripRefusal(atPile([], HERE, other)), null);
  assert.equal(failed.pileTried(other, atPile([], HERE, other)), false);
  assert.equal(failed.pileTripRefusal(atPile([], HERE, { ...PILE, dimension: "the_nether" })), null, "the same time in another dimension is another pile");
});

test("pile trips: a refused try is no trip, so the earlier one stays on record and the step's own record ends nothing", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  assert.notEqual(failed.pileTripRefusal(atPile()), null);
  failed.endPileTrip({ status: "failed", detail: REFUSED("RECOVERY_SITE_UNREACHABLE") }, false);
  assert.equal(failed.pileTripRefusal(atPile()), REFUSED("RECOVERY_SITE_UNREACHABLE"));
});

test("pile trips: the memory is 30 minutes long: its minutes are shown, then it is gone", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  await clock.advance(5 * 60_000);
  assert.equal(failed.pileTripRefusal(atPile()), REFUSED("RECOVERY_SITE_UNREACHABLE", 5));
  await clock.advance(25 * 60_000);
  assert.equal(failed.pileTripRefusal(atPile()), REFUSED("RECOVERY_SITE_UNREACHABLE", 30), "at 30 min: still kept (as FAILED_STEP_MINUTES)");
  await clock.advance(1);
  assert.equal(failed.pileTripRefusal(atPile()), null);
});

// Trip outcomes (spec D1): a trip counts for 30 min; a death counts for it from its start to 10 min after its end.
const MIN = 60_000;
const T0 = Date.parse("2026-12-12T10:00:00Z");
const EARLIER_PILE: LastDeath = { ...PILE, observedAt: new Date(T0 - 5 * MIN).toISOString() };
/** The state of a bot whose pile died 5 min before the clock's start, and whose recent deaths are at `msAfterStart` (ms after T0). */
function withDeaths(...msAfterStart: number[]): BotSnapshot {
  const deaths = msAfterStart.map((ms) => ({ ...PILE, observedAt: new Date(T0 + ms).toISOString() }));
  return { ...atPile([], HERE, EARLIER_PILE), recentDeaths: [EARLIER_PILE, ...deaths] };
}

// One row per trip shape: how it began and ended (`act`), the death times after T0, and the count it must give.
test("trip outcomes: each trip shape counts its own deaths (no trip, done, unreachable, died during, running, end 8 and death 17, running at 15 and death 14)", async () => {
  const done: SkillResult = { status: "done", detail: "recovered stone +4; observed 1, collected 1" };
  type Clock = ReturnType<typeof createFakeClock>;
  const rows: [string, (failed: FailedSteps, clock: Clock) => Promise<void>, number[], { trips: number; died: number }][] = [
    ["no trip, no count", async () => {}, [3 * MIN], { trips: 0, died: 0 }],
    ["a done trip, a death 3 min after its start: one trip with one death, though it is no longer tried", async (failed, clock) => {
      tried(failed, atPile(), done);
      await clock.advance(3 * MIN);
    }, [3 * MIN], { trips: 1, died: 1 }],
    ["a trip that ended unreachable counts its death 5 min after the end", async (failed, clock) => {
      tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
      await clock.advance(5 * MIN);
    }, [5 * MIN], { trips: 1, died: 1 }],
    ["a death during the trip counts, the trip having ended with the death", async (failed, clock) => {
      failed.beginPileTrip(atPile());
      await clock.advance(2 * MIN);
      failed.endPileTrip({ status: "stopped" }, true);
    }, [1 * MIN], { trips: 1, died: 1 }],
    ["a running trip counts a death since its start, its end being now", async (failed, clock) => {
      failed.beginPileTrip(atPile());
      await clock.advance(4 * MIN);
    }, [4 * MIN], { trips: 1, died: 1 }],
    ["a death counts to 10 min after the trip's end, not its start: an ended trip at 8 min takes a death at 17 min", async (failed, clock) => {
      failed.beginPileTrip(atPile());
      await clock.advance(8 * MIN);
      failed.endPileTrip(done, false);
      await clock.advance(9 * MIN);
    }, [17 * MIN], { trips: 1, died: 1 }],
    ["a running trip at 15 min counts a death at 14 min (its end is now, not its start)", async (failed, clock) => {
      failed.beginPileTrip(atPile());
      await clock.advance(15 * MIN);
    }, [14 * MIN], { trips: 1, died: 1 }],
  ];
  for (const [name, act, deaths, expected] of rows) {
    const clock = createFakeClock({ mode: "mocked", startMs: T0 });
    using _timers = clock.install();
    const failed = new FailedSteps();
    await act(failed, clock);
    assert.deepEqual(failed.tripOutcomes(withDeaths(...deaths)), expected, name);
  }
});

test("trip outcomes: a death counts until 10 min after the trip's end, inclusive; 10 min and 1 ms after is not one of its deaths", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: T0 });
  using _timers = clock.install();
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "done", detail: "recovered stone +4; observed 1, collected 1" });
  await clock.advance(11 * MIN);
  assert.deepEqual(failed.tripOutcomes(withDeaths(11 * MIN)), { trips: 1, died: 0 }, "11 min: not one of its deaths");
  assert.deepEqual(failed.tripOutcomes(withDeaths(10 * MIN)), { trips: 1, died: 1 }, "10 min: inclusive");
  assert.deepEqual(failed.tripOutcomes(withDeaths(10 * MIN + 1)), { trips: 1, died: 0 }, "10 min and 1 ms: not");
});

test("trip outcomes: a trip is counted for 30 min from its start, exactly 30 min included; 30 min and 1 ms is not", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: T0 });
  using _timers = clock.install();
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "done", detail: "recovered stone +4; observed 1, collected 1" });
  await clock.advance(30 * MIN);
  assert.deepEqual(failed.tripOutcomes(withDeaths()), { trips: 1, died: 0 }, "at 30 min: still counted");
  await clock.advance(1);
  assert.deepEqual(failed.tripOutcomes(withDeaths()), { trips: 0, died: 0 }, "at 30 min and 1 ms: gone");
});

test("trip outcomes: two trips each count their own death, and a death is counted once per trip it follows", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: T0 });
  using _timers = clock.install();
  const failed = new FailedSteps();
  const done: SkillResult = { status: "done", detail: "recovered stone +4; observed 1, collected 1" };
  tried(failed, atPile(), done);
  await clock.advance(12 * MIN);
  tried(failed, atPile(), done);
  assert.deepEqual(failed.tripOutcomes(withDeaths(5 * MIN, 13 * MIN)), { trips: 2, died: 2 });
});

test("trip outcomes: at most 8 trips are counted, the oldest goes first", () => {
  const failed = new FailedSteps();
  const done: SkillResult = { status: "done", detail: "recovered stone +4; observed 1, collected 1" };
  for (let index = 0; index < 9; index += 1) tried(failed, atPile(), done);
  assert.deepEqual(failed.tripOutcomes(withDeaths()), { trips: 8, died: 0 });
});

test("trip outcomes: a body down that rethrows ends the span at the call, so a death 24 min in is not the trip's", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: T0 });
  using _timers = clock.install();
  const failed = new FailedSteps();
  failed.beginPileTrip(atPile());
  await clock.advance(30_000);
  // The step-runner's BodyDown branch: no result, only the span ends (`endPileTripSpan`), then the error goes on.
  failed.endPileTripSpan();
  await clock.advance(24 * MIN - 30_000);
  assert.deepEqual(failed.tripOutcomes(withDeaths(24 * MIN)), { trips: 1, died: 0 });
});

test("trip outcomes: a wall clock step back does not move a death from before the trip into it", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: T0 });
  using _timers = clock.install();
  const failed = new FailedSteps();
  // The pile's own death, observed 10 s before the trip began: not one of the trip's deaths.
  const ownDeath = { ...PILE, observedAt: new Date(T0 - 10_000).toISOString() };
  const snapshot = { ...atPile([], HERE, ownDeath), recentDeaths: [ownDeath] };
  failed.beginPileTrip(snapshot);
  clock.stepWallClock(-20_000);
  assert.deepEqual(failed.tripOutcomes(snapshot), { trips: 1, died: 0 });
});

test("pile trips: at most 8 piles are kept, the oldest goes first", () => {
  const failed = new FailedSteps();
  // 20 blocks apart: no two piles join, so the count of 8 is the only limit tested.
  const piles = Array.from({ length: 9 }, (_, index) => ({ ...PILE, observedAt: `2026-12-12T10:${String(index).padStart(2, "0")}:00Z`, position: { x: 50 + 20 * index, y: 64, z: 0 } }));
  for (const pile of piles) tried(failed, atPile([], HERE, pile), { status: "failed", detail: UNREACHABLE });
  assert.equal(failed.pileTried(piles[0]!, atPile([], HERE, piles[0])), false, "the 1st of 9 is forgotten");
  assert.equal(failed.pileTried(piles[1]!, atPile([], HERE, piles[1])), true, "the 2nd of 9 is kept");
  assert.equal(failed.pileTried(piles[8]!, atPile([], HERE, piles[8])), true);
});

test("pile trips: no pile known (never died) is no trip and no refusal", () => {
  const failed = new FailedSteps();
  const none = { ...snapshotAt(DAY_TICK), lastDeath: null };
  failed.beginPileTrip(none);
  failed.endPileTrip({ status: "failed", detail: UNREACHABLE }, false);
  assert.equal(failed.pileTripRefusal(none), null);
  assert.equal(failed.pileTripRefusal(atPile()), null);
});

test("pile trips: an unknown carried list reads 'your things' in the text", () => {
  const failed = new FailedSteps();
  const unknown = { ...PILE, carried: null };
  tried(failed, atPile([], HERE, unknown), { status: "failed", detail: UNREACHABLE });
  assert.match(failed.pileTripRefusal(atPile([], HERE, unknown)) ?? "", /^\[RECOVERY_TRY_REPEATED\] You tried this pile, your things at 50 64 0, from here/u);
});

// Task 8b: a trip names the pile it was begun for; a repeat to that pile is refused, another pile from the same place is not.
test("a chosen pile is tried on its own: a repeat to that pile is refused naming it, a trip to another pile from the same place is not", () => {
  const failed = new FailedSteps();
  const far: LastDeath = { ...PILE, observedAt: "2026-12-12T09:00:00Z", position: { x: 200, y: 64, z: 0 } };
  failed.beginPileTrip(atPile(), PILE);
  failed.endPileTrip({ status: "stopped" }, true);
  assert.equal(failed.pileTripRefusal(atPile(), PILE), REFUSED("died"), "pile A is refused");
  assert.equal(failed.pileTripRefusal(atPile(), far), null, "pile B is not tried yet");
  failed.beginPileTrip(atPile(), far);
  failed.endPileTrip({ status: "stopped" }, true);
  assert.match(failed.pileTripRefusal(atPile(), far) ?? "", /^\[RECOVERY_TRY_REPEATED\] You tried this pile, 4 items at 200 64 0, /u, "a refused repeat of pile B names pile B");
  assert.match(failed.pileTripRefusal(atPile(), PILE) ?? "", /at 50 64 0, /u, "pile A's record is kept, not replaced by pile B's");
});

// A night-answering step (`dig_shelter`) counts its failures in the shelter night (from 12 000), any other step in the bed window (from 12 542).
const DIG_KEY = stepKey({ skill: "dig_shelter" });
const CRAFT_KEY = stepKey({ skill: "craft_item", item: "stone_pickaxe", count: 1 });
const DIG_STEP = "dig in and wait for the day";

/** One failure of the step `key`, recorded in the window the test passes (`inWindow`, and `nightRule` as the step-runner sets it). */
function failAt(failed: FailedSteps, key: string, window: boolean, nightRule: boolean): void {
  failed.remember(objective, DIG_STEP, key, "refused", null, HERE, { inWindow: window, nightRule });
}

test("a night-answering step's window is the shelter night", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const failed = new FailedSteps();
  failAt(failed, DIG_KEY, false, true);
  await clock.advance(200_000);
  failAt(failed, DIG_KEY, false, true);
  const at11999 = failed.earlier(snapshotAt(11_999))[0];
  assert.equal(at11999?.count, 2);
  assert.equal(at11999?.changed, false);
});

test("a night-answering step's window boundaries: 11 999 / 12 000 and 12 541 / 12 542", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const failed = new FailedSteps();
  failAt(failed, DIG_KEY, false, true);
  await clock.advance(1_000);
  const day = failed.earlier(snapshotAt(11_999))[0];
  assert.deepEqual([day?.count, day?.changed], [1, false]);
  const dusk = failed.earlier(snapshotAt(12_000))[0];
  assert.deepEqual([dusk?.count, dusk?.changed], [0, true]);
  const lateDusk = failed.earlier(snapshotAt(12_541))[0];
  assert.deepEqual([lateDusk?.count, lateDusk?.changed], [0, true]);
  // 12 542 is the night phase too (`dayPhase`): the shelter night goes on past bedtime's start, so no reset there.
  const bedtime = failed.earlier(snapshotAt(12_542))[0];
  assert.deepEqual([bedtime?.count, bedtime?.changed], [0, true]);
  // No reset at 12 542: a failure of the shelter night, recorded at 12 541, is still counted at 12 542 and not changed.
  failed.remember(objective, DIG_STEP, DIG_KEY, "refused", null, HERE, { inWindow: true, nightRule: true });
  const noReset = failed.earlier(snapshotAt(12_542))[0];
  assert.deepEqual([noReset?.count, noReset?.changed], [1, false]);
});

test("failureWindowOf: no snapshot is an unknown window, for both kinds of step", () => {
  assert.equal(failureWindowOf(null, false), null);
  assert.equal(failureWindowOf(null, true), null);
});

test("failureWindowOf: a night-answering step is in the shelter night from tick 12 000", () => {
  assert.deepEqual([11_999, 12_000, 12_542].map((tick) => failureWindowOf(snapshotAt(tick), true)), [false, true, true]);
});

test("failureWindowOf: other steps are in the bed window from 12 542", () => {
  assert.deepEqual([12_000, 12_541, 12_542].map((tick) => failureWindowOf(snapshotAt(tick), false)), [false, false, true]);
});

test("other steps keep the bed window: 12 100 and 12 541 are no change, 12 542 is", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const failed = new FailedSteps();
  failAt(failed, CRAFT_KEY, false, false);
  await clock.advance(200_000);
  failAt(failed, CRAFT_KEY, false, false);
  const at12100 = failed.earlier(snapshotAt(12_100))[0];
  assert.deepEqual([at12100?.count, at12100?.changed], [2, false]);
  const at12541 = failed.earlier(snapshotAt(12_541))[0];
  assert.deepEqual([at12541?.count, at12541?.changed], [2, false]);
  const at12542 = failed.earlier(snapshotAt(12_542))[0];
  assert.deepEqual([at12542?.count, at12542?.changed], [0, true]);
});

test("the small home's shut-in counts as failed in the night it failed in, and not once it succeeded", () => {
  // The night menu offers the plain dig beside the shut-in after it failed (review 2026-12-24 level6-fixes s6 F1).
  const failed = new FailedSteps();
  const night = snapshotAt(13_000);
  const home = stepKey({ skill: "dig_shelter", home: true });
  failed.remember(objective, "plain", stepKey({ skill: "dig_shelter" }), "no ground", null, HERE, { inWindow: true, nightRule: true });
  assert.equal(failed.homeShutInFailed(night), false, "the plain dig's failure is not the shut-in's");
  failed.remember(objective, "home", home, "could not walk in", null, HERE, { inWindow: true, nightRule: true });
  assert.equal(failed.homeShutInFailed(night), true);
  assert.equal(failed.homeShutInFailed(day), false, "by day it is not this night's");
  failed.succeeded(home);
  assert.equal(failed.homeShutInFailed(night), false);
});

// A success of a step takes its remembered failure back (plan 2026-12-20-ranching-r1-fixes-a3 Task a3-5).
test("a succeeded step leaves the failure list, the others stay; its next failure counts from one", () => {
  const failed = new FailedSteps();
  failed.remember(objective, "A", "key-a", "refused A", null, HERE, { inWindow: false });
  failed.remember(objective, "B", "key-b", "refused B", null, HERE, { inWindow: false });
  failed.succeeded("key-a");
  assert.deepEqual(failed.earlier(day).map((entry) => entry.key), ["key-b"]);
  failed.remember(objective, "A", "key-a", "refused A", null, HERE, { inWindow: false });
  assert.equal(failed.earlier(day).find((entry) => entry.key === "key-a")?.count, 1);
});

// The drop a held go_to told of (plan 2026-12-27-fix-stuck-bots Task 5): what the same go_to may send, and every rule that forgets it.
const HELD_AT: Position = { x: 0, y: 70, z: 0 };
const DROP_KEY = stepKey({ skill: "go_to", x: 9, z: 0 });
const HELD_TO: WalkTo = { x: 9, z: 0 };
const HELD: HeldDropRecord = { key: DROP_KEY, to: HELD_TO, requester: "Tom", dimension: "overworld", position: HELD_AT, death: "death-1", damage: 3, criticalHealth: 6 };
/** The bot where it was held: health 20, its one death already known. */
const onPerch = (over: Partial<BotSnapshot> = {}): BotSnapshot => ({ ...new FakeRuntime().snapshot, position: HELD_AT, lastDeath: { ...PILE, observedAt: "death-1" }, ...over });
const holding = (record: Partial<HeldDropRecord> = {}): FailedSteps => {
  const failed = new FailedSteps();
  failed.holdDrop({ ...HELD, ...record });
  return failed;
};
const asked = (failed: FailedSteps, snapshot: BotSnapshot, requester = "Tom") => failed.takeDrop(DROP_KEY, HELD_TO, { snapshot, requester });

// Each rule, one case each side: what is sent, or nothing; a record a rule drops stays dropped once the bot is back.
const dropRules: readonly { readonly name: string; readonly now: Partial<BotSnapshot>; readonly requester?: string; readonly sends: number | undefined }[] = [
  { name: "1.5 blocks from the held place", now: { position: { x: 1.5, y: 70, z: 0 } }, sends: 3 },
  { name: "2.5 blocks from the held place", now: { position: { x: 2.5, y: 70, z: 0 } }, sends: undefined },
  { name: "the same dimension with its namespace", now: { dimension: "minecraft:overworld" }, sends: 3 },
  { name: "another dimension", now: { dimension: "minecraft:the_nether" }, sends: undefined },
  { name: "a death since", now: { lastDeath: { ...PILE, observedAt: "death-2" } }, sends: undefined },
  { name: "another requester", now: {}, requester: "Ann", sends: undefined },
  { name: "health 10, above damage 3 plus danger 6", now: { health: 10 }, sends: 3 },
  { name: "health 9, at damage plus danger", now: { health: 9 }, sends: undefined },
];

for (const { name, now, requester, sends } of dropRules) test(`held drop, ${name}: ${sends === undefined ? "forgotten" : "sent"}`, () => {
  const failed = holding();
  assert.equal(asked(failed, onPerch(now), requester), sends);
  assert.equal(asked(failed, onPerch()), sends, "read again from the held place: a rule that failed forgot the record");
});

test("held drop: still sent at 29 minutes, forgotten at 31", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const failed = holding();
  await clock.advance(29 * MIN);
  assert.equal(asked(failed, onPerch()), 3);
  await clock.advance(2 * MIN);
  assert.equal(asked(failed, onPerch()), undefined);
});

// A risk record (a jump over a fall, the only way on) is taken below the health line of a certain drop (plan 2027-01-01-p5-routes Task 4).
test("held drop, a risk jump at health 3 under damage 4 and line 8: sent 4", () => {
  const failed = holding({ risk: true, damage: 4, criticalHealth: 8 });
  assert.equal(asked(failed, onPerch({ health: 3 })), 4);
});

test("held drop: another step reads nothing and leaves it; a newer one replaces it; only its own key spends it", () => {
  const failed = holding();
  assert.equal(failed.takeDrop("another", { x: 40, z: 0 }, { snapshot: onPerch({ position: { x: 40, y: 70, z: 0 } }), requester: "Tom" }), undefined);
  failed.spendDrop("another");
  assert.equal(asked(failed, onPerch()), 3);
  failed.holdDrop({ ...HELD, damage: 5 });
  assert.equal(asked(failed, onPerch()), 5);
  failed.spendDrop(DROP_KEY);
  assert.equal(asked(failed, onPerch()), undefined);
});

const HELD_Y_KEY = stepKey({ skill: "go_to", x: 9, y: 64, z: 0 });

test("sameWalk: the same x and z at the same height, or with one of the two heights left off; another height, x or z is another walk", () => {
  const cases: readonly [WalkTo, WalkTo, boolean][] = [
    [{ x: 9, y: 64, z: 0 }, { x: 9, y: 64, z: 0 }, true],
    [{ x: 9, y: 64, z: 0 }, { x: 9, z: 0 }, true],
    [{ x: 9, z: 0 }, { x: 9, y: 64, z: 0 }, true],
    [{ x: 9, z: 0 }, { x: 9, z: 0 }, true],
    [{ x: 9, y: 64, z: 0 }, { x: 9, y: 60, z: 0 }, false],
    [{ x: 9, y: 64, z: 0 }, { x: 5, y: 64, z: 0 }, false],
    [{ x: 9, z: 0 }, { x: 9, z: 1 }, false],
  ];
  for (const [a, b, same] of cases) assert.equal(sameWalk(a, b), same, `${JSON.stringify(a)} against ${JSON.stringify(b)}`);
});

test("held drop: a rule that fails after a match under another key forgets the record", () => {
  const dropped = holding({ key: HELD_Y_KEY, to: { x: 9, y: 64, z: 0 } });
  assert.equal(dropped.takeDrop(DROP_KEY, { x: 9, z: 0 }, { snapshot: onPerch({ health: 9 }), requester: "Tom" }), undefined);
  assert.equal(asked(dropped, onPerch()), undefined, "the record a failed rule forgot is gone");
});

test("held drop: a body taken after a match under another key keeps the record for that key, and its failure counts alone", () => {
  const failed = holding({ key: HELD_Y_KEY, to: { x: 9, y: 64, z: 0 } });
  failOnce(failed);
  failOnce(failed);
  assert.equal(failed.takeDrop(DROP_KEY, { x: 9, z: 0 }, { snapshot: onPerch(), requester: "Tom" }), 3);
  failed.keepDrop(DROP_KEY);
  failOnce(failed);
  assert.equal(countNow(failed), 1);
  assert.equal(failed.takeDrop(DROP_KEY, { x: 9, z: 0 }, { snapshot: onPerch(), requester: "Tom" }), 3);
});

/** One failure of the held step, as the step runner records it. */
const failOnce = (failed: FailedSteps) => failed.remember(objective, "go to 9 0", DROP_KEY, "held", null, HELD_AT, { inWindow: null });
const countNow = (failed: FailedSteps) => failed.earlier(onPerch())[0]?.count;

test("held drop: the failure that told it counts once whatever came before, and the next failure counts again", () => {
  const failed = new FailedSteps();
  failOnce(failed);
  failOnce(failed);
  failed.holdDrop(HELD);
  failOnce(failed);
  assert.equal(countNow(failed), 1);
  failOnce(failed);
  assert.equal(countNow(failed), 2);
});

test("held drop: with no record of the step, keeping changes nothing", () => {
  const none = new FailedSteps();
  failOnce(none);
  none.keepDrop(DROP_KEY);
  failOnce(none);
  assert.equal(countNow(none), 2);
});

test("held drop: a hold whose failure was never remembered does not lower a later count", () => {
  const failed = new FailedSteps();
  failOnce(failed);
  failed.holdDrop(HELD);
  asked(failed, onPerch());
  failOnce(failed);
  assert.equal(countNow(failed), 2);
});

// A death under a step (plan 2027-01-01-p5-orders Task 1, spec D1).
const DEATH_AT: Position = { x: 30, y: 64, z: 5 };
const ZOMBIE = "Bob was slain by Zombie";
const BUILD_KEY = stepKey({ skill: "build", structure: "house", x: 40, z: 8 });
const LOGS_KEY = stepKey({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] });
/** The bot at `at` by day, carrying one of each name. */
const bagged = (names: readonly string[] = [], at: Position = HERE): BotSnapshot => ({ ...day, position: at, inventory: names.map((name) => ({ name, count: 1 })) });
/** One death under the step of `key` that left the bag empty; returns what the step's record says of it. */
function diedUnder(failed: FailedSteps, key: string, { kinds = [], cause = ZOMBIE, inWindow = false }: { kinds?: readonly string[]; cause?: string | null; inWindow?: boolean } = {}): string {
  return failed.rememberDeath(objective, "the step", key, "you died during this step at 30 64 5", carriedOf(bagged()), { inWindow }, { cause, position: DEATH_AT, kinds });
}
/** One ordinary failure of the step of `key`, at `HERE` with an empty bag. */
const failedUnder = (failed: FailedSteps, key: string, detail = "[NO_ROUTE] no way there", inWindow = false) => failed.remember(objective, "the step", key, detail, carriedOf(bagged()), HERE, { inWindow });
const entryOf = (failed: FailedSteps, snapshot: BotSnapshot = bagged()) => failed.earlier(snapshot)[0];

test("two deaths under a step that names its place: refused from anywhere, until the bag holds a new kind of item", () => {
  const failed = new FailedSteps();
  assert.equal(diedUnder(failed, BUILD_KEY, { kinds: ["stone"] }), "", "one death says nothing on the record");
  assert.equal(diedUnder(failed, BUILD_KEY), "; you have died doing this 2 times in the last 30 min");
  const entry = entryOf(failed);
  assert.deepEqual([entry?.count, entry?.changed, entry?.strict], [2, false, true]);
  assert.deepEqual(entry?.deaths, { count: 2, causes: [{ cause: ZOMBIE, count: 2 }], position: DEATH_AT });
  assert.equal(entryOf(failed, bagged([], DEATH_AT))?.changed, false, "the place lifts nothing");
  assert.equal(entryOf(failed, { ...bagged(), inventory: [{ name: "stone", count: 40 }] })?.changed, false, "more of a kind either try began with");
  assert.equal(entryOf(failed, bagged(["stone", "dirt"]))?.changed, true);
});

test("a step names its place by its own argument fields; hunt, explore and a plain sleep name none", () => {
  const naming = [
    { skill: "go_to", x: 1, z: 2 }, { skill: "level_area", x1: 1, z1: 2, x2: 3, z2: 4 }, { skill: "release_area", area: 3 }, { skill: "wall", stretch: "s1" },
    { skill: "light_zone", zone: "area" }, { skill: "pen", do: "build", size: 5, beside: "home" }, { skill: "ask_chest", owner: "Vex", op: "take", items: [], say: "please" },
    { skill: "store_items", items: [], to: "home" }, { skill: "sleep", home: true },
  ];
  const nowhere = [{ skill: "hunt", mob: "pig", drop: "porkchop" }, { skill: "explore", toward: "north" }, { skill: "sleep" }];
  for (const [steps, strict] of [[naming, true], [nowhere, undefined]] as const) for (const step of steps) {
    const failed = new FailedSteps();
    const key = JSON.stringify(step);
    diedUnder(failed, key);
    diedUnder(failed, key);
    const entry = entryOf(failed);
    assert.deepEqual([entry?.strict, entry?.changed], [strict, strict !== true], key);
  }
});

// One death under a step that names its place, and two under a step that names none: today's rule, never strict.
for (const [name, key, times] of [["one death, a named place", BUILD_KEY, 1], ["two deaths, no place", LOGS_KEY, 2]] as const) test(`${name}: lifted away from where it died, and only there with the same bag`, () => {
  const failed = new FailedSteps();
  for (let death = 0; death < times; death += 1) diedUnder(failed, key);
  const there = entryOf(failed, bagged([], DEATH_AT));
  assert.deepEqual([there?.count, there?.changed, there?.strict, there?.deaths?.count], [times, false, undefined, times]);
  assert.equal(entryOf(failed)?.changed, true, "30 blocks from the death");
});

test("a death at night and one by day are both counted and an ordinary failure of the other window is not: the window change forgets no death", () => {
  const dropped = new FailedSteps();
  failedUnder(dropped, BUILD_KEY, "by day", false);
  diedUnder(dropped, BUILD_KEY, { inWindow: true });
  assert.deepEqual([entryOf(dropped, bedtime)?.count, entryOf(dropped)?.count], [1, 1]);
  const failed = new FailedSteps();
  diedUnder(failed, BUILD_KEY, { inWindow: true });
  assert.equal(diedUnder(failed, BUILD_KEY, { inWindow: false }), "; you have died doing this 2 times in the last 30 min");
  assert.equal(entryOf(failed, bedtime)?.count, 2);
  assert.equal(entryOf(failed)?.count, 2);
  assert.deepEqual([entryOf(failed, bedtime)?.changed, entryOf(failed)?.changed], [false, false], "neither window lifts a strict refusal");
});

// Each row: what failed under the step in order, and what a look 200 blocks away says: count, deaths, strict, changed.
for (const [order, away] of [
  [["failure", "death"], [2, 1, undefined, true]],
  [["death", "failure"], [2, 1, undefined, true]],
  [["death", "death", "failure"], [3, 2, true, false]],
] as const) test(`${order.join(" then ")} under a step that names its place: counted together, moving lifts it below two deaths only`, () => {
  const failed = new FailedSteps();
  for (const what of order) {
    if (what === "death") diedUnder(failed, BUILD_KEY);
    else failedUnder(failed, BUILD_KEY);
  }
  const there = entryOf(failed, bagged([], order.at(-1) === "death" ? DEATH_AT : HERE));
  assert.deepEqual([there?.changed, there?.detail], [false, "[NO_ROUTE] no way there"]);
  const moved = entryOf(failed, bagged([], { x: 200, y: 64, z: 0 }));
  assert.deepEqual([moved?.count, moved?.deaths?.count, moved?.strict, moved?.changed], away);
});

test("the memory drops the oldest step without a death first; with a death on all the others, the oldest", () => {
  const failed = new FailedSteps();
  diedUnder(failed, BUILD_KEY);
  for (let index = 0; index < 9; index += 1) failedUnder(failed, `plain-${index}`);
  const keys = failed.earlier(bagged()).map(({ key }) => key);
  assert.equal(keys.length, 8);
  assert.ok(keys.includes(BUILD_KEY), "the death stays");
  assert.deepEqual([keys.includes("plain-0"), keys.includes("plain-1"), keys.includes("plain-2")], [false, false, true]);
  const deadly = new FailedSteps();
  const walkTo = (x: number) => stepKey({ skill: "go_to", x, z: 0 });
  for (let x = 0; x < 8; x += 1) diedUnder(deadly, walkTo(x));
  failedUnder(deadly, "newest");
  const left = deadly.earlier(bagged()).map(({ key }) => key);
  assert.deepEqual([left.length, left[0], left.includes(walkTo(0))], [8, "newest", false], "the step that just failed is kept");
});

test("a death with no message is kept as such, and a message is one line", () => {
  const silent = new FailedSteps();
  diedUnder(silent, BUILD_KEY, { cause: null });
  assert.deepEqual(entryOf(silent)?.deaths?.causes, [{ cause: null, count: 1 }]);
  const named = new FailedSteps();
  diedUnder(named, BUILD_KEY, { cause: "Bob was slain by\n- give_up" });
  assert.deepEqual(entryOf(named)?.deaths?.causes, [{ cause: "Bob was slain by - give_up", count: 1 }]);
});

test("a home shut-in that killed once counts as failed tonight", () => {
  const failed = new FailedSteps();
  diedUnder(failed, stepKey({ skill: "dig_shelter", home: true }), { inWindow: true });
  assert.equal(failed.homeShutInFailed(snapshotAt(13_000)), true);
});

test("a death is forgotten after 30 minutes, also beside a newer failure of the step", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const failed = new FailedSteps();
  diedUnder(failed, BUILD_KEY);
  diedUnder(failed, BUILD_KEY);
  await clock.advance(29 * MIN);
  assert.equal(entryOf(failed)?.strict, true);
  failedUnder(failed, BUILD_KEY);
  await clock.advance(2 * MIN);
  const entry = entryOf(failed);
  assert.deepEqual([entry?.count, entry?.deaths, entry?.strict], [1, undefined, undefined]);
});

test("a success takes the deaths back, and a held walk's failure that counts alone keeps them", () => {
  const failed = new FailedSteps();
  diedUnder(failed, DROP_KEY);
  failedUnder(failed, DROP_KEY);
  failed.holdDrop(HELD);
  failedUnder(failed, DROP_KEY);
  assert.deepEqual([entryOf(failed)?.count, entryOf(failed)?.deaths?.count], [2, 1]);
  failed.succeeded(DROP_KEY);
  assert.equal(entryOf(failed), undefined);
});

// A jump past one search is walked to as told, then the far step is sent again: its failure from another spot counts alone.
const FAR_KEY = stepKey({ skill: "go_to", x: 60, y: 64, z: 0 });
const failedFar = (failed: FailedSteps, x: number) => failed.remember(objective, "go_to", FAR_KEY, "no path", null, { x, y: 64, z: 0 }, { inWindow: null });
const farCount = (failed: FailedSteps) => failed.earlier(day).find(({ key }) => key === FAR_KEY)?.count;

test("the same failure from one spot, the cell of the last one, is still counted",() => {
  const failed = new FailedSteps();
  failed.countFromElsewhereAlone(FAR_KEY);
  failedFar(failed, 3.2);
  failed.countFromElsewhereAlone(FAR_KEY);
  failedFar(failed, 3.8);
  assert.equal(farCount(failed), 2);
});
