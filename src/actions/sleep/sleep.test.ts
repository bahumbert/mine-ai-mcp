import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { type NavigationRuntime, createMovements, createNavigationRuntime, nearGoal } from "../../navigation/index.js";
import type { FakeCell, FakeHarness } from "../../test-support/fake-bot/index.js";
import { fill } from "../../test-support/home-house.js";
import { parseSleepRequest, sleepOutcomes } from "./contract.js";
import { formatSleepResult } from "./sleep-format.js";
import { executeSleep } from "./sleep.js";
import { BED, DAY, HEAD_OFFSETS, RATES, SETTLE_MS, beforeAction, bedCells, fakeNavigation, leftNothing, night, oneSleep, sleepOnce, sleeper } from "./sleep-fixtures.test.js";
import { bedSeenFromHere, inBedClickRange } from "./bed-walk.js";
import { blockUses, bedPlacingBot, walkToPlacedBed } from "./sleep-placing-fixtures.test.js";

test("finds the bed in the diagonal section missed during the run 12 underground return", async () => {
  const bedPos = new Vec3(80, 66, 135);
  const h = sleeper({ position: { x: 71.51, y: 38, z: 144.49 }, cells: bedCells("white_bed", bedPos) });
  using _installed = h.clock.install();
  const navigation = {
    ...fakeNavigation,
    navigate: async () => {
      h.bot.entity.position = bedPos.offset(-1, 0, 0);
      return { status: "completed", elapsedMs: 0 };
    },
  } as NavigationRuntime;

  const result = await h.clock.settle(executeSleep(h.bot, navigation, {}), 60_000);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.deepEqual(result.sleep?.bedPosition, { x: 80, y: 66, z: 135 });
});

test("parses sleep requests with zero arguments and rejects unknown keys", () => {
  assert.deepEqual(parseSleepRequest({}), {});
  assert.deepEqual(parseSleepRequest(undefined), {});
  assert.throws(() => parseSleepRequest({ unexpected: 123 }));
});

test("refuses to sleep in the Nether or the End to avoid explosions", async () => {
  const h = sleeper({ dimension: "the_nether" });
  using _installed = h.clock.install();
  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 1_000);

  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.equal(result.error, sleepOutcomes.dimensionUnsafe);
  }
});

test("refuses if no bed is nearby and none is in inventory, advising wool and wood", async () => {
  const h = sleeper();
  using _installed = h.clock.install();
  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.equal(result.error, sleepOutcomes.noBedFound);
  }
});

test("skips occupied beds and chooses an unoccupied one", async () => {
  // The taken bed lies west of the free one, so the nearest-first scan meets its halves, then the free bed's foot at 3,64,0.
  const h = sleeper({
    server: { timeOfDay: 15_000 },
    cells: { ...bedCells("red_bed", new Vec3(2, 64, 0), { facing: "west", occupied: true }), ...bedCells("blue_bed", new Vec3(3, 64, 0)) },
  });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 60_000);

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.sleep?.bedPosition, { x: 3, y: 64, z: 0 });
  assert.equal(result.sleep?.morning, true);
});

test("sets respawn point during daytime when night sleep is unavailable", async () => {
  const bedPos = new Vec3(2, 64, 0);
  const h = sleeper({ server: { timeOfDay: DAY }, cells: bedCells("white_bed", bedPos) });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "succeeded");
  assert.equal(blockUses(h), 1, "the bed was used: the server's block_place");
  assert.equal(result.sleep?.respawnSet, true);
  assert.equal(result.sleep?.morning, false);
  assert.equal(result.sleep?.asleep, false);
  assert.equal(result.sleep?.timeOfDay, 6000);
  assert.equal(result.sleep?.ticksUntilNight, 6542);
  assert.equal(result.sleep?.minutesUntilNight, 6542 / 20 / 60);
  assert.equal(result.sleep?.observation, sleepOutcomes.daytimeRespawnSet(6000));
  assert.equal(result.sleep?.warning, "No bed remains in inventory; the white_bed at 2,64,0 stays where it is.");
  const markdown = formatSleepResult(result);
  assert.match(markdown, /Respawn point set at the bed/);
  assert.match(markdown, /Respawn set: true/);
  assert.match(markdown, /Ticks until night: 6542/);
  assert.match(markdown, /Time until night at 20 ticks\/second: 5\.45 minutes/);
  assert.match(markdown, /Bed: `2, 64, 0`/);
  assert.match(markdown, /Bed reminder/);
  assert.doesNotMatch(markdown, /collect_block/, "the reminder names no collect_block request: the take-back is the action's own");
});

