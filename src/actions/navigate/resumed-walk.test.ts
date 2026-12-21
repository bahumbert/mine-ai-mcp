// A navigate that a reflex preempts and resumes keeps one walk window (plan 2026-12-21-walk-hang Task 1).
import assert from "node:assert/strict";
import test from "node:test";
import type { NavigationRuntime, NavigationResult } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createNavigateAction, type NavigateDependencies } from "./navigate.js";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";

type FakeBot = ReturnType<typeof createFakeBot>["bot"];
type FakeClock = ReturnType<typeof createFakeClock>;
type NavigationListener = Parameters<NavigationRuntime["onEvent"]>[0];

/** What a script sees of one navigate call: the fake body, the fake clock and the call's two signals. */
interface Scene {
  readonly bot: FakeBot;
  readonly clock: FakeClock;
  readonly signal: AbortSignal | undefined;
  readonly stopSignal: AbortSignal | undefined;
}

/** A reflex that holds the body `holdMs` from `atMs`; `to` is where its work leaves the bot (a fall, a carry). */
interface Reflex {
  readonly atMs: number;
  readonly holdMs: number;
  readonly to?: readonly [number, number, number];
}

interface EventAt {
  readonly atMs: number;
  readonly kind: "escape_relaxed" | "own_regions_opened";
}

interface WalkOptions {
  readonly reflexes: readonly Reflex[];
  readonly totalMs: number;
  readonly cancelAtMs?: number;
  readonly request?: { readonly x: number; readonly y: number; readonly z: number; readonly dig?: boolean; readonly range: number };
  readonly start?: readonly [number, number, number];
  readonly ticksPerSecond?: number;
  readonly stopServer?: boolean;
  readonly events?: readonly EventAt[];
  readonly script?: (call: number, scene: Scene) => Promise<NavigationResult>;
}

const STOPPED: NavigationResult = { status: "stopped", reason: "stopped", elapsedMs: 1 };
const SLOW_TEXT = /^\[NAVIGATION_SLOW\] Got 0 blocks nearer in 1[2-4]\d s/u;

/** A reflex every `periodMs` from `periodMs` on, until `untilMs`, each holding `holdMs`. */
function every(periodMs: number, holdMs: number, untilMs: number): Reflex[] {
  const reflexes: Reflex[] = [];
  for (let atMs = periodMs; atMs < untilMs; atMs += periodMs) reflexes.push({ atMs, holdMs });
  return reflexes;
}

/** The default call: no answer until the walk is preempted or stopped, then "stopped". */
async function untilAborted(scene: Scene): Promise<NavigationResult> {
  await new Promise<void>((resolve) => {
    for (const signal of [scene.signal, scene.stopSignal]) {
      if (signal?.aborted) resolve();
      signal?.addEventListener("abort", () => resolve(), { once: true });
    }
  });
  return STOPPED;
}

function eventOf(kind: EventAt["kind"]): Parameters<NavigationListener>[0] {
  return kind === "escape_relaxed"
    ? { kind, runId: "test", atMs: 0, relaxed: [] }
    : { kind, runId: "test", atMs: 0, start: { x: 0, y: 0, z: 0 } };
}

/** What the drivers of one walk act on: the fake body, its runner and listeners, and when the walk started. */
interface Drive {
  readonly bot: FakeBot;
  readonly clock: FakeClock;
  readonly runner: ActionRunner;
  readonly listeners: Set<NavigationListener>;
  readonly startMs: number;
  readonly isOver: () => boolean;
}

/** The reflexes, escape events and cancel of `options`, each at its time on the fake clock; they stop when the walk is over. */
function driveWalk(options: WalkOptions, drive: Drive): Promise<void>[] {
  const { bot, clock, runner, listeners, startMs, isOver } = drive;
  const elapsed = () => clock.now() - startMs;
  const driveReflexes = async () => {
    for (const reflex of options.reflexes) {
      await clock.sleep(Math.max(0, reflex.atMs - elapsed()));
      if (isOver()) return;
      runner.claim("recover_footing", "fall", async () => {
        await clock.sleep(reflex.holdMs);
        if (reflex.to) bot.entity.position.set(...reflex.to);
        return { value: null, continuation: { kind: "resume" as const } };
      });
    }
  };
  const driveEvents = async () => {
    for (const event of options.events ?? []) {
      await clock.sleep(Math.max(0, event.atMs - elapsed()));
      if (isOver()) return;
      for (const listener of [...listeners]) listener(eventOf(event.kind));
    }
  };
  const driveCancel = async () => {
    if (options.cancelAtMs === undefined) return;
    await clock.sleep(Math.max(0, options.cancelAtMs - elapsed()));
    if (!isOver()) runner.cancelActive("test ends the walk");
  };
  return [driveReflexes(), driveEvents(), driveCancel()];
}

