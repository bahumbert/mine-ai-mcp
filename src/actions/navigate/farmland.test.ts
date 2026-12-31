// Walks beside and above farmland: a drop next to a field does not carry onto it, and when the only way on lands on
// farmland the walk takes one such landing as its last resort and says so.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { exactBlockGoal } from "../../navigation/goals/index.js";
import type { Goal } from "../../navigation/goals/goal.js";
import { createMovements, createNavigationRuntime, type NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot, createFakeClock, type FakeCell } from "../../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { createNavigateAction, formatNavigateResult } from "./navigate.js";

function farmBot(ticksPerSecond: number, position: Vec3, cells: Record<string, FakeCell>, carried?: Record<string, number>) {
  return createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond }, simulatePhysics: true,
    groundY: 61, position, cells, ...(carried && { carried }) });
}

/** The kinds of the events the runtime's routes report from here on. */
function routeEvents(runtime: NavigationRuntime): string[] {
  const kinds: string[] = [];
  runtime.onEvent((event) => kinds.push(event.kind));
  return kinds;
}

/** The action's own result: a walk that answered with its evidence, not a runtime failure. */
function navigated<Result extends object>(result: Result): Extract<Result, { navigation: unknown }> {
  assert.ok("navigation" in result, JSON.stringify(result));
  return result as Extract<Result, { navigation: unknown }>;
}

const count = (kinds: readonly string[], kind: string) => kinds.filter((entry) => entry === kind).length;
const errorOf = (result: { readonly status: string; readonly error?: string }) => (result.status === "failed" ? result.error ?? "" : "");
/** The line a walk that came down on farmland adds to its result. */
const CAME_DOWN = /came down on farmland at -?\d+ 6\d -?\d+: a crop there may be lost/;
const timesCameDown = (text: string) => text.match(new RegExp(CAME_DOWN, "g"))?.length ?? 0;

/** The bot on a two-high stone perch at (0, 65, 0), with farmland on the ground all around it and stone under it. */
function perchOverFarmland(ticksPerSecond: number) {
  const cells: Record<string, FakeCell> = { "0,62,0": "stone", "0,63,0": "stone", "0,64,0": "stone" };
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) if (x !== 0 || z !== 0) cells[`${x},62,${z}`] = "farmland";
  return farmBot(ticksPerSecond, new Vec3(0.5, 65, 0.5), cells);
}

for (const rate of [20, 10])
test(`a two-block drop onto dirt beside farmland comes down on the dirt, not over the field, at ${rate} tps`, async () => {
  // The perch at x 0, dirt under x 1 and farmland from x 2 on: the walk east drops beside the field.
  const cells: Record<string, FakeCell> = { "0,63,0": "stone", "0,64,0": "stone" };
  for (let x = -1; x <= 6; x++) for (let z = -2; z <= 2; z++) cells[`${x},62,${z}`] = x >= 2 ? "farmland" : "dirt";
  const { bot, clock } = farmBot(rate, new Vec3(0.5, 65, 0.5), cells);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const events = routeEvents(runtime);
  let landedX: number | null = null;
  const land = () => { if (landedX === null && bot.entity.onGround && bot.entity.position.y < 63.5) landedX = bot.entity.position.x; };
  bot.on("physicsTick", land);
  const walk = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime),
    { x: 5, y: 63, z: 0, range: 0, dig: false, scaffold: false }), 120_000);
  bot.off("physicsTick", land);
  assert.equal(walk.result.status, "succeeded");
  // The body is 0.6 wide: from x 2.3 on it rests on the farmland alone.
  assert.ok(landedX !== null && landedX < 2.3, `the drop came down at x ${landedX}`);
  assert.equal(count(events, "farmland_landing_opened"), 0, "a field with another way round is never landed on");
});

