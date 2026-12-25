// What a run cut short leaves for the next one: which remainder of the committed route may be walked on, and which may not.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { sendBlockChange } from "../../test-support/fake-bot/fake-bot-placement.js";
import { flatWorld, movementStep, observation, onEvent, routePlan } from "../../test-support/navigation.js";
import { MineflayerBot, mineflayerBotSurface } from "../mineflayer/bot.js";
import { installNativeDigClock } from "../mineflayer/native-dig-clock.js";
import { MineflayerWorldView } from "../mineflayer/world.js";
import { createMovementPolicy, type MovementPolicy } from "../movements/policy.js";
import { runNavigation, type NavigateOptions } from "../navigate.js";
import { createNavigationRuntime } from "../runtime.js";
import { cloudExposure } from "../../world/dragon-hazards.js";
import type { NavigationEvent } from "../telemetry/index.js";
import { createNavigator } from "./navigator.js";
import type { ActiveGoal } from "./search-answers.js";
import { exactBlockGoal, safeFromEntitiesGoal } from "../goals/index.js";
import type { Goal, PlanningNode } from "../goals/goal.js";
import { stateMatcher, type PlannedStep, type RoutePlan } from "../movements/movement.js";
import { goalRevisesRoute, putCarried, takeCarried, type RouteCarry } from "./route-carry.js";

const FLOOR = { stateId: 1 };
const node = (x: number): PlanningNode => ({ feet: { x, y: 63, z: 0 }, remainingScaffolds: 0, overlayId: "overlay:0" });

function resolved(goal: Goal): ActiveGoal {
  const active = goal.resolve(observation());
  assert.equal(active.kind, "active");
  if (active.kind !== "active") throw new Error("inactive");
  return active;
}

/** Three walks east along the floor, x 0 to 3; each step stands on the floor it assumed. */
function walks(): PlannedStep[] {
  return [0, 1, 2].map((x) => ({
    ...movementStep("walk", { x, y: 63, z: 0 }, { x: x + 1, y: 63, z: 0 }),
    preconditions: [{ position: { x: x + 1, y: 62, z: 0 }, expected: stateMatcher(FLOOR.stateId) }],
  }));
}

/** The walk from x 0 with a stone in the way, dug first: the break, its effect and both preconditions. */
function digStep(): PlannedStep {
  const stone = { x: 1, y: 63, z: 0 };
  const step = walks()[0]!;
  return {
    ...step,
    preconditions: [{ position: stone, expected: stateMatcher(1) }, ...step.preconditions],
    operations: [{ kind: "break", position: stone, expectedStateId: 1, toolType: null, brings: [] }, ...step.operations],
    effects: [{ kind: "break", position: stone, stateId: 0 }],
  };
}

const EAST = exactBlockGoal({ x: 3, y: 63, z: 0 });
const WALKING = createMovementPolicy({ allowPlacing: false, allowParkour: false, allowSprinting: false });

/** A holder with a route planned for `goal`. */
function holding(plan: RoutePlan, goal: Goal = EAST): RouteCarry {
  const carry: RouteCarry = {};
  putCarried(carry, { plan: { ...plan, endNode: node(plan.end.x) }, plannedGoal: resolved(goal) });
  return carry;
}

test("a remainder starts at the step the body stands on and keeps what the route was planned with", () => {
  const plan = { ...routePlan(walks(), { id: "planned" }), dependencies: new Set([7]), lavaDependencies: new Set([9]) };
  const carry = holding(plan);
  const taken = takeCarried(carry, resolved(EAST), node(1), flatWorld(), WALKING);
  assert.ok(taken);
  assert.equal(carry.taken, 1, "a taken route is counted on the holder");
  assert.deepEqual(taken.plan.steps.map((step) => step.from.x), [1, 2]);
  assert.deepEqual(taken.plan.start, { x: 1, y: 63, z: 0 });
  assert.notEqual(taken.plan.id, "planned");
  assert.equal(taken.plan.end, plan.end);
  assert.equal(taken.plan.dependencies, plan.dependencies);
  assert.equal(taken.plan.lavaDependencies, plan.lavaDependencies);
  assert.equal(taken.plan.complete, true);
  assert.equal(taken.plan.goalRevision, "goal");
  assert.equal(taken.plan.totalCost, 2);
  assert.equal(taken.plannedGoal.revision, resolved(EAST).revision);
  assert.equal(carry.held, undefined, "a remainder is taken once");
});

