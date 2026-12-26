import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime, NavigationResult } from "../../navigation/index.js";
import type { Bot } from "mineflayer";
import { createMovements } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../world/protected-regions.js";
import { protectedRegion } from "../../test-support/protected-region.js";
import { createFakeBot, createFakeClock, type FakeCell } from "../../test-support/fake-bot/index.js";
import { parseNavigateRequest } from "./contract.js";
import { createNavigateAction, type NavigateDependencies } from "./navigate.js";
import { protectedGoal, stoppedWords } from "./target-words.js";

const fakeNavigation = { cancel: () => undefined, onEvent: () => () => {} } as unknown as NavigationRuntime;

/** A time-out of the search, as the navigation runtime reports it (`process-events.ts`): no path was found, and the search ran out. */
const TIMED_OUT: NavigationResult = {
  status: "stopped",
  reason: "search timed out after 2000 ms compute (limit 2000 ms); no path or usable partial route found; visited 113132 nodes, generated 191298; closest node was 0,60,0",
  calculationFailed: true,
  elapsedMs: 1,
} as NavigationResult;

/** The search ran out with no time-out: the same calculation failure, another reason (`describeCalculationFailure`). */
const NO_PATH: NavigationResult = {
  status: "stopped",
  reason: "no path found after 3 ms compute; visited 40 nodes, generated 90; closest node was 0,60,0",
  calculationFailed: true,
  elapsedMs: 1,
} as NavigationResult;

/** A bot standing at `feet` with the leg a navigate built for `goal`; `destination` is the leg's resolved destination. */
function timedOutLeg(feet: Vec3, goal: { x: number; y: number; z: number }, options: { range?: number; known?: boolean; cells?: Record<string, FakeCell> } = {}) {
  const { bot } = createFakeBot({ position: feet, groundY: 0, cells: options.cells });
  const request = parseNavigateRequest({ x: goal.x, y: goal.y, z: goal.z, range: options.range ?? 0 });
  return { bot, request, destination: options.known === false ? null : goal };
}

/**
 * A goal cell with air at its feet and stone at its head, on a stone floor one below: supported (the footing check
 * passes) and blocked by a dig of the head. `inside` puts the bot in the home box; else it stands 10 blocks east of it.
 */
function goalScene(options: { readonly inside?: boolean; readonly cells?: Record<string, FakeCell> } = {}) {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  const harness = createFakeBot({
    position: options.inside === false ? new Vec3(10.5, 64, 0.5) : new Vec3(0.5, 64, 0.5),
    groundY: 59,
    cells: { "0,61,0": "stone", ...options.cells },
    clock,
  });
  return { ...harness, clock };
}

/** A closed oak door half, `lower` or `upper`: a door cell needs no dig to walk through. */
function doorCell(half: "lower" | "upper"): FakeCell {
  return { name: "oak_door", properties: { half, open: false, powered: false } };
}

/** The home box, x -3 to 3 and y 60 to 66, that the bot stored itself (`owner` names who it is for). */
function homeOf(owner: string, extra: Partial<ProtectedRegion> = {}): ProtectedRegion {
  return protectedRegion({ regionId: 1, dimension: "overworld", owner, label: "home", min: { x: -3, y: 60, z: -3 }, max: { x: 3, y: 66, z: 3 }, ...extra });
}

function dependencies(run: NavigateDependencies["navigate"], movementOptions: unknown[] = []): NavigateDependencies {
  return {
    createMovements: ((_bot: Bot, options: unknown) => {
      movementOptions.push(options);
      return { name: "standard" };
    }) as unknown as typeof createMovements,
    navigate: run,
  };
}

for (const [name, region, expected] of [
  ["the bot's own home", (bot: { username: string }) => homeOf(bot.username), /^\[NAVIGATION_TARGET_PROTECTED\] Every cell within 0 of 0, 60, 0 needs a block dug in protected region #1 'home' \(owner TestBot\), which this walk may not dig\. Name a cell beside it or above its floor\.$/],
  ["a peer's region", () => homeOf("Tom", { peer: true, heldBy: "Tom" }), /^\[NAVIGATION_TARGET_PROTECTED\] .* needs a block dug in Tom's protected area 'home' \(owner Tom\), /],
] as const) {
  test(`a goal in ${name}, the bot outside it, is refused before any search, and the search is not called`, async () => {
    const { bot, clock } = goalScene({ inside: false });
    using _installed = clock.install();
    setProtectedRegionsProvider(bot, () => [region(bot)]);
    let searches = 0;
    const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
      searches += 1;
      return TIMED_OUT;
    }));
    const output = await clock.settle(new ActionRunner().run(action, { x: 0, y: 60, z: 0, range: 0 }), 5_000);
    assert.equal(output.result.status, "failed");
    assert.match("error" in output.result ? output.result.error : "", expected);
    assert.equal(searches, 0);
  });
}

