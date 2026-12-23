// A walk that ends on a floor lower than its node (farmland) lands once: no second jump tramples the crop.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigateAction } from "../../actions/navigate/navigate.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot, createFakeClock, type FakeCell } from "../../test-support/fake-bot/index.js";
import { executeBotMovement, movementStep, snap, stepUpStep } from "../../test-support/navigation.js";
import { createNavigationRuntime } from "../index.js";
import { MineflayerBot, mineflayerBotSurface } from "../mineflayer/bot.js";
import { createMovementController, type MovementTick } from "./movement-controller.js";

function running(tick: MovementTick) {
  assert.equal(tick.kind, "running");
  if (tick.kind !== "running") throw new Error("the movement released the body");
  return tick.controls;
}
const at = (x: number, y: number) => ({ x, y, z: 0.5 });

for (const [name, x] of [["in the target column", 1.45], ["on the lip, its centre over the takeoff column", 0.75]] as const)
test(`a settled step up that landed one sixteenth under its node does not jump again, ${name}`, () => {
  const controller = createMovementController(stepUpStep("up", 0, 1), snap({ position: at(0.5, 62.9375) }), { end: "settled" }, 0.6);
  assert.equal(controller.initialControls.jump, true);
  assert.equal(running(controller.advance(snap({ position: at(x, 63.9375), velocity: { x: 0.11, y: 0, z: 0 } }))).jump, false);
});

// The other way onto the destination's floor: lifted off a lower one, down beside the column (a knock), no hop there.
test("a step up that came down beside its destination, higher than the floor it left, does not jump again", () => {
  const controller = createMovementController(stepUpStep("up", 0, 1), snap({ position: at(0.5, 62.9375) }), { end: "settled" }, 0.6);
  running(controller.advance(snap({ position: at(0.5, 63.4), onGround: false })));
  assert.equal(running(controller.advance(snap({ position: { x: 0.5, y: 63.9375, z: 1.5 } }))).jump, false);
});

// Float: -2.3 + 0.3 is above -2, so a body against that face must still not count as standing in the column past it.
for (const [where, from, to, x] of [["x 0", -1, 0, -0.2999999999999999], ["x -2", -3, -2, -2.3], ["x 2, walking -x", 2, 1, 2.3]] as const)
test(`a step up from deep snow, the body touching the tread at ${where}, still jumps`, () => {
  const controller = createMovementController(stepUpStep("up", from, to), snap({ position: at(x, 63.625) }), { end: "settled" }, 0.6);
  assert.equal(controller.initialControls.jump, true);
});

test("a drop that stalled on the edge of farmland is pushed again", () => {
  const step = movementStep("drop", { x: 0, y: 64, z: 0 }, { x: 1, y: 63, z: 0 });
  const controller = createMovementController(step, snap({ position: at(0.5, 63.9375) }), { end: "settled" }, 0.6);
  assert.equal(running(controller.advance(snap({ position: at(0.9, 63.9375), velocity: { x: 0.4, y: 0, z: 0 } }))).forward, false);
  assert.equal(running(controller.advance(snap({ position: at(0.9, 63.9375) }))).forward, true);
});

// The thresholds' far side: a body half a block under its node, where the bound starts to bite.
test("a grounded step up half a block under its node still jumps", () => {
  const controller = createMovementController(stepUpStep("up", 0, 1), snap({ position: at(0.5, 63.5) }), { end: "settled" }, 0.6);
  assert.equal(controller.initialControls.jump, true);
  assert.equal(running(controller.advance(snap({ position: at(0.5, 63.5) }))).jump, true);
});

test("out of the water, a dry grounded body half a block under the node still jumps", () => {
  const wet = snap({ position: at(0.5, 63.4), isInWater: true, onGround: false });
  const controller = createMovementController(stepUpStep("out", 0, 1), wet, { end: "settled" }, 0.6);
  assert.equal(running(controller.advance(snap({ position: at(0.5, 63.5) }))).jump, true);
});

test("out of the water on a walk, a dry grounded body on its node's floor does not jump again", () => {
  const wet = snap({ position: at(0.5, 63.4), isInWater: true, onGround: false });
  const controller = createMovementController(movementStep("walk", { x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }), wet, { end: "settled" }, 0.6);
  assert.equal(running(controller.advance(snap({ position: at(0.5, 63.9375) }))).jump, false);
});

