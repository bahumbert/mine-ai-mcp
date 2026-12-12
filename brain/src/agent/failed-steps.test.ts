// Failed steps are counted in the bed window they failed in: a by-day refusal does not stop a night step.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { dayPhase } from "../../../src/world/daylight.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { FailedSteps } from "./failed-steps.ts";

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
    for (const window of windows) failed.remember(objective, "sleep", "sleep-key", "refused", null, HERE, window);
    const [entry] = failed.earlier(now);
    assert.equal(entry?.count, count);
    assert.equal(entry?.changed, changed);
  });
}

// Pile trips (plan 2026-12-11-l5-death-trips-a2 Task 4): a second trip to one pile from the same place with the same things carried is refused, the first never.
const PILE = { dimension: "overworld", position: { x: 50, y: 64, z: 0 }, observedAt: "2026-12-12T10:00:00Z", minutesAgo: 1, cause: null, worldTicksAgo: null, carried: [{ item: "stone", count: 4 }] as { item: string; count: number }[] | null };
const UNREACHABLE = "[RECOVERY_SITE_UNREACHABLE] No route to the death site.";
/** The respawn state a trip starts from: at `at`, carrying `inventory`, `pile` the one to recover (nothing of it is back). */
function atPile(inventory: BotSnapshot["inventory"] = [], at: Position = HERE, pile: typeof PILE = PILE): BotSnapshot {
  return { ...snapshotAt(DAY_TICK), position: at, inventory, lastDeath: pile, recentDeaths: [pile] };
}
const REFUSED = (end: string, minutes = 1) => `[RECOVERY_TRY_REPEATED] You tried this pile, 4 items at 50 64 0, from here with the same things carried; it ended "${end}" ${minutes} min ago. It is tried again when what you carry or where you stand changes.`;
/** One trip from `from`, begun and ended as a step record ends it (`detail`; `died` when the death watch ended the step). */
function tried(failed: FailedSteps, from: BotSnapshot, end: SkillResult, died = false): void {
  failed.beginPileTrip(from);
  failed.endPileTrip(end, died);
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

test("pile trips: a trip not yet ended counts as failed, so a respawn menu built before the step record is written hides the offer", () => {
  const failed = new FailedSteps();
  failed.beginPileTrip(atPile());
  assert.equal(failed.pileTried(PILE, atPile()), true);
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

test("pile trips: a later trip that ends another way lifts the refusal of the earlier one", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  tried(failed, atPile([{ name: "iron_sword", count: 1 }]), { status: "failed", detail: "[DEATH_ITEMS_NOT_SEEN] none" });
  assert.equal(failed.pileTripRefusal(atPile()), null);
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

test("pile trips: at most 8 piles are kept, the oldest goes first", () => {
  const failed = new FailedSteps();
  const piles = Array.from({ length: 9 }, (_, index) => ({ ...PILE, observedAt: `2026-12-12T10:${String(index).padStart(2, "0")}:00Z` }));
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
