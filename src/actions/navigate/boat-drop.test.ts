import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime, type NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot, createFakeClock, type FakeCell, type FakeHarness, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { deepWaterOnTheWay } from "./boat-crossing.js";
import { boatDropColumns, dropIntoWaterForBoat, type DropColumn } from "./boat-drop.js";
import { parseNavigateRequest, type NavigateResult } from "./contract.js";
import { createNavigateAction, type NavigateDependencies } from "./navigate.js";

interface LakeOptions {
  /** Cells set over the lake's (a column's stone, a flowing cell). */
  readonly cells?: Record<string, FakeCell>;
  /** Items carried (a boat for the crossing). */
  readonly carried?: Record<string, number>;
  /** The lake's last water column; the far shore starts one past it. */
  readonly lakeEnd?: number;
  /** The bridge's stone level; the bot stands one above it. */
  readonly bridgeY?: number;
  /** Move the body by Mineflayer's physics (a real planner's walk). */
  readonly physics?: boolean;
  readonly ticksPerSecond?: number;
}

/** A lake of deep water (x 0 to `lakeEnd`, z -5 to 5, surface -53, stone under it) with a stone bridge over its west end. */
function lakeHarness({ cells = {}, carried, lakeEnd = 22, bridgeY = -42, physics, ticksPerSecond }: LakeOptions = {}): FakeHarness {
  const lake: Record<string, FakeCell> = {};
  for (let x = -4; x <= lakeEnd + 4; x += 1) for (let z = -8; z <= 8; z += 1) lake[`${x},-61,${z}`] = "stone";
  for (let x = 0; x <= lakeEnd; x += 1) for (let z = -5; z <= 5; z += 1) for (let y = -60; y <= -53; y += 1) lake[`${x},${y},${z}`] = "water";
  for (let x = 0; x <= 3; x += 1) lake[`${x},${bridgeY},0`] = "stone";
  return createFakeBot({
    clock: createFakeClock({ mode: "mocked" }),
    position: new Vec3(2.5, bridgeY + 1, 0.5),
    groundY: null,
    carried,
    cells: { ...lake, ...cells },
    simulatePhysics: physics,
    server: { ticksPerSecond },
  });
}

const bridgeOverLake = (options: LakeOptions = {}) => lakeHarness(options).bot;

/** The bridge tip, twelve blocks over the lake: the feet cell is twelve above its surface. */
const TIP = new Vec3(2.5, -41, 0.5);
const FAR = { x: 37, z: 0 };
const REQUEST = parseNavigateRequest({ x: 37, y: -37, z: 0, range: 2, dig: false, scaffold: false });

/** The ring a column is on, round the feet's cell (2, 0) of the tip. */
const tipRing = (column: DropColumn) => Math.max(Math.abs(column.x - 2), Math.abs(column.z));

/** A walk stub that records each target and answers the given status. */
function recordingWalk(answer: (index: number) => "succeeded" | "failed") {
  const targets: { x: number; y: number; z: number; range: number }[] = [];
  const walk = async (request: { x: number; y: number | null; z: number; range: number }) => {
    targets.push({ x: request.x, y: request.y ?? NaN, z: request.z, range: request.range });
    return { status: answer(targets.length - 1) } as unknown as NavigateResult;
  };
  return { targets, walk };
}

test("the drop columns are over the lake at its surface, the nearest ring first", () => {
  const bot = bridgeOverLake();
  const water = deepWaterOnTheWay(bot, TIP, FAR);
  assert.ok(water);
  const columns = boatDropColumns(bot, TIP, water);
  assert.ok(columns.length > 0);
  assert.ok(columns.every((column) => column.y === -53 && column.x >= 0 && column.x <= 22 && Math.abs(column.z) <= 5));
  // Ring 1 round the feet (2, 0) is the first ring with a column the fall reaches: no bridge cell is one.
  assert.equal(tipRing(columns[0]!), 1);
  assert.ok(columns.every((column) => !(column.x === 3 && column.z === 0)), "the bridge's own cell is no column");
});