test("a drop stalled and grounded half a block under its edge is not pushed again", () => {
  const step = movementStep("drop", { x: 0, y: 64, z: 0 }, { x: 1, y: 63, z: 0 });
  const controller = createMovementController(step, snap({ position: at(0.5, 63.5) }), { end: "settled" }, 0.6);
  running(controller.advance(snap({ position: at(0.9, 63.5), velocity: { x: 0.4, y: 0, z: 0 } })));
  assert.equal(running(controller.advance(snap({ position: at(0.9, 63.5) }))).forward, false);
});

/** One navigate on `cells`; the height each landing out of water fell. `cancelOver`: cancel in the air past that x. `wet`: the body starts in the water, as it does in the game. */
async function fallsOf(cells: Record<string, FakeCell>, start: Vec3, x: number, ticksPerSecond: number,
  { cancelOver, wet = false }: { cancelOver?: number; wet?: boolean } = {}) {
  const { bot, clock } = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond },
    simulatePhysics: true, groundY: 61, position: start, cells });
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  // The game's start is set here, not left to the first physics tick (the fake's default is dry and on the ground).
  (bot.entity as { isInWater?: boolean }).isInWater = wet;
  bot.entity.onGround = !wet;
  let ground = bot.entity.onGround, peak = -Infinity;
  const falls: number[] = [];
  const cancel = new AbortController();
  const watch = () => {
    const { y } = bot.entity.position;
    const wet = (bot.entity as { isInWater?: boolean }).isInWater === true;
    if (!bot.entity.onGround) peak = ground ? y : Math.max(peak, y);
    else if (!ground && !wet) falls.push(Math.round((peak - y) * 100) / 100);
    ground = bot.entity.onGround;
    if (cancelOver !== undefined && !ground && !wet && bot.entity.position.x > cancelOver) cancel.abort();
  };
  bot.on("physicsTick", watch);
  const walk = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime),
    { x, y: 64, z: 0, range: 0, dig: false, scaffold: false }, cancel.signal), 120_000);
  // A cancel can resolve the walk in the air: run on until the body is down, so that landing is counted.
  for (let waited = 0; !bot.entity.onGround && waited < 40; waited++) await clock.advance(50);
  bot.off("physicsTick", watch);
  return { status: walk.result.status, falls, jump: bot.getControlState("jump"), forward: bot.getControlState("forward") };
}

/** A row of `lower` at x <= 0, farmland one block higher from x 1 on. */
function twoRows(lower: "farmland" | "mud"): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -6; x <= 8; x++) for (let z = -2; z <= 2; z++) {
    if (x >= 1) { cells[`${x},62,${z}`] = "dirt"; cells[`${x},63,${z}`] = "farmland"; } else cells[`${x},62,${z}`] = lower;
  }
  return cells;
}

/** The lower rows walked from, each with the height a body rests at on it. */
const LOWER_ROWS = [{ lower: "farmland", floor: 62.9375 }, { lower: "mud", floor: 62.875 }] as const;

for (const rate of [20, 10])
for (const { lower, floor } of LOWER_ROWS)
test(`a step up from a ${lower} row onto farmland never falls over one block, at ${rate} tps`, async () => {
  const walk = await fallsOf(twoRows(lower), new Vec3(0.5, floor, 0.5), 1, rate);
  assert.equal(walk.status, "succeeded");
  assert.ok(walk.falls.length > 0, "the bot never left the ground");
  // The one jump falls about 0.25; a second one from the farmland falls 1.25.
  assert.deepEqual(walk.falls.filter((fall) => fall > 1), []);
});