test("does not warn when another bed remains in inventory", async () => {
  const h = sleeper({ server: { timeOfDay: DAY }, carried: { cyan_bed: 1 }, cells: bedCells("white_bed", new Vec3(1, 64, 0)) });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.warning, undefined);
  assert.doesNotMatch(formatSleepResult(result), /Bed reminder/);
});

test("does not claim a daytime respawn point when activation is rejected", async () => {
  const h = sleeper({
    server: { timeOfDay: DAY },
    cells: bedCells("white_bed", new Vec3(2, 64, 0)),
  });
  using _installed = h.clock.install();
  // The use's send step (`_sendBlockUse`) is the one the bed use reaches after its look.
  (h.bot as unknown as { _sendBlockUse: () => void })._sendBlockUse = () => { throw new Error("server refused interaction"); };

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "failed");
  assert.equal(result.sleep?.respawnSet, false);
  if (result.status === "failed") {
    assert.equal(result.error, sleepOutcomes.respawnRejected("server refused interaction"));
  }
});

test("sleeps through the night and wakes up in the morning", async () => {
  const h = sleeper({
    server: { timeOfDay: 15_000 },
    // Bob is awake, so the server keeps the night: the morning comes by an operator's time set at the test's tick.
    // Camera watches in spectator mode: it sleeps nowhere, so it is in neither the answer nor the report.
    players: { Alice: { sleeping: true }, Bob: { sleeping: false }, Carol: {}, Camera: { gamemode: 3 } },
    cells: bedCells("red_bed", new Vec3(2, 64, 0)),
  });
  using _installed = h.clock.install();

  const execution = executeSleep(h.bot, fakeNavigation, {});
  await h.clock.advance(2_000);
  assert.equal(h.bot.isSleeping, true);
  h.server.setDayTime(24_000);
  const result = await h.clock.settle(execution, 30_000);

  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.morning, true);
  assert.equal(result.sleep?.timeOfDay, 0);
  assert.equal(result.sleep?.respawnSet, true);
  assert.equal(result.sleep?.observation, sleepOutcomes.sleptMorning);
  assert.deepEqual(result.sleep?.otherPlayers, [
    { username: "Alice", sleepState: "sleeping" },
    { username: "Bob", sleepState: "awake" },
    { username: "Carol", sleepState: "unknown" },
  ]);
  const markdown = formatSleepResult(result);
  assert.match(markdown, /Alice: sleeping/);
  assert.match(markdown, /Bob: awake/);
  assert.match(markdown, /Carol: sleep state unknown/);
  assert.doesNotMatch(markdown, /Camera/);
});

test("reports an observed nearby hostile instead of Mineflayer's generic sleep timeout", async () => {
  const h = sleeper({
    cells: bedCells("white_bed", new Vec3(2, 64, 0)),
    entities: { 17: { name: "zombie", position: new Vec3(4.5, 64, 1) } },
  });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "failed");
  assert.equal(blockUses(h), 0, "no sleep was tried");
  if (result.status === "failed") {
    assert.match(result.error, /^\[BED_HOSTILES_NEARBY\]/);
    assert.match(result.error, /zombie \(2\.69 blocks\)/);
    assert.equal(result.sleep?.nearbyHostiles?.[0]?.name, "zombie");
  }
  assert.match(formatSleepResult(result), /Nearby hostile mobs/);
  assert.match(formatSleepResult(result), /`4, 64, 1`/);
});

// Sight scenes: the bot at (0,64,0), the bed's foot at (2,64,0) and its head at (2,64,1), facing south.
const HIDDEN_FOOT = new Vec3(2, 64, 0);
const SEEING_SPOT = new Vec3(3.5, 64, 0.5);

