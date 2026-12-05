import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { SurvivalPolicyState } from "../../../src/survival/state/survival-policy.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { run } from "./pinned-escape.ts";

/** Action answers exercise the driver's sequence, not Minecraft movement or the pinned watch. */
function fixture(rate: number, stopped: boolean, params: Record<string, unknown> = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond: rate } });
  if (stopped) server.stop();
  const policy = new SurvivalPolicyState(bot).snapshot();
  const ages: number[] = [];
  const targets: Record<string, unknown>[] = [];
  const context = scenarioTestContext({
    bot, arena: arenaFrame({ x: 32, z: 64 }),
    scenario: scenarioDefinitionSchema.parse({
      params: { pinnedWindowMs: 2000, waitTicks: 70, target: [0, -59, 1], ...params }, goal: { kind: "completion" },
    }),
    call: async (action, input) => {
      if (action === "view_status") return { action, durationMs: 0, result: { status: "succeeded" }, survivalPolicy: policy, summary: "policy" };
      if (action === "set_survival_policy") return { action, durationMs: 0, result: { status: "succeeded" }, summary: "set" };
      ages.push(bot.time.age);
      targets.push(input);
      const result = ages.length === 4 ? { status: "succeeded" as const } : { status: "failed" as const, error: "corridor refused" };
      return { action, durationMs: 0, result, summary: "navigate" };
    },
  });
  return { clock, bot, ages, targets, pending: () => run(context) };
}

test("the pinned escape waits server ticks at both rates, refuses a stopped clock and fails invalid parameters before any navigate", async () => {
  for (const rate of [20, 10]) for (const stopped of [false, true]) {
    const f = fixture(rate, stopped);
    using _timers = f.clock.install();
    const result = await f.clock.settle(f.pending(), 31_000);
    assert.equal(result.status, stopped ? "failed" : "succeeded", `${rate} tps, stopped=${stopped}`);
    assert.equal(f.ages.length, stopped ? 3 : 4);
    if (stopped) assert.match(result.detail ?? "", /server clock stopped/);
    else {
      assert.ok(f.ages[3]! - f.ages[2]! >= 70, `${rate} tps: escape began before 70 server ticks`);
      assert.deepEqual(f.targets[3], { x: 32, y: -59, z: 65, range: 0 });
    }
    await f.clock.advance(31_000);
    assert.equal(f.ages.length, stopped ? 3 : 4);
  }
  for (const params of [{ waitTicks: 0 }, { waitTicks: 1.5 }, { pinnedWindowMs: 0 }, { target: [0, 1] }]) {
    const f = fixture(20, false, params);
    await assert.rejects(f.pending());
    assert.deepEqual(f.ages, []);
  }
});
