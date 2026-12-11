// Failed steps are counted in the bed window they failed in: a by-day refusal does not stop a night step.
import assert from "node:assert/strict";
import test from "node:test";
import { dayPhase } from "../../../src/world/daylight.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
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
