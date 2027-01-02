import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { type FakeBot, createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { type LayeredWorldSpec, layeredCells, layeredWorld, loadLavaAtDiagonals, loadNamedBlock } from "../../test-support/layered-world.js";
import { createNavigateAction } from "../../actions/navigate/navigate.js";
import { ActionRunner } from "../../session/action-runner.js";
import { DIRK_CAVE, DIRK_START, SANA_CAVE, SANA_START, dirkItems, dirkPocket, sanaItems, sanaPocket } from "../../test-support/frozen-pockets.js";
import { FakeNavigationBot, flatWorld, observation, onEvent, settle } from "../../test-support/navigation.js";
import { exactBlockGoal } from "../goals/index.js";
import type { EffectHandle } from "../bot.js";
import { installNativeDigClock } from "../mineflayer/native-dig-clock.js";
import type { PlannedOperation, PlannedStep } from "../movements/movement.js";
import { createMovementPolicy, type MovementPolicy } from "../movements/policy.js";
import { createMovements, createNavigationRuntime } from "../runtime.js";
import type { NavigationEvent } from "../telemetry/index.js";
import type { MemoryWorld } from "../world/memory-world.js";
import type { BlockPosition } from "../world/world.js";
import { FAILED_EDGE_MEMORY_MS } from "./failed-edges.js";
import { createNavigator } from "./navigator.js";
import { describeCalculationFailure } from "./process-events.js";

/**
 * Run 15: Dirk and Sana stood pinned for hours because their persona's style override (`dig_straight_down: false`)
 * left no first move. The policy here reads the override live, like the production one, so a test can see the run
 * never changes it.
 */
function styledPolicy(bot: FakeBot, override: { digDown: boolean }): MovementPolicy {
  return Object.freeze({ ...createMovements(bot), get allowDownward() { return override.digDown; } });
}

async function leavePocket(world: (bot: FakeBot) => MemoryWorld, start: BlockPosition, cave: BlockPosition,
  options: { digDown?: boolean; escape?: boolean; items?: readonly { name: string; count: number }[]; edit?: (world: MemoryWorld, bot: FakeBot) => void; cancelOn?: string;
    dive?: MovementPolicy["dive"]; body?: (world: MemoryWorld, bot: FakeBot) => FakeNavigationBot } = {}) {
  const items = options.items ?? [];
  const carried: Record<string, number> = {};
  for (const { name, count } of items) carried[name] = (carried[name] ?? 0) + count;
  const { bot } = createFakeBot({ position: new Vec3(start.x + 0.5, start.y, start.z + 0.5), carried });
  const override = { digDown: options.digDown ?? false };
  const memory = world(bot);
  options.edit?.(memory, bot);
  const events: NavigationEvent[] = [];
  const fake = options.body?.(memory, bot) ?? new FakeNavigationBot();
  // The run counts the scaffold from the observation: an empty one plans no pillar (the unit pocket escaped where the live one did not).
  fake.current = { ...observation(start.x, start.y, start.z), inventory: new Map(items.map((stack) => [bot.registry.itemsByName[stack.name]!.id, stack.count])) };
  let cancel: (() => void) | undefined;
  const navigator = createNavigator({ world: memory, bot: fake, telemetry: onEvent((event) => {
    events.push(event);
    if (event.kind === options.cancelOn) cancel?.();
  }) });
  const styled = styledPolicy(bot, override);
  const policy: MovementPolicy = options.dive ? Object.freeze({ ...styled, dive: options.dive }) : styled;
  const admission = navigator.startRun({ goal: exactBlockGoal(cave), policy, ...(options.escape && { escape: true }) });
  if (admission.kind !== "started") throw new Error("busy");
  cancel = () => admission.handle.cancel("died");
  const outcome = await admission.handle.outcome;
  return { outcome, events, override, navigator };
}

const kinds = (events: readonly NavigationEvent[]) => events.map((event) => event.kind);

test("Dirk's pocket with dig_straight_down off: the run digs down once, says what it set aside, and the override stays", async () => {
  const run = await leavePocket(dirkPocket, DIRK_START, DIRK_CAVE);
  assert.equal(kinds(run.events).filter((kind) => kind === "escape_relaxed").length, 1);
  const relaxed = run.events.find((event) => event.kind === "escape_relaxed");
  assert.deepEqual(relaxed?.kind === "escape_relaxed" ? relaxed.relaxed : null, ["dig_straight_down", "dig_next_to_flowing_water"]);
  assert.ok(kinds(run.events).indexOf("route_committed") > kinds(run.events).indexOf("escape_relaxed"), "a route follows the escape");
  assert.equal(run.override.digDown, false, "the style override is untouched");
  assert.deepEqual(run.outcome.evidence.escapeRelaxed, ["dig_straight_down"], "the dig below opens into no water: only the dig down was set aside");
});

test("Dirk's pocket with the dig allowed needs no escape", async () => {
  const run = await leavePocket(dirkPocket, DIRK_START, DIRK_CAVE, { digDown: true });
  assert.ok(!kinds(run.events).includes("escape_relaxed"));
  assert.deepEqual(run.outcome.evidence.escapeRelaxed ?? [], []);
});

test("a request marked escape digs down from the first search, without a failed search before it", async () => {
  const run = await leavePocket(dirkPocket, DIRK_START, DIRK_CAVE, { escape: true });
  const kind = kinds(run.events);
  assert.equal(kind.filter((entry) => entry === "escape_relaxed").length, 1);
  assert.ok(kind.indexOf("escape_relaxed") < kind.indexOf("search_started"));
  assert.ok(!kind.includes("calculation_failed"));
});

test("the escape keeps the fall limits: a pocket over a 6-deep drop is refused, over a 1-deep floor it is taken", async () => {
  const deep = await leavePocket(dirkPocket, DIRK_START, DIRK_CAVE, {
    edit: (world) => { for (let y = 54; y >= 49; y -= 1) world.load({ x: -549, y, z: -50 }, { stateId: 0 }); },
  });
  assert.equal(deep.outcome.kind, "failed");
  assert.ok(!kinds(deep.events).includes("route_committed"), "no route over the drop");
  const shallow = await leavePocket(dirkPocket, DIRK_START, DIRK_CAVE);
  assert.ok(kinds(shallow.events).includes("route_committed"));
});

test("Sana's pocket: falling water beside her cell is let through in the escape, the dig opens into nothing but flowing water", async () => {
  const run = await leavePocket(sanaPocket, SANA_START, SANA_CAVE);
  const kind = kinds(run.events);
  assert.equal(kind.filter((entry) => entry === "escape_relaxed").length, 1);
  assert.ok(kind.indexOf("route_committed") > kind.indexOf("escape_relaxed"), "a route follows the escape");
  assert.deepEqual(run.outcome.evidence.escapeRelaxed, ["dig_straight_down", "dig_next_to_flowing_water"]);
});

test("Sana's pocket with one water source beside the opened cell stays shut and says why", async () => {
  const run = await leavePocket(sanaPocket, SANA_START, SANA_CAVE, {
    edit: (world, bot) => loadNamedBlock(world, bot, { x: -454, y: 57, z: 100 }, "water"),
  });
  assert.ok(!kinds(run.events).includes("route_committed"));
  assert.equal(run.outcome.kind, "failed");
  if (run.outcome.kind !== "failed" || run.outcome.failure.kind !== "no_path") return assert.fail(JSON.stringify(run.outcome));
  assert.ok((run.outcome.failure.search.startRefusals?.opens_into_liquid ?? 0) >= 1);
  assert.deepEqual(run.outcome.evidence.escapeRelaxed ?? [], [], "a no-path failure dug nothing: it must not claim a dig");
});

/**
 * A one-cell pocket on an undiggable floor whose only way on is east, through a stone wall two cells high: falling water
 * runs beside the wall (north of it), so each break lets flowing water in. The cell beyond the wall is the goal.
 */
const WALL_START = { x: 0, y: 64, z: 0 } as const;
const WALL_GOAL = { x: 3, y: 64, z: 0 } as const;
function pocketBesideFallingWater(bot: FakeBot): MemoryWorld {
  const sealed = "RRRRRRR";
  return layeredWorld(bot, {
    origin: { x: -2, z: -2 },
    legend: { R: "bedrock", S: "stone", A: "air", F: "water[level=8]" },
    outside: () => "bedrock",
    margin: 2,
    yRange: { min: 62, max: 66 },
    layers: {
      63: [sealed, "RRRSRRR", "RRRSSSR", sealed, sealed],
      64: [sealed, "RRRFRRR", "RRASAAR", sealed, sealed],
      65: [sealed, "RRRFRRR", "RRASAAR", sealed, sealed],
    },
  });
}

test("a pocket left sideways beside falling water, with the dig down allowed, reports the flowing-water exception and no dig down", async () => {
  const run = await leavePocket(pocketBesideFallingWater, WALL_START, WALL_GOAL, { digDown: true });
  assert.ok(kinds(run.events).includes("route_committed"), JSON.stringify(run.outcome.kind));
  assert.deepEqual(run.outcome.evidence.escapeRelaxed, ["dig_next_to_flowing_water"]);
});

test("lava beside the opened cell is never let through", async () => {
  const run = await leavePocket(sanaPocket, SANA_START, SANA_CAVE, {
    edit: (world, bot) => loadNamedBlock(world, bot, { x: -454, y: 57, z: 100 }, "lava"),
  });
  assert.ok(!kinds(run.events).includes("route_committed"));
  // The escape lifts no lava refusal, so the start is not "shut in by what an escape sets aside": no escape search is started.
  assert.ok(!kinds(run.events).includes("escape_relaxed"), "an escape search that cannot succeed was started");
});

/**
 * Open flat ground with a lava source in each diagonal cell of the start (run 15, `spreading-lava-obstacle-course`):
 * every cell beside the bot has lava beside it, so lava flows into it on its next update and a normal route refuses it.
 */
const LAVA_START = { x: 0, y: 63, z: 0 } as const;
const LAVA_GOAL = { x: 3, y: 63, z: 0 } as const;
function flatGroundWithLavaAtDiagonals(bot: FakeBot): MemoryWorld {
  const world = flatWorld();
  loadLavaAtDiagonals(world, bot, LAVA_START);
  return world;
}

test("every exit beside spreading lava: the run ends with the escape leg's route, not no_path", async () => {
  // The dig down is allowed, so the style override sets nothing aside: only the lava can start the escape leg.
  const run = await leavePocket(flatGroundWithLavaAtDiagonals, LAVA_START, LAVA_GOAL, { digDown: true });
  const kind = kinds(run.events);
  assert.equal(kind.filter((entry) => entry === "escape_relaxed").length, 1, "the escape leg started");
  assert.ok(kind.indexOf("route_committed") > kind.indexOf("escape_relaxed"), "a route follows the escape");
  assert.ok(!(run.outcome.kind === "failed" && run.outcome.failure.kind === "no_path"), JSON.stringify(run.outcome));
});

/**
 * A 3x3 stone shore the goal cannot be reached from: a stone wall and a strip of water lie between it and the goal's
 * cell, bedrock everywhere else. The bot stands at the wall, where the dig east opens into the water.
 */
const SHORE_START = { x: 1, y: 64, z: 0 } as const;
const SHORE_GOAL = { x: 4, y: 64, z: 0 } as const;
function shoreBesideWater(bot: FakeBot): MemoryWorld {
  return layeredWorld(bot, {
    origin: { x: -3, z: -3 },
    legend: { R: "bedrock", S: "stone", A: "air", W: "water" },
    outside: () => "bedrock",
    margin: 2,
    yRange: { min: 62, max: 66 },
    layers: {
      63: ["RRRRRRRRR", "RRRRRRRRR", "RRSSSRRRR", "RRSSSRRSR", "RRSSSRRRR", "RRRRRRRRR", "RRRRRRRRR"],
      64: ["RRRRRRRRR", "RRRRRRRRR", "RRAAARRRR", "RRAAASWAR", "RRAAARRRR", "RRRRRRRRR", "RRRRRRRRR"],
      65: ["RRRRRRRRR", "RRRRRRRRR", "RRAAARRRR", "RRAAARAAR", "RRAAARRRR", "RRRRRRRRR", "RRRRRRRRR"],
    },
  });
}

test("a shore whose goal is unreachable is a dead end: one liquid refusal at the start does not set the persona's rule aside", async () => {
  const run = await leavePocket(shoreBesideWater, SHORE_START, SHORE_GOAL);
  assert.ok(!kinds(run.events).includes("escape_relaxed"), "the search visited the whole shore: it never was shut in at its start");
  assert.equal(run.outcome.kind, "failed");
  if (run.outcome.kind !== "failed" || run.outcome.failure.kind !== "no_path") return assert.fail(JSON.stringify(run.outcome));
  const failure = run.outcome.failure;
  assert.ok(failure.search.visited > 1, `visited ${failure.search.visited}`);
  assert.ok((failure.search.startRefusals?.opens_into_liquid ?? 0) >= 1, JSON.stringify(failure.search.startRefusals));
  assert.match(describeCalculationFailure(failure), /dead end from here$/);
  assert.deepEqual(run.outcome.evidence.escapeRelaxed ?? [], []);
});

test("two bots pinned at once each escape once: the escape is the run's own state", async () => {
  const [first, second] = await Promise.all([
    leavePocket(dirkPocket, DIRK_START, DIRK_CAVE),
    leavePocket(dirkPocket, DIRK_START, DIRK_CAVE),
  ]);
  for (const run of [first, second]) assert.equal(kinds(run.events).filter((kind) => kind === "escape_relaxed").length, 1);
  const third = await leavePocket(dirkPocket, DIRK_START, DIRK_CAVE);
  assert.equal(kinds(third.events).filter((kind) => kind === "escape_relaxed").length, 1, "a later run on a fresh runtime escapes again");
});

test("a death during the escape stops the run cleanly", async () => {
  const run = await leavePocket(dirkPocket, DIRK_START, DIRK_CAVE, { cancelOn: "escape_relaxed" });
  assert.equal(run.outcome.kind, "stopped");
  assert.equal(run.navigator.active, null);
  assert.deepEqual(run.outcome.evidence.cleanup, { listeners: 0, controls: 0, expectations: 0 });
});

// ── A flooded hole under a dirt roof (plan 2026-12-28-fix-water-body Task 2, Task 1's geometry) ──────────────

/** The bot's feet are in falling water, its head in flowing water under a dirt roof with falling water on it; bedrock beside. */
const HOLE_FEET = { x: 0, y: -60, z: 0 } as const;
const HOLE_ROOF = { x: 0, y: -58, z: 0 } as const;
const HOLE_EXIT = { x: 3, y: -54, z: 0 } as const;
/** The hole's cells; `roof` is the letter of the cell over the bot's head: dirt, bedrock (R) or stone (S). */
function floodedHoleSpec(roof: "D" | "R" | "S"): LayeredWorldSpec {
  const rock = "RRRRR";
  return {
    origin: { x: -1, z: -1 },
    legend: { R: "bedrock", S: "stone", D: "dirt", F: "water[level=8]", L: "water[level=1]", W: "water" },
    outside: (y) => (y <= -55 ? "bedrock" : "air"),
    margin: 2,
    yRange: { min: -63, max: -50 },
    layers: {
      [-60]: [rock, "RFRRR", "RSRRR"],
      [-59]: [rock, "RLFRR", "RDRRR"],
      [-58]: [rock, `R${roof}FRR`, rock],
      [-57]: [rock, "RFFRR", rock],
      [-56]: [rock, "RFFRR", rock],
      [-55]: [rock, "RWWRR", rock],
    },
  };
}
const floodedHole = (bot: FakeBot): MemoryWorld => layeredWorld(bot, floodedHoleSpec("D"));

/**
 * A body that breaks: the cell turns to air, the server's answer to the dig, and the water over the roof then fills it.
 * That the roof cell fills with falling water is unverified: Task 1's scene, run by Task 5, is the proof.
 */
class FloodingDigBot extends FakeNavigationBot {
  readonly breaks: BlockPosition[] = [];
  constructor(readonly world: MemoryWorld, readonly bot: FakeBot) {
    super();
  }
  override startEffect(operation: Exclude<PlannedOperation, { kind: "move" }>): EffectHandle {
    if (operation.kind !== "break") return super.startEffect(operation);
    this.breaks.push(operation.position);
    loadNamedBlock(this.world, this.bot, operation.position, "air");
    loadNamedBlock(this.world, this.bot, operation.position, "water[level=8]");
    this.current = { ...this.current, worldRevision: this.current.worldRevision + 1 };
    return { issued: true, completion: Promise.resolve({ kind: "accepted" }), cancel: () => undefined };
  }
}

test("a flooded hole under a dirt roof: the run breaks the roof once, arrives though water fills the cell, and says the flowing-water rule was set aside", async () => {
  let body: FloodingDigBot | undefined;
  const run = await leavePocket(floodedHole, HOLE_FEET, HOLE_EXIT, {
    dive: { origin: HOLE_FEET, airTicks: 300 },
    body: (world, bot) => (body = new FloodingDigBot(world, bot)),
  });
  assert.equal(run.outcome.kind, "completed", `${kinds(run.events).join(" ")} ${JSON.stringify(run.outcome)}`);
  assert.deepEqual(body!.breaks, [HOLE_ROOF]);
  assert.deepEqual(run.outcome.evidence.escapeRelaxed, ["dig_next_to_flowing_water"]);
});

test("a walk from the dug hole, the roof cell full of water, climbs out without an escape", async () => {
  const run = await leavePocket(floodedHole, HOLE_FEET, HOLE_EXIT, {
    dive: { origin: HOLE_FEET, airTicks: 300 },
    edit: (world, bot) => loadNamedBlock(world, bot, HOLE_ROOF, "water[level=8]"),
  });
  assert.equal(run.outcome.kind, "completed", `${kinds(run.events).join(" ")} ${JSON.stringify(run.outcome)}`);
  assert.deepEqual(run.outcome.evidence.escapeRelaxed, []);
});

// The roof left no way out: bedrock, or stone, whose 750 ticks by hand under water outlast a breath.
for (const roof of ["R", "S"] as const) for (const ticksPerSecond of [20, 10]) {
  test(`in a flooded hole under a ${roof === "R" ? "bedrock" : "stone"} roof, navigate ends failed, leaves the roof, hands the body back and takes the next action (${ticksPerSecond} tps)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { bot } = createFakeBot({ clock, groundY: null, position: new Vec3(HOLE_FEET.x + 0.5, HOLE_FEET.y, HOLE_FEET.z + 0.5),
      cells: layeredCells(floodedHoleSpec(roof)), server: { ticksPerSecond } });
    // Stopgap until the shared fake sets `isInWater` from the cells without physics.
    Object.assign(bot.entity, { isInWater: true });
    await using navigation = createNavigationRuntime(bot);
    const action = createNavigateAction(bot, navigation);
    const out = await clock.settle(new ActionRunner().run(action, { ...HOLE_EXIT, range: 0, dig: true }), 120_000, 1_000);
    assert.equal(out.result.status, "failed", JSON.stringify(out.result));
    assert.match("error" in out.result ? out.result.error : "", /no path found.*shut in at the start/);
    assert.equal(navigation.active, false);
    assert.deepEqual(Object.values(bot.controlState).filter(Boolean), [], "the body is handed back with no control held");
    const next = await clock.settle(new ActionRunner().run(action, { ...HOLE_FEET, range: 0 }), 20_000, 1_000);
    assert.equal(next.result.status, "succeeded", JSON.stringify(next.result));
    assert.equal(bot.blockAt(new Vec3(HOLE_ROOF.x, HOLE_ROOF.y, HOLE_ROOF.z))?.name, roof === "R" ? "bedrock" : "stone", "the roof stays");
  });
}

/**
 * The same hole walked by the engine's own physics. The walk holds its depth under water (a dive), and the way out is a
 * step up onto the ledge beside the head: red run of 2026-12-29, the body hung just under it until the air ran short.
 * The bound is client physics ticks, which run 20 a second whatever the server's rate: the step measured 60 ticks at
 * 20 and at 10 tps (min = max, 15 runs each, 2026-12-29), times 2. The hung body took 300 and 440.
 */
const LEDGE_STEP_TICK_BOUND = 120;
/** The dry cell beside the top of the column: reached only over the ledge, with no walk on land after it. */
const HOLE_BANK = { x: 1, y: -54, z: -1 } as const;
/**
 * Still source water over a stone floor, with a ledge one block up from x 1 and a dirt block, stone on it, to dig at
 * x 2. No current presses a body down onto the ledge: the step up can end afloat above it.
 */
const POOL_LEDGE = { x: 1, y: 61, z: 0 } as const;
const POOL_DIRT = { x: 2, y: 61, z: 0 } as const;
function stillPoolCells(target = "dirt"): Record<string, string> {
  const cells: Record<string, string> = {};
  for (let x = -3; x <= 7; x += 1) for (let z = -2; z <= 2; z += 1) for (let y = 55; y <= 72; y += 1) {
    const wall = x === -3 || x === 7 || Math.abs(z) === 2;
    // Water to y 63: shallow enough that a fresh dive, the dig and the way back fit one breath.
    let name = y > 66 || (!wall && y > 63) ? "air" : "water";
    if (wall && y <= 66) name = "bedrock";
    if (y <= 59 || (y === 60 && x >= 1) || (x === 2 && y === 62 && z === 0)) name = "stone";
    if (x === POOL_DIRT.x && y === POOL_DIRT.y && z === POOL_DIRT.z) name = target;
    cells[`${x},${y},${z}`] = name;
  }
  return cells;
}

/** A step up onto the pool ledge with an empty bag, then a dig of the block beside it: the body lands afloat first, so the dig is priced on the floor. */
async function digAtPoolLedge(ticksPerSecond: number, target = "dirt"):
  Promise<{ readonly status: string; readonly grounded: boolean } | null> {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = createFakeBot({ clock, groundY: null, position: new Vec3(0.5, 60, 0.5), cells: stillPoolCells(target),
    carried: {}, server: { ticksPerSecond }, simulatePhysics: true });
  installNativeDigClock(bot);
  await clock.advance(2_000); // the server reports the air
  await using navigation = createNavigationRuntime(bot);
  let dig: { readonly status: string; readonly grounded: boolean } | null = null;
  const out = await clock.settle(navigation.navigate({ goal: exactBlockGoal(POOL_LEDGE), movements: createMovements(bot),
    onArrival: async ({ signal }) => {
      const dug = await navigation.breakBlockInPlace({ movements: createMovements(bot), position: POOL_DIRT, signal });
      dig = { status: dug.status === "failed" ? dug.reason : dug.status, grounded: bot.entity.onGround };
      return { kind: "completed" };
    } }), 60_000, 1_000);
  assert.equal(out.status, "completed", JSON.stringify(out));
  return dig;
}

for (const ticksPerSecond of [20, 10]) {
  test(`in a flooded hole the walk climbs onto the ledge after the roof dig without stopping to breathe (${ticksPerSecond} tps)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { bot, server, world } = createFakeBot({ clock, groundY: null, position: new Vec3(HOLE_FEET.x + 0.5, HOLE_FEET.y, HOLE_FEET.z + 0.5),
      cells: layeredCells(floodedHoleSpec("D")), server: { ticksPerSecond }, simulatePhysics: true });
    installNativeDigClock(bot);
    // Stopgap: the shared fake moves no water. Water falls into the dug roof cell 5 server ticks on, as the column above
    // does in vanilla (flow delay 5, unverified); waits for a contract check of water flowing into a dug cell.
    bot.on("diggingCompleted", (block) => {
      let left = 5;
      const stop = server.onTick(() => {
        left -= 1;
        if (left > 0) return;
        stop();
        world.setCell(block.position, { name: "water", properties: { level: 8 } });
      });
    });
    await using navigation = createNavigationRuntime(bot);
    let physicsTicks = 0;
    bot.on("physicsTick", () => { physicsTicks += 1; });
    let dugAtTick: number | null = null;
    let climbedAtTick: number | null = null;
    const breathStops: string[] = [];
    bot.on("diggingCompleted", () => { dugAtTick = physicsTicks; });
    navigation.onEvent((event) => {
      if (event.kind === "step_completed" && event.movement === "step_up") climbedAtTick ??= physicsTicks;
      if (event.kind === "dive" && event.state === "breathing") breathStops.push(event.state);
    });
    const out = await clock.settle(new ActionRunner().run(createNavigateAction(bot, navigation), { ...HOLE_BANK, range: 0, dig: true }), 120_000, 1_000);
    assert.ok(dugAtTick !== null && climbedAtTick !== null, `dug ${dugAtTick}, climbed ${climbedAtTick}`);
    assert.ok(climbedAtTick - dugAtTick <= LEDGE_STEP_TICK_BOUND, `the step up took ${climbedAtTick - dugAtTick} ticks after the dig`);
    assert.deepEqual(breathStops, [], "the walk never goes back for air");
    assert.equal(out.result.status, "succeeded", JSON.stringify(out.result));
  });

  test(`a dig by hand at the end of a step up onto a ledge in still water starts from the ledge (${ticksPerSecond} tps)`, async () => {
    assert.deepEqual(await digAtPoolLedge(ticksPerSecond), { status: "broken", grounded: true });
  });

  // Kept: a dig too long for one breath even from the floor is still refused, and the text names the landed price.
  test(`a stone dig by hand at the end of a step up is refused with the price from the floor (${ticksPerSecond} tps)`, async () => {
    const dig = await digAtPoolLedge(ticksPerSecond, "stone");
    assert.deepEqual(dig, { status: "Underwater work needs 750 ticks at (1, 61, 0); the full dive exceeds one breath", grounded: true });
  });
}

