// A held walk names its drop (`heldDrop`) and takes it only when the same request names the damage (`accept_fall_damage`),
// one drop at most, then the next action from the ground walks on (plan 2026-12-27-fix-stuck-bots Task 3). The scenes are
// Task 2's: "Mira" (a lone log six blocks over grass), a walkway 36 blocks up, a pit, two steps, and the bot's own roof.
// The fake bot does not model fall damage: the places and `hurtingDrops` are asserted, never health after a fall.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, type Navigate, type NavigationRuntime } from "../../navigation/index.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot, createFakeClock, type FakeCell } from "../../test-support/fake-bot/index.js";
import { gapCorridor } from "../../test-support/held-walk.js";
import { navigationEvidenceSchema } from "./contract.js";
import { createNavigateAction, formatNavigateResult } from "./navigate.js";
import { describeRouteEvidence } from "./route-evidence.js";

interface Scene {
  readonly cells: Record<string, FakeCell>;
  readonly groundY: number | null;
  readonly start: readonly [number, number, number];
  readonly carried?: Record<string, number>;
  readonly health?: number;
  readonly region?: { readonly min: { x: number; y: number; z: number }; readonly max: { x: number; y: number; z: number } };
}

/** The bot on `scene` on a server of `ticksPerSecond`, its clock mocked. */
function sceneBot(scene: Scene, ticksPerSecond: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({
    clock,
    simulatePhysics: true,
    groundY: scene.groundY,
    cells: scene.cells,
    ...(scene.carried && { carried: scene.carried }),
    ...(scene.health !== undefined && { health: scene.health }),
    position: new Vec3(...scene.start),
    server: { ticksPerSecond },
  });
  const { bot } = harness;
  if (scene.region) {
    const region = scene.region;
    setProtectedRegionsProvider(bot, () => [{ regionId: 1, dimension: "overworld", ...region, owner: "TestBot", label: "house", heldBy: "TestBot", peer: false }]);
  }
  return { ...harness, clock };
}

/** Mira: a lone log six blocks over grass, nothing carried. */
const MIRA: Scene = { cells: { "0,68,0": "oak_log" }, groundY: 62, start: [0.5, 69, 0.5] };
const MIRA_GROUND = { x: 6, y: 63, z: 0, range: 0, dig: false, scaffold: true };

/** The bot's own roof five blocks over the grass, empty hands. */
const ROOF: Scene = {
  cells: Object.fromEntries(
    Array.from({ length: 5 }, (_, i) => -4 + i).flatMap((x) => Array.from({ length: 5 }, (_, i) => -2 + i).map((z) => [`${x},68,${z}`, "oak_planks" as FakeCell])),
  ),
  groundY: 63,
  start: [-1.5, 69, 0.5],
  region: { min: { x: -4, y: 64, z: -2 }, max: { x: 0, y: 68, z: 2 } },
};

/** A plank walkway with a plank wall beside it, 36 blocks over the floor, nothing carried. */
const WALKWAY: Scene = {
  cells: {
    "0,62,-1": "oak_planks", "0,62,0": "oak_planks", "0,62,1": "oak_planks",
    "-1,63,-1": "oak_planks", "-1,63,0": "oak_planks", "-1,63,1": "oak_planks",
    "-1,64,-1": "oak_planks", "-1,64,0": "oak_planks", "-1,64,1": "oak_planks",
    "-1,65,-1": "oak_planks", "-1,65,0": "oak_planks", "-1,65,1": "oak_planks",
  },
  groundY: 26,
  start: [0.5, 63, 0.5],
};

/** Two six-block steps down: the log, a small platform six below it, the ground six below that. */
const TERRACES: Scene = {
  cells: { "0,68,0": "oak_log", ...Object.fromEntries([-1, 0, 1].flatMap((x) => [-1, 0, 1].map((z) => [`${x},62,${z}`, "oak_planks" as FakeCell]))) },
  groundY: 56,
  start: [0.5, 69, 0.5],
};

type FakeBotOf = ReturnType<typeof createFakeBot>["bot"];

/** Resolves on the first physics tick the body stands on the ground (the fake drops in physics ticks). */
function untilOnGround(bot: FakeBotOf): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (!bot.entity.onGround) return;
      bot.off("physicsTick", check);
      resolve();
    };
    bot.on("physicsTick", check);
    check();
  });
}

/** One navigate request, then the wait until the body stands on the ground, at most 10 s of game time. */
async function walk(runtime: NavigationRuntime, bot: FakeBotOf, clock: ReturnType<typeof createFakeClock>, target: Record<string, unknown>) {
  const { result } = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime), target), 120_000);
  await clock.settle(untilOnGround(bot), 10_000);
  return result;
}

