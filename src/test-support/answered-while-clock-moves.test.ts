import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as realDelay } from "node:timers/promises";
import { answeredWhileClockMoves } from "./answered-while-clock-moves.js";
import { createFakeClock } from "./fake-bot/index.js";

test("a route's answer is waited for in real time under an installed fake clock", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  // real wait: a timer the mocked clock never fires, standing for an answer whose socket thread gets a CPU late
  assert.equal(await answeredWhileClockMoves(clock, realDelay(200, "answered")), "answered");
});

test("a route that never answers fails at the real bound", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const began = process.hrtime.bigint();
  await assert.rejects(answeredWhileClockMoves(clock, new Promise<never>(() => {}), 100), /did not answer within 100 ms of real time/u);
  assert.ok(process.hrtime.bigint() - began >= 100_000_000n, "the bound is 100 ms of real time, not one step of the clock");
});
