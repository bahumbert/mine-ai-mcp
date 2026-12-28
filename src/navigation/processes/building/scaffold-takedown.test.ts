// A take-down of scaffold over a drop: it keeps the block the body rests on, and the bridge that leads back to ground.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { cells } from "../../../test-support/build-cells.js";
import { fallingDig, walkToStance, type RecordedDig } from "../../../test-support/stance-walk.js";
import { structureWorld } from "../../../test-support/structure-world.js";
import { DIG_CLEAR_BLOCK } from "../../../world/dig-clear.js";
import { packKey } from "../../index.js";
import { build, BuildProgress, BuildTargeting, type BuildRequest } from "./build-process.js";
import { takeScaffoldDown } from "./scaffold-takedown.js";

/** Route-placed dirt at `scaffold`, world stone at `ground`, the bot at `feet`; the floor's top is y 64. */
function scene(feet: Vec3, scaffold: readonly Vec3[], ground: readonly Vec3[] = []) {
  const world = structureWorld({ feet });
  const progress = new BuildProgress();
  for (const at of ground) world.put(at, "stone");
  for (const at of scaffold) {
    world.put(at, "dirt");
    progress.scaffold.set(packKey(at.x, at.y, at.z), { position: at, stateId: world.bot.blockAt(at)!.stateId! });
  }
  const digs: RecordedDig[] = [];
  const breakInPlace = fallingDig(world.bot, world.physics.breakInPlace, digs);
  const request: BuildRequest = { ...world.physics, breakInPlace, cells: [], removeWrongBlocks: true };
  return { world, progress, digs, request };
}

/** The take-down after a build of `structure`, walking only to `stances`. */
async function takeDown({ world, progress, request }: ReturnType<typeof scene>, stances: readonly Vec3[], structure: BuildRequest["cells"] = []) {
  const route = walkToStance(world.bot, stances);
  const built = await build(world.bot, request);
  return takeScaffoldDown(world.bot, { ...request, cells: structure, route }, built, progress);
}

/** Blocks and stances along x at z 0: the bridge's blocks are at y 88, 24 blocks of air over the floor. */
const block = (x: number) => new Vec3(x, 88, 0);
const stand = (x: number) => new Vec3(x, 89, 0);
const FIVE = [1, 2, 3, 4, 5];
const names = (xs: readonly number[]) => xs.map((x) => `${x},88,0`);

/** The next build from a kept block, asked to clear it: it ends, refuses the cell and digs nothing. */
async function assertClearKeepsTheSupport({ world, digs, request }: ReturnType<typeof scene>, x: number): Promise<void> {
  digs.length = 0;
  const clear = { ...request, route: walkToStance(world.bot, [stand(x)]), cells: cells([[x, 88, 0]], DIG_CLEAR_BLOCK) };
  const result = await build(world.bot, clear);
  assert.equal(result.status, "stopped");
  assert.equal(result.cells[0]!.state.kind, "refused");
  assert.deepEqual(digs, []);
}

test("on its own bridge over a drop the take-down digs from ground only, and leaves what no ground reaches", async () => {
  // The bridge's own blocks come first among the stances: none of them may be taken.
  const onBridge = FIVE.map(stand);
  for (const row of [
    { name: "back to the ledge, what it reaches comes down", bridge: FIVE, ground: [0], x: 5.5, stances: [...onBridge, stand(0)], dug: [1, 2, 3, 4], from: [0] },
    { name: "ground at both ends: all of it comes down", bridge: [1, 2, 3], ground: [0, 4], x: 2.5, stances: [stand(2), stand(4), stand(0)], dug: [1, 2, 3], from: [4] },
    { name: "a foot on the ledge is on the world's ground: it digs from there", bridge: [1, 2], ground: [0], x: 1, stances: [], dug: [1, 2], from: [1] },
    { name: "no other stance: nothing is dug", bridge: FIVE, ground: [0], x: 5.5, stances: onBridge, dug: [], from: [] },
    { name: "on the edge of two of its own blocks: nothing is dug", bridge: FIVE, ground: [0], x: 5, stances: [], dug: [], from: [] },
  ]) {
    const laid = scene(stand(Math.floor(row.x)), row.bridge.map(block), row.ground.map(block));
    laid.world.bot.entity.position.x = row.x;
    const result = await takeDown(laid, row.stances);
    assert.deepEqual(laid.digs.map((dig) => dig.cell).sort(), names(row.dug), row.name);
    assert.deepEqual(laid.digs.filter((dig) => dig.underBody), [], row.name);
    assert.deepEqual([...new Set(laid.digs.map((dig) => dig.fromX))], row.from, row.name);
    assert.deepEqual(result.scaffold.left.map((at) => `${at.x},${at.y},${at.z}`).sort(), names(row.bridge.filter((x) => !row.dug.includes(x))), row.name);
    if (row.name.startsWith("no other stance")) await assertClearKeepsTheSupport(laid, 5);
  }
});

test("a scaffold block high over flat ground is worked from the pillar a route will raise", () => {
  const high = new Vec3(0, 74, 0);
  const laid = scene(new Vec3(2, 64, 0), [high]);
  const takingDown = { cells: new Set([packKey(0, 74, 0)]), placed: laid.progress.scaffold };
  const targeting = new BuildTargeting(laid.world.bot, { ...laid.request, cells: cells([[0, 74, 0]], DIG_CLEAR_BLOCK), takingDown }, "scaffold");
  targeting.refresh();
  assert.equal(targeting.canWorkFrom(targeting.targets()[0]!, { x: 1.5, y: 73, z: 0.5 }), true);
});

test("a cell of the structure still to be cleared is dug from the bridge, the scaffold under it stays", async () => {
  const laid = scene(stand(2), [block(1), block(2)], [block(0)]);
  const built = await build(laid.world.bot, laid.request);
  laid.world.put(new Vec3(2, 90, 0), "stone");
  const structure = cells([[2, 90, 0]], DIG_CLEAR_BLOCK);
  await takeScaffoldDown(laid.world.bot, { ...laid.request, cells: structure, route: walkToStance(laid.world.bot, []) }, built, laid.progress);
  assert.deepEqual(laid.digs.map((dig) => dig.cell), ["2,90,0"]);
});

test("a harmless fall keeps the dig under the feet: a pillar's bridge first and then the pillar, and a bridge over deep water", async () => {
  const pillar = [64, 65, 66, 67, 68, 69].map((y) => new Vec3(0, y, 0));
  const bridge = [1, 2, 3].map((x) => new Vec3(x, 69, 0));
  const top = scene(new Vec3(0, 70, 0), [...pillar, ...bridge]);
  const down = await takeDown(top, []);
  assert.deepEqual(top.digs.map((dig) => dig.cell), ["1,69,0", "2,69,0", "3,69,0", "0,69,0", "0,68,0", "0,67,0", "0,66,0", "0,65,0", "0,64,0"]);
  assert.deepEqual(down.scaffold.left, []);

  const wet = scene(stand(2), [block(1), block(2)], [block(0)]);
  for (const y of [64, 65]) wet.world.put(new Vec3(2, y, 0), "water");
  const result = await takeDown(wet, []);
  assert.equal(wet.digs.length, 2);
  assert.deepEqual(result.scaffold.left, []);
});