/** `walk`, with one reflex that takes the body the first tick `claimNow` holds, keeps it 500 ms and gives it back. */
async function walkThroughReflex(runtime: NavigationRuntime, bot: FakeBotOf, clock: ReturnType<typeof createFakeClock>,
  target: Record<string, unknown>, claimNow: () => boolean) {
  const runner = new ActionRunner();
  let claimed = false;
  const onTick = () => {
    if (claimed || !claimNow()) return;
    claimed = true;
    runner.claim("recover_footing", "fall", async () => {
      await clock.sleep(500);
      return { value: null, continuation: { kind: "resume" as const } };
    });
  };
  bot.on("physicsTick", onTick);
  const { result } = await clock.settle(runner.run(createNavigateAction(bot, runtime), target), 120_000);
  bot.off("physicsTick", onTick);
  await clock.settle(untilOnGround(bot), 10_000);
  assert.ok(claimed, "the reflex took the body");
  return result;
}

for (const rate of [20, 10]) {
  test(`a held walk on a log six blocks over grass reports the drop with its damage, and fails without the number, at ${rate} tps`, async () => {
    const { bot, clock } = sceneBot(MIRA, rate);
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    const result = await walk(runtime, bot, clock, MIRA_GROUND);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.ok("navigation" in result, "a navigate result carries its evidence");
    assert.match(result.error, /^\[NAVIGATION_STOPPED\]/u, "the error is the one a held walk gave before");
    const drop = result.navigation.heldDrop;
    assert.ok(drop, `heldDrop reported: ${JSON.stringify(result.navigation)}`);
    assert.equal(drop.blocks, 6);
    assert.equal(drop.damage, 3);
    assert.equal(drop.health, 20);
    assert.equal(drop.takeable, true);
    assert.ok(drop.carried.startsWith("No block carried to build with."), drop.carried);
    assert.equal(drop.at.y, 69, "the held place is the bot's feet");
    assert.doesNotMatch(result.error, /Held here|accept_fall_damage/u, "the error text stays the stopped line");
    assert.match(formatNavigateResult(result as never), /accept_fall_damage: 3/u);
    assert.deepEqual([bot.entity.position.x, bot.entity.position.y, bot.entity.position.z], [0.5, 69, 0.5], "the bot did not move");
  });

  test(`the same walk with accept_fall_damage 2, less than the drop costs: failed, the bot stays on the log, at ${rate} tps`, async () => {
    const { bot, clock } = sceneBot(MIRA, rate);
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    const result = await walk(runtime, bot, clock, { ...MIRA_GROUND, accept_fall_damage: 2 });
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.ok("navigation" in result);
    assert.equal(result.navigation.heldDrop?.damage, 3, JSON.stringify(result.navigation));
    assert.equal(result.navigation.hurtingDrops, undefined, "no drop taken");
    assert.equal(bot.entity.position.y, 69, "the bot did not drop");
  });

  test(`the same request with accept_fall_damage 3 takes the one drop to the grass, then the next action from the ground walks to -6,63,0, at ${rate} tps`, async () => {
    const { bot, clock } = sceneBot(MIRA, rate);
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    const dropped = await walk(runtime, bot, clock, { ...MIRA_GROUND, accept_fall_damage: 3 });
    assert.equal(dropped.status, "succeeded", JSON.stringify(dropped));
    assert.ok("navigation" in dropped);
    assert.ok(bot.entity.position.y > 62.5 && bot.entity.position.y < 63.5, `feet at ${bot.entity.position.y}`);
    assert.deepEqual(dropped.navigation.hurtingDrops, [{ blocks: 6, damage: 3 }]);
    const next = await walk(runtime, bot, clock, { x: -6, y: 63, z: 0, range: 0, dig: false, scaffold: true });
    assert.equal(next.status, "succeeded", JSON.stringify(next));
  });

  test(`the bot on its own roof: the drop is named with 5 blocks and 2 damage, and the number takes it to the grass, at ${rate} tps`, async () => {
    const { bot, clock } = sceneBot(ROOF, rate);
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    const target = { x: 4, y: 64, z: 0, range: 0, dig: false, scaffold: true };
    const refused = await walk(runtime, bot, clock, target);
    assert.equal(refused.status, "failed", JSON.stringify(refused));
    assert.ok("navigation" in refused);
    assert.deepEqual([refused.navigation.heldDrop?.blocks, refused.navigation.heldDrop?.damage], [5, 2], JSON.stringify(refused.navigation.heldDrop));
    const taken = await walk(runtime, bot, clock, { ...target, accept_fall_damage: 2 });
    assert.equal(taken.status, "succeeded", JSON.stringify(taken));
    assert.ok("navigation" in taken);
    assert.deepEqual(taken.navigation.hurtingDrops, [{ blocks: 5, damage: 2 }]);
    assert.ok(bot.entity.position.y > 63.5 && bot.entity.position.y < 64.5, `feet at ${bot.entity.position.y}`);
  });

  test(`a walkway 36 blocks up is held with no way down the number takes: reported not takeable, still failed with 40, at ${rate} tps`, async () => {
    const { bot, clock } = sceneBot(WALKWAY, rate);
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    const target = { x: 8, y: 27, z: 0, range: 0, dig: false, scaffold: true };
    const refused = await walk(runtime, bot, clock, target);
    assert.equal(refused.status, "failed", JSON.stringify(refused));
    assert.ok("navigation" in refused);
    assert.equal(refused.navigation.heldDrop?.takeable, false, JSON.stringify(refused.navigation.heldDrop));
    const forty = await walk(runtime, bot, clock, { ...target, accept_fall_damage: 40 });
    assert.equal(forty.status, "failed", JSON.stringify(forty));
    assert.ok("navigation" in forty);
    assert.equal(forty.navigation.heldDrop?.takeable, false);
  });

  test(`two steps down with the number 3: one drop only, the second is refused, at ${rate} tps`, async () => {
    const { bot, clock } = sceneBot(TERRACES, rate);
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    const result = await walk(runtime, bot, clock, { x: 6, y: 57, z: 0, range: 0, dig: false, scaffold: true, accept_fall_damage: 3 });
    assert.ok("navigation" in result);
    assert.deepEqual(result.navigation.hurtingDrops, [{ blocks: 6, damage: 3 }], "one drop, not two");
    assert.equal(result.status, "failed", JSON.stringify(result));
  });

  test(`a reflex that resumes the walk on the platform takes no second drop and keeps the first one told; the same request then takes the second, at ${rate} tps`, async () => {
    const { bot, clock } = sceneBot(TERRACES, rate);
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    const target = { x: 6, y: 57, z: 0, range: 0, dig: false, scaffold: true, accept_fall_damage: 3 };
    const result = await walkThroughReflex(runtime, bot, clock, target, () => bot.entity.onGround && bot.entity.position.y < 63.5);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.ok(bot.entity.position.y > 62.5 && bot.entity.position.y < 63.5, `feet at ${bot.entity.position.y}, not the ground at 57`);
    assert.ok("navigation" in result);
    assert.deepEqual(result.navigation.hurtingDrops, [{ blocks: 6, damage: 3 }], "the drop taken before the reflex");
    const told = describeRouteEvidence(result.navigation).join("\n");
    assert.match(told, /The same request with `accept_fall_damage: 3` takes it\./u, "the drop left is a second one: this call's leave is spent");
    assert.doesNotMatch(told, /did not take it/u);
    const next = await walk(runtime, bot, clock, target);
    assert.equal(next.status, "succeeded", JSON.stringify(next));
    assert.ok("navigation" in next);
    assert.deepEqual(next.navigation.hurtingDrops, [{ blocks: 6, damage: 3 }], "a new call has its own consent");
  });

  for (const [when, inTheAir] of [["in the air", true], ["on the ground", false]] as const)
    test(`a reflex that takes the body ${when} after the accepted drop: the resumed walk still tells what the fall cost, at ${rate} tps`, async () => {
      const { bot, clock } = sceneBot(MIRA, rate);
      using _timers = clock.install();
      await using runtime = createNavigationRuntime(bot);
      // Below the log's own height: falling, or landed on the grass.
      const result = await walkThroughReflex(runtime, bot, clock, { ...MIRA_GROUND, x: 12, accept_fall_damage: 3 },
        () => (inTheAir ? !bot.entity.onGround && bot.entity.position.y < 68 : bot.entity.onGround && bot.entity.position.y < 63.5));
      assert.equal(result.status, "succeeded", JSON.stringify(result));
      assert.ok("navigation" in result);
      assert.deepEqual(result.navigation.hurtingDrops, [{ blocks: 6, damage: 3 }]);
      assert.match(formatNavigateResult(result as never), /Dropped 6 blocks/u);
    });

  test(`scaffold off with dirt carried: the held drop is still reported, at ${rate} tps`, async () => {
    const { bot, clock } = sceneBot({ ...MIRA, carried: { dirt: 10 } }, rate);
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    const result = await walk(runtime, bot, clock, { ...MIRA_GROUND, scaffold: false });
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.ok("navigation" in result);
    assert.equal(result.navigation.heldDrop?.damage, 3, JSON.stringify(result.navigation));
  });
}

