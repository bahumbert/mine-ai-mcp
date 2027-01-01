// A walk past lava at rest on the shared fake's physics: the result says how many steps passed beside it and what a touch costs.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot, createFakeClock, type FakeCell } from "../../test-support/fake-bot/index.js";
import { createNavigateAction, formatNavigateResult } from "./navigate.js";

const PASSED = /- Passed beside lava \(5 steps\): about 19 health if touched\./;

/**
 * A 1 wide walled corridor along z = 0 from x 0, with lava at level 6 at z = 1 beside the cells x 2..6, so there is no way
 * round; a wall at `endX` closes it.
 */
function corridor(endX: number, lava: boolean): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -2; x <= endX; x++)
    for (let y = 63; y <= 65; y++) for (const z of [-1, 0, 1]) cells[`${x},${y},${z}`] = z === 0 && x > -2 && x < endX ? "air" : "stone";
  if (lava) for (let x = 2; x <= 6; x++) cells[`${x},63,1`] = { name: "lava", properties: { level: 6 } };
  return cells;
}

/** One `navigate` from x 0 to x 12 with no digging or placing, and what the model reads of it; `closeAt` walls the corridor once the bot is past the ledge. */
async function walk(ticksPerSecond: number, { lava = true, closeAt = 0 } = {}) {
  const { bot, clock, world } = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond }, simulatePhysics: true,
    groundY: 62, position: new Vec3(0.5, 63, 0.5), cells: corridor(14, lava) });
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  let open = closeAt > 0;
  bot.on("physicsTick", () => {
    if (!open || bot.entity.position.x < 8) return;
    open = false;
    for (let y = 63; y <= 65; y++) world.setCell(new Vec3(closeAt, y, 0), "stone");
  });
  const run = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime),
    { x: 12, y: 63, z: 0, range: 0, dig: false, scaffold: false }), 120_000);
  assert.ok("navigation" in run.result, JSON.stringify(run.result));
  return { status: run.result.status, navigation: run.result.navigation, text: formatNavigateResult(run.result), health: bot.health };
}

const passed = { steps: 5, damage: 19 };
for (const { name, rate, options, status, besideLava } of [
  { name: "the only way past lava is walked and its result names the steps beside it, at 20 tps", rate: 20, options: {}, status: "succeeded", besideLava: passed },
  { name: "the only way past lava is walked and its result names the steps beside it, at 10 tps", rate: 10, options: {}, status: "succeeded", besideLava: passed },
  { name: "a walk that failed after the ledge still names the lava it passed", rate: 20, options: { closeAt: 10 }, status: "failed", besideLava: passed },
  { name: "a walk past no lava says nothing of it", rate: 20, options: { lava: false }, status: "succeeded", besideLava: undefined },
])
  test(name, async () => {
    const walked = await walk(rate, options);
    assert.equal(walked.status, status, walked.text);
    assert.deepEqual(walked.navigation.besideLava, besideLava);
    if (besideLava) assert.match(walked.text, PASSED);
    else assert.doesNotMatch(walked.text, /lava/);
    if (status === "succeeded") assert.equal(walked.health, 20, "no step entered a lava cell");
  });
