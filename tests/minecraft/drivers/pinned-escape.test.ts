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
      params: { pinnedWindowMs: 2000, ...("waitServerTicks" in params ? {} : { waitTicks: 70 }), target: [0, -59, 1], ...params }, goal: { kind: "completion" },
    }),
    call: async (action, input) => {
      if (action === "view_status") return { action, durationMs: 0, result: { status: "succeeded" }, survivalPolicy: policy, summary: "policy" };
      if (action === "set_survival_policy") return { action, durationMs: 0, result: { status: "succeeded" }, summary: "set" };
      ages.push(bot.time.age);
      targets.push(input);
      const result = ages.length >= 4 ? { status: "succeeded" as const } : { status: "failed" as const, error: "corridor refused" };
      return { action, durationMs: 0, result, summary: "navigate" };
    },
  });
  return { clock, bot, ages, targets, pending: () => run(context) };
}

test("the pinned escape waits server ticks, translates an optional follow-up and strictly rejects invalid inputs", async () => {
  for (const rate of [20, 10]) for (const [stopped, params] of [
    [false, {}], [true, {}],
    [false, { followUpTarget: [4, -59, 1] }],
    [false, { waitServerTicks: 70, followUpTarget: [4, -59, 1] }],
  ] as const) {
    const f = fixture(rate, stopped, params);
    using _timers = f.clock.install();
    const result = await f.clock.settle(f.pending(), 31_000);
    assert.equal(result.status, stopped ? "failed" : "succeeded", `${rate} tps, stopped=${stopped}`);
    const calls = stopped ? 3 : "followUpTarget" in params ? 5 : 4;
    assert.equal(f.ages.length, calls);
    if (stopped) assert.match(result.detail ?? "", /server clock stopped/);
    else {
      assert.ok(f.ages[3]! - f.ages[2]! >= 70, `${rate} tps: escape began before 70 server ticks`);
      assert.deepEqual(f.targets[3], { x: 32, y: -59, z: 65, range: 0 });
      if ("followUpTarget" in params) assert.deepEqual(f.targets[4], { x: 36, y: -59, z: 65, range: 0 });
    }
    await f.clock.advance(31_000);
    assert.equal(f.ages.length, calls);
  }
  for (const params of [{ waitTicks: 0 }, { waitTicks: 1.5 }, { pinnedWindowMs: 0 }, { target: [0, 1] },
    { followUpTarget: [4, 1] }, { followUpTarget: [4, 1, "bad"] }, { unexpected: true },
    { waitServerTicks: 0 }, { waitServerTicks: 1.5 }, { waitServerTicks: 70, waitTicks: 70 }]) {
    const f = fixture(20, false, params);
    await assert.rejects(f.pending());
    assert.deepEqual(f.targets, []);
  }
});