/** The water of column (1, -1), ring 1, made something no fall goes into. */
function noDropCells(): Array<[string, Record<string, FakeCell>]> {
  const flowing = { name: "water", properties: { level: 1 } };
  // From the surface down only: the fall through the air is read, its landing is not.
  const unloaded: Record<string, FakeCell> = {};
  for (let y = -61; y <= -53; y += 1) unloaded[`1,${y},-1`] = "void";
  return [
    ["stone under one water cell", { "1,-54,-1": "stone" }],
    ["water only two cells deep", { "1,-55,-1": "stone" }],
    ["flowing water, though it reads as deep open water", { "1,-53,-1": flowing, "1,-54,-1": flowing }],
    ["cells not loaded", unloaded],
  ];
}

for (const [name, cells] of noDropCells()) {
  test(`a column with ${name} is no drop, the one beside it is`, () => {
    const bot = bridgeOverLake({ cells });
    const water = deepWaterOnTheWay(bot, TIP, FAR);
    assert.ok(water);
    const columns = boatDropColumns(bot, TIP, water);
    assert.ok(!columns.some((column) => column.x === 1 && column.z === -1));
    assert.ok(columns.some((column) => column.x === 2 && column.z === -1));
  });
}

test("looking for drop columns leaves no listener on the bot", () => {
  const bot = bridgeOverLake();
  const water = deepWaterOnTheWay(bot, TIP, FAR);
  assert.ok(water);
  const added = listenersAddedSince(bot);
  assert.ok(boatDropColumns(bot, TIP, water).length > 0);
  for (const event of ["blockUpdate", "chunkColumnLoad", "chunkColumnUnload"]) assert.equal(added(event), 0, event);
});

test("deep open water at another height than the sea's surface is no drop", () => {
  // A pool nine by nine, three deep, two below the lake's surface, west of the lake and within the rings.
  const pool: Record<string, FakeCell> = {};
  for (let x = -10; x <= -2; x += 1) for (let z = -4; z <= 4; z += 1) for (let y = -57; y <= -55; y += 1) pool[`${x},${y},${z}`] = "water";
  const bot = bridgeOverLake({ cells: pool });
  const water = deepWaterOnTheWay(bot, TIP, FAR);
  assert.ok(water);
  const columns = boatDropColumns(bot, TIP, water);
  assert.ok(columns.length > 0);
  assert.deepEqual(columns.filter((column) => column.y !== -53), []);
});

test("no drop columns when the deep water starts more than 12 blocks across", () => {
  const bot = bridgeOverLake();
  const water = deepWaterOnTheWay(bot, TIP, FAR);
  assert.ok(water);
  // 12.5 blocks from the water's start: the rings would reach it, so only the reach limit keeps the list empty.
  assert.deepEqual(boatDropColumns(bot, new Vec3(water.start.x - 12.5, -41, water.start.z), water), []);
  // 11.5 blocks: the same feet are in reach.
  assert.ok(boatDropColumns(bot, new Vec3(water.start.x - 11.5, -41, water.start.z), water).length > 0);
});

test("the first drop walk to a column that answers succeeded is the only walk: target is the surface cell, range 1", async () => {
  const bot = bridgeOverLake();
  const water = deepWaterOnTheWay(bot, TIP, FAR);
  assert.ok(water);
  const { targets, walk } = recordingWalk(() => "succeeded");
  const landed = await dropIntoWaterForBoat(bot, REQUEST, walk, water, undefined);
  assert.equal(landed?.status, "succeeded");
  assert.equal(targets.length, 1);
  assert.deepEqual([targets[0]!.y, targets[0]!.range], [-53, 1]);
});

