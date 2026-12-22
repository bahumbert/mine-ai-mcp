// Walks beside and above farmland: a drop next to a field does not carry onto it, and when the only way down lands on
// farmland the model is told, and its next walk gets there another way.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot, createFakeClock, type FakeCell } from "../../test-support/fake-bot/index.js";
import { createNavigateAction } from "./navigate.js";

/** The bot on a two-high stone perch at (0, 65, 0), with farmland on the ground all around it and stone under it. */
function perchOverFarmland(ticksPerSecond: number) {
  const cells: Record<string, FakeCell> = { "0,63,0": "stone", "0,64,0": "stone" };
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) if (x !== 0 || z !== 0) cells[`${x},62,${z}`] = "farmland";
  return createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond }, simulatePhysics: true,
    groundY: 62, position: new Vec3(0.5, 65, 0.5), cells });
}

for (const rate of [20, 10])
test(`a two-block drop onto dirt beside farmland comes down on the dirt, not over the field, at ${rate} tps`, async () => {
  // The perch at x 0, dirt under x 1 and farmland from x 2 on: the walk east drops beside the field.
  const cells: Record<string, FakeCell> = { "0,63,0": "stone", "0,64,0": "stone" };
  for (let x = -1; x <= 6; x++) for (let z = -2; z <= 2; z++) cells[`${x},62,${z}`] = x >= 2 ? "farmland" : "dirt";
  const { bot, clock } = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
    simulatePhysics: true, groundY: 61, position: new Vec3(0.5, 65, 0.5), cells });
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  let landedX: number | null = null;
  const land = () => { if (landedX === null && bot.entity.onGround && bot.entity.position.y < 63.5) landedX = bot.entity.position.x; };
  bot.on("physicsTick", land);
  const walk = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime),
    { x: 5, y: 63, z: 0, range: 0, dig: false, scaffold: false }), 120_000);
  bot.off("physicsTick", land);
  assert.equal(walk.result.status, "succeeded");
  // The body is 0.6 wide: from x 2.3 on it rests on the farmland alone.
  assert.ok(landedX !== null && landedX < 2.3, `the drop came down at x ${landedX}`);
});

for (const rate of [20, 10])
test(`a target reachable only by landing on farmland is refused, and the next walk with dig gets there, at ${rate} tps`, async () => {
  const { bot, clock } = perchOverFarmland(rate);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const navigate = createNavigateAction(bot, runtime);
  const target = { x: 2, y: 63, z: 0, range: 0, scaffold: false };
  const refused = await clock.settle(new ActionRunner().run(navigate, { ...target, dig: false }), 120_000);
  assert.equal(refused.result.status, "failed");
  assert.match(refused.result.status === "failed" ? refused.result.error ?? "" : "",
    /\[NAVIGATION_STOPPED\].*no path found.*digging off/, "the answer names the way out the caller has");
  assert.deepEqual(bot.entity.position, new Vec3(0.5, 65, 0.5), "the bot stayed on its perch: no drop onto the farmland");

  const next = await clock.settle(new ActionRunner().run(navigate, { ...target, dig: true }), 120_000);
  assert.equal(next.result.status, "succeeded");
  assert.deepEqual(bot.entity.position.floored(), new Vec3(2, 62, 0));
});
