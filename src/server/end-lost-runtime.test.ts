// Tests the bounded close of a runtime whose Minecraft connection was lost: it ends once, at the close or at the bound.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeClock, flush } from "../test-support/fake-bot/fake-clock.js";
import { endLostRuntime, LOST_CLOSE_BOUND_MS } from "./end-lost-runtime.js";

test("a lost runtime whose close settles is ended once, and no timer is left", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const ends: string[] = [];
  endLostRuntime(() => Promise.resolve(), () => ends.push("end"), (line) => assert.fail(line));
  await flush();
  assert.deepEqual(ends, ["end"]);
  assert.equal(clock.pendingGlobalTimers(), 0);
  await clock.advance(LOST_CLOSE_BOUND_MS);
  assert.deepEqual(ends, ["end"]);
});

test("a close that rejects is logged once and still ends the runtime once", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const ends: string[] = [];
  const logged: string[] = [];
  endLostRuntime(() => Promise.reject(new Error("store busy")), () => ends.push("end"), (line) => logged.push(line));
  await flush();
  assert.deepEqual(ends, ["end"]);
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /store busy/);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a close that never settles ends the runtime at the bound, not a moment before, and a late settle does not end it again", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const ends: string[] = [];
  let settle: () => void = () => assert.fail("close was not started");
  endLostRuntime(() => new Promise<void>((resolve) => (settle = resolve)), () => ends.push("end"), (line) => assert.fail(line));
  await clock.advance(LOST_CLOSE_BOUND_MS - 1);
  assert.deepEqual(ends, []);
  await clock.advance(1);
  assert.deepEqual(ends, ["end"]);
  settle();
  await flush();
  assert.deepEqual(ends, ["end"]);
});