/** A 9 x 9 field (x and z -4..4) at y 62 with `middle` on its middle cell and grass round it. */
function field(middle: Record<string, FakeCell>): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -9; x <= 9; x++) for (let z = -9; z <= 9; z++)
    cells[`${x},62,${z}`] = Math.max(Math.abs(x), Math.abs(z)) <= 4 ? "farmland" : "grass_block";
  return { ...cells, "0,62,0": "dirt", ...middle };
}

/** `post` on the field's middle cell, the bot on the grass east of the field. */
const fieldWithPost = (ticksPerSecond: number, post: string, carried?: Record<string, number>) =>
  farmBot(ticksPerSecond, new Vec3(7.5, 63, 0.5), field({ "0,63,0": post }), carried);

type Owner = "no" | "its own" | "another owner's";
/** A region over the field: the bot's own as a farm plot, or another player's. */
function claim(bot: Parameters<typeof setProtectedRegionsProvider>[0], owner: Owner): void {
  if (owner === "no") return;
  setProtectedRegionsProvider(bot, () => [{ regionId: 1, dimension: "overworld",
    min: { x: -5, y: 58, z: -5 }, max: { x: 5, y: 72, z: 5 }, owner: owner === "its own" ? bot.username : "Player", label: "farm",
    ...(owner === "its own" && { plot: { kind: "farm" as const, centre: { x: 0, y: 62, z: 0 } } }), landId: null }]);
}

for (const rate of [20, 10])
for (const [owner, dig] of [["another owner's", true], ["its own", true], ["no", false]] as const)
test(`a bot on a hay_block in a field of ${owner} region walks out and keeps the block, dig ${dig}, at ${rate} tps`, async () => {
  const { bot, clock } = fieldWithPost(rate, "hay_block");
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  claim(bot, owner);
  const events = routeEvents(runtime);
  const navigate = createNavigateAction(bot, runtime);
  const up = await clock.settle(new ActionRunner().run(navigate, { x: 0, y: 64, z: 0, range: 0, dig: false, scaffold: false }), 120_000);
  assert.equal(up.result.status, "succeeded", errorOf(up.result));
  assert.doesNotMatch(formatNavigateResult(navigated(up.result)), CAME_DOWN, "a step up onto the block tramples nothing");

  const back = await clock.settle(new ActionRunner().run(navigate, { x: 7, y: 63, z: 0, range: 0, dig, scaffold: dig }), 120_000);
  assert.equal(back.result.status, "succeeded", errorOf(back.result));
  assert.equal(bot.blockAt(new Vec3(0, 63, 0))?.name, "hay_block", "a crop is risked before a block is broken");
  assert.equal(timesCameDown(formatNavigateResult(navigated(back.result))), 1);
  assert.equal(navigated(back.result).navigation.farmlandLandings?.length, 1);
  assert.equal(count(events, "farmland_landing_opened"), 1);
  assert.equal(count(events, "own_regions_opened"), 0);
});

for (const rate of [20, 10])
test(`a target reachable only by landing on farmland: the bot comes down on it as the last resort and says so, at ${rate} tps`, async () => {
  const { bot, clock } = perchOverFarmland(rate);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const events = routeEvents(runtime);
  // A drop can report its arrival before the body is down.
  const down = new Promise<void>((resolve) => {
    const look = () => { if (bot.entity.onGround && bot.entity.position.y < 63) { bot.off("physicsTick", look); resolve(); } };
    bot.on("physicsTick", look);
  });
  const walk = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime),
    { x: 2, y: 63, z: 0, range: 0, dig: false, scaffold: false }), 120_000);
  assert.equal(walk.result.status, "succeeded", errorOf(walk.result));
  await clock.settle(down, 5_000);
  assert.deepEqual(bot.entity.position.floored(), new Vec3(2, 62, 0));
  assert.match(formatNavigateResult(navigated(walk.result)), CAME_DOWN);
  assert.equal(count(events, "farmland_landing_opened"), 1);
});