test("a body knocked off the route takes nothing and the holder is emptied", () => {
  const carry = holding(routePlan(walks()));
  assert.equal(takeCarried(carry, resolved(EAST), { ...node(1), feet: { x: 1, y: 63, z: 2 } }, flatWorld(), WALKING), null);
  assert.equal(carry.held, undefined);
  assert.equal(carry.taken, undefined, "a refused take counts nothing");
});

test("an empty or absent holder takes nothing", () => {
  assert.equal(takeCarried({}, resolved(EAST), node(0), flatWorld(), WALKING), null);
  assert.equal(takeCarried(undefined, resolved(EAST), node(0), flatWorld(), WALKING), null);
});

test("a complete route with a new threat near its end is not walked on", () => {
  const away = (x: number) => safeFromEntitiesGoal([{ id: 7, position: { x, y: 63, z: 0 } }], 2, { follow: "snapshot" });
  // Threat behind the start: the end at x 3 is safe. A second threat beside the end makes that promise false.
  const carry = holding(routePlan(walks()), away(0));
  const joined = safeFromEntitiesGoal([{ id: 7, position: { x: 0, y: 63, z: 0 } }, { id: 8, position: { x: 4, y: 63, z: 0 } }],
    2, { follow: "snapshot" });
  // From x 0 the end is still nearer safety than the body, so only the broken promise refuses the route.
  assert.equal(takeCarried(carry, resolved(joined), node(0), flatWorld(), WALKING), null);
});

test("a partial route with the same revision and a nearer end is taken", () => {
  const far = exactBlockGoal({ x: 5, y: 63, z: 0 });
  const taken = takeCarried(holding({ ...routePlan(walks()), complete: false }, far), resolved(far), node(1), flatWorld(), WALKING);
  assert.ok(taken);
  assert.equal(taken.plan.complete, false);
});

test("a route whose end is no nearer the goal than the body is not walked on", () => {
  const far = exactBlockGoal({ x: 5, y: 63, z: 0 });
  // Equidistant: x 3 and x 1 are both two cells from x 2, the boundary of "nearer".
  const between = resolved(exactBlockGoal({ x: 2, y: 63, z: 0 }));
  assert.equal(takeCarried(holding(routePlan(walks()), far), { ...between, revision: resolved(far).revision }, node(1), flatWorld(), WALKING), null);
});

test("a first break already done is dropped from the step with its preconditions at that cell", () => {
  const plan = routePlan([digStep(), ...walks().slice(1)]);
  const taken = takeCarried(holding(plan), resolved(EAST), node(0), flatWorld(), WALKING);
  assert.ok(taken);
  const [first] = taken.plan.steps;
  assert.deepEqual(first!.operations.map((operation) => operation.kind), ["move"]);
  assert.deepEqual(first!.preconditions.map((condition) => condition.position), [{ x: 1, y: 62, z: 0 }]);
});

for (const [what, block] of [
  ["water", { stateId: 2, traits: { empty: true, liquid: "water" as const, liquidSource: true } }],
  ["a torch", { stateId: 5, traits: { empty: true } }],
  ["another solid block", { stateId: 3 }],
] as const) {
  test(`a first break whose cell now holds ${what} is no finished dig`, () => {
    const world = flatWorld();
    world.load({ x: 1, y: 63, z: 0 }, block);
    assert.equal(takeCarried(holding(routePlan([digStep(), ...walks().slice(1)])), resolved(EAST), node(0), world, WALKING), null);
  });
}

test("another changed precondition of the first step refuses the remainder", () => {
  const world = flatWorld();
  world.load({ x: 1, y: 62, z: 0 }, { stateId: 0 });
  assert.equal(takeCarried(holding(routePlan([digStep(), ...walks().slice(1)])), resolved(EAST), node(0), world, WALKING), null);
});

test("a cell the present movements veto refuses the remainder", () => {
  // Dragon breath, fire or lava spreading into a cell reaches the take as the step veto of the run's own movements.
  const vetoing = createMovementPolicy({ decideStep: (x) => x === 3 ? { kind: "prohibited", reason: "breath" } : { kind: "allowed" } });
  assert.equal(takeCarried(holding(routePlan(walks())), resolved(EAST), node(0), flatWorld(), vetoing), null);
});