// ── A failed edge is remembered by that bot's next requests (run 15, Finn) ───────────────

/** A bot whose body cannot make the swim under the lip: the one step from the start into x 1, z 0 fails, as Finn's did. */
class LipBot extends FakeNavigationBot {
  readonly attempted: string[] = [];
  override async prepareMovement(step: PlannedStep) {
    this.attempted.push(step.id);
    if (step.from.x === 0 && step.from.z === 0 && step.to.x === 1 && step.to.z === 0) return { kind: "failed", observation: "No observed settled arrival under the lip" } as const;
    this.arrive(step.to);
    return { kind: "completed", arrival: step.to } as const;
  }
}

async function requestPast(navigator: ReturnType<typeof createNavigator>, bot: LipBot) {
  bot.current = observation(0, 63, 0);
  return settle(navigator, { goal: exactBlockGoal({ x: 3, y: 63, z: 0 }), policy: createMovementPolicy({ allowSprinting: false }) });
}

test("an edge that failed twice is planned around by the next request of the same bot, until ten minutes pass", async () => {
  let now = 0;
  const bot = new LipBot();
  const navigator = createNavigator({ world: flatWorld(), bot, now: () => now });
  const first = await requestPast(navigator, bot);
  assert.equal(first.kind, "failed");
  if (first.kind !== "failed" || first.failure.kind !== "no_progress") return assert.fail(JSON.stringify(first));
  assert.equal(first.failure.reason, "repeated_movement_failure");

  const attemptsBefore = bot.attempted.length;
  const second = await requestPast(navigator, bot);
  assert.equal(second.kind, "completed", bot.attempted.join(" ") + JSON.stringify(second.kind === "failed" ? second.failure : null));
  assert.ok(!bot.attempted.slice(attemptsBefore).some((id) => id.includes("0,63,0>1,63,0")), bot.attempted.slice(attemptsBefore).join(" "));

  now += FAILED_EDGE_MEMORY_MS;
  const third = await requestPast(navigator, bot);
  assert.equal(third.kind, "failed", "the lip is still there");
  assert.ok(bot.attempted.slice(attemptsBefore).some((id) => id.includes("0,63,0>1,63,0")), "the edge is tried again once the memory expired");
});