test("every drop walk refused with no move: each column of the nearest ring is tried once, then null", async () => {
  const bot = bridgeOverLake();
  const water = deepWaterOnTheWay(bot, TIP, FAR);
  assert.ok(water);
  const ringOne = boatDropColumns(bot, TIP, water).filter((column) => tipRing(column) === 1);
  // The nine cells of ring 1 less the three over the bridge's stone (z 0), whose fall is blocked: six columns.
  assert.equal(ringOne.length, 6);
  const { targets, walk } = recordingWalk(() => "failed");
  assert.equal(await dropIntoWaterForBoat(bot, REQUEST, walk, water, undefined), null);
  assert.equal(targets.length, ringOne.length);
  assert.ok(targets.every((target) => tipRing({ x: target.x, y: target.y, z: target.z }) === 1), "no walk leaves ring 1");
});

for (const [when, expected] of [["before", 0], ["during", 1]] as const) {
  test(`an abort ${when} a drop walk throws, after ${expected} walk`, async () => {
    const bot = bridgeOverLake();
    const water = deepWaterOnTheWay(bot, TIP, FAR);
    assert.ok(water);
    const controller = new AbortController();
    if (when === "before") controller.abort(new Error("cancelled"));
    let walks = 0;
    const walk = async () => {
      walks += 1;
      controller.abort(new Error("cancelled"));
      return { status: "failed" } as unknown as NavigateResult;
    };
    await assert.rejects(dropIntoWaterForBoat(bot, REQUEST, walk, water, controller.signal), /cancelled/u);
    assert.equal(walks, expected);
  });
}

// The navigate action on the bridge tip: the planner's first call is the route, which stops; each later call is one drop walk.
const fakeNavigation = { cancel: () => undefined, onEvent: () => () => {} } as unknown as NavigationRuntime;
const navigateDeps = (run: NavigateDependencies["navigate"]): NavigateDependencies => ({
  createMovements: (() => ({ name: "standard" })) as unknown as NavigateDependencies["createMovements"],
  navigate: run,
});

/** The far shore as the scene has it: fifteen columns past the lake, one block up per x, the last one's top at -40 (footing for the target). */
function farShore(lakeEnd = 22): Record<string, FakeCell> {
  const shore: Record<string, FakeCell> = {};
  for (let x = lakeEnd + 1; x <= lakeEnd + 15; x += 1) {
    const top = -54 + (x - lakeEnd - 1);
    for (let z = -4; z <= 4; z += 1) for (let y = -61; y <= top; y += 1) shore[`${x},${y},${z}`] = "stone";
  }
  return shore;
}

