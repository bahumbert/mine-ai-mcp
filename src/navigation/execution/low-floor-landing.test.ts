// A walk that ends on a floor lower than its node (farmland) lands once: no second jump tramples the crop.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigateAction } from "../../actions/navigate/navigate.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot, createFakeClock, type FakeCell } from "../../test-support/fake-bot/index.js";
import { movementStep, snap, stepUpStep } from "../../test-support/navigation.js";
import { createNavigationRuntime } from "../index.js";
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
    if (cancelOver !== undefined && !ground && bot.entity.position.x > cancelOver) cancel.abort();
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
test(`a step up from a ${lower} row onto farmland lands once, at ${rate} tps`, async () => {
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
  assert.equal(running(controller.advance(snap({ position: at(1.45, 63.9375), velocity: { x: 0.11, y: 0, z: 0 } }))).jump, false);
  assert.equal(controller.advance(snap({ position: at(1.5, 63.9375) })).kind, "arrived");
});

/** A level farm with one water cell at x 0. */
function levelFarm(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -4; x <= 4; x++) for (let z = -2; z <= 2; z++) { cells[`${x},62,${z}`] = "dirt"; cells[`${x},63,${z}`] = "farmland"; }
  cells["0,63,0"] = "water";
  return cells;
}

for (const rate of [20, 10]) for (const x of [1, 3])
test(`out of the farm's water onto level farmland lands once (to x ${x}), at ${rate} tps`, async () => {
  const walk = await fallsOf(levelFarm(), new Vec3(0.5, 63.4, 0.5), x, rate, { wet: true });
  assert.equal(walk.status, "succeeded");
  assert.ok(walk.falls.length > 0, "the bot never left the water");
  // The one jump out of the water falls about 0.53; each hop after it fell 1.25.
  assert.deepEqual(walk.falls.filter((fall) => fall > 1), []);
});

// A cancel in the air over the farmland lands once, and the cancelled walk holds no control: on a step up from dry ground, and out of the water.
for (const [how, cells, start, wet] of [
  ["on a step up", () => twoRows("farmland"), new Vec3(0.5, 62.9375, 0.5), false],
  ["out of the water", levelFarm, new Vec3(0.5, 63.4, 0.5), true],
] as const)
test(`a cancel in the air over the farmland, ${how}, lands once and holds no control`, async () => {
  const walk = await fallsOf(cells(), start, 3, 20, { cancelOver: 1, wet });
  assert.equal(walk.status, "cancelled");
  assert.equal(walk.falls.length, 1, `landings ${JSON.stringify(walk.falls)}`);
  assert.ok(walk.falls[0] <= 1, `the landing fell ${walk.falls[0]}`);
  assert.deepEqual([walk.jump, walk.forward], [false, false]);
});