test("a goal in the bot's own region is searched when the bot stands inside it, and a time-out ends with the words", async () => {
  const { bot, clock } = goalScene({ inside: true });
  using _installed = clock.install();
  setProtectedRegionsProvider(bot, () => [homeOf(bot.username)]);
  const options: unknown[] = [];
  let searches = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    searches += 1;
    return TIMED_OUT;
  }, options));
  const output = await clock.settle(new ActionRunner().run(action, { x: 0, y: 60, z: 0, range: 0 }), 60_000);
  assert.ok(searches > 0, "the search runs");
  const error = "error" in output.result ? output.result.error : "";
  assert.match(error, /^\[NAVIGATION_STOPPED\] .*; every cell in range needs a dig in protected region #1 'home' \(owner TestBot\)$/);
  // A time-out opens no region: the movement options carry no openRegions.
  for (const movement of options) assert.equal((movement as { openRegions?: unknown }).openRegions, undefined);
});

test("a goal inside both the bot's home and a peer's box is refused naming the peer, though the bot stands in its home", async () => {
  const { bot, clock } = goalScene({ inside: true });
  using _installed = clock.install();
  setProtectedRegionsProvider(bot, () => [homeOf(bot.username), homeOf("Tom", { peer: true, heldBy: "Tom", min: { x: -1, y: 60, z: -1 }, max: { x: 1, y: 66, z: 1 } })]);
  let searches = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    searches += 1;
    return TIMED_OUT;
  }));
  const output = await clock.settle(new ActionRunner().run(action, { x: 0, y: 60, z: 0, range: 0 }), 5_000);
  assert.match("error" in output.result ? output.result.error : "", /^\[NAVIGATION_TARGET_PROTECTED\].* Tom's protected area 'home'/);
  assert.equal(searches, 0);
});

test("open_own_plots: a goal over the bot's plot is not refused, a goal over a built box of its own is", async () => {
  const plot = { kind: "home" as const, centre: { x: 0, y: 60, z: 0 } };
  for (const [area, refused] of [[{ plot }, false], [{}, true]] as const) {
    const { bot } = goalScene({ inside: false });
    setProtectedRegionsProvider(bot, () => [homeOf(bot.username, area)]);
    const request = parseNavigateRequest({ x: 0, y: 60, z: 0, range: 0, open_own_plots: true });
    assert.equal(protectedGoal(bot, request) !== null, refused);
  }
});

// Each cell a goal needs but that holds nothing to dig: not refused.
const noDigCases: ReadonlyArray<readonly [string, Record<string, FakeCell>]> = [
  ["air at its head too", { "0,61,0": "air" }],
  ["flowing water in its feet cell", { "0,60,0": { name: "water", properties: { level: 1 } }, "0,61,0": "air" }],
  ["a closed door in its feet and head cells", { "0,60,0": doorCell("lower"), "0,61,0": doorCell("upper") }],
];
for (const [name, cells] of noDigCases) {
  test(`a goal with ${name} needs no dig: not refused`, async () => {
    const { bot } = goalScene({ inside: false, cells });
    setProtectedRegionsProvider(bot, () => [homeOf(bot.username)]);
    assert.equal(protectedGoal(bot, parseNavigateRequest({ x: 0, y: 60, z: 0, range: 0 })), null);
  });
}

test("a goal with no region, no y, or cells not loaded is not refused", async () => {
  const { bot } = goalScene({ inside: false });
  // The region covers x 500 too, so only the unloaded cell (not the box) can make the goal unrefused.
  setProtectedRegionsProvider(bot, () => [homeOf(bot.username, { min: { x: -3, y: -64, z: -3 }, max: { x: 600, y: 66, z: 3 } })]);
  assert.equal(protectedGoal(bot, parseNavigateRequest({ x: 0, z: 0, range: 0 })), null);
  assert.equal(protectedGoal(bot, parseNavigateRequest({ x: 500, y: 60, z: 0, range: 0 })), null);
  setProtectedRegionsProvider(bot, () => []);
  assert.equal(protectedGoal(bot, parseNavigateRequest({ x: 0, y: 60, z: 0, range: 0 })), null);
});

test("a goal with one open cell among its range is not refused: every cell must be blocked", async () => {
  const { bot } = goalScene({ inside: false });
  setProtectedRegionsProvider(bot, () => [homeOf(bot.username)]);
  assert.notEqual(protectedGoal(bot, parseNavigateRequest({ x: 0, y: 60, z: 0, range: 0 })), null);
  assert.equal(protectedGoal(bot, parseNavigateRequest({ x: 0, y: 60, z: 0, range: 1 })), null);
});

