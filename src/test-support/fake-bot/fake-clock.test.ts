import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as realDelay } from "node:timers/promises";
import { createFakeClock, failIfFakeClockLeftInstalled, flush, type FakeClock } from "./fake-clock.js";
import { installClockForTest } from "./fake-clock-installer-fixture.js";

// The real timer functions, captured before any test installs a clock: the identity checks and the cleanups of the red tests.
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const realClearTimeout = globalThis.clearTimeout;
const realClearInterval = globalThis.clearInterval;

test("spent time moves now and performance.now at once and fires no timer until the next advance", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  let fired = 0;
  setTimeout(() => (fired += 1), 1_000);
  const [now, monotonic] = [clock.now(), performance.now()];
  clock.spend(5_000);
  assert.deepEqual([clock.now() - now, performance.now() - monotonic, fired], [5_000, 5_000, 0]);
  await clock.advance(1_000);
  assert.equal(fired, 1);
  assert.throws(() => clock.spend(-1), RangeError);
});

test("a mocked clock runs a 1000 ms setTimeout once and moves Date.now and performance.now by 1000", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: 5_000 });
  using _installed = clock.install();
  let fired = 0;
  setTimeout(() => (fired += 1), 1_000);
  const date = Date.now();
  const monotonic = performance.now();
  await clock.advance(999);
  assert.equal(fired, 0);
  await clock.advance(1_001);
  assert.equal(fired, 1);
  assert.equal(Date.now() - date, 2_000);
  assert.equal(performance.now() - monotonic, 2_000);
});

test("disposing a mocked clock restores the real performance.now, Date and the four timer functions", () => {
  const realPerformanceNow = performance.now;
  const clock = createFakeClock({ mode: "mocked" });
  {
    using _installed = clock.install();
    assert.notEqual(performance.now, realPerformanceNow);
    assert.notEqual(globalThis.setTimeout, realSetTimeout);
    assert.equal(Date.now(), 0);
  }
  assert.equal(performance.now, realPerformanceNow);
  assert.equal(globalThis.setTimeout, realSetTimeout);
  assert.equal(globalThis.setInterval, realSetInterval);
  assert.equal(globalThis.clearTimeout, realClearTimeout);
  assert.equal(globalThis.clearInterval, realClearInterval);
  assert.ok(Date.now() > 1_000_000_000_000);
});

test("a manual clock never touches the globals", async () => {
  const globals = { performanceNow: performance.now, dateNow: Date.now, setTimeout, setInterval };
  const clock = createFakeClock({ mode: "manual" });
  await clock.advance(1_000);
  assert.equal(clock.now(), 1_000);
  assert.deepEqual({ performanceNow: performance.now, dateNow: Date.now, setTimeout, setInterval }, globals);
  assert.throws(() => clock.install(), /manual/);
});

test("every ticks once per slice at its own period, and stops when cancelled", async () => {
  const clock = createFakeClock({ mode: "manual" });
  let eachSlice = 0;
  let eachSecond = 0;
  const stopSlice = clock.every(() => (eachSlice += 1), 50);
  clock.every(() => (eachSecond += 1), 1_000);
  await clock.advance(500);
  assert.equal(eachSlice, 10);
  stopSlice();
  await clock.advance(1_500);
  assert.equal(eachSlice, 10);
  assert.equal(eachSecond, 2);
});

test("advance runs a remainder that is not a whole step as a last, shorter slice", async () => {
  const clock = createFakeClock({ mode: "manual" });
  const slices: number[] = [];
  clock.onSlice("server", (sliceMs) => slices.push(sliceMs));
  await clock.advance(120);
  assert.deepEqual(slices, [50, 50, 20]);
  assert.equal(clock.now(), 120);
});

test("a slice runs the timers, then the server, then the physics, then drains the promise queue", async () => {
  const clock = createFakeClock({ mode: "manual" });
  const order: string[] = [];
  clock.after(50, () => order.push("timer"));
  clock.onSlice("physics", () => {
    order.push("physics");
    void Promise.resolve().then(() => order.push("reaction"));
  });
  clock.onSlice("server", () => order.push("server"));
  await clock.advance(50);
  assert.deepEqual(order, ["timer", "server", "physics", "reaction"]);
});