test("a route stopped on a bridge tip with a boat carried makes the drop walks, then says no shore when all are refused", async () => {
  const bot = bridgeOverLake({ carried: { oak_boat: 1 }, cells: farShore() });
  let calls = 0;
  const action = createNavigateAction(bot, fakeNavigation, navigateDeps(async () => {
    calls += 1;
    return { status: calls === 1 ? "stopped" : "failed", reason: "no path found", elapsedMs: 5 } as never;
  }));
  const output = await new ActionRunner().run(action, { x: 37, y: -37, z: 0, range: 2 });
  assert.ok(calls > 1, "the route, then drop walks");
  assert.equal(output.result.status, "failed");
  assert.match("error" in output.result ? String(output.result.error) : "", /no shore at the water's level/u);
});

test("a drop walk that moves the bot and fails: the refusal says where the bot is now, after one walk", async () => {
  const bot = bridgeOverLake({ carried: { oak_boat: 1 }, cells: farShore() });
  let calls = 0;
  const action = createNavigateAction(bot, fakeNavigation, navigateDeps(async () => {
    calls += 1;
    if (calls > 1) bot.entity.position.set(5.5, -41, 0.5);
    return { status: calls === 1 ? "stopped" : "failed", reason: "no path found", elapsedMs: 5 } as never;
  }));
  const output = await new ActionRunner().run(action, { x: 37, y: -37, z: 0, range: 2 });
  assert.equal(calls, 2, "the route, then the first drop walk; the ring is not tried from the old place");
  assert.ok("navigation" in output.result, "a refusal after a drop walk carries its navigation record");
  assert.deepEqual([output.result.navigation.end.x, output.result.navigation.end.z], [5.5, 0.5]);
});

interface WalksOptions {
  /** The walk before any boat is put in lands here, in the water (a drop walk). */
  readonly landing?: Vec3;
  /** Told the number of each walk before it answers (to stop the navigate, or move the bot). */
  readonly onWalk?: (walk: number) => void;
}

/**
 * The walks of a navigate as the planner answers them: the asked route stops; a walk before any boat is put in is a
 * drop into the water at `landing`; one after it arrives at the far shore. `putFrom` is the feet's height at each use
 * of the boat.
 */
function walks(harness: FakeHarness, lakeEnd: number, { landing, onWalk }: WalksOptions = {}) {
  const run = { count: 0, putFrom: [] as number[] };
  const { bot, server } = harness;
  server.onPacket("use_item", () => void run.putFrom.push(Math.floor(bot.entity.position.y)));
  const navigate: NavigateDependencies["navigate"] = async () => {
    run.count += 1;
    onWalk?.(run.count);
    if (run.count === 1) return { status: "stopped", reason: "no path found", elapsedMs: 5 } as never;
    if (run.putFrom.length === 0 && landing !== undefined) walkedTo(harness, landing, true);
    else walkedTo(harness, new Vec3(lakeEnd + 15.5, -39, 0.5), false);
    return { status: "completed", elapsedMs: 5 } as never;
  };
  return { run, navigate };
}

/** Where a walk left the bot: the client's position and the server's, swimming or on its feet. */
function walkedTo({ bot, server }: FakeHarness, spot: Vec3, swimming: boolean): void {
  bot.entity.position.set(spot.x, spot.y, spot.z);
  server.setServerPosition(bot.entity.id, bot.entity.position);
  Object.assign(bot.entity, { onGround: !swimming, isInWater: swimming });
}

/** Column (1, -1) of the lake, ring 1 round the tip: the drop walk's first target. */
const LANDING = new Vec3(1.5, -53, -0.5);

/** One navigate from the bridge tip to the far shore, the clock moving until it answers. */
async function crossLake(harness: FakeHarness, navigate: NavigateDependencies["navigate"], lakeEnd = 22, runner = new ActionRunner()) {
  using _timers = harness.clock.install();
  const action = createNavigateAction(harness.bot, fakeNavigation, navigateDeps(navigate));
  return await harness.clock.settle(runner.run(action, { x: lakeEnd + 15, y: -37, z: 0, range: 2 }), 300_000);
}

const errorOf = (output: { readonly result: object }) => ("error" in output.result ? String(output.result.error) : "");

test("a route stopped twelve blocks above the sea with a boat: one walk into the water, the boat put in from it, the walk succeeds", async () => {
  const harness = lakeHarness({ carried: { oak_boat: 1 }, cells: farShore() });
  const { run, navigate } = walks(harness, 22, { landing: LANDING });
  const output = await crossLake(harness, navigate);
  assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
  assert.equal(run.count, 3, "the route, the drop walk, the way on from the far shore");
  assert.deepEqual(run.putFrom, [-53], "one boat, put in by a bot in the water");
  assert.ok("navigation" in output.result && (output.result.navigation.boatBlocks ?? 0) > 0, "the lake was ridden");
  assert.ok("navigation" in output.result && output.result.navigation.start.y === -41, "the result starts where the call did");
});

// Feet above the surface: 2 is the water's level (ground one over the surface), from 3 up there is no launch spot.
for (const [above, drops] of [[2, false], [3, true], [4, true], [5, true]] as const) {
  test(`${above} above the surface of a long lake: ${drops ? "the drop first" : "the boat goes in from there, no drop"}`, async () => {
    const harness = lakeHarness({ carried: { oak_boat: 1 }, lakeEnd: 30, bridgeY: -54 + above, cells: farShore(30) });
    const { run, navigate } = walks(harness, 30, { landing: LANDING });
    const output = await crossLake(harness, navigate, 30);
    assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
    assert.equal(run.count, drops ? 3 : 2);
    assert.deepEqual(run.putFrom, [drops ? -53 : -53 + above]);
  });
}

test("a crossing that stops high over the sea again drops again and puts the boat in a second time", async () => {
  const harness = lakeHarness({ carried: { oak_boat: 1 }, cells: farShore() });
  const { run, navigate } = walks(harness, 22, { landing: LANDING });
  let again = 0;
  const twice: NavigateDependencies["navigate"] = async (...args) => {
    // After the first boat: the way on stops back on the tip, and the next walk is a second drop into the water.
    if (run.putFrom.length !== 1 || again >= 2) return navigate(...args);
    again += 1;
    run.count += 1;
    walkedTo(harness, again === 1 ? TIP : LANDING, again === 2);
    return { status: again === 1 ? "stopped" : "completed", reason: "no path found", elapsedMs: 5 } as never;
  };
  const output = await crossLake(harness, twice);
  assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
  assert.deepEqual(run.putFrom, [-53, -53], "a boat on the first crossing and on the second");
});

// The end state of a drop whose boat could not be put in: swimming under the bridge, the boat still carried. The next
// navigate starts at sea, where the planner may swim the deep water, so it swims and the boat stays in the inventory.
for (const ticksPerSecond of [20, 10]) {
  test(`${ticksPerSecond} tps: the next navigate of a bot left swimming with its boat arrives within a minute, by swimming`, async () => {
    const harness = lakeHarness({ carried: { oak_boat: 1 }, cells: farShore(), physics: true, ticksPerSecond });
    walkedTo(harness, new Vec3(1.5, -52.4, -0.5), true);
    let uses = 0;
    harness.server.onPacket("use_item", () => void (uses += 1));
    using _timers = harness.clock.install();
    const navigation = createNavigationRuntime(harness.bot);
    const next = new ActionRunner().run(createNavigateAction(harness.bot, navigation), { x: 37, y: -37, z: 0, range: 2, dig: false, scaffold: false });
    // 20.5 s of the fake clock measured (both rates); the bound is about three times that.
    const output = await harness.clock.settle(next, 60_000);
    await harness.clock.settle(navigation.close(), 5_000);
    assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
    assert.equal(uses, 0, "no boat is put in");
    assert.equal(harness.inventory.items().filter((item) => item.name === "oak_boat").length, 1);
  });
}

test("a route stopped above the sea with no boat: the deep water words, no walk after the route", async () => {
  const harness = lakeHarness({ cells: farShore() });
  const { run, navigate } = walks(harness, 22, { landing: LANDING });
  const output = await crossLake(harness, navigate);
  assert.equal(output.result.status, "failed");
  assert.match(errorOf(output), /deep open water/u);
  assert.equal(run.count, 1);
});

test("a cancel during a drop walk that lands: the navigate ends cancelled and puts no boat in", async () => {
  const harness = lakeHarness({ carried: { oak_boat: 1 }, cells: farShore() });
  const runner = new ActionRunner();
  const { run, navigate } = walks(harness, 22, { landing: LANDING, onWalk: (walk) => { if (walk === 2) runner.cancelActive("the owner stops it"); } });
  const output = await crossLake(harness, navigate, 22, runner);
  assert.match(errorOf(output), /the owner stops it/u);
  assert.equal(run.count, 2);
  assert.deepEqual(run.putFrom, []);
});

test("a sea farther than 12 across from the feet on the straight way: no drop walk, today's refusal, no move", async () => {
  // Stone under one water cell along z 0 up to x 3 puts the sea's start at x 4, 14.5 from the feet; other columns are nearer.
  const spit = Object.fromEntries([0, 1, 2, 3].map((x) => [`${x},-54,0`, "stone"]));
  const harness = lakeHarness({ carried: { oak_boat: 1 }, cells: { ...farShore(), ...spit, "-11,-42,0": "stone" } });
  const feet = new Vec3(-10.5, -41, 0.5);
  harness.bot.entity.position.set(feet.x, feet.y, feet.z);
  const { run, navigate } = walks(harness, 22, { landing: LANDING });
  const output = await crossLake(harness, navigate);
  assert.match(errorOf(output), /no shore at the water's level/u);
  assert.equal(run.count, 1);
  assert.deepEqual(harness.bot.entity.position, feet);
});

