// A held walk may step on the logs it carries (plan 2026-12-23-shore-log-and-treetop T3): a bot on one log 9 above the grass,
// with a ledge 2 lower across a 5-block gap, bridges down to it with its logs and takes no fall; as an escape, the fall
// waits for the logs attempt, and a request that keeps the logs falls at once.
// The fake bot does not model fall damage, so a fall is read from where the body stands: on the ledge, or on the grass.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime, type NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot, createFakeClock, type FakeCell } from "../../test-support/fake-bot/index.js";
import { createNavigateAction } from "./navigate.js";

/** The solid layer of the flat ground: the grass stands on it, at feet 54. */
const GRASS = 53;
const LOGS = { dark_oak_log: 12 };
const TO_GROUND = { x: 16, y: 54, z: 0, range: 0, dig: false, scaffold: true };
const TO_LEDGE = { x: 7, y: 61, z: 0, range: 0, dig: false, scaffold: true };

/**
 * The perch: one log at (0, 62, 0) with the bot on it (feet 63, 9 above the grass). With `ledge`: stone at y 60 for x 6 to
 * 8 (feet 61, 2 below the perch, across a gap of 5 air blocks at x 1 to 5), and a ramp of stone from x 9 down to the grass.
 */
function perchCells(ledge: boolean): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = { "0,62,0": "dark_oak_log" };
  if (!ledge) return cells;
  for (let x = 6; x <= 8; x++) cells[`${x},60,0`] = "stone";
  for (let x = 9; x <= 15; x++) for (let y = GRASS; y <= 59 - (x - 9); y++) cells[`${x},${y},0`] = "stone";
  return cells;
}

function perchBot(ticksPerSecond: number, scene: { readonly ledge: boolean; readonly carried: Record<string, number> }) {
  const harness = createFakeBot({
    clock: createFakeClock({ mode: "mocked" }),
    server: { ticksPerSecond },
    simulatePhysics: true,
    groundY: GRASS,
    cells: perchCells(scene.ledge),
    carried: scene.carried,
    position: new Vec3(0.5, 63, 0.5),
  });
  const { bot, clock, server } = harness;
  const logs = () => bot.inventory.items().filter((item) => item.name === "dark_oak_log").reduce((total, item) => total + item.count, 0);
  return { bot, clock, logs, server };
}

/** Resolves once the body is on the ground (at once when it already is), on the next physics tick otherwise. */
function landed(bot: ReturnType<typeof createFakeBot>["bot"]): Promise<void> {
  return new Promise((resolve) => {
    if (bot.entity.onGround) return resolve();
    const check = () => {
      if (!bot.entity.onGround) return;
      bot.off("physicsTick", check);
      resolve();
    };
    bot.on("physicsTick", check);
  });
}

/**
 * One navigate walk: its result, and where the body stood on the ground during it, on the ledge (feet 61 over x 6 to 8)
 * or on the grass (feet 54). A fall shows as the grass reached without the ledge.
 */
async function walk(
  bot: ReturnType<typeof createFakeBot>["bot"],
  clock: ReturnType<typeof createFakeClock>,
  runtime: NavigationRuntime,
  target: Record<string, unknown>,
) {
  let onLedge = false;
  let onGrass = false;
  const watch = () => {
    if (!bot.entity.onGround) return;
    const { x, y } = bot.entity.position;
    if (y > 60.5 && y < 61.5 && x >= 6 && x <= 8.6) onLedge = true;
    if (y > 53.5 && y < 54.5) onGrass = true;
  };
  bot.on("physicsTick", watch);
  try {
    const { result } = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime), target), 120_000);
    // The walk resolves when its horizontal target is reached, which can be mid-air: the body lands a few ticks later.
    await clock.settle(landed(bot), 10_000);
    return { result, onLedge, onGrass };
  } finally {
    bot.off("physicsTick", watch);
  }
}

for (const rate of [20, 10]) {
  test(`held on a perch with 12 logs: the walk bridges to the ledge with them and takes no fall; a second walk from the ledge reaches the ground, at ${rate} tps`, async () => {
    const { bot, clock, logs } = perchBot(rate, { ledge: true, carried: LOGS });
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    const first = await walk(bot, clock, runtime, TO_LEDGE);
    assert.equal(first.result.status, "succeeded", JSON.stringify(first.result));
    assert.ok(first.onLedge, "the body stood on the ledge: the logs were the last step, no fall");
    assert.ok(logs() < 12, `logs spent, ${logs()} left`);
    const second = await walk(bot, clock, runtime, TO_GROUND);
    assert.equal(second.result.status, "succeeded", JSON.stringify(second.result));
    assert.ok(second.onGrass, "the second walk from the ledge reached the ground");
  });

  test(`as an escape, the held walk with 12 logs takes the logs first: the body stands on the ledge, no fall, at ${rate} tps`, async () => {
    const { bot, clock, logs } = perchBot(rate, { ledge: true, carried: LOGS });
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    using _escape = runtime.routesAsEscape();
    const { result, onLedge } = await walk(bot, clock, runtime, TO_GROUND);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.ok(onLedge, "the fall waits for the logs attempt");
    assert.ok(logs() < 12, `logs spent, ${logs()} left`);
  });

  test(`as an escape with no ledge, the fall is taken in the logs attempt and the body reaches the grass, at ${rate} tps`, async () => {
    const { bot, clock } = perchBot(rate, { ledge: false, carried: LOGS });
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    using _escape = runtime.routesAsEscape();
    const { result, onGrass } = await walk(bot, clock, runtime, TO_GROUND);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.ok(onGrass, "the only way down was the fall, taken after the logs attempt");
  });

  test(`as an escape with the logs in keep_items, the fall is taken in the first attempt and no log is spent, at ${rate} tps`, async () => {
    const { bot, clock, logs } = perchBot(rate, { ledge: true, carried: LOGS });
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    using _escape = runtime.routesAsEscape();
    const { result, onLedge, onGrass } = await walk(bot, clock, runtime, { ...TO_GROUND, keep_items: ["dark_oak_log"] });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.ok(!onLedge && onGrass, "the kept logs are never placed: the fall lands on the grass");
    assert.equal(logs(), 12, "kept logs are never placed");
  });
}

test("held on a perch with the server clock stopped: the walk ends in a bounded failure and the world age does not move", async () => {
  const { bot, clock, server } = perchBot(20, { ledge: true, carried: LOGS });
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  server.stop();
  const age = bot.time.age;
  const { result } = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime), TO_LEDGE), 120_000);
  assert.equal(bot.time.age, age, "the server clock stayed stopped");
  assert.equal(result.status, "failed", JSON.stringify(result));
});
