// Waits for an answer over a real socket while a test's fake clock is moved, bounded in real time.
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";

/** A route answering over a real socket gets this much real time (the fake server's own echo comes in the first clock step). */
const ROUTE_ANSWER_REAL_MS = 5_000;

/** The HTTP exchange runs on real sockets and the server's echo on the fake clock: move the clock 100 ms, give the sockets a real turn, until the answer is in. */
export async function answeredWhileClockMoves<T>(clock: { advance(ms: number): Promise<void> }, pending: Promise<T>, boundMs = ROUTE_ANSWER_REAL_MS): Promise<T> {
  let settled = false;
  void pending.then(() => void (settled = true), () => void (settled = true));
  // process.hrtime is real time: the installed fake clock replaces performance.now, so a bound read there would move 100 ms a step.
  const deadline = process.hrtime.bigint() + BigInt(boundMs) * 1_000_000n;
  while (!settled && process.hrtime.bigint() < deadline) {
    await clock.advance(100);
    await nextTurn();
  }
  assert.ok(settled, `the route did not answer within ${boundMs} ms of real time`);
  return pending;
}