/**
 * One navigate on the fake clock, preempted by the reflexes of `options` and watched to its end (or to `totalMs`).
 * The fake navigation keeps its listeners, so the escape events reach the walk window as in the product.
 */
async function walkUnderReflex(options: WalkOptions) {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  using _installed = clock.install();
  const harness = createFakeBot({
    groundY: 63,
    carried: { dirt: 4 },
    clock,
    server: options.ticksPerSecond === undefined ? undefined : { ticksPerSecond: options.ticksPerSecond },
  });
  const { bot, server } = harness;
  if (options.stopServer) server.stop();
  if (options.start) bot.entity.position.set(...options.start);
  const worldAgeAtStart = server.gameTime;

  const listeners = new Set<NavigationListener>();
  const navigation = {
    cancel: () => undefined,
    onEvent: (listener: NavigationListener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } as unknown as NavigationRuntime;

  let calls = 0;
  const run: NavigateDependencies["navigate"] = async ({ signal, stopSignal }) => {
    calls += 1;
    const scene: Scene = { bot, clock, signal, stopSignal };
    return options.script ? options.script(calls, scene) : untilAborted(scene);
  };
  const action = createNavigateAction(bot, navigation, {
    createMovements: (() => ({ name: "standard" })) as never,
    navigate: run,
  });
  const runner = new ActionRunner();
  const pending = runner.run(action, options.request ?? { x: 40, y: 64, z: 0, range: 0 });
  type Output = Awaited<typeof pending>;

  const startMs = clock.now();
  const elapsed = () => clock.now() - startMs;
  let over = false;
  const drivers = driveWalk(options, { bot, clock, runner, listeners, startMs, isOver: () => over });

  let output: Output | null = null;
  let endedAtMs: number | null = null;
  try {
    output = await clock.settle(pending, options.totalMs, 500);
    endedAtMs = elapsed();
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("did not settle")) throw error;
  }
  // The world age at the answer: read before the clock moves on below.
  const worldAge = server.gameTime - worldAgeAtStart;
  over = true;
  const callsAtEnd = calls;
  // Nothing left (T6): two windows of clock more, then every driver and timer has run its course.
  await clock.advance(250_000);
  await Promise.all(drivers);
  return {
    endedAtMs,
    result: output?.result ?? null,
    calls: callsAtEnd,
    callsAfter: calls,
    worldAge,
    listenersLeft: listeners.size,
    pendingGlobalTimers: clock.pendingGlobalTimers(),
  };
}

type WalkRun = Awaited<ReturnType<typeof walkUnderReflex>>;

function errorOf(result: WalkRun["result"]): string {
  return result !== null && "error" in result ? String(result.error) : "";
}

function assertNothingLeft(run: WalkRun) {
  assert.equal(run.callsAfter, run.calls, "a call ran after the end");
  assert.equal(run.pendingGlobalTimers, 0, "a timer is left after the end");
  assert.equal(run.listenersLeft, 0, "a navigation listener is left after the end");
}

/** The walk ended by the window: `[NAVIGATION_SLOW]` at a time in `between`, and nothing left. */
function assertSlowEnd(run: WalkRun, between: readonly [number, number]) {
  if (run.endedAtMs === null) assert.fail("the walk did not end within its total");
  assert.ok(run.endedAtMs >= between[0] && run.endedAtMs <= between[1], `ended at ${run.endedAtMs} ms, not in ${between}`);
  assert.equal(run.result?.status, "failed");
  assert.match(errorOf(run.result), SLOW_TEXT);
  assertNothingLeft(run);
}

for (const ticksPerSecond of [20, 10]) {
  test(`a reflex every 4 s on a walk that gets no nearer ends [NAVIGATION_SLOW] after 120 s of walking, at ${ticksPerSecond} tps`, async () => {
    const run = await walkUnderReflex({ reflexes: every(4_000, 500, 400_000), totalMs: 400_000, ticksPerSecond });
    assertSlowEnd(run, [120_000, 150_000]);
    // The server's rate: world age is the elapsed seconds times ticksPerSecond, within one jump of 20 ticks.
    const expected = ((run.endedAtMs ?? 0) * ticksPerSecond) / 1000;
    assert.ok(Math.abs(run.worldAge - expected) <= 20, `world age ${run.worldAge}, expected ${expected}`);
    assert.ok(run.calls >= 30, `calls ${run.calls}`);
  });
}

for (const [period, holdMs, name] of [[60_000, 500, "60 s"], [119_000, 500, "119 s"]] as const) {
  test(`a reflex every ${name} on a walk that gets no nearer still ends [NAVIGATION_SLOW] by 130 s`, async () => {
    const run = await walkUnderReflex({ reflexes: every(period, holdMs, 400_000), totalMs: 400_000 });
    assertSlowEnd(run, [120_000, 130_000]);
  });
}