test("sleep resolves when the clock reaches its end, not before", async () => {
  const clock = createFakeClock({ mode: "manual" });
  let woke = false;
  void clock.sleep(300).then(() => (woke = true));
  await clock.advance(250);
  assert.equal(woke, false);
  await clock.advance(50);
  assert.equal(woke, true);
});

test("an aborted sleep rejects with the signal's reason and leaves no timer", async () => {
  const clock = createFakeClock({ mode: "manual" });
  const already = new AbortController();
  already.abort(new Error("gone before"));
  await assert.rejects(clock.sleep(100, already.signal), /gone before/);
  const during = new AbortController();
  const sleeping = clock.sleep(1_000, during.signal);
  await clock.advance(100);
  during.abort(new Error("cancelled"));
  await assert.rejects(sleeping, /cancelled/);
  assert.equal(clock.pendingTimers(), 0);
});

test("pendingGlobalTimers counts the global timeouts and intervals of the code under test until each fires or is cleared", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  assert.equal(clock.pendingGlobalTimers(), 0);
  const cleared = setTimeout(() => undefined, 1_000);
  const fired: number[] = [];
  setTimeout((value: number) => { fired.push(value); }, 500, 7);
  const interval = setInterval(() => undefined, 300);
  assert.equal(clock.pendingGlobalTimers(), 3);
  clearTimeout(cleared);
  assert.equal(clock.pendingGlobalTimers(), 2);
  await clock.advance(600);
  assert.deepEqual(fired, [7], "a wrapped callback still gets its arguments");
  assert.equal(clock.pendingGlobalTimers(), 1, "a fired timeout is no longer pending; an interval stays until cleared");
  clearInterval(interval);
  assert.equal(clock.pendingGlobalTimers(), 0);
  assert.equal(clock.pendingTimers(), 0, "the clock's own timers are counted apart");
});

for (const [how, installFirst] of [["the test", (clock: FakeClock) => clock.install()], ["a shared helper for the test", installClockForTest]] as const) {
  test(`a second install while a clock is installed throws, naming the test that installed the first (${how} called install)`, () => {
    using _installed = installFirst(createFakeClock({ mode: "mocked" }));
    assert.throws(() => createFakeClock({ mode: "mocked" }).install(), /already installed by .*fake-clock\.test\.ts:\d+/);
  });
}

test("after the installed clock is disposed another installs", () => {
  {
    using _first = createFakeClock({ mode: "mocked" }).install();
  }
  const second = createFakeClock({ mode: "mocked", startMs: 7 });
  using _installed = second.install();
  assert.equal(Date.now(), 7);
});

test("a failed second install leaves the first clock's timers and globals as they were", async () => {
  const first = createFakeClock({ mode: "mocked" });
  using _installed = first.install();
  let fired = 0;
  setTimeout(() => (fired += 1), 100);
  assert.throws(() => createFakeClock({ mode: "mocked" }).install(), /already installed/);
  await first.advance(100);
  assert.equal(fired, 1);
});

test("a clock left installed at the end of a test is restored and named", () => {
  const realPerformanceNow = performance.now;
  createFakeClock({ mode: "mocked" }).install();
  assert.throws(() => failIfFakeClockLeftInstalled(), /fake clock left installed/);
  assert.equal(performance.now, realPerformanceNow);
  assert.doesNotThrow(() => failIfFakeClockLeftInstalled());
});

test("promise work queued before advance runs at the time it was queued, before the first slice", async () => {
  const clock = createFakeClock({ mode: "manual" });
  let startedAt = -1;
  const start = async () => {
    await Promise.resolve();
    await Promise.resolve();
    startedAt = clock.now();
  };
  void start();
  await clock.advance(50);
  assert.equal(startedAt, 0);
});

test("settle advances until the promise resolves, stops at that slice and returns its value", async () => {
  const clock = createFakeClock({ mode: "manual" });
  const value = await clock.settle(clock.sleep(300).then(() => "slept"), 10_000);
  assert.equal(value, "slept");
  assert.equal(clock.now(), 300);
});

