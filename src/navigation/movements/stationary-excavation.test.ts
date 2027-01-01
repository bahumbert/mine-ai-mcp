/** A dig from where the body stands leaves the body there: the real navigator, Mineflayer's physics and the shared fake. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { confirmFakeDigs } from "../../test-support/life-saving-placements.js";
import { clearedTargetGoal } from "../../test-support/navigation.js";
import type { Goal } from "../goals/goal.js";
import { exactBlockGoal } from "../goals/index.js";
import { createNavigationRuntime } from "../runtime.js";
import { createMovementPolicy } from "./policy.js";

/** The platform's westmost cell: west of it is air down to the floor 25 blocks below, as in the fall (cj1e, 29 December). */
const PLATFORM_WEST = -5;
const FLOOR_BELOW = 37;
const RECORDED_YAW = 1.707;
/**
 * The recorded stance inside its cell (-947.51747 / 1552.36581). Two decimals are not enough: a walk from (0.48, 0.37)
 * along this yaw creeps into the braking point of the line to it, the exact one never does.
 */
const RECORDED_STANCE = { x: 0.48253, z: 0.36581 };
const MOVEMENT_KEYS = ["forward", "back", "left", "right", "jump", "sprint"] as const;

type Offset = { readonly x: number; readonly z: number };
const SIDES: Record<string, Offset> = { west: { x: -1, z: 0 }, east: { x: 1, z: 0 }, north: { x: 0, z: -1 }, south: { x: 0, z: 1 } };

/** A bot at `at` on the platform with a crafting table on one side of its cell, and what its body and keys did each tick. */
function atTableBesideDrop(at: Offset, side: Offset, ticksPerSecond = 20) {
  const feet = { x: Math.floor(at.x), y: 63, z: Math.floor(at.z) };
  const table = { x: feet.x + side.x, y: 63, z: feet.z + side.z };
  const cells: Record<string, string> = { [`${table.x},63,${table.z}`]: "crafting_table" };
  for (let x = PLATFORM_WEST; x <= 6; x++) for (let z = -5; z <= 5; z++) cells[`${x},62,${z}`] = "stone";
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, position: new Vec3(at.x, 63, at.z), simulatePhysics: true, groundY: FLOOR_BELOW,
    cells, server: { ticksPerSecond } });
  confirmFakeDigs(harness);
  const { bot } = harness;
  bot.entity.yaw = RECORDED_YAW;
  const seen = { strayed: 0, keys: new Set<string>(), moved: 0, failed: 0, moving: () => {} };
  bot.on("physicsTick", () => {
    seen.strayed = Math.max(seen.strayed, Math.hypot(bot.entity.position.x - at.x, bot.entity.position.z - at.z));
    for (const key of MOVEMENT_KEYS) if (bot.controlState[key]) seen.keys.add(key);
  });
  const navigation = createNavigationRuntime(bot);
  navigation.onEvent((event) => {
    if (event.kind === "step_failed") seen.failed++;
    if (event.kind !== "step_phase" || event.phase !== "moving" || !event.stepId.startsWith("excavate:")) return;
    seen.moved++;
    seen.moving();
  });
  const added = listenersAddedSince(bot);
  const go = (goal: Goal) => clock.settle(navigation.navigate({ movements: createMovementPolicy(), goal }), 30_000);
  const assertReleased = () => {
    for (const key of MOVEMENT_KEYS) assert.equal(bot.controlState[key], false, key);
    assert.equal(added("physicsTick"), 0);
  };
  return { bot, clock, table, seen, go, assertReleased, [Symbol.asyncDispose]: () => clock.settle(navigation.close(), 5_000) };
}

const stances: { name: string; at: Offset }[] = [
  { name: "off the centre as recorded", at: RECORDED_STANCE },
  { name: "exactly on the centre", at: { x: 0.5, z: 0.5 } },
  { name: "nearly half a block off, at a corner of its cell", at: { x: 0.02, z: 0.98 } },
  { name: "sneaking half over the drop's edge", at: { x: PLATFORM_WEST + 0.01, z: 0.37 } },
];