test("a reflex every 4 s on a stopped server ends [NAVIGATION_SLOW] after 120 s of clock, with no world age gained", async () => {
  const run = await walkUnderReflex({ reflexes: every(4_000, 500, 400_000), totalMs: 400_000, stopServer: true });
  assertSlowEnd(run, [120_000, 150_000]);
  assert.equal(run.worldAge, 0);
});

test("progress still counts: 13 blocks nearer per call for 160 s is never stopped, and a cancel at 160 s ends it cancelled", async () => {
  const run = await walkUnderReflex({
    reflexes: every(4_000, 500, 200_000),
    totalMs: 200_000,
    cancelAtMs: 160_000,
    request: { x: 700, y: 64, z: 0, range: 0 },
    script: async (_call, scene) => {
      // 3 s, inside the 4 s reflex period: a reflex at 4 s aborts a longer sleep before the move, and no call would move.
      try {
        await scene.clock.sleep(3_000, scene.signal);
      } catch {
        return STOPPED;
      }
      const { x, y, z } = scene.bot.entity.position;
      scene.bot.entity.position.set(x + 13, y, z);
      return untilAborted(scene);
    },
  });
  // The cancel lands at 160 s; a reflex holds the body from 160 s for 500 ms, and the request ends when that hold releases.
  assert.ok(run.endedAtMs !== null && run.endedAtMs >= 160_000 && run.endedAtMs <= 161_000, `ended at ${run.endedAtMs}`);
  assert.equal(run.result?.status, "cancelled", JSON.stringify(run.result));
  assert.doesNotMatch(errorOf(run.result), /NAVIGATION_SLOW/u);
  assertNothingLeft(run);
});

test("paused time is not walked: a 200 s reflex hold is left out, the 100 s walked before it and the 20 s after it count", async () => {
  const run = await walkUnderReflex({ reflexes: [{ atMs: 100_000, holdMs: 200_000 }], totalMs: 400_000 });
  assertSlowEnd(run, [318_000, 322_000]);
});

test("a restart after a resume still works: an escape event while walking restarts the window at its own time", async () => {
  const run = await walkUnderReflex({
    reflexes: [{ atMs: 100_000, holdMs: 1_000 }],
    // At 110 s, while the walk runs (the window would end at 121 s without it): the restart puts the end 120 s later, at 230 s.
    events: [{ atMs: 110_000, kind: "escape_relaxed" }],
    totalMs: 400_000,
  });
  assertSlowEnd(run, [228_000, 232_000]);
});

test("a cancel during the reflex's hold ends the walk cancelled when the hold releases, with no slow text and nothing left", async () => {
  const run = await walkUnderReflex({
    reflexes: [{ atMs: 100_000, holdMs: 200_000 }],
    cancelAtMs: 150_000,
    totalMs: 400_000,
  });
  // The request stays pending until the physical claim settles (action-runner `claim`): the hold ends at 300 s.
  assert.ok(run.endedAtMs !== null && run.endedAtMs >= 300_000 && run.endedAtMs <= 300_500, `ended at ${run.endedAtMs}`);
  assert.equal(run.result?.status, "cancelled");
  assert.doesNotMatch(errorOf(run.result), /NAVIGATION_SLOW/u);
  assert.equal(run.calls, 1, "the cancelled walk was resumed");
  assertNothingLeft(run);
});

test("a reflex in a nested climb leg does not charge the resumed walk with the inner leg's progress", async () => {
  const run = await walkUnderReflex({
    reflexes: [{ atMs: 60_000, holdMs: 500, to: [0.5, 64, 0.5] }],
    request: { x: 400, y: 64, z: 0, dig: true, range: 0 },
    start: [0.5, 40, 0.5],
    cancelAtMs: 300_000,
    totalMs: 400_000,
    script: async (call, scene) => {
      if (call === 1) return STOPPED;
      if (call === 2) return untilAborted(scene);
      for (;;) {
        try {
          await scene.clock.sleep(4_000, scene.signal);
        } catch {
          return STOPPED;
        }
        const { x, y, z } = scene.bot.entity.position;
        scene.bot.entity.position.set(Math.min(400, x + 13), y, z);
      }
    },
  });
  assert.ok(run.endedAtMs !== null && run.endedAtMs >= 300_000 && run.endedAtMs <= 300_500, `ended at ${run.endedAtMs}`);
  assert.equal(run.result?.status, "cancelled");
  assert.doesNotMatch(errorOf(run.result), /NAVIGATION_SLOW/u);
  assert.ok(run.calls >= 3, `calls ${run.calls}`);
  assertNothingLeft(run);
});
