// Tests of the age a saved ISO record shows in the situation (plan 2026-12-14-animal-breeding T11).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";
import { minutesAgo } from "./minutes-ago.ts";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");

/** The wall clock stands at {@link NOW}; a record is `minutes` old. */
const recordOf = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

test("minutesAgo says just now under a minute (and for a record from the future), M min ago to 119, H h ago from 120, some time ago for a bad date", () => {
  const clock = createFakeClock({ mode: "mocked", startMs: NOW });
  using _timers = clock.install();
  const said: [string, string][] = [
    [recordOf(0), "just now"], [recordOf(0.4), "just now"], [recordOf(-30), "just now"],
    [recordOf(1), "1 min ago"], [recordOf(14), "14 min ago"], [recordOf(119), "119 min ago"],
    [recordOf(120), "2 h ago"], [recordOf(300), "5 h ago"],
    ["yesterday", "some time ago"], ["", "some time ago"],
  ];
  assert.deepEqual(said.map(([record]) => minutesAgo(record)), said.map(([, expected]) => expected));
});

const before = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

test("minutesAgo says just now, minutes, then hours, and tolerates a bad date", () => {
  assert.equal(minutesAgo(before(0)), "just now");
  assert.equal(minutesAgo(before(14)), "14 min ago");
  assert.equal(minutesAgo(before(180)), "3 h ago");
  assert.equal(minutesAgo("not a date"), "some time ago");
});