test("another bot's navigator does not know the edge", async () => {
  const bot = new LipBot();
  await requestPast(createNavigator({ world: flatWorld(), bot }), bot);
  const other = new LipBot();
  const outcome = await requestPast(createNavigator({ world: flatWorld(), bot: other }), other);
  assert.equal(outcome.kind, "failed", "it plans the same edge and fails on it itself");
});

// ── The search that visits the start cell and the one above it is shut in too (run 15 P2, Dirk) ──

test("Dirk's pocket with his cobblestone: the first search pillars one cell up, yet the run escapes once and commits the dig down", async () => {
  const run = await leavePocket(dirkPocket, DIRK_START, DIRK_CAVE, { items: dirkItems() });
  const kind = kinds(run.events);
  assert.equal(kind.filter((entry) => entry === "escape_relaxed").length, 1, kind.join(" "));
  assert.ok(kind.indexOf("route_committed") > kind.indexOf("escape_relaxed"), "a route follows the escape");
  // The fake body cannot break a block, so the walk itself ends there; the live and Mine Labs runs arrive.
  assert.deepEqual(run.outcome.evidence.escapeRelaxed, ["dig_straight_down"]);
  assert.equal(run.override.digDown, false, "the style override is untouched");
});

test("Sana's pocket with her blocks, lava beside the opened cell: the no-path text names the refusals at the start, not a dead end", async () => {
  const run = await leavePocket(sanaPocket, SANA_START, SANA_CAVE, {
    items: sanaItems(),
    edit: (world, bot) => loadNamedBlock(world, bot, { x: -454, y: 57, z: 100 }, "lava"),
  });
  assert.equal(run.outcome.kind, "failed");
  if (run.outcome.kind !== "failed" || run.outcome.failure.kind !== "no_path") return assert.fail(JSON.stringify(run.outcome));
  const text = describeCalculationFailure(run.outcome.failure);
  assert.match(text, /shut in at the start: /);
  assert.doesNotMatch(text, /dead end/);
});