test("settle rethrows the promise's rejection at the slice it rejected", async () => {
  const clock = createFakeClock({ mode: "manual" });
  const failing = clock.sleep(120).then(() => Promise.reject(new Error("refused")));
  await assert.rejects(clock.settle(failing, 10_000), /refused/);
  assert.equal(clock.now(), 150);
});

test("settle gives up after maxMs of clock naming the bound, and a settled promise moves no time", async () => {
  const clock = createFakeClock({ mode: "manual" });
  await assert.rejects(clock.settle(new Promise(() => undefined), 1_000), /did not settle within 1000 ms of clock/);
  assert.equal(clock.now(), 1_000);
  assert.equal(await clock.settle(Promise.resolve(7), 1_000), 7);
  assert.equal(clock.now(), 1_000);
});

test("settle on a mocked clock lets code waiting on the global timers finish", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const waited = new Promise<number>((resolve) => setTimeout(() => resolve(performance.now()), 2_000));
  assert.equal(await clock.settle(waited, 5_000, 100), 2_000);
});

test("stepWallClock moves Date.now only, not performance.now, now() or a timer's due time", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  using _installed = clock.install();
  let fired = 0;
  setTimeout(() => (fired += 1), 1_500);
  await clock.advance(1_000);
  clock.stepWallClock(-800);
  assert.equal(Date.now(), 1_000_200);
  assert.equal(performance.now(), 1_001_000);
  assert.equal(clock.now(), 1_001_000);
  assert.equal(fired, 0);
  await clock.advance(500);
  assert.equal(fired, 1);
  // The offset survives an advance, and steps add up forward as well as back.
  assert.equal(Date.now(), 1_000_700);
  clock.stepWallClock(1_200);
  assert.equal(Date.now(), 1_001_900);
  assert.equal(performance.now(), 1_001_500);
});

test("stepWallClock leaves `new Date()` on the mock's own time (only Date.now is moved)", () => {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  using _installed = clock.install();
  clock.stepWallClock(-800);
  assert.equal(Date.now(), 999_200);
  assert.equal(new Date().getTime(), 1_000_000);
});

test("a manual clock refuses stepWallClock", () => {
  assert.throws(() => createFakeClock({ mode: "manual" }).stepWallClock(-800), /manual/);
});

test("a mocked clock not installed refuses stepWallClock", () => {
  assert.throws(() => createFakeClock({ mode: "mocked" }).stepWallClock(-800), /not installed/);
});

test("dispose undoes the step: the mock's own Date.now is back and no offset is left for the next install", () => {
  const first = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  let mockDate!: DateConstructor;
  let ownNow!: () => number;
  {
    using _installed = first.install();
    mockDate = Date;
    ownNow = Date.now;
    first.stepWallClock(-800);
    assert.notEqual(Date.now, ownNow);
  }
  assert.equal(mockDate.now, ownNow);
  const second = createFakeClock({ mode: "mocked", startMs: 5_000 });
  using _installed = second.install();
  assert.equal(Date.now(), 5_000);
});

type TimerHandle = ReturnType<typeof setTimeout>;

// A real timer or interval made before install and cleared while installed: `clear` is the call under test, `cleanup` the real one.
const realTimerKinds: { readonly name: string; readonly start: (fire: () => void) => TimerHandle; readonly clear: (handle: TimerHandle) => void; readonly cleanup: (handle: TimerHandle) => void }[] = [
  // real wait: the subject is a real timer created before install.
  { name: "timeout", start: (fire) => setTimeout(fire, 20), clear: (handle) => clearTimeout(handle), cleanup: (handle) => realClearTimeout(handle) },
  { name: "interval", start: (fire) => setInterval(fire, 20), clear: (handle) => clearInterval(handle), cleanup: (handle) => realClearInterval(handle) },
];

for (const kind of realTimerKinds) {
  test(`a real ${kind.name} created before install and cleared while installed never fires`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    let fired = 0;
    const realTimer = kind.start(() => (fired += 1));
    try {
      {
        using _installed = clock.install();
        kind.clear(realTimer);
      }
      // real wait: the subject is a real timer created before install.
      await realDelay(60);
      assert.equal(fired, 0);
    } finally {
      kind.cleanup(realTimer);
    }
  });
}

