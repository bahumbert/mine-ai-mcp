/** A walk step a body has left sideways, and a step in place a body was moved from: what the movement controller does. */
import assert from "node:assert/strict";
import test from "node:test";
import { facing, movementStep, snap } from "../../test-support/navigation.js";
import type { MovementKind } from "../movements/movement.js";
import { type MovementExecution, type MovementSnapshot, createMovementController } from "./movement-controller.js";

const from = { x: 0, y: 63, z: 0 };
const ahead = { x: 2, y: 63, z: 0 };
const CONTINUOUS: MovementExecution = { end: "continuous" };
const SETTLED: MovementExecution = { end: "settled" };

/** The first tick of a `kind` step from `from` to `to`, read for a body that is at `body`. */
function tickOf(kind: MovementKind, to: typeof from, body: Partial<MovementSnapshot>, execution = SETTLED) {
  const start = snap({ position: { x: 0.5, y: 63, z: 0.5 } });
  const controller = createMovementController(movementStep(kind, from, to, { expectedTicks: 40 }), start, execution, 0);
  return controller.advance({ ...start, ...body });
}

for (const kind of ["walk", "sprint"] as const)
  for (const side of [-1, 1])
    for (const execution of [SETTLED, CONTINUOUS])
      test(`a grounded ${kind} more than a block beside its line (side ${side}, ${execution.end}) has failed`, () => {
        const at = (off: number) => ({ position: { x: 1.2, y: 63, z: 0.5 + side * off } });
        assert.equal(tickOf(kind, ahead, at(0.99), execution).kind, "running");
        assert.equal(tickOf(kind, ahead, at(1.01), execution).kind, "failed");
      });

test("a diagonal walk measures the distance across its line, not along an axis", () => {
  const at = (x: number, z: number) => tickOf("walk", { x: 2, y: 63, z: 2 }, { position: { x, y: 63, z } }).kind;
  // Far from the start on both axes and still on the line; then 0.99 and 1.01 across it.
  assert.equal(at(1.9, 1.9), "running");
  assert.equal(at(1.5 - 0.99 * Math.SQRT1_2, 1.5 + 0.99 * Math.SQRT1_2), "running");
  assert.equal(at(1.5 - 1.01 * Math.SQRT1_2, 1.5 + 1.01 * Math.SQRT1_2), "failed");
});

test("a step in place strafes only while the body would come to rest outside its cell", () => {
  // Facing +x, the stance at the cell's centre; `speed` is along x. A body in its cell and still moving must not be
  // tapped toward the stance: the taps kept it above the settling speed until the deadline.
  const keys = (x: number, speed: number) => {
    const tick = tickOf("walk", from, { position: { x, y: 63, z: 0.5 }, velocity: { x: speed, y: 0, z: 0 } });
    assert.ok(tick.kind === "running", tick.kind);
    return Object.entries(tick.controls).filter(([, held]) => held).map(([control]) => control);
  };
  assert.deepEqual(keys(0.75, 0.05), [], "rests in the cell");
  assert.deepEqual(keys(0.9, 0.2), ["back"], "coasting out of the cell");
  assert.deepEqual(keys(1.1, -0.2), [], "coasting back into it");
  assert.deepEqual(keys(1.01, 0), ["back"], "still, just outside");
});

test("the guard leaves alone a body in the air and the steps that own their sideways motion", () => {
  const beside = { position: { x: 1.2, y: 63, z: 2 } };
  assert.equal(tickOf("walk", ahead, { ...beside, onGround: false }).kind, "running");
  assert.equal(tickOf("drop", { x: 1, y: 62, z: 0 }, beside).kind, "running");
  assert.equal(tickOf("step_up", { x: 1, y: 64, z: 0 }, beside).kind, "running");
});

for (const [name, offset, key] of [
  ["ahead of", { x: -0.7, z: 0 }, "forward"],
  ["behind", { x: 0.7, z: 0 }, "back"],
  ["left of", { x: 0, z: 0.7 }, "left"],
  ["right of", { x: 0, z: -0.7 }, "right"],
] as const)
  test(`a body moved so that its stance is ${name} it walks back with that key, the head unmoved`, () => {
    // Facing +x in the next cell; the stance of the step in place is the centre of the cell it was moved from.
    const position = { x: 0.5 + offset.x, y: 63, z: 0.5 + offset.z };
    const tick = tickOf("walk", from, { position, yaw: facing(1, 0) });
    assert.ok(tick.kind === "running", tick.kind);
    assert.equal(tick.steeringTarget, undefined);
    assert.deepEqual(Object.entries(tick.controls).filter(([, held]) => held).map(([control]) => control), [key]);
  });

test("a step in place holds nothing in the air, and has failed once the body stands more than a block from its stance", () => {
  const away = (x: number, onGround = true) => tickOf("walk", from, { position: { x, y: 63, z: 0.5 }, onGround });
  assert.equal(away(1.49).kind, "running");
  assert.equal(away(1.51).kind, "failed");
  const falling = away(1.7, false);
  assert.ok(falling.kind === "running" && Object.values(falling.controls).every((held) => !held));
});