/** A stone wall at x 1 between the bot and the bed: no spot the bot stands on sees the bed. */
function behindWall(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  fill(cells, "stone", [1, 64, -3], [1, 66, 3]);
  return { ...cells, ...bedCells(BED, HIDDEN_FOOT, { facing: "south" }) };
}

/** The bed walled in on every side and under stone, the bot's own cell open: no standing place in reach sees it. */
function sealedBed(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  fill(cells, "stone", [-10, 64, -10], [10, 72, 10]);
  cells["0,64,0"] = "air";
  cells["0,65,0"] = "air";
  return { ...cells, ...bedCells(BED, HIDDEN_FOOT, { facing: "south" }) };
}

/** `behindWall` with the wall going on to z -8 and 8: a walk round it many times the straight line to the bed. */
function longWall(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = behindWall();
  fill(cells, "stone", [1, 64, -8], [1, 66, 8]);
  return cells;
}

/** A roofed room, the bed against its west wall and an open doorway in its east wall; the bot stands outside the west wall. */
function house(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  fill(cells, "stone", [1, 64, -3], [6, 66, 3]);
  fill(cells, "air", [2, 64, -2], [5, 65, 2]);
  cells["6,64,0"] = "air";
  cells["6,65,0"] = "air";
  return { ...cells, ...bedCells(BED, HIDDEN_FOOT, { facing: "south" }) };
}

/** Stone all round the bed, foot 2,64,0 and head 3,64,0: a corridor from the bot to the one cell past the head, which alone sees the bed. */
function niche(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  fill(cells, "stone", [-3, 64, -3], [8, 66, 6]);
  for (const [x, z] of [[0, 0], [0, 1], [0, 2], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [4, 2], [4, 1], [4, 0]] as const) {
    cells[`${x},64,${z}`] = "air";
    cells[`${x},65,${z}`] = "air";
  }
  return { ...cells, ...bedCells(BED, HIDDEN_FOOT, { facing: "east" }) };
}

/** A navigation whose walk ends only when it is stopped or cancelled; `onWalk` runs as it starts. */
function hungRoute(onWalk: () => void = () => {}): NavigationRuntime {
  return {
    ...fakeNavigation,
    navigate: ({ stopSignal, signal }: { stopSignal?: AbortSignal; signal?: AbortSignal }) =>
      new Promise((resolve, reject) => {
        stopSignal?.addEventListener("abort", () => resolve({ status: "stopped", reason: String(stopSignal.reason), elapsedMs: 0 }), { once: true });
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        onWalk();
      }),
  } as unknown as NavigationRuntime;
}