test("a mocked timer cleared while installed never fires on tick", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  let fired = 0;
  const mockedTimer = setTimeout(() => (fired += 1), 100);
  clearTimeout(mockedTimer);
  await clock.advance(200);
  assert.equal(fired, 0);
});

/** The function the test-start preload calls (`scripts/test-clock-cleanup.ts`): restores a leftover clock and retires every pump still running. */
const retireLeftoverClocks = (): void => (globalThis as { [key: symbol]: () => void })[Symbol.for("mine-ai.restore-leftover-fake-clock")]?.();

/** Runs `body` with a counter of `unhandledRejection` events (a retired settle must leave its input's rejection handled). */
async function countingUnhandledRejections(body: () => Promise<void>): Promise<number> {
  let seen = 0;
  const count = () => void (seen += 1);
  process.on("unhandledRejection", count);
  try {
    await body();
  } finally {
    process.off("unhandledRejection", count);
  }
  return seen;
}

// maxMs 50 is one slice: the old code reaches its `did not settle` throw within the 6 flushes (T9: a retire case must fail on the old code).
const retiredInputs: { readonly name: string; readonly input: () => Promise<unknown> }[] = [
  { name: "fulfilled", input: () => Promise.resolve(1) },
  { name: "rejected", input: () => Promise.reject(new Error("x")) },
  { name: "pending", input: () => new Promise(() => undefined) },
];

for (const kind of retiredInputs) {
  test(`a settle retired during its first flush never settles (${kind.name} input)`, async () => {
    const clock = createFakeClock({ mode: "manual" });
    let settled = false;
    const unhandled = await countingUnhandledRejections(async () => {
      const outcome = clock.settle(kind.input(), 50);
      outcome.then(() => void (settled = true), () => void (settled = true));
      retireLeftoverClocks();
      for (let turn = 0; turn < 6; turn += 1) await flush();
    });
    assert.equal(settled, false);
    assert.equal(unhandled, 0);
  });
}

test("a settle retired between its slices stops pumping, and the retired clock's new advance never settles and fires nothing", async () => {
  const clock = createFakeClock({ mode: "manual" });
  let slices = 0;
  clock.onSlice("physics", () => void (slices += 1));
  let settled = false;
  const outcome = clock.settle(new Promise(() => undefined), 40_000);
  outcome.then(() => void (settled = true), () => void (settled = true));
  while (slices === 0) await flush();
  let fired = 0;
  clock.after(50, () => void (fired += 1));
  retireLeftoverClocks();
  const at = slices;
  let advanced = false;
  clock.advance(100).then(() => void (advanced = true));
  for (let turn = 0; turn < 5; turn += 1) await flush();
  assert.ok(slices - at <= 1, `${slices - at} slices ran after the retire`);
  assert.equal(settled, false);
  assert.equal(advanced, false);
  assert.equal(fired, 0);
});

test("a clock disposed by using and advanced afterwards still advances", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  {
    using _installed = clock.install();
    await clock.advance(50);
  }
  const before = clock.now();
  await clock.advance(50);
  assert.equal(clock.now() - before, 50);
});

/** The message of the assert `run` makes, or "" when it passes. */
function failureMessage(run: () => void): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  return "";
}

/** The first stack frame of the error `run` throws. */
function topFrame(run: () => void): string {
  try {
    run();
  } catch (error) {
    return (error as Error).stack?.split("\n").find((line) => /^\s+at /.test(line)) ?? "";
  }
  return "";
}

test("a failed assert on the global timer count names the line that made each timer still pending", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const arm = () => { const timer = setTimeout(() => undefined, 60_000); return timer; };
  const inner = () => { const timer = arm(); return timer; };
  const outer = () => { const timer = inner(); return timer; };
  const left = [0, 1].map(() => { const timer = outer(); return timer; });
  const message = failureMessage(() => assert.equal(clock.pendingGlobalTimers(), 0, "no timer left behind"));
  for (const timer of left) clearTimeout(timer);
  assert.match(message, /no timer left behind/);
  assert.match(message, /60000 ms timeout made at [^ \n]+:\d+ <- [^ \n]+:\d+ <- [^ \n]+:\d+ \(x2\)$/m);
});