/** A bridge tip twelve blocks over a lake of deep water (x 0 to 22), a boat carried: the call goes on by boat. */
const LAKE: Scene = {
  cells: (() => {
    const cells: Record<string, FakeCell> = {};
    for (let x = -4; x <= 26; x++) for (let z = -8; z <= 8; z++) cells[`${x},-61,${z}`] = "stone";
    for (let x = 0; x <= 22; x++) for (let z = -5; z <= 5; z++) for (let y = -60; y <= -53; y++) cells[`${x},${y},${z}`] = "water";
    for (let x = 0; x <= 3; x++) cells[`${x},-42,0`] = "stone";
    return cells;
  })(),
  groundY: null,
  start: [2.5, -41, 0.5],
  carried: { oak_boat: 1 },
};
const LAKE_DROP = { blocks: 5, damage: 2, landing: { x: 1, y: -46, z: 1 }, health: 20, criticalHealth: 6, takeable: true };

/**
 * One navigate from the tip to open water. The planner's answers are given: the asked route is held and names a drop, and
 * the next walk (into the water, for the boat) puts the bot at `landing` and ends as `status`; no landing: it is refused.
 */
async function heldThenBoat(ticksPerSecond: number, landing: Vec3 | null, status: "completed" | "stopped", heldDrop: NonNullable<Extract<Awaited<ReturnType<Navigate>>, { status: "stopped" }>["heldDrop"]> = LAKE_DROP) {
  const { bot, server, clock } = sceneBot(LAKE, ticksPerSecond);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  let routes = 0;
  const navigate: Navigate = async () => {
    routes += 1;
    if (routes === 1) return { status: "stopped", reason: "no path found", elapsedMs: 5, held: true, heldDrop };
    if (landing === null) return { status: "stopped", reason: "no path found", elapsedMs: 5 };
    bot.entity.position.set(landing.x, landing.y, landing.z);
    server.setServerPosition(bot.entity.id, bot.entity.position);
    Object.assign(bot.entity, { onGround: false, isInWater: true });
    return status === "completed" ? { status, elapsedMs: 5 } : { status, reason: "no path found", elapsedMs: 5 };
  };
  const action = createNavigateAction(bot, runtime, { createMovements, navigate });
  const { result } = await clock.settle(new ActionRunner().run(action, { x: 14, z: 0, range: 2, dig: false, scaffold: false }), 120_000);
  assert.ok("navigation" in result, JSON.stringify(result));
  return result;
}