for (const [where, cell] of [["beside", { x: 1, y: 63, z: 1 }], ["over", { x: 1, y: 64, z: 0 }]] as const) {
  test(`lava that came ${where} a cell still to be dug refuses the remainder`, () => {
    const world = flatWorld();
    world.load({ x: 1, y: 63, z: 0 }, { stateId: 1 });
    world.load(cell, { stateId: 9, traits: { empty: true, liquid: "lava", liquidSource: true } });
    assert.equal(takeCarried(holding(routePlan([digStep(), ...walks().slice(1)])), resolved(EAST), node(0), world, WALKING), null);
  });
}

test("a finished break that brought a falling column down is searched for again", () => {
  const step = digStep();
  const operations = step.operations.map((operation) =>
    operation.kind === "break" ? { ...operation, brings: [{ x: 1, y: 64, z: 0 }] } : operation);
  const plan = routePlan([{ ...step, operations }, ...walks().slice(1)]);
  assert.equal(takeCarried(holding(plan), resolved(EAST), node(0), flatWorld(), WALKING), null);
});

test("a revised goal keeps a partial route only while its end is no farther than the body", () => {
  const plan = { ...routePlan(walks()), endNode: node(3), complete: false };
  const planned = resolved(exactBlockGoal({ x: 6, y: 63, z: 0 }));
  const world = flatWorld();
  assert.equal(goalRevisesRoute(planned, resolved(exactBlockGoal({ x: 5, y: 63, z: 0 })), plan, node(1), world), false);
  assert.equal(goalRevisesRoute(planned, resolved(exactBlockGoal({ x: -2, y: 63, z: 0 })), plan, node(1), world), true);
});

const PLUG = new Vec3(1, 63, 0);

/** A `block_dig` of status 0 is a dig's start. */
const startsDig = (packet: unknown) => (packet as { status: number }).status === 0;

/**
 * A bedrock passage two high, plugged at the feet with dirt under a low ceiling: the only way east is to dig it. The
 * floor is bedrock too and every search has a radius: a search under the mocked clock has no time bound, and once the
 * plug may not be dug an open floor leaves only a tunnel through endless stone.
 */
function pluggedPassage(rate = 20) {
  const cells: Record<string, string> = { "1,63,0": "dirt" };
  for (let x = -1; x <= 4; x++) {
    for (let z = -1; z <= 1; z++) for (const y of [62, 65]) cells[`${x},${y},${z}`] = "bedrock";
    for (const y of [63, 64]) for (const z of [-1, 1]) cells[`${x},${y},${z}`] = "bedrock";
  }
  for (const y of [63, 64]) for (const x of [-1, 4]) cells[`${x},${y},0`] = "bedrock";
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.5, 63, 0.5), groundY: 62, cells,
    server: { ticksPerSecond: rate } });
  // As the runtime does (`bot-capabilities.ts`): the dig runs on the server's clock, and the server answers it with a block change.
  installNativeDigClock(harness.bot);
  const world = new MineflayerWorldView(harness.bot);
  const events: NavigationEvent[] = [];
  let observe = (_event: NavigationEvent) => {};
  const navigator = createNavigator({ world, bot: new MineflayerBot(mineflayerBotSurface(harness.bot), world),
    telemetry: onEvent((event) => { events.push(event); observe(event); }) });
  const carry: RouteCarry = {};
  let digs = 0;
  harness.server.onPacket("block_dig", (data) => { if (startsDig(data)) digs++; });
  const added = listenersAddedSince(harness.bot);
  const clientAdded = listenersAddedSince(harness.bot._client);
  const go = (options: Partial<NavigateOptions> = {}) => runNavigation(navigator,
    { movements: WALKING, goal: exactBlockGoal({ x: 3, y: 63, z: 0 }), routeCarry: carry, searchLimits: { maximumRadius: 6 }, ...options });
  const run = (options: Partial<NavigateOptions> = {}) => clock.settle(go(options), 20_000);
  /** A route stopped as a knock stops it, at the dig's start packet. */
  const cutDuringDig = async (options: Partial<NavigateOptions> = {}) => {
    const stop = new AbortController();
    const off = harness.server.onPacket("block_dig", (data) => { if (startsDig(data)) stop.abort("knock"); });
    const result = await run({ stopSignal: stop.signal, ...options });
    off();
    assert.equal(result.status === "stopped" && result.reason, "knock");
    events.length = 0;
    return result;
  };
  const count = (kind: NavigationEvent["kind"]) => events.filter((event) => event.kind === kind).length;
  const nothingLeft = () => {
    assert.equal(added("physicsTick"), 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
    assert.equal(navigator.active, null);
    world.close();
    // The dig's watch on the server's cell packets, and the world view's own.
    for (const event of ["block_change", "multi_block_change", "map_chunk", "end"]) assert.equal(clientAdded(event), 0, event);
  };
  return { ...harness, fakeWorld: harness.world, clock, navigator, events, carry, go, run, cutDuringDig, count, nothingLeft,
    digs: () => digs, onEvent: (handler: typeof observe) => { observe = handler; } };
}