test("a failed assert keeps the test's own line on top of its stack, counted or not", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const left = setTimeout(() => undefined, 60_000);
  const counted = topFrame(() => assert.equal(clock.pendingGlobalTimers(), 0, "m"));
  const uncounted = topFrame(() => assert.equal(1, 2, "m"));
  clearTimeout(left);
  assert.match(counted, /fake-clock\.test\.ts:\d+/);
  assert.match(uncounted, /fake-clock\.test\.ts:\d+/);
});

test("a count read under a clock that was disposed names no timer under the next clock", () => {
  {
    const first = createFakeClock({ mode: "mocked" });
    using _first = first.install();
    first.pendingGlobalTimers();
  }
  const second = createFakeClock({ mode: "mocked" });
  using _second = second.install();
  const left = setTimeout(() => undefined, 60_000);
  const message = failureMessage(() => assert.equal(1, 2, "m"));
  clearTimeout(left);
  assert.match(message, /^m/);
  assert.doesNotMatch(message, /global timers still pending/);
});

test("a failed assert names the line of each timeout and interval still pending, and not a cleared or fired one", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const cleared = setTimeout(() => undefined, 1_000);
  clearTimeout(cleared);
  setTimeout(() => undefined, 200);
  await clock.advance(300);
  const pendingTimeout = setTimeout(() => undefined, 9_000);
  const pendingInterval = setInterval(() => undefined, 7_000);
  const message = failureMessage(() => assert.equal(clock.pendingGlobalTimers(), 0, "m"));
  clearTimeout(pendingTimeout);
  clearInterval(pendingInterval);
  assert.equal(message.split("made at").length - 1, 2, "one line per timer still pending");
  assert.match(message, /9000 ms timeout made at \S*fake-clock\.test\.ts:\d+/);
  assert.match(message, /7000 ms interval made at \S*fake-clock\.test\.ts:\d+/);
  assert.doesNotMatch(message, /\b1000 ms timeout/);
  assert.doesNotMatch(message, /\b200 ms timeout/);
  assert.doesNotMatch(message, /\(x\d+\)/);
});

test("a failed deepEqual of a list holding the global timer count names the line of the timer", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const left = setTimeout(() => undefined, 60_000);
  const message = failureMessage(() => assert.deepEqual([1, clock.pendingGlobalTimers()], [1, 0]));
  clearTimeout(left);
  assert.match(message, /60000 ms timeout made at \S*fake-clock\.test\.ts:\d+/);
});

test("a failed assert.ok on the global timer count names the line of the timer and keeps its message", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const left = setTimeout(() => undefined, 60_000);
  const message = failureMessage(() => assert.ok(clock.pendingGlobalTimers() <= 0, "m"));
  clearTimeout(left);
  assert.match(message, /^m/);
  assert.match(message, /60000 ms timeout made at \S*fake-clock\.test\.ts:\d+/);
});

test("a failed assert that read the count with no timer pending has its own message only", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const message = failureMessage(() => assert.equal(clock.pendingGlobalTimers(), 1, "m"));
  assert.match(message, /^m/);
  assert.doesNotMatch(message, /global timers still pending/);
});

test("a failed assert that did not read the count keeps its own message while a timer is pending", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const left = setTimeout(() => undefined, 60_000);
  const message = failureMessage(() => assert.equal(1, 2, "m"));
  clearTimeout(left);
  assert.match(message, /^m/);
  assert.doesNotMatch(message, /global timers still pending/);
});

test("disposing the installed clock gives back the assert functions it wrapped", () => {
  const realEqual = assert.equal;
  const realOk = assert.ok;
  {
    using _installed = createFakeClock({ mode: "mocked" }).install();
    assert.notEqual(assert.equal, realEqual);
  }
  assert.equal(assert.equal, realEqual);
  assert.equal(assert.ok, realOk);
});