test("a goal between the bot's home and a peer's area, one cell in its own, is searched", async () => {
  const cells: Record<string, FakeCell> = {};
  for (let x = 0; x <= 2; x++) for (let y = 59; y <= 62; y++) for (let z = -1; z <= 1; z++) cells[`${x},${y},${z}`] = "stone";
  const { bot, clock } = goalScene({ inside: true, cells });
  using _installed = clock.install();
  bot.entity.position.set(-1.5, 60, 0.5);
  setProtectedRegionsProvider(bot, () => [
    homeOf(bot.username, { min: { x: -3, y: 58, z: -3 }, max: { x: 0, y: 66, z: 3 } }),
    homeOf("Tom", { regionId: 2, peer: true, heldBy: "Tom", min: { x: 1, y: 58, z: -3 }, max: { x: 3, y: 66, z: 3 } }),
  ]);
  let searches = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    searches += 1;
    return TIMED_OUT;
  }));
  const output = await clock.settle(new ActionRunner().run(action, { x: 1, y: 60, z: 0, range: 1 }), 60_000);
  assert.ok(searches > 0, "the search runs");
  assert.doesNotMatch("error" in output.result ? output.result.error : "", /NAVIGATION_TARGET_PROTECTED/);
});

test("a completed route from inside the own home succeeds with no dig words", async () => {
  const { bot, clock } = goalScene({ inside: true });
  using _installed = clock.install();
  setProtectedRegionsProvider(bot, () => [homeOf(bot.username)]);
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    // The route walks the bot down to the goal (its own region opened), then reports completion.
    bot.entity.position.set(0.5, 60, 0.5);
    return { status: "completed", elapsedMs: 1 } as NavigationResult;
  }));
  const output = await clock.settle(new ActionRunner().run(action, { x: 0, y: 60, z: 0, range: 0 }), 5_000);
  assert.equal(output.result.status, "succeeded");
  assert.doesNotMatch(JSON.stringify(output.result), /needs a dig/);
});

// The height is said only once it is more than the way across or the range: the boundary is each side of the bound.
// The bot stands at y 100 in each row; the goal's height and across say the rest.
const HEIGHT_BOUNDS: ReadonlyArray<readonly [string, { x: number; y: number; z: number }, number, string]> = [
  ["40 below and 40 across: not more than the way across", { x: 40, y: 60, z: 0 }, 0, ""],
  ["41 below and 40 across: more than the way across", { x: 40, y: 59, z: 0 }, 0, " The target is 41 blocks below you and 40 across: most of the way is down."],
  ["5 below and the range 5: not more than the range", { x: 0, y: 95, z: 0 }, 5, ""],
  ["6 below and the range 5: more than the range", { x: 0, y: 94, z: 0 }, 5, " The target is 6 blocks below you and 0 across: most of the way is down."],
  ["51 below and 1 across: most of the way is down", { x: 1, y: 49, z: 0 }, 0, " The target is 51 blocks below you and 1 across: most of the way is down."],
  ["51 above and 40 across: most of the way is up", { x: 40, y: 151, z: 0 }, 0, " The target is 51 blocks above you and 40 across: most of the way is up."],
];
for (const [name, goal, range, expected] of HEIGHT_BOUNDS) {
  test(`a time-out with ${name}`, () => {
    const leg = timedOutLeg(new Vec3(0, 100, 0), goal, { range });
    assert.equal(stoppedWords(leg, TIMED_OUT), expected);
  });
}

test("a search that found no path, not timed out, says no height although the target is far below", () => {
  const leg = timedOutLeg(new Vec3(0, 111, 0), { x: 1, y: 60, z: 0 });
  assert.equal(stoppedWords(leg, NO_PATH), "");
});

test("a route with no known destination says no height", () => {
  const leg = timedOutLeg(new Vec3(0, 111, 0), { x: 1, y: 60, z: 0 }, { known: false });
  assert.equal(stoppedWords(leg, TIMED_OUT), "");
});

test("a time-out with a protected goal says the dig words only, not the height", () => {
  const cells: Record<string, FakeCell> = { "0,60,0": "stone", "0,61,0": "stone" };
  const leg = timedOutLeg(new Vec3(0, 111, 0), { x: 0, y: 60, z: 0 }, { cells });
  setProtectedRegionsProvider(leg.bot, () => [homeOf(leg.bot.username)]);
  assert.equal(stoppedWords(leg, TIMED_OUT), "; every cell in range needs a dig in protected region #1 'home' (owner TestBot)");
});