for (const rate of [20, 10]) {
  const inWater = new Vec3(1.5, -53, -0.5);
  test(`a held walk that goes on by boat and arrives says nothing of being held, at ${rate} tps`, async () => {
    const result = await heldThenBoat(rate, inWater, "completed");
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.navigation.heldDrop, undefined);
    assert.doesNotMatch(formatNavigateResult(result as never), /Held here/u);
  });

  test(`a held walk that fails after a further walk moved the bot says nothing of being held, at ${rate} tps`, async () => {
    const result = await heldThenBoat(rate, inWater, "stopped");
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.equal(result.navigation.heldDrop, undefined);
  });

  test(`a held walk whose further walks are all refused still names the drop where the bot stands, at ${rate} tps`, async () => {
    const result = await heldThenBoat(rate, null, "stopped");
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.equal(result.navigation.heldDrop?.damage, 2, JSON.stringify(result.navigation));
  });

  test(`the evidence of a drop that led nowhere carries the landing of the jump to walk to first, at ${rate} tps`, async () => {
    const goByLanding = { x: 3, y: 69, z: 0 };
    const result = await heldThenBoat(rate, null, "stopped", { ...LAKE_DROP, goByLanding });
    const parsed = navigationEvidenceSchema.parse(result.navigation);
    assert.deepEqual(parsed.heldDrop?.goByLanding, goByLanding);
  });
}

/**
 * The bedrock floor closed in by bedrock walls, and the goal (8,63,0) on bedrock floor outside them: the goal is
 * outside, so the drop leads nowhere. The floor under the goal is there because the navigate precheck wants footing.
 */
