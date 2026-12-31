// The escape heading a lit creeper leaves by: a one-block step, the angles, the landing sweep and the crowd rule.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../../test-support/fake-bot/index.js";
import type { CreeperObservation } from "../../perception/combat/creepers.js";
import { creeperRetreatPlan } from "./creeper-retreat.js";

// The bot stands in cell (0, 64, 0); the ground under it is stone at 63 and below.
const FEET = new Vec3(0.5, 64, 0.5);
const ANGLES = [0, 22.5, -22.5, 45, -45, 67.5, -67.5, 90, -90];

function unit(degrees: number): Vec3 {
  const radians = (degrees * Math.PI) / 180;
  return new Vec3(Math.cos(radians), 0, Math.sin(radians));
}

/** A lit creeper three blocks behind the bot, so the escape away from it runs toward `degrees`. */
function creeperBehind(degrees: number): CreeperObservation {
  return { id: 7, position: FEET.minus(unit(degrees).scaled(3)), distance: 3, swelling: true, observed: true };
}

/** Cells of the ring of eight around the bot, each as `x,y,z` keys at the given heights. */
function ring(heights: readonly number[], except: readonly string[] = []): Record<string, string> {
  const cells: Record<string, string> = {};
  for (const x of [-1, 0, 1]) for (const z of [-1, 0, 1]) {
    if (x === 0 && z === 0) continue;
    for (const y of heights) if (!except.includes(`${x},${z}`)) cells[`${x},${y},${z}`] = "stone";
  }
  return cells;
}

/** A one-block step on the escape side: stone at feet height in the cells ahead, open above, the same stone floor beyond. */
function stepAhead(degrees: number, reach = 8): Record<string, string> {
  const cells: Record<string, string> = {};
  for (let x = -reach; x <= reach; x++) for (let z = -reach; z <= reach; z++) {
    if ((x === 0 && z === 0) || Math.hypot(x, z) > reach) continue;
    if (new Vec3(x, 0, z).normalize().dot(unit(degrees)) < 0.85) continue;
    cells[`${x},64,${z}`] = "stone";
  }
  return cells;
}

function plan(cells: Record<string, string>, degrees: number, entities: Record<number, { name: string; position: Vec3 }> = {}) {
  const { bot } = createFakeBot({ cells, position: FEET, entities });
  return creeperRetreatPlan(bot, [creeperBehind(degrees)], null, new Set());
}

test("a one-block step is taken on every heading, with the jump held", () => {
  for (const degrees of ANGLES) {
    const result = plan(stepAhead(degrees), degrees);
    assert.ok(result.heading && result.heading.dot(unit(degrees)) > 0.99, `heading at ${degrees}`);
    assert.equal(result.jump, true, `jump at ${degrees}`);
  }
});

test("a flat floor gives a heading with the jump released", () => {
  const result = plan({}, 0);
  assert.ok(result.heading);
  assert.equal(result.jump, false);
});

test("a two-high wall on every heading gives no heading, counted as wall", () => {
  for (const degrees of [0, 45, 90, -67.5]) {
    const result = plan(ring([64, 65]), degrees);
    assert.equal(result.heading, null, `heading at ${degrees}`);
    assert.ok(result.refused.wall > 0, `wall count at ${degrees}`);
  }
});

test("each heading is counted once when the escape is blocked", () => {
  const result = plan(ring([64, 65]), 0);
  const { toward, wall, ground, crowd } = result.refused;
  // Ten candidates: the crowd's away heading and the nine angles.
  assert.equal(toward + wall + ground + crowd, 10);
});

test("a step with a block two above the bot's own cell gives no heading, counted as wall", () => {
  // The corridor past a one-block step, with stone above the bot: the jump has no head room.
  const cells = { ...ring([64, 65], ["1,0"]), "1,64,0": "stone", "2,64,0": "stone", "3,64,0": "stone", "4,64,0": "stone", "0,66,0": "stone" };
  const result = plan(cells, 0);
  assert.equal(result.heading, null);
  assert.ok(result.refused.wall > 0);
});

test("a step whose landing is magma is refused as ground", () => {
  // Magma under the landing burns and hurts: it is no safe support, though the block is solid.
  const cells: Record<string, string> = { ...ring([64, 65], ["1,0"]), "1,64,0": "stone" };
  for (let x = 2; x <= 8; x++) cells[`${x},64,0`] = "magma_block";
  const result = plan(cells, 0);
  assert.equal(result.heading, null);
  assert.ok(result.refused.ground > 0);
});

test("water on a step is refused, counted as ground", () => {
  // Only the corridor ahead is open; its step's top cell holds water.
  const cells = { ...ring([64, 65], ["1,0"]), "1,64,0": "stone", "1,65,0": "water", "2,64,0": "stone", "3,64,0": "stone", "4,64,0": "stone" };
  const result = plan(cells, 0);
  assert.equal(result.heading, null);
  assert.ok(result.refused.ground > 0);
});

