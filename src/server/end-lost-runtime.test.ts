// Tests the end of a runtime whose Minecraft connection was lost: its close (bounded), the report to the supervisor, then the exit 5 s later.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeClock, flush } from "../test-support/fake-bot/fake-clock.js";
import { endLostRuntime, LOST_CLOSE_BOUND_MS, LOST_EXIT_WAIT_MS } from "./end-lost-runtime.js";

test("a lost runtime whose close settles reports once, then ends 5 s after the report and leaves no timer", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const events: string[] = [];
  endLostRuntime(() => Promise.resolve(), () => events.push("report"), () => events.push("end"), (line) => assert.fail(line));
  await flush();
  assert.deepEqual(events, ["report"]);
  await clock.advance(LOST_EXIT_WAIT_MS - 1);
  assert.deepEqual(events, ["report"]);
  await clock.advance(1);
  assert.deepEqual(events, ["report", "end"]);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a close that rejects is logged once, reports once and still ends the runtime once", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const events: string[] = [];
  const logged: string[] = [];
  endLostRuntime(
    () => Promise.reject(new Error("store busy")),
    () => events.push("report"),
    () => events.push("end"),
    (line) => logged.push(line),
  );
  await flush();
  assert.deepEqual(events, ["report"]);
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /store busy/);
  await clock.advance(LOST_EXIT_WAIT_MS);
  assert.deepEqual(events, ["report", "end"]);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a close that never settles reports at the bound, not a moment before, and a late settle reports nothing more", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const events: string[] = [];
  let settle: () => void = () => assert.fail("close was not started");
  endLostRuntime(
    () => new Promise<void>((resolve) => (settle = resolve)),
    () => events.push("report"),
    () => events.push("end"),
    (line) => assert.fail(line),
  );
  await clock.advance(LOST_CLOSE_BOUND_MS - 1);
  assert.deepEqual(events, []);
  await clock.advance(1);
  assert.deepEqual(events, ["report"]);
  settle();
  await flush();
  await clock.advance(LOST_EXIT_WAIT_MS - 1);
  assert.deepEqual(events, ["report"]);
  await clock.advance(1);
  assert.deepEqual(events, ["report", "end"]);
});