test("out of water onto a floor one sixteenth under its node, the jump is released and the step arrives", () => {
  const wet = snap({ position: at(0.5, 63.4), isInWater: true, onGround: false });
  const controller = createMovementController(stepUpStep("out", 0, 1), wet, { end: "settled" }, 0.6);
  // Farmland under water deep enough to count: the body is still a swimmer, moving and at rest.
  assert.equal(running(controller.advance(snap({ position: at(1.45, 63.9375), isInWater: true }))).jump, true);
  assert.equal(running(controller.advance(snap({ position: at(1.5, 63.9375), isInWater: true }))).jump, true);
  // Out of the water in the air first: a dry landing one sixteenth under the node counts only after that lift.
  running(controller.advance(snap({ position: at(1.45, 63.7), onGround: false })));
  assert.equal(running(controller.advance(snap({ position: at(1.45, 63.9375), velocity: { x: 0.11, y: 0, z: 0 } }))).jump, false);
  assert.equal(controller.advance(snap({ position: at(1.5, 63.9375) })).kind, "arrived");
});

test("out of water onto a floor one sixteenth under its node with no lift, the step up keeps its jump", () => {
  const wet = snap({ position: at(0.5, 63.4), isInWater: true, onGround: false });
  const controller = createMovementController(stepUpStep("out", 0, 1), wet, { end: "settled" }, 0.6);
  // Walked onto the floor without an airborne tick: the body has not left the ground, so the jump is still held.
  assert.equal(running(controller.advance(snap({ position: at(1.45, 63.9375), velocity: { x: 0.11, y: 0, z: 0 } }))).jump, true);
});

/** A level farm with one water cell at x 0. */
function levelFarm(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -4; x <= 4; x++) for (let z = -2; z <= 2; z++) { cells[`${x},62,${z}`] = "dirt"; cells[`${x},63,${z}`] = "farmland"; }
  cells["0,63,0"] = "water";
  return cells;
}

for (const rate of [20, 10]) for (const x of [1, 3])
test(`out of the farm's water onto level farmland never falls over one block (to x ${x}), at ${rate} tps`, async () => {
  const walk = await fallsOf(levelFarm(), new Vec3(0.5, 63.4, 0.5), x, rate, { wet: true });
  assert.equal(walk.status, "succeeded");
  assert.ok(walk.falls.length > 0, "the bot never left the water");
  // The one jump out of the water falls about 0.53; each hop after it fell 1.25.
  assert.deepEqual(walk.falls.filter((fall) => fall > 1), []);
});

// A cancel in the air lands once, and the cancelled walk holds no control: on a step up from dry ground, and out of the water.
// The water exit is released early, so its hop is low: the body overlaps the farmland column from x 0.7, the cancel there.
for (const [how, cells, start, wet, cancelOver] of [
  ["on a step up", () => twoRows("farmland"), new Vec3(0.5, 62.9375, 0.5), false, 1],
  ["out of the water", levelFarm, new Vec3(0.5, 63.4, 0.5), true, 0.7],
] as const)
test(`a cancel in the air, ${how}, lands once on the farmland and holds no control`, async () => {
  const walk = await fallsOf(cells(), start, 3, 20, { cancelOver, wet });
  assert.equal(walk.status, "cancelled");
  assert.equal(walk.falls.length, 1, `landings ${JSON.stringify(walk.falls)}`);
  assert.ok(walk.falls[0] <= 1, `the landing fell ${walk.falls[0]}`);
  assert.deepEqual([walk.jump, walk.forward], [false, false]);
});

/** A floor of snow `low` at x <= 0 and a stone floor under `top` from x 1 on: the step from the one onto the other. */
function snowStep(low: FakeCell, top: FakeCell): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -3; x <= 4; x++) for (let z = -2; z <= 2; z++) {
    if (x >= 1) { cells[`${x},63,${z}`] = "stone"; cells[`${x},64,${z}`] = top; } else cells[`${x},63,${z}`] = low;
  }
  return cells;
}
const snow = (layers: number): FakeCell => ({ name: "snow", properties: { layers } });

// Deep snow under the takeoff: the body stands half a block under its node before it jumps, so the jump is owed until it has left the ground.
for (const rate of [20, 10])
for (const [lowLayers, lowHeight, topLayers] of [[6, 0.625, 4], [6, 0.625, 5], [7, 0.75, 4], [7, 0.75, 5]] as const)
test(`a step up from ${lowLayers} snow layers onto ${topLayers} arrives, at ${rate} tps`, async () => {
  const { bot, clock } = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
    simulatePhysics: true, groundY: 62, position: new Vec3(-1.5, 63 + lowHeight, 0.5), cells: snowStep(snow(lowLayers), snow(topLayers)) });
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const walk = await clock.settle(new ActionRunner().run(createNavigateAction(bot, runtime),
    { x: 3, z: 0, near_y: 64, range: 1, dig: false, scaffold: false }), 60_000);
  assert.equal(walk.result.status, "succeeded");
});