const PIT: Scene = {
  cells: (() => {
    const cells: Record<string, FakeCell> = { "0,68,0": "oak_log" };
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
      cells[`${x},62,${z}`] = "bedrock";
      if (Math.abs(x) === 3 || Math.abs(z) === 3) for (let y = 63; y <= 72; y++) cells[`${x},${y},${z}`] = "bedrock";
    }
    for (let x = 4; x <= 10; x++) for (let z = -3; z <= 3; z++) cells[`${x},62,${z}`] = "bedrock";
    return cells;
  })(),
  groundY: null,
  start: [0.5, 69, 0.5],
};

/** The perch of `held-logs.test.ts` with 12 logs carried and a ledge 2 lower across a gap: the logs step comes first. */
const PERCH: Scene = {
  cells: (() => {
    const cells: Record<string, FakeCell> = { "0,62,0": "dark_oak_log" };
    for (let x = 6; x <= 8; x++) cells[`${x},60,0`] = "stone";
    for (let x = 9; x <= 15; x++) for (let y = 54; y <= 59 - (x - 9); y++) cells[`${x},${y},0`] = "stone";
    return cells;
  })(),
  groundY: 53,
  start: [0.5, 63, 0.5],
  carried: { dark_oak_log: 12 },
};

for (const rate of [20, 10]) {
  test(`a pit below the held drop with the number 3: failed, and the drop is reported, at ${rate} tps`, async () => {
    const { bot, clock } = sceneBot(PIT, rate);
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    const result = await walk(runtime, bot, clock, { x: 8, y: 63, z: 0, range: 0, dig: false, scaffold: true, accept_fall_damage: 3 });
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.ok("navigation" in result);
    assert.equal(result.navigation.heldDrop?.takeable, true, JSON.stringify(result.navigation));
    assert.doesNotMatch(formatNavigateResult(result as never), /The same request with/u, "the request already carried 3 and the drop was not taken");
    assert.equal(result.navigation.hurtingDrops, undefined, "no drop: the pit leads nowhere");
    assert.equal(bot.entity.position.y, 69, "the bot did not drop into the pit");
  });

  test(`held on a perch with 12 logs and the number 6: the logs step comes first, no fall, at ${rate} tps`, async () => {
    const { bot, clock } = sceneBot(PERCH, rate);
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    const result = await walk(runtime, bot, clock, { x: 16, y: 54, z: 0, range: 0, dig: false, scaffold: true, accept_fall_damage: 6 });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.ok("navigation" in result);
    assert.equal(result.navigation.hurtingDrops, undefined, "no drop: the logs were the way down");
    const logs = bot.inventory.items().filter((item) => item.name === "dark_oak_log").reduce((total, item) => total + item.count, 0);
    assert.ok(logs < 12, `logs spent before any fall, ${logs} left`);
  });

  test(`a hurt bot before its only gap is told the jump, takes it once with the number, then walks back, at ${rate} tps`, async () => {
    const pit = gapCorridor({ gaps: [2], depth: 7, end: 5 });
    const { bot, clock } = sceneBot({ cells: pit.cells, groundY: pit.groundY, start: pit.start, health: 3 }, rate);
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    const target = { x: 5, y: 69, z: 0, range: 0, dig: false, scaffold: false };
    const held = await walk(runtime, bot, clock, target);
    assert.equal(held.status, "failed", JSON.stringify(held));
    assert.ok("navigation" in held);
    const risk = held.navigation.heldDrop?.risk;
    assert.deepEqual([risk?.kind, risk?.held, risk && risk.landing.x > 2], ["fall", true, true], JSON.stringify(held.navigation));
    assert.equal(held.navigation.tookRisk, undefined);
    assert.match(formatNavigateResult(held as never), /Held here: the only way on is a jump over a fall of 8 blocks at \d 69 0, about 6 health if missed \(you have 3\)\. The same request with `accept_fall_damage: 6` takes it\./u);
    const taken = await walk(runtime, bot, clock, { ...target, accept_fall_damage: 6 });
    assert.equal(taken.status, "succeeded", JSON.stringify(taken));
    assert.ok("navigation" in taken);
    assert.equal(taken.navigation.tookRisk, true);
    assert.equal(taken.navigation.heldDrop, undefined);
    assert.equal(Math.floor(bot.entity.position.x), 5);
    // The next action from across the gap: the way back is a jump of its own, named again.
    const back = await walk(runtime, bot, clock, { ...target, x: 0 });
    assert.equal(back.status, "failed", JSON.stringify(back));
    assert.ok("navigation" in back);
    assert.equal(back.navigation.heldDrop?.damage, 6);
    assert.equal(Math.floor(bot.entity.position.x), 5);
  });
}