/** A 3x3 stone platform in bedrock, entered in its middle; the only open cell beyond the bedrock is the goal, 4 cells east. */
const PLATFORM_START = { x: 0, y: 64, z: 0 } as const;
const PLATFORM_GOAL = { x: 4, y: 64, z: 0 } as const;
function sealedPlatform(bot: FakeBot): MemoryWorld {
  const solid = "RRRRRRRRR";
  const platform = [solid, "RSSSRRRRR", "RSSSRRRRR", "RSSSRRRRR", solid];
  return layeredWorld(bot, {
    origin: { x: -2, z: -2 },
    legend: { R: "bedrock", S: "stone", A: "air" },
    outside: () => "bedrock",
    margin: 2,
    yRange: { min: 62, max: 66 },
    layers: {
      63: platform,
      64: [solid, "RAAARRRRR", "RAAARRARR", "RAAARRRRR", solid],
      65: [solid, "RAAARRRRR", "RAAARRARR", "RAAARRRRR", solid],
    },
  });
}

test("a bot in the middle of a sealed 3x3 platform is shut in: the escape is tried once and the failure names the refusals", async () => {
  const run = await leavePocket(sealedPlatform, PLATFORM_START, PLATFORM_GOAL);
  assert.equal(kinds(run.events).filter((entry) => entry === "escape_relaxed").length, 1, kinds(run.events).join(" "));
  assert.equal(run.outcome.kind, "failed");
  if (run.outcome.kind !== "failed" || run.outcome.failure.kind !== "no_path") return assert.fail(JSON.stringify(run.outcome));
  assert.match(describeCalculationFailure(run.outcome.failure), /shut in at the start: /);
});
