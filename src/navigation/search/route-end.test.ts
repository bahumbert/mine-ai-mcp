// A whole navigation run whose goal already holds on the sideways entry into a vine (run vg5).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import type { Goal } from "../goals/goal.js";
import { createMovements, createNavigationRuntime } from "../index.js";

/** Every cell of the column at x 1, z 0: the walk into it from the ledge already meets this goal. */
const COLUMN: Goal = {
  resolve: () => ({ kind: "active", revision: "column",
    heuristic: (node) => Math.abs(node.feet.x - 1) + Math.abs(node.feet.z),
    isSatisfied: (node) => node.feet.x === 1 && node.feet.z === 0 }),
};

for (const ticksPerSecond of [20, 10])
  test(`a run does not finish on the sideways entry into a vine: the climb step is walked, at ${ticksPerSecond} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    const cells: Record<string, string> = { "0,72,0": "stone" };
    for (let y = 68; y <= 76; y += 1) cells[`1,${y},0`] = "vine";
    const loadedColumns = [-1, 0].flatMap((x) => [-1, 0].map((z) => [x, z] as const));
    const { bot } = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.5, 73, 0.5), groundY: 63, cells, loadedColumns, server: { ticksPerSecond } });
    using _timers = clock.install();
    const navigation = createNavigationRuntime(bot);
    const walked: string[] = [];
    const off = navigation.onEvent((event) => { if (event.kind === "step_completed") walked.push(event.movement); });
    try {
      const outcome = await clock.settle(navigation.navigate({ goal: COLUMN, movements: createMovements(bot), signal: new AbortController().signal }), 120_000);
      assert.equal(outcome.status, "completed", JSON.stringify(outcome));
      assert.equal(walked.at(-1), "climb", walked.join(","));
    } finally {
      off();
      await clock.settle(navigation.close(), 10_000);
    }
  });
