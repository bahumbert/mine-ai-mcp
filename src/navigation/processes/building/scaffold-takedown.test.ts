// A take-down of scaffold over a drop: the block the body rests on is not dug when the fall would hurt it.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { cells } from "../../../test-support/build-cells.js";
import { flatWorld, observation } from "../../../test-support/navigation.js";
import { structureWorld } from "../../../test-support/structure-world.js";
import { DIG_CLEAR_BLOCK } from "../../../world/dig-clear.js";
import { packKey, type Navigate } from "../../index.js";
import { liveBlockReader } from "../../mineflayer/world.js";
import { bodyDependsOnBlock } from "../../world/body-support.js";
import { build, BuildProgress, type BuildRequest } from "./build-process.js";
import { takeScaffoldDown } from "./scaffold-takedown.js";

/** A scene of route-placed dirt: the bot stands at `feet`, each dig is recorded with whether the body rested on it. */
function scene(feet: Vec3, scaffold: readonly Vec3[]) {
  const world = structureWorld({ feet });
  const progress = new BuildProgress();
  for (const at of scaffold) {
    world.put(at, "dirt");
    progress.scaffold.set(packKey(at.x, at.y, at.z), { position: at, stateId: world.bot.blockAt(at)!.stateId! });
  }
  const digs: { readonly cell: string; readonly underBody: boolean }[] = [];
  const breakInPlace: BuildRequest["breakInPlace"] = async (options) => {
    const { x, y, z } = options.position;
    const underBody = bodyDependsOnBlock(world.bot.entity.position, false, options.position, liveBlockReader(world.bot));
    digs.push({ cell: `${x},${y},${z}`, underBody });
    const answer = await world.physics.breakInPlace(options);
    // The fake has no gravity: the body comes down onto what is under the block it dug.
    if (underBody) world.bot.entity.position.y -= 1;
    return answer;
  };
  const request: BuildRequest = { ...world.physics, breakInPlace, cells: [], removeWrongBlocks: true };
  return { world, progress, digs, request };
}

/** A walk that ends at the first of `stances` the goal accepts, working there; no accepted stance is no path. */
function walkTo(bot: ReturnType<typeof scene>["world"]["bot"], stances: readonly Vec3[]): Navigate {
  return async ({ goal, onArrival }) => {
    const resolved = goal.resolve({ ...observation(), position: bot.entity.position });
    if (resolved.kind !== "active") return { status: "stopped", reason: resolved.observation, elapsedMs: 0 };
    const stance = stances.find((feet) => resolved.isSatisfied({ feet, remainingScaffolds: 0, overlayId: "" }, flatWorld()));
    if (stance === undefined) return { status: "stopped", reason: "no path", elapsedMs: 0 };
    bot.entity.position = stance.offset(0.5, 0, 0.5);
    await onArrival?.({ signal: undefined } as never);
    return { status: "completed", elapsedMs: 0 };
  };
}

async function takeDown({ world, progress, request }: ReturnType<typeof scene>, stances: readonly Vec3[]) {
  const route = walkTo(world.bot, stances);
  const built = await build(world.bot, request);
  return takeScaffoldDown(world.bot, { ...request, route }, built, progress);
}

/** A bridge 24 blocks of air over the floor (top at y 64): a stone ledge at x 0, two dirt blocks, the bot on the far one. */
const LEDGE = new Vec3(0, 89, 0);
const FAR = new Vec3(2, 89, 0);
const BRIDGE = [new Vec3(1, 88, 0), new Vec3(2, 88, 0)];

function bridge() {
  const laid = scene(FAR, BRIDGE);
  laid.world.put(new Vec3(0, 88, 0), "stone");
  return laid;
}

test("over a drop the block under the body is dug from another stance, or left and reported", async () => {
  for (const row of [
    { name: "a stance on the ledge: both blocks come down", x: 2.5, stances: [FAR, LEDGE], left: 0 },
    { name: "no other stance: the block under the body stays", x: 2.5, stances: [FAR], left: 1 },
    { name: "a body on the edge of both blocks: one comes down, the last stays", x: 2, stances: [], left: 1 },
  ]) {
    const laid = bridge();
    laid.world.bot.entity.position.x = row.x;
    const result = await takeDown(laid, row.stances);
    assert.deepEqual(laid.digs.filter((dig) => dig.underBody), [], row.name);
    assert.equal(result.scaffold.left.length, row.left, row.name);
    assert.equal(result.scaffold.removed, BRIDGE.length - row.left, row.name);
    for (const at of result.scaffold.left) assert.equal(laid.world.bot.blockAt(new Vec3(at.x, at.y, at.z))!.name, "dirt", row.name);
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

test("the next build from the bridge, asked to clear the block under the body, ends and keeps it", async () => {
  const laid = bridge();
  await takeDown(laid, [FAR]);
  laid.digs.length = 0;
  const clear = { ...laid.request, route: walkTo(laid.world.bot, [FAR]), cells: cells([[2, 88, 0]], DIG_CLEAR_BLOCK) };
  const result = await build(laid.world.bot, clear);
  assert.equal(result.status, "stopped");
  assert.deepEqual(laid.digs, []);
  assert.equal(result.cells[0]!.state.kind, "refused");
});
