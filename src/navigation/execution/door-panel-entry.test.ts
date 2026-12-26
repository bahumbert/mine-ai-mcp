/**
 * The moves that go between neighbouring columns still enter an open door's cell from off its centre, on the panel's
 * side (plan 2026-12-24-r64-body Task 8): only a gap jump is refused there. Real planner, executor and controllers on a
 * fake bot with the game's own physics; the door faces south, so its panel fills the east 3/16 of its cell.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, type FakeCell } from "../../test-support/fake-bot/index.js";
import { exactBlockGoal } from "../goals/index.js";
import { MineflayerBot, mineflayerBotSurface } from "../mineflayer/bot.js";
import { MineflayerWorldView } from "../mineflayer/world.js";
import { createMovementPolicy } from "../movements/policy.js";
import { runNavigation } from "../navigate.js";
import { createNavigator } from "../orchestration/navigator.js";

/** Stone at and below; the low floor's feet stand one above. */
const GROUND = 63;
/** How far from its cell's centre the body starts, toward the panel: it touches the wall, far past the 0.0125 the panel leaves. */
const OFF_CENTRE = 0.2;

/**
 * Twice the worst measured on the fake clock, the same in 3 runs at 20 and 10 tps: a walk answers at 550 ms, a step up
 * and a drop at 1050 ms, the world age from 0 at most 20.
 */
const ANSWERED_BY_MS = 2_100;
const ANSWERED_BY_AGE = 40;

const door = (half: "lower" | "upper"): FakeCell =>
  ({ name: "oak_door", properties: { half, facing: "south", hinge: "left", open: true, powered: false } });

/** A walled lane along z with the door at z 2, its feet `doorRise` above the start's (-1, 0 or 1). */
function lane(doorRise: -1 | 0 | 1) {
  const start = doorRise === -1 ? GROUND + 2 : GROUND + 1;
  const doorFeet = start + doorRise;
  const cells: Record<string, FakeCell> = {};
  for (let z = -1; z <= 4; z++) {
    for (let y = GROUND + 1; y <= GROUND + 5; y++) for (const x of [-1, 1]) cells[`${x},${y},${z}`] = "stone";
    const floor = z < 2 ? start - 1 : doorFeet - 1;
    for (let y = GROUND + 1; y <= floor; y++) cells[`0,${y},${z}`] = "stone";
  }
  cells[`0,${doorFeet},2`] = door("lower");
  cells[`0,${doorFeet + 1},2`] = door("upper");
  return { cells, start, doorFeet };
}

for (const rate of [20, 10]) {
  for (const [name, doorRise] of [["a walk", 0], ["a step up", 1], ["a one-block drop", -1]] as const) {
    test(`${name} into an open door's cell arrives from off centre at ${rate} tps`, async () => {
      const { cells, start, doorFeet } = lane(doorRise);
      const clock = createFakeClock({ mode: "mocked" });
      const { bot } = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.5 + OFF_CENTRE, start, 0.5),
        groundY: GROUND, cells, server: { ticksPerSecond: rate, startAge: 0 } });
      const world = new MineflayerWorldView(bot);
      const navigator = createNavigator({ world, bot: new MineflayerBot(mineflayerBotSurface(bot), world) });
      using _timers = clock.install();
      const result = await clock.settle(runNavigation(navigator, {
        movements: createMovementPolicy({ allowDigging: false, allowPlacing: false }),
        goal: exactBlockGoal({ x: 0, y: doorFeet, z: 2 }),
      }), 30_000);
      world.close();
      assert.equal(result.status, "completed");
      const at = bot.entity.position.floored();
      assert.deepEqual([at.x, at.y, at.z], [0, doorFeet, 2]);
      assert.ok(clock.now() <= ANSWERED_BY_MS && bot.time.age <= ANSWERED_BY_AGE, `answered at ${clock.now()} ms, world age ${bot.time.age}`);
    });
  }
}