/** A navigation that records each walk; the bot then stands at `to` (null: it stays). */
function walking(h: FakeHarness, to: Vec3 | null) {
  const walks = { requests: [] as { goal: unknown; stopSignal?: AbortSignal }[] };
  const navigation = {
    ...fakeNavigation,
    navigate: async (request: { goal: unknown; stopSignal?: AbortSignal }) => {
      walks.requests.push(request);
      if (to) h.bot.entity.position = to;
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  return { navigation, walks };
}

for (const tps of RATES) {
  // The real route: it stops at the first spot that sees the bed, which must also be one the bed is used from. The walk
  // round is many times the straight line to the bed, so it has a tick budget of its own.
  const south = new Vec3(2, 64, 1);
  const rows = [["a short wall", behindWall(), south], ["a long wall", longWall(), south], ["its house wall", house(), south],
    ["stone that leaves only its other half open", niche(), new Vec3(3, 64, 0)]] as const;
  for (const [where, cells, head] of rows) {
    test(`a bed behind ${where} is walked round to, seen and used, at ${tps} tps`, async () => {
      const h = night(tps, { cells });
      let clickedFrom: Vec3 | null = null;
      let seenAtClick = false;
      h.server.onPacket("block_place", () => {
        clickedFrom ??= h.bot.entity.position.floored();
        seenAtClick = bedSeenFromHere(h.bot, h.bot.blockAt(HIDDEN_FOOT)!);
      });

      const result = await oneSleep(h);

      assert.equal(result.status, "succeeded", JSON.stringify(result));
      assert.equal(seenAtClick, true, `the bed is in sight from the click at ${clickedFrom}`);
      assert.ok(clickedFrom && inBedClickRange(clickedFrom, head), `clicked from the click range of ${head}: ${clickedFrom}`);
    });
  }

  // A route that never ends: the sight walk's own deadline ends it, and the answer says that and not that a wall hides the bed.
  for (const [server, cause] of [["running", /Bed walk exceeded \d+ server ticks/], ["stopped", /Bed walk real-time backstop expired/]] as const) {
    test(`a walk to a hidden bed that never ends is cut with its deadline as the reason, the server ${server}, at ${tps} tps`, async () => {
      const h = sleeper({ server: { ticksPerSecond: tps }, cells: behindWall() });
      using _installed = h.clock.install();
      createMovements(h.bot); // The dig planner's cache listens for the bot's life from the first movements built.
      const started = beforeAction(h);
      if (server === "stopped") h.server.stop();

      const result = await h.clock.settle(executeSleep(h.bot, hungRoute(), {}), SETTLE_MS);

      assert.match(result.status === "failed" ? result.error : "", /^\[BED_UNREACHABLE\]/, JSON.stringify(result));
      assert.match(result.status === "failed" ? result.error : "", cause);
      assert.doesNotMatch(result.status === "failed" ? result.error : "", /behind a wall/);
      assert.equal(blockUses(h), 0, "no use sent");
      leftNothing(h, started, "after the cut walk");
    });
  }

  test(`a cancel during the walk to a hidden bed throws its reason, with no use and nothing left, at ${tps} tps`, async () => {
    const h = sleeper({ server: { ticksPerSecond: tps }, cells: behindWall() });
    using _installed = h.clock.install();
    const owner = new AbortController();
    const reason = new Error("hunger reflex");
    createMovements(h.bot);
    const started = beforeAction(h);

    await assert.rejects(h.clock.settle(executeSleep(h.bot, hungRoute(() => owner.abort(reason)), {}, owner.signal), SETTLE_MS), (cause) => cause === reason);

    assert.equal(blockUses(h), 0, "no use sent");
    leftNothing(h, started, "cancel during the walk");
  });

  test(`by day a hidden bed in reach is named with what hides it and the step to it, not walked to or used, at ${tps} tps`, async () => {
    const h = sleeper({ server: { ticksPerSecond: tps, timeOfDay: DAY }, cells: behindWall() });
    using _installed = h.clock.install();
    const { navigation, walks } = walking(h, SEEING_SPOT);

    const result = await h.clock.settle(executeSleep(h.bot, navigation, {}), SETTLE_MS);

    const error = result.status === "failed" ? result.error : "";
    assert.match(error, /^\[BED_OUT_OF_REACH_BY_DAY\].*stands at 2,64,0, .*behind blocks from where you stand/, JSON.stringify(result));
    assert.match(error, /navigate to 2,64,0 so that nothing stands between you and it, then call sleep again/);
    assert.equal(walks.requests.length, 0, "no walk");
    assert.equal(blockUses(h), 0, "no use");
  });

  test(`the next navigation after a sealed bed's refusal runs to completion, at ${tps} tps`, async () => {
    const h = night(tps, { cells: { ...sealedBed(), "-1,64,0": "air", "-1,65,0": "air" } });
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const refused = await sleepOnce(h, navigation);
    assert.equal(refused.status, "failed", JSON.stringify(refused));

    const next = await h.clock.settle(navigation.navigate({ movements: createMovements(h.bot), goal: nearGoal({ x: -1, y: 64, z: 0 }, 0), timeoutMs: 30_000 }), 60_000);

    assert.equal(next.status, "completed", JSON.stringify(next));
    assert.equal(h.bot.entity.position.floored().x, -1);
  });

  test(`a carried bed is placed rather than a hidden bed in reach being used, at ${tps} tps`, async () => {
    const { h, state } = bedPlacingBot(undefined, true, { server: { ticksPerSecond: tps }, cells: behindWall() });
    using _installed = h.clock.install();

    const result = await h.clock.settle(executeSleep(h.bot, walkToPlacedBed(h, state), {}), SETTLE_MS);

    assert.equal(state.placements, 1, "the carried bed is placed: the hidden bed is not used from where the bot stands");
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    // The use reports the half of the placed bed the game gave it: the foot, or the head over it.
    const used = result.sleep?.bedPosition;
    const placedCells = [state.placedAt!, state.placedAt!.plus(HEAD_OFFSETS[state.facing])];
    assert.ok(used && placedCells.some((cell) => cell.equals(new Vec3(used.x, used.y, used.z))), `the used bed is the placed one: ${JSON.stringify(used)}`);
  });

  test(`a bed no spot sees is not walked to or used: BED_UNREACHABLE with its reason, at ${tps} tps`, async () => {
    const h = sleeper({ server: { ticksPerSecond: tps }, cells: sealedBed() });
    using _installed = h.clock.install();
    const { navigation, walks } = walking(h, SEEING_SPOT);
    const started = beforeAction(h);

    const result = await h.clock.settle(executeSleep(h.bot, navigation, {}), SETTLE_MS);

    assert.equal(result.status, "failed", JSON.stringify(result));
    if (result.status === "failed") {
      assert.match(result.error, /^\[BED_UNREACHABLE\]/);
      assert.match(result.error, /the bed is behind a wall from every spot reached/);
    }
    assert.equal(blockUses(h), 0, "no use sent");
    assert.equal(walks.requests.length, 0, "no walk: no spot the bot can reach sees the bed");
    leftNothing(h, started, "after the sealed bed");
  });
}

// A floor or a ceiling hides a bed as a wall does; each bed here lies 2.8 blocks away, within use distance.
const UNDER_FLOOR = bedCells(BED, new Vec3(2, 62, 0), { facing: "south" });
const OVER_CEILING: Record<string, FakeCell> = bedCells(BED, new Vec3(2, 66, 0), { facing: "south" });
fill(OVER_CEILING, "stone", [1, 65, -1], [3, 65, 2]);

for (const tps of RATES) {
  for (const [where, cells] of [["under the floor", UNDER_FLOOR], ["over a ceiling", OVER_CEILING]] as const) {
    test(`a bed ${where} is not used from where the bot stands: BED_UNREACHABLE, at ${tps} tps`, async () => {
      const h = sleeper({ server: { ticksPerSecond: tps }, cells });
      using _installed = h.clock.install();
      const { navigation } = walking(h, null);

      const result = await h.clock.settle(executeSleep(h.bot, navigation, {}), SETTLE_MS);

      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.match(result.status === "failed" ? result.error : "", /^\[BED_UNREACHABLE\]/);
      assert.equal(blockUses(h), 0, "no use sent");
    });
  }
}

test("a sealed bed with a carried bed and no safe site is refused as BED_NO_SAFE_ZONE, with no use", async () => {
  const h = sleeper({ carried: { cyan_bed: 1 }, cells: sealedBed() });
  using _installed = h.clock.install();
  const { navigation, walks } = walking(h, SEEING_SPOT);

  const result = await h.clock.settle(executeSleep(h.bot, navigation, {}), SETTLE_MS);

  assert.equal(result.status, "failed", JSON.stringify(result));
  if (result.status === "failed") assert.match(result.error, /^\[BED_NO_SAFE_ZONE\]/);
  assert.equal(blockUses(h), 0, "no use sent");
  assert.equal(walks.requests.length, 0, "no walk");
});

test("a cancel during the look at a bed sends no use", async () => {
  const owner = new AbortController();
  const reason = new Error("hunger reflex");
  // The cancel lands as the look at the bed starts; the look itself is done at once (the bot already faces the bed). Mineflayer's
  // own look inside `bot.sleep` would then send the use after the cancel.
  const h = sleeper({ cells: bedCells(BED, HIDDEN_FOOT, { facing: "south" }), overrides: { lookAt: () => { owner.abort(reason); return Promise.resolve(); } } });
  using _installed = h.clock.install();
  const started = beforeAction(h);

  await assert.rejects(h.clock.settle(executeSleep(h.bot, fakeNavigation, {}, owner.signal), SETTLE_MS), (cause) => cause === reason);
  assert.equal(blockUses(h), 0, "no use sent after the cancel");
  leftNothing(h, started, "cancel during the look");
});