/**
 * `open` cells carved out of a bedrock box (x -4..5, z -1..1, y 58..66). Nothing outside it can be reached: a search on
 * the fake clock has no compute budget running out, so the stone under the fake's ground would be dug without end.
 */
function carvedFromBedrock(open: Record<string, FakeCell>): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -4; x <= 5; x++) for (let z = -1; z <= 1; z++) for (let y = 58; y <= 66; y++) cells[`${x},${y},${z}`] = "bedrock";
  return { ...cells, ...open };
}

test("a shut-in bot with no farmland near makes no farmland search", async () => {
  const { bot, clock } = farmBot(20, new Vec3(0.5, 63, 0.5), carvedFromBedrock({ "0,63,0": "air", "0,64,0": "air" }));
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const events = routeEvents(runtime);
  const walk = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime),
    { x: 30, y: 62, z: 0, range: 0, dig: false, scaffold: false, build: true }), 120_000);
  assert.match(errorOf(walk.result), /\[NAVIGATION_STOPPED\].*no path found/);
  // Two searches: the walk's own, and the one look for its drop that a held walk makes (spec 2026-12-27-fix-stuck-bots
  // "Cost"). None is the farmland search: no farmland is near.
  assert.equal(count(events, "farmland_landing_opened"), 0);
  assert.equal(count(events, "search_started"), 2);
});

for (const rate of [20, 10])
test(`after its one landing on farmland the walk refuses the next, at ${rate} tps`, async () => {
  // A roofed corridor: a perch, a field cell one down, a block, then field again. The only way east lands on farmland twice.
  const open: Record<string, FakeCell> = { "0,63,0": "stone", "1,62,0": "farmland", "2,62,0": "stone", "2,63,0": "stone",
    "3,62,0": "farmland", "4,62,0": "farmland" };
  for (const [x, floor] of [[0, 64], [1, 63], [2, 64], [3, 63], [4, 63]] as const)
    for (let y = floor; y <= 65; y++) open[`${x},${y},0`] = "air";
  const { bot, clock } = farmBot(rate, new Vec3(0.5, 64, 0.5), carvedFromBedrock(open));
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const events = routeEvents(runtime);
  let farthest = 0;
  const look = () => { farthest = Math.max(farthest, bot.entity.position.x); };
  bot.on("physicsTick", look);
  const walk = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime),
    { x: 4, y: 63, z: 0, range: 0, dig: false, scaffold: false }), 120_000);
  bot.off("physicsTick", look);
  assert.equal(walk.result.status, "failed");
  assert.equal(navigated(walk.result).navigation.farmlandLandings?.length, 1);
  assert.equal(timesCameDown(formatNavigateResult(navigated(walk.result))), 1, "a failed walk says where it came down too");
  assert.ok(farthest < 3, `the second field was not landed on (reached x ${farthest})`);
  assert.equal(count(events, "farmland_landing_opened"), 1);
});

for (const rate of [20, 10])
test(`a pocket with a dig down and a field leading nowhere is still left by the dig, at ${rate} tps`, async () => {
  // East: a field three down that ends in bedrock, too deep to dig on from. West: a tunnel one lower, reached only by
  // digging straight down.
  const open: Record<string, FakeCell> = { "0,63,0": "dirt", "0,64,0": "air", "0,65,0": "air" };
  for (let x = 1; x <= 3; x++) {
    open[`${x},60,0`] = "farmland";
    for (let y = 61; y <= 65; y++) open[`${x},${y},0`] = "air";
  }
  for (let x = -3; x <= -1; x++) Object.assign(open, { [`${x},62,0`]: "stone", [`${x},63,0`]: "air", [`${x},64,0`]: "air" });
  const { bot, clock } = farmBot(rate, new Vec3(0.5, 64, 0.5), carvedFromBedrock(open));
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const events = routeEvents(runtime);
  // The persona's own rule: never dig straight down.
  const navigate = createNavigateAction(bot, runtime, { navigate: runtime.navigate,
    createMovements: (of, options) => Object.freeze({ ...createMovements(of, options), allowDownward: false }) });
  const walk = await clock.settle(new ActionRunner().run(navigate, { x: -3, y: 63, z: 0, range: 0, dig: true, scaffold: false }), 120_000);
  assert.equal(walk.result.status, "succeeded", errorOf(walk.result));
  assert.deepEqual(navigated(walk.result).navigation.escapeRelaxed, ["dig_straight_down"]);
  assert.equal(navigated(walk.result).navigation.farmlandLandings, undefined);
  assert.equal(count(events, "farmland_landing_opened"), 1);
  assert.equal(count(events, "escape_relaxed"), 1);
});

