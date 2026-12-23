// A step up out of water onto farmland releases jump and push while the bank would lift the body too high to land softly.
// These check the controls at the release point only; the fall height is measured on the real server, by the scenario
// navigation/no-hop-out-of-farm-water.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, type FakeCell } from "../../test-support/fake-bot/index.js";
import { snap, stepUpStep } from "../../test-support/navigation.js";
import { MineflayerBot, mineflayerBotSurface } from "../mineflayer/bot.js";
import { createMovementController, type MovementController, type MovementExecution, type MovementTick } from "./movement-controller.js";

/** The step is from the water cell (0, 63) up to the floor at y 64 of the next column: the release point is 63.55. */
const step = stepUpStep("out", 0, 1);
const swimmer = (y: number, verticalMomentum: number) =>
  snap({ position: { x: 0.5, y, z: 0.5 }, isInWater: true, onGround: false, verticalMomentum });
const LOW = swimmer(63.3, 0.24);
const HIGH = swimmer(63.3, 0.26);

function lift(tick: MovementTick) {
  assert.equal(tick.kind, "running");
  if (tick.kind !== "running") throw new Error("the movement released the body");
  return { jump: tick.controls.jump, forward: tick.controls.forward };
}
const PUSHED = { jump: true, forward: true };
const RELEASED = { jump: false, forward: false };
const controller = (execution: Partial<MovementExecution> = { farmlandLanding: true }) =>
  createMovementController(step, LOW, { end: "settled", ...execution }, 0.6);

test("onto farmland, a swimmer is pushed up only while its next tick ends under the release point", () => {
  const exit = controller();
  assert.deepEqual(lift(exit.advance(LOW)), PUSHED);
  assert.deepEqual(lift(exit.advance(HIGH)), RELEASED);
  assert.deepEqual(lift(exit.advance(swimmer(63.6, -0.02))), RELEASED);
  assert.deepEqual(lift(exit.advance(swimmer(63.6, -0.07))), PUSHED);
});

/** A released swimmer keeps to the middle of its takeoff cell, facing the bank: a current must not carry it off the step. */
for (const [where, x, z, key] of [["behind it", 0.1, 0.5, "forward"], ["on the bank", 0.75, 0.5, "back"],
  ["left of the line", 0.5, 0.2, "right"], ["right of the line", 0.5, 0.8, "left"]] as const)
  test(`a released swimmer carried ${where} swims back without jumping`, () => {
    const exit = controller();
    exit.advance(LOW);
    const tick = exit.advance(snap({ position: { x, y: 63.3, z }, isInWater: true, onGround: false, verticalMomentum: 0.26 }));
    assert.equal(tick.kind, "running");
    if (tick.kind !== "running") return;
    assert.deepEqual(Object.entries(tick.controls).filter(([, held]) => held).map(([control]) => control), [key]);
  });

test("out of the water the release does not steer: a body in the air over the bank keeps flying forward", () => {
  const air = snap({ position: { x: 0.8, y: 63.9, z: 0.5 }, onGround: false, verticalMomentum: 0.3 });
  assert.deepEqual(lift(controller().advance(air)), { jump: true, forward: true });
});

test("a swimmer still in the water after 60 ticks is pushed out anyway: getting out beats the crop", () => {
  const exit: MovementController = controller();
  for (let tick = 1; tick < 60; tick++) assert.deepEqual(lift(exit.advance(HIGH)), RELEASED, `tick ${tick}`);
  assert.deepEqual(lift(exit.advance(HIGH)), PUSHED);
});

/** The controls the real actuator's step up gives a high swimmer, with `support` under the destination and `feet` in it. */
async function preparedLift(support: FakeCell, feet: FakeCell = "air") {
  const { bot } = createFakeBot({ position: new Vec3(0.5, 63.3, 0.5), groundY: 61,
    cells: { "0,63,0": "water", "1,63,0": support, "1,64,0": feet } });
  (bot.entity as { isInWater?: boolean }).isInWater = true;
  bot.entity.onGround = false;
  bot.entity.yaw = -Math.PI / 2; // facing the destination, so the push is `forward`
  bot.entity.velocity.set(0, 0.26, 0);
  const actuator = new MineflayerBot(mineflayerBotSurface(bot), { revision: 1 });
  const prepared = await actuator.prepareMovement(step, { runId: "run", planId: "plan", stepId: step.id, attempt: 1 },
    new AbortController().signal, { end: "settled" }, () => actuator.movementSnapshot());
  assert.equal(prepared.kind, "ready");
  if (prepared.kind !== "ready") throw new Error("no controller");
  return { jump: prepared.controller.initialControls.jump, forward: prepared.controller.initialControls.forward };
}

test("the actuator releases for a farmland destination, from the engine's own vertical speed", async () => {
  assert.deepEqual(await preparedLift("farmland"), RELEASED);
});

test("the actuator keeps the lift for a dirt destination and for farmland under water", async () => {
  assert.deepEqual(await preparedLift("dirt"), PUSHED);
  assert.deepEqual(await preparedLift("farmland", "water"), PUSHED);
});