for (const rate of [20, 10] as const) {
  test(`a route stopped during a dig is dug on without a second search, ${rate} tps`, async () => {
    const f = pluggedPassage(rate);
    using _timers = f.clock.install();
    await f.cutDuringDig();
    const cutAt = f.server.gameTime;
    const result = await f.run();
    assert.equal(result.status, "completed", result.status === "stopped" ? result.reason : "");
    // The server meters the dig anew (15 ticks of dirt by hand) and the walk follows: ticks, not the wall, at both rates.
    const ticks = f.server.gameTime - cutAt;
    assert.ok(ticks >= 15 && ticks <= 40, `${ticks} server ticks`);
    assert.equal(f.count("search_started"), 0, "the carried route is walked without a search");
    assert.equal(f.digs(), 2, "the dig starts again from the carried step");
    assert.equal(f.bot.blockAt(PLUG)?.name, "air");
    assert.equal(Math.floor(f.bot.entity.position.x), 3);
    assert.equal(f.carry.held, undefined);
    f.nothingLeft();
  });
}

test("without the holder the next run searches again", async () => {
  const f = pluggedPassage();
  using _timers = f.clock.install();
  await f.cutDuringDig();
  assert.equal((await f.run({ routeCarry: {} })).status, "completed");
  assert.ok(f.count("search_started") > 0);
  f.nothingLeft();
});

for (const [at, rate] of [[10, 20], [10, 10], [60, 20]] as const) {
  test(`a carried dig whose block turns to air ${at} ms into the run counts as done, ${rate} tps`, async () => {
    const f = pluggedPassage(rate);
    using _timers = f.clock.install();
    await f.cutDuringDig();
    const work = f.go();
    // The server's late answer to the first run's dig: the cell is air and its block_change says so.
    f.clock.after(at, () => {
      f.fakeWorld.setCell(PLUG, "air");
      sendBlockChange(f.bot, f.fakeWorld, PLUG, false);
    });
    const result = await f.clock.settle(work, 20_000);
    assert.equal(result.status, "completed", result.status === "stopped" ? result.reason : "");
    assert.equal(f.count("step_failed"), 0, JSON.stringify(f.events.filter((event) => event.kind === "step_failed")));
    assert.equal(f.count("search_started"), 0);
    f.nothingLeft();
  });
}

test("a plug broken by someone else between the runs is walked through with no dig", async () => {
  const f = pluggedPassage();
  using _timers = f.clock.install();
  await f.cutDuringDig();
  f.fakeWorld.setCell(PLUG, "air");
  assert.equal((await f.run()).status, "completed");
  assert.equal(f.count("search_started"), 0);
  assert.equal(f.digs(), 1);
  f.nothingLeft();
});

test("a second knock before the first carried step keeps the route", async () => {
  const f = pluggedPassage();
  using _timers = f.clock.install();
  await f.cutDuringDig();
  // Already stopped when the run begins: nothing is taken.
  assert.equal((await f.run({ stopSignal: AbortSignal.abort("knock") })).status, "stopped");
  // Stopped as the carried route commits: it goes back into the holder.
  const stop = new AbortController();
  f.onEvent((event) => { if (event.kind === "route_committed") stop.abort("knock"); });
  assert.equal((await f.run({ stopSignal: stop.signal })).status, "stopped");
  f.onEvent(() => {});
  f.events.length = 0;
  assert.equal((await f.run()).status, "completed");
  assert.equal(f.count("search_started"), 0);
  assert.equal(f.carry.taken, 2, "each take of a kept route counts");
  f.nothingLeft();
});

test("lava that came beside the plug between the runs is not dug into", async () => {
  const f = pluggedPassage();
  using _timers = f.clock.install();
  await f.cutDuringDig();
  f.fakeWorld.setCell(new Vec3(1, 63, 1), "lava");
  assert.equal((await f.run()).status, "stopped");
  assert.equal(f.digs(), 1, "only the dig before the cut");
  f.nothingLeft();
});