test("a landing made by a route that a later route of the same call replaces is still told", async () => {
  const { bot, clock } = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), groundY: 62,
    position: new Vec3(0.5, 63, 0.5), carried: { oak_planks: 4 } });
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  // No preferred scaffold is carried: a route that finds no path is asked again with the planks.
  const answers = [
    { status: "stopped", reason: "no path found", elapsedMs: 1, calculationFailed: true, farmlandLanding: { x: 3, y: 62, z: 0 } },
    { status: "completed", elapsedMs: 1 },
  ] as const;
  let routes = 0;
  const navigate = createNavigateAction(bot, runtime, { createMovements, navigate: async () => answers[routes++]! });
  const walk = await clock.settle(new ActionRunner().run(navigate, { x: 0, y: 63, z: 0, range: 0, dig: false, scaffold: true }), 120_000);
  assert.equal(walk.result.status, "succeeded", errorOf(walk.result));
  assert.equal(routes, 2);
  assert.deepEqual(navigated(walk.result).navigation.farmlandLandings, [{ x: 3, y: 62, z: 0 }]);
});

for (const rate of [20, 10]) {
test(`a bot carrying only planks bridges off the post instead of landing on the crop, at ${rate} tps`, async () => {
  const { bot, clock } = fieldWithPost(rate, "hay_block", { oak_planks: 16 });
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const navigate = createNavigateAction(bot, runtime);
  const up = await clock.settle(new ActionRunner().run(navigate, { x: 0, y: 64, z: 0, range: 0, dig: false, scaffold: false }), 120_000);
  assert.equal(up.result.status, "succeeded", errorOf(up.result));
  const back = await clock.settle(new ActionRunner().run(navigate, { x: 7, y: 63, z: 0, range: 0, dig: false, scaffold: true }), 120_000);
  assert.equal(back.result.status, "succeeded", errorOf(back.result));
  assert.equal(navigated(back.result).navigation.farmlandLandings, undefined);
});

for (const [owner, dig] of [["another owner's", true], ["its own", false], ["no", false]] as const)
  test(`a bot starting on a composter in a field of ${owner} region walks out, dig ${dig}, at ${rate} tps`, async () => {
    const { bot, clock } = farmBot(rate, new Vec3(0.5, 64, 0.5), field({ "0,63,0": "composter" }));
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    claim(bot, owner);
    const walk = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime),
      { x: 8, y: 63, z: 0, range: 0, dig, scaffold: dig }), 120_000);
    assert.equal(walk.result.status, "succeeded", errorOf(walk.result));
    assert.equal(bot.blockAt(new Vec3(0, 63, 0))?.name, "composter");
    assert.equal(navigated(walk.result).navigation.farmlandLandings?.length, 1);
  });
}

