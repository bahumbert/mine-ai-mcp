// A take-down of scaffold over a drop: the block the body rests on is not dug when the fall would hurt it.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { cells } from "../../../test-support/build-cells.js";
import { fallingDig, walkToStance, type RecordedDig } from "../../../test-support/stance-walk.js";
import { structureWorld } from "../../../test-support/structure-world.js";
import { DIG_CLEAR_BLOCK } from "../../../world/dig-clear.js";
import { packKey } from "../../index.js";
import { build, BuildProgress, type BuildRequest } from "./build-process.js";
import { takeScaffoldDown } from "./scaffold-takedown.js";

/** A scene of route-placed dirt with the bot at `feet`. */
function scene(feet: Vec3, scaffold: readonly Vec3[]) {
  const world = structureWorld({ feet });
  const progress = new BuildProgress();
  for (const at of scaffold) {
    world.put(at, "dirt");
    progress.scaffold.set(packKey(at.x, at.y, at.z), { position: at, stateId: world.bot.blockAt(at)!.stateId! });
  }
  const digs: RecordedDig[] = [];
  const breakInPlace = fallingDig(world.bot, world.physics.breakInPlace, digs);
  const request: BuildRequest = { ...world.physics, breakInPlace, cells: [], removeWrongBlocks: true };
  return { world, progress, digs, request };
}

async function takeDown({ world, progress, request }: ReturnType<typeof scene>, stances: readonly Vec3[]) {
  const route = walkToStance(world.bot, stances);
  const built = await build(world.bot, request);
  return takeScaffoldDown(world.bot, { ...request, route }, built, progress);
}

/** A bridge 24 blocks of air over the floor (top at y 64): a stone end at x 0 and x 3, two dirt blocks between, the bot on the second. */
const BESIDE = new Vec3(3, 89, 0);
const FAR = new Vec3(2, 89, 0);
const BRIDGE = [new Vec3(1, 88, 0), new Vec3(2, 88, 0)];

function bridge() {
  const laid = scene(FAR, BRIDGE);
  for (const x of [0, 3]) laid.world.put(new Vec3(x, 88, 0), "stone");
  return laid;
}

/** The next build from a kept block, asked to clear it: it ends, refuses the cell and digs nothing. */
async function assertClearKeepsTheSupport({ world, digs, request }: ReturnType<typeof scene>): Promise<void> {
  digs.length = 0;
  const clear = { ...request, route: walkToStance(world.bot, [FAR]), cells: cells([[2, 88, 0]], DIG_CLEAR_BLOCK) };
  const result = await build(world.bot, clear);
  assert.equal(result.status, "stopped");
  assert.equal(result.cells[0]!.state.kind, "refused");
  assert.deepEqual(digs, []);
}

test("over a drop the block under the body is dug from another stance, or left and reported", async () => {
  for (const row of [
    { name: "a stance on the stone beside: both blocks come down", x: 2.5, stances: [FAR, BESIDE], left: 0 },
    { name: "no other stance: the block under the body stays, also for the next build", x: 2.5, stances: [FAR], left: 1 },
    { name: "a body on the edge of both blocks: one comes down, the last stays", x: 2, stances: [], left: 1 },
  ]) {
    const laid = bridge();
    laid.world.bot.entity.position.x = row.x;
    const result = await takeDown(laid, row.stances);
    assert.deepEqual(laid.digs.filter((dig) => dig.underBody), [], row.name);
    assert.equal(result.scaffold.left.length, row.left, row.name);
    for (const at of result.scaffold.left) assert.equal(laid.world.bot.blockAt(new Vec3(at.x, at.y, at.z))!.name, "dirt", row.name);
    if (row.x === 2.5 && row.left === 1) await assertClearKeepsTheSupport(laid);
  }
});

test("a harmless fall keeps the dig under the feet: a pillar comes down from its top, and a bridge over deep water", async () => {
  const pillar = scene(new Vec3(0, 67, 0), [new Vec3(0, 64, 0), new Vec3(0, 65, 0), new Vec3(0, 66, 0)]);
  const down = await takeDown(pillar, []);
  assert.deepEqual(pillar.digs.map((dig) => dig.cell), ["0,66,0", "0,65,0", "0,64,0"]);
  assert.deepEqual(down.scaffold.left, []);

  const wet = bridge();
  for (const y of [64, 65]) wet.world.put(new Vec3(2, y, 0), "water");
  const result = await takeDown(wet, []);
  assert.equal(wet.digs.length, BRIDGE.length);
  assert.deepEqual(result.scaffold.left, []);
});
