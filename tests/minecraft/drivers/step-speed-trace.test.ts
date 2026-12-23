// The step speed trace's per-kind speed on built tick lists: the denominator is world-age seconds (20 world ticks each), never client ticks.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import type { NavigationEvent } from "../../../src/navigation/telemetry/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { run, speedByKind, type TickSample } from "./step-speed-trace.ts";

const tick = (age: number | null, x: number, kind: string | null): TickSample => ({ age, x, z: 0, speed: 0, kind });

test("speedByKind: 20 world-age ticks (1 s) covering 5.6 blocks of walk give 5.6 blocks a second, 4.0 of step_up give 4.0", () => {
  // Walk: 21 ticks, one world-age tick apart, 0.28 blocks each (5.6 in all over 20 steps). Step-up: the next 21 ticks, 0.2 each (4.0 over 20 steps).
  const walk = Array.from({ length: 21 }, (_, i) => tick(i, 0.28 * i, "walk"));
  const up = Array.from({ length: 21 }, (_, i) => tick(20 + i, 5.6 + 0.2 * i, "step_up"));
  const speeds = speedByKind([...walk, ...up]);
  assert.ok(Math.abs(speeds.walk!.blocksPerWorldSecond! - 5.6) < 1e-9, `walk ${speeds.walk!.blocksPerWorldSecond}`);
  assert.ok(Math.abs(speeds.step_up!.blocksPerWorldSecond! - 4.0) < 1e-9, `step_up ${speeds.step_up!.blocksPerWorldSecond}`);
  assert.ok(Math.abs(speeds.walk!.worldSeconds - 1) < 1e-9, "20 world ticks are one second");
});

test("speedByKind: a pair across a kind change, or with no world age, is not counted", () => {
  const speeds = speedByKind([tick(0, 0, "walk"), tick(20, 1, "step_up"), tick(40, 2, "walk"), tick(null, 3, "walk"), tick(60, 4, null)]);
  assert.equal(speeds.walk, undefined, "every walk pair spans a kind change or a missing age");
  assert.equal(speeds.step_up, undefined);
});

const stepsOf = async (outcome: "succeeded" | "failed") => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../scenarios/measure/step-speed/measure-step-speed-stepped.yaml");
  const { client: _launch, ...scenario } = await loadScenario(file);
  const { bot } = createFakeBot({ position: new Vec3(0.5, -60, 0.5) });
  let feed: ((event: NavigationEvent) => void) | undefined;
  let navigateInput: Record<string, unknown> | undefined;
  const added = listenersAddedSince(bot);
  const context = { ...scenarioTestContext({ scenario: scenarioDefinitionSchema.parse(scenario), arena: arenaFrame({ x: 64, z: 1536 }), bot,
    call: async (action: string, input: Record<string, unknown>) => {
      navigateInput = input;
      feed?.({ kind: "step_started", runId: "r", planId: "p", stepId: "1", movement: "step_up", atMs: 0 });
      bot.entity.position.x += 0.2;
      bot.emit("physicsTick");
      feed?.({ kind: "step_completed", runId: "r", stepId: "1", movement: "step_up", atMs: 1 });
      feed?.({ kind: "step_started", runId: "r", planId: "p", stepId: "2", movement: "walk", atMs: 2 });
      bot.entity.position.x += 0.28;
      bot.emit("physicsTick");
      const result = outcome === "succeeded" ? { status: "succeeded" as const } : { status: "failed" as const, error: "[NAVIGATION_TARGET_UNSUPPORTED]" };
      return { action, durationMs: 1, summary: "navigated", requestId: 2, result };
    } }),
    onNavigationEvent: (observer: (event: NavigationEvent) => void) => { feed = observer; return () => { feed = undefined; }; } };
  const result = await run(context);
  return { result, body: JSON.parse(result.detail ?? "{}") as { orderStatus: string; afterStepUp: { kind: string; speed: number }[] },
    navigateInput, added, feedOpen: feed !== undefined };
};

test("the trace's navigate is the scene's target in the actor's lane, with dig and scaffold off, and it reports the step after a step_up", async () => {
  const { result, body, navigateInput, added, feedOpen } = await stepsOf("succeeded");
  assert.equal(result.status, "succeeded");
  assert.equal(body.orderStatus, "succeeded");
  assert.equal(navigateInput?.x, 119, "scene x 55 plus the lane's 64");
  assert.equal(navigateInput?.z, 1536, "scene z 0 plus the lane's 1536");
  assert.deepEqual({ range: navigateInput?.range, dig: navigateInput?.dig, scaffold: navigateInput?.scaffold }, { range: 2, dig: false, scaffold: false });
  assert.equal(body.afterStepUp.length, 1, "one step follows the step_up");
  assert.equal(body.afterStepUp[0]!.kind, "walk");
  assert.equal(added("physicsTick"), 0, "the trace's tick listener is removed");
  assert.equal(feedOpen, false, "the navigation observer is unsubscribed");
});

test("a failed navigate still removes the trace's tick listener and its navigation observer", async () => {
  const { result, body, added, feedOpen } = await stepsOf("failed");
  assert.equal(result.status, "failed");
  assert.equal(body.orderStatus, "failed");
  assert.equal(added("physicsTick"), 0);
  assert.equal(feedOpen, false);
});