test("a walk that neither search finds a route for ends as any unreachable goal does", async () => {
  // A perch over farmland in a bedrock box, the goal outside it.
  const open: Record<string, FakeCell> = { "0,63,0": "stone", "1,62,0": "farmland" };
  for (const [x, floor] of [[0, 64], [1, 63]] as const) for (let y = floor; y <= 65; y++) open[`${x},${y},0`] = "air";
  const { bot, clock } = farmBot(20, new Vec3(0.5, 64, 0.5), carvedFromBedrock(open));
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const events = routeEvents(runtime);
  const walk = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime),
    { x: 30, y: 62, z: 0, range: 0, dig: false, scaffold: false, build: true }), 120_000);
  assert.match(errorOf(walk.result), /\[NAVIGATION_STOPPED\].*no path found/);
  assert.doesNotMatch(formatNavigateResult(navigated(walk.result)), CAME_DOWN);
  assert.equal(count(events, "farmland_landing_opened"), 1);
});

test("a permission no route used is not kept: a replan after a route with no landing refuses farmland", async () => {
  const { bot, clock, world } = perchOverFarmland(20);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  // Stone stairs off the perch appear for the second search and are gone again before the walk reaches them.
  const stairs = new Vec3(2, 62, 0);
  let opened = false, removed = false;
  const stop = runtime.onEvent((event) => {
    if (event.kind === "farmland_landing_opened") {
      opened = true;
      world.setCell(new Vec3(1, 63, 0), "stone");
      world.setCell(stairs, "stone");
    }
    if (event.kind === "step_started" && !removed) { removed = true; world.setCell(stairs, "farmland"); }
  });
  const walk = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime),
    { x: 2, y: 63, z: 0, range: 0, dig: false, scaffold: false }), 120_000);
  stop();
  assert.equal(opened, true);
  assert.equal(walk.result.status, "failed");
  assert.equal(navigated(walk.result).navigation.farmlandLandings, undefined);
});

test("a target that moves before the landing is searched for without the permission first", async () => {
  // A perch three long, farmland on the ground round it.
  const cells: Record<string, FakeCell> = {};
  for (let x = -8; x <= 10; x++) for (let z = -8; z <= 8; z++) cells[`${x},62,${z}`] = "farmland";
  for (let x = 0; x <= 2; x++) for (let y = 62; y <= 64; y++) cells[`${x},${y},0`] = "stone";
  const { bot, clock } = farmBot(20, new Vec3(0.5, 65, 0.5), cells);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const events = routeEvents(runtime);
  let target = { x: 4, y: 63, z: 0 }, revision = "first";
  const goal: Goal = { resolve: (observation) => {
    const resolved = exactBlockGoal(target).resolve(observation);
    return resolved.kind === "active" ? { ...resolved, revision } : resolved;
  } };
  const stop = runtime.onEvent((event) => {
    if (event.kind === "step_started") { target = { x: -2, y: 63, z: 0 }; revision = "second"; }
  });
  const route = await clock.settle(runtime.navigate({ movements: createMovements(bot, { allowDigging: false, scaffolding: false }), goal }), 120_000);
  stop();
  assert.equal(route.status, "completed", JSON.stringify(route));
  assert.equal(count(events, "farmland_landing_opened"), 2);
});

test("a walk stopped between the two searches leaves the bot on its perch, and the next walk gets down", async () => {
  const { bot, clock } = perchOverFarmland(20);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const events = routeEvents(runtime);
  const navigate = createNavigateAction(bot, runtime);
  const runner = new ActionRunner();
  const stop = runtime.onEvent((event) => { if (event.kind === "farmland_landing_opened") runner.cancelActive("stop"); });
  const target = { x: 2, y: 63, z: 0, range: 0, dig: false, scaffold: false };
  const stopped = await clock.settle(runner.run(navigate, target), 120_000);
  stop();
  assert.equal(stopped.result.status, "cancelled");
  assert.equal(count(events, "search_started"), 1);
  assert.deepEqual(bot.entity.position, new Vec3(0.5, 65, 0.5));

  const next = await clock.settle(new ActionRunner().run(navigate, target), 120_000);
  assert.equal(next.result.status, "succeeded", errorOf(next.result));
  assert.match(formatNavigateResult(navigated(next.result)), CAME_DOWN);
});
