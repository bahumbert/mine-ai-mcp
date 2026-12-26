import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { anyClearSpot, planToss, type OtherPlayer } from "./hand-over-clearance.js";

const at = (x: number, z: number, y = 64) => new Vec3(x, y, z);
const other = (x: number, z: number, y = 64): OtherPlayer => ({ name: "Other", position: at(x, z, y) });
const recipient = at(0, 0);

test("nobody else near: the toss is aimed at the recipient, as it was", () => {
  assert.equal(planToss(at(1.9, 0), recipient, [])?.aimDistance, 1.9);
  assert.equal(planToss(at(0, 0), recipient, [])?.aimDistance, 0, "a giver on the recipient's own spot has a plan too");
});

test("a player beside the resting toss leaves no plan from that side", () => {
  // Aimed from 1.9 the toss rests 1.33 along, at x 0.57; thrown short, at x 1.1. The player reaches both.
  assert.equal(planToss(at(1.9, 0), recipient, [other(1, 1)]), null);
});

test("from the far side of a close player the toss is thrown short, out of their reach and within the recipient's", () => {
  // Thrown at the feet from 1.9 it rests at x 0.57, 1.47 from a player at x -0.9: inside their reach plus the scatter.
  const plan = planToss(at(1.9, 0), recipient, [other(-0.9, 0)]);
  assert.ok(plan !== null && plan.aimDistance < 1.9, `aimed ${plan?.aimDistance}`);
  assert.ok(plan.rest.x > 0.57 && plan.rest.x <= 1.1 + 1e-9, `rests at ${plan.rest.x}`);
});

test("the edge of another player's pickup box: just inside with the scatter leaves no plan, just outside does", () => {
  // Thrown at the feet from 1 block it rests at x 0.3. The box is 0.3 + 1 + 0.125 wide each way, plus 0.2 of scatter: 1.625.
  assert.equal(planToss(at(1, 0), recipient, [other(0.3, 1.62)]), null);
  assert.equal(planToss(at(1, 0), recipient, [other(0.3, 1.63)])?.aimDistance, 1);
});

test("a player far above or below is no taker", () => {
  assert.equal(planToss(at(1, 0), recipient, [other(0.3, 0, 68)])?.aimDistance, 1);
  assert.equal(planToss(at(1, 0), recipient, [other(0.3, 0, 60)])?.aimDistance, 1);
});

test("crowds like those of the live run t27c (2026-12-22) leave a spot to toss from; a ring of players leaves none", () => {
  assert.equal(anyClearSpot(recipient, [other(1.3, 0), other(0, 1.3)]), true);
  assert.equal(anyClearSpot(recipient, [other(1.1, 0), other(-0.7, 1.98)]), true);
  assert.equal(anyClearSpot(recipient, [other(1, 0), other(-1, 0), other(0, 1), other(0, -1)]), false);
});