test("a carried route is not walked into dragon breath that appeared on it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, entities } = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.5, 63, 0.5), groundY: 62 });
  const keys = bot.registry.entitiesByName.area_effect_cloud!.metadataKeys!;
  const metadata: unknown[] = [];
  metadata[keys.indexOf("particle")] = { type: "dragon_breath" };
  metadata[keys.indexOf("radius")] = 3;
  const cloud = { id: 564, x: 9.5, y: 63, z: 0.5, radius: 3 };
  await using navigation = createNavigationRuntime(bot);
  let steps = 0;
  let spawned = false;
  let worst = 0;
  navigation.onEvent((event) => {
    if (event.kind !== "step_completed" || ++steps !== 2) return;
    spawned = true;
    entities.spawn({ id: cloud.id, name: "area_effect_cloud", position: new Vec3(cloud.x, cloud.y, cloud.z), metadata });
  });
  bot.on("physicsTick", () => { if (spawned) worst = Math.max(worst, cloudExposure(cloud, bot.entity.position)); });
  await clock.settle(navigation.navigate({ movements: WALKING, goal: exactBlockGoal({ x: 18, y: 63, z: 0 }), routeCarry: {},
    searchLimits: { maximumRadius: 24 } }), 60_000);
  assert.equal(spawned, true);
  assert.equal(worst, 0, "the route goes round the breath");
});

test("a route planned with the bot's own region opened is carried and digs on", async () => {
  const f = pluggedPassage();
  using _timers = f.clock.install();
  let open = false;
  let openings = 0;
  // As production refuses a region (`break-rules.ts`): on the break, never on the step.
  const movements: MovementPolicy = createMovementPolicy({ ...WALKING,
    ownRegionEscape: { inside: () => true, open: () => { open = true; openings++; }, close: () => { open = false; } },
    confirmBreak: () => open ? { kind: "allowed" } : { kind: "prohibited", reason: "own region" } });
  await f.cutDuringDig({ movements });
  assert.equal(open, false, "the opening ends with its run");
  const result = await f.run({ movements });
  assert.equal(result.status, "completed", result.status === "stopped" ? result.reason : "");
  assert.equal(openings, 1);
  assert.equal(f.count("search_started"), 0);
  f.nothingLeft();
});

test("route admission judges a carried route and a refusal empties the holder", async () => {
  const f = pluggedPassage();
  using _timers = f.clock.install();
  await f.cutDuringDig();
  const result = await f.run({ routeAdmission: () => ({ check: () => "[TEST_REFUSED] no." }) });
  assert.equal(result.status === "stopped" && result.routeRefused, true);
  assert.equal(f.count("search_started"), 0, "the carried route is the one judged");
  assert.equal(f.digs(), 1, "nothing is dug under a refused route");
  assert.equal(f.carry.held, undefined);
  f.nothingLeft();
});

test("a caller's cancel during a carried dig is rethrown and leaves nothing running", async () => {
  const f = pluggedPassage();
  using _timers = f.clock.install();
  await f.cutDuringDig();
  const cancel = new AbortController();
  const cause = new Error("caller withdrew");
  f.server.onPacket("block_dig", (data) => { if (startsDig(data)) cancel.abort(cause); });
  await assert.rejects(f.run({ signal: cancel.signal }), (error) => error === cause);
  assert.equal(f.count("search_started"), 0, "the cancelled dig is the carried one");
  assert.equal(f.bot.targetDigBlock, null);
  f.nothingLeft();
});

test("a carried dig on a stopped server is bounded: no search before it, and the run ends on the confirmation wall", async () => {
  const f = pluggedPassage();
  using _timers = f.clock.install();
  f.server.stop();
  await f.cutDuringDig();
  const age = f.bot.time.age;
  const startedAt = f.clock.now();
  const result = await f.clock.settle(f.go(), 41_000);
  assert.equal(f.events.findIndex((event) => event.kind === "search_started") > f.events.findIndex((event) => event.kind === "step_failed"), true,
    "the first search follows the carried dig's own failure");
  assert.equal(result.status === "stopped" && result.reason, "repeated_movement_failure: Server confirmation deadline elapsed.");
  assert.equal(f.clock.now() - startedAt, 40_000, "two digs, each on the 20 s wall backstop");
  assert.equal(f.bot.time.age, age);
  f.nothingLeft();
});