// The corridor past a step, with lava in the floor of one cell: lava 1 to 3 cells past the step is refused, 4 is taken.
for (const [lavaCell, taken] of [[2, false], [3, false], [4, false], [5, true]] as const) {
  test(`lava ${lavaCell - 1} blocks past a step ${taken ? "is taken" : "is refused"}`, () => {
    const cells = { ...ring([64, 65], ["1,0"]), "1,64,0": "stone" };
    for (let x = 2; x <= 8; x++) cells[`${x},64,0`] = x === lavaCell ? "lava" : "stone";
    const result = plan(cells, 0);
    if (taken) {
      assert.ok(result.heading && result.heading.dot(unit(0)) > 0.99);
      assert.equal(result.jump, true);
    } else {
      assert.equal(result.heading, null);
      assert.ok(result.refused.ground > 0);
    }
  });
}

test("a heading beyond 90 degrees is not chosen even when it alone clears the crowd", () => {
  // The 135-degree sweep is open only through (-1,1); the zombie on the 90-degree side fails the crowd rule there.
  const zombie = { name: "zombie", position: new Vec3(0.5, 64, 3.5) };
  const result = plan(ring([64, 65], ["0,1", "-1,0", "-1,1"]), 0, { 8: zombie });
  assert.ok(result.heading && result.heading.dot(unit(90)) > 0.99, "the 90-degree heading, not 135");
});

test("only the 67.5-degree side open gives that side", () => {
  // From x 0.3 the 67.5-degree sweep touches only (0,1) and (1,1); the 45 and 22.5 sweeps also touch the walled (1,0).
  const at = new Vec3(0.3, 64, 0.5);
  const { bot } = createFakeBot({ cells: ring([64, 65], ["0,1", "1,1"]), position: at });
  const fuse = [{ id: 7, position: at.offset(-3, 0, 0), distance: 3, swelling: true, observed: true }];
  const result = creeperRetreatPlan(bot, fuse, null, new Set());
  assert.ok(result.heading && result.heading.dot(unit(67.5)) > 0.99, "the 67.5-degree side");
});

test("with no heading clear of the crowd, the committed heading holds over the fallback", () => {
  // Nine zombies 2.5 blocks out, one per 22.5 degrees across the west half: every heading meets one. The committed heading
  // (225 degrees) still separates from the creeper and sweeps clear, so it is kept; the fallback would pick another side.
  const zombies: Record<number, { name: string; position: Vec3 }> = {};
  [-90, -67.5, -45, -22.5, 0, 22.5, 45, 67.5, 90].forEach((offset, i) => {
    zombies[20 + i] = { name: "zombie", position: FEET.plus(unit(180 + offset).scaled(2.5)) };
  });
  const { bot } = createFakeBot({ position: FEET, entities: zombies });
  const creeper = [{ id: 7, position: new Vec3(3.5, 64, 0.1), distance: 3, swelling: true, observed: true }];
  const committed = unit(225);
  const result = creeperRetreatPlan(bot, creeper, committed, new Set());
  assert.ok(result.heading, "a heading is still chosen");
  assert.ok(result.heading.dot(committed) > 0.99, `committed ${committed} kept, got ${result.heading}`);
});

test("a zombie on the only open heading leaves that heading chosen", () => {
  const cells = { ...ring([64, 65], ["1,0"]) };
  const zombie = { name: "zombie", position: new Vec3(3.5, 64, 0.5) };
  const result = plan(cells, 0, { 8: zombie });
  assert.ok(result.heading && result.heading.dot(unit(0)) > 0.99);
});

test("only the 90-degree side open gives that side", () => {
  // The 90-degree sweep touches only the cell (0,1); the 45 and 67.5 sweeps also touch (1,0), so they stay walled.
  const result = plan({ ...ring([64, 65], ["0,1"]) }, 0);
  assert.ok(result.heading);
  assert.ok(result.heading.dot(unit(90)) > 0.99, "the 90-degree side");
});

test("a zombie on the 0-degree heading leaves the 45-degree heading, which clears it, chosen", () => {
  // The cells (1,0), (1,1) and (0,1) are open, so the 45-degree sweep clears; the zombie ahead fails the crowd rule at 0 degrees.
  const cells = { ...ring([64, 65], ["1,0", "1,1", "0,1"]) };
  const zombie = { name: "zombie", position: new Vec3(3.5, 64, 0.5) };
  const result = plan(cells, 0, { 8: zombie });
  assert.ok(result.heading);
  assert.ok(result.heading.dot(unit(45)) > 0.99, "the 45-degree heading, not the zombie's");
});

test("feet on a path block give the same heading as full ground", () => {
  const cells = { "0,63,0": "dirt_path" };
  const onPath = createFakeBot({ cells, position: new Vec3(0.5, 63.9375, 0.5) });
  const onGround = createFakeBot({ cells: {}, position: FEET });
  const creeper = [creeperBehind(0)];
  const pathPlan = creeperRetreatPlan(onPath.bot, creeper, null, new Set());
  const groundPlan = creeperRetreatPlan(onGround.bot, creeper, null, new Set());
  assert.ok(pathPlan.heading && groundPlan.heading);
  assert.ok(pathPlan.heading.dot(groundPlan.heading) > 0.99);
});