test("a step up that begins in the air jumps again when it lands on its node's floor", () => {
  const controller = createMovementController(stepUpStep("up", 0, 1), snap({ position: at(0.5, 63.6), onGround: false }), { end: "settled" }, 0.6);
  assert.equal(running(controller.advance(snap({ position: at(0.5, 63.9375) }))).jump, true);
});

/**
 * One step up from x 0 to x 1, run by the real actuator on the game's physics. Returns how the step ended and the height
 * of each touchdown; `lifts` counts the times the body left the ground upwards. `velocity`: the step is handed a body in
 * the air. `knock`: a zombie's hit cuts the first lift.
 */
async function oneStepUp(cells: Record<string, FakeCell>, groundY: number, start: Vec3, ticksPerSecond: number,
  { velocity, knock = false }: { velocity?: Vec3; knock?: boolean } = {}) {
  const { bot, clock, combat } = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond },
    simulatePhysics: true, groundY, position: start, cells,
    entities: knock ? { 2: { name: "zombie", position: new Vec3(2.5, 65, 0.5) } } : {} });
  using _timers = clock.install();
  bot.entity.onGround = velocity === undefined;
  if (velocity) bot.entity.velocity.update(velocity);
  let ground = bot.entity.onGround, last = start.y, lifts = 0, knocked = false;
  const landings: number[] = [];
  const watch = () => {
    const { y } = bot.entity.position;
    if (ground && !bot.entity.onGround && y > last) lifts++;
    if (!ground && bot.entity.onGround) landings.push(y);
    ground = bot.entity.onGround;
    last = y;
    if (knock && !knocked && !ground) { knocked = true; combat.hurtBot(1, 2); }
  };
  bot.on("physicsTick", watch);
  const step = await clock.settle(executeBotMovement(new MineflayerBot(mineflayerBotSurface(bot), { revision: 1 }), stepUpStep("up", 0, 1), { end: "settled" }), 30_000);
  bot.off("physicsTick", watch);
  return { kind: step.kind, landings, lifts };
}

for (const rate of [20, 10])
test(`a first jump cut by a knock that lands the body back on a deep-snow takeoff floor jumps again and arrives, at ${rate} tps`, async () => {
  const walk = await oneStepUp(snowStep(snow(6), snow(4)), 62, new Vec3(0.5, 63.625, 0.5), rate, { knock: true });
  assert.equal(walk.landings[0], 63.625, "the knock did not land the body back on the takeoff floor");
  // The end on the upper snow (64.375) takes a second jump: the rise from 63.625 is more than a walked step.
  assert.deepEqual([walk.kind, walk.landings.at(-1)], ["completed", 64.375]);
});

// Pressed against the tread the body only touches the destination's column: it is not on that floor and owes its jump.
test("a step up from deep snow, pressed against its tread, jumps and arrives", async () => {
  const walk = await oneStepUp(snowStep(snow(6), snow(4)), 62, new Vec3(0.7, 63.625, 0.5), 20);
  assert.deepEqual([walk.kind, walk.landings.at(-1)], ["completed", 64.375]);
});

// Handed over in the air (a knock, a drop): the touchdown on the farmland is the landing, not a new takeoff.
for (const rate of [20, 10])
for (const [where, x] of [["in the target column", 1.2], ["on the lip", 0.8]] as const)
test(`a step up that begins in the air and lands on the farmland ${where} does not hop, at ${rate} tps`, async () => {
  const walk = await oneStepUp(twoRows("farmland"), 61, new Vec3(x, 64.3, 0.5), rate, { velocity: new Vec3(0.12, -0.1, 0) });
  assert.equal(walk.landings[0], 63.9375, "the body did not land on the farmland");
  assert.deepEqual([walk.kind, walk.lifts], ["completed", 0]);
});