for (const stance of stances)
  for (const [side, offset] of Object.entries(SIDES)) {
    // A centred body has no line to leave it by on any side: one side keeps the no-key assert. At the edge, west is air.
    if (stance.at.x === 0.5 && side !== "west") continue;
    if (stance.at.x < PLATFORM_WEST + 1 && side === "west") continue;
    test(`a table ${side} of the body is dug and the body stays where it stood, ${stance.name}`, async () => {
      await using run = atTableBesideDrop(stance.at, offset);
      using _clock = run.clock.install();
      if (stance.name.startsWith("sneaking")) run.bot.setControlState("sneak", true);

      const outcome = await run.go(clearedTargetGoal(run.table));

      await run.clock.advance(2_000);
      assert.equal(outcome.status, "completed", JSON.stringify(outcome));
      assert.equal(run.seen.moved, 1, "the dig in place ran its movement phase");
      assert.equal(run.seen.failed, 0);
      assert.equal(run.bot.blockAt(new Vec3(run.table.x, 63, run.table.z))?.name, "air");
      assert.ok(run.seen.strayed < 0.05, `the body strayed ${run.seen.strayed.toFixed(2)} blocks`);
      assert.equal(run.bot.entity.position.y, 63);
      assert.deepEqual([...run.seen.keys], [], "no movement key is held for a dig in place");
      run.assertReleased();
    });
  }

for (const ticksPerSecond of [20, 10]) {
  test(`after a dig in place off the centre the body walks onto the table's cell and on, ${ticksPerSecond} tps`, async () => {
    await using run = atTableBesideDrop(RECORDED_STANCE, SIDES.west!, ticksPerSecond);
    using _clock = run.clock.install();

    assert.equal((await run.go(clearedTargetGoal(run.table))).status, "completed");
    assert.ok(run.seen.strayed < 0.05, `the body strayed ${run.seen.strayed.toFixed(2)} blocks`);

    assert.equal((await run.go(exactBlockGoal(run.table))).status, "completed", "the walk to where the drop would lie");
    assert.equal((await run.go(exactBlockGoal({ x: 3, y: 63, z: 0 }))).status, "completed", "a following walk");
    assert.equal(run.seen.failed, 0);
    assert.equal(run.bot.entity.position.y, 63);
    run.assertReleased();
  });
}

/** Pushes along each axis and both ways, each enough to leave the cell and less than the block the guard allows. */
const pushes: Record<string, Offset> = {
  east: { x: 0.45, z: 0 }, west: { x: -0.45, z: 0 }, north: { x: 0, z: -0.4 }, south: { x: 0, z: 0.45 },
  "south-east": { x: 0.4, z: 0.4 },
};

for (const [direction, push] of Object.entries(pushes))
  test(`a body knocked ${direction} into the next cell during the dig walks back into its cell and settles`, async () => {
    await using run = atTableBesideDrop(RECORDED_STANCE, SIDES.west!);
    using _clock = run.clock.install();
    run.seen.moving = () => {
      if (run.seen.moved !== 1) return;
      run.bot.entity.velocity.x = push.x;
      run.bot.entity.velocity.z = push.z;
    };

    const outcome = await run.go(clearedTargetGoal(run.table));

    await run.clock.advance(2_000);
    assert.equal(outcome.status, "completed", JSON.stringify(outcome));
    assert.ok(run.seen.strayed > 0.5, `the push moved the body ${run.seen.strayed.toFixed(2)}`);
    assert.equal(run.seen.failed, 0, "the walk back ends the step, not its deadline");
    assert.equal(Math.floor(run.bot.entity.position.x), 0, `ended at x ${run.bot.entity.position.x.toFixed(2)}`);
    assert.equal(Math.floor(run.bot.entity.position.z), 0, `ended at z ${run.bot.entity.position.z.toFixed(2)}`);
    run.assertReleased();
  });

test("a body thrown more than a block during the dig fails that step once, and the run still ends with the table dug", async () => {
  await using run = atTableBesideDrop(RECORDED_STANCE, SIDES.west!);
  using _clock = run.clock.install();
  run.seen.moving = () => {
    if (run.seen.moved !== 1) return;
    run.bot.entity.velocity.x = 0.6;
    run.bot.entity.velocity.y = 0.36;
  };

  const outcome = await run.go(clearedTargetGoal(run.table));

  await run.clock.advance(2_000);
  assert.equal(outcome.status, "completed", JSON.stringify(outcome));
  assert.equal(run.seen.failed, 1, "the step failed once");
  assert.ok(run.seen.strayed > 1, `the throw moved the body ${run.seen.strayed.toFixed(2)}`);
  assert.equal(run.bot.blockAt(new Vec3(run.table.x, 63, run.table.z))?.name, "air");
  assert.equal(run.bot.entity.position.y, 63);
  run.assertReleased();
});
