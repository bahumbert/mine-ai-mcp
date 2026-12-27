import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { dirtDrops } from "../../test-support/dirt-drops.js";
import { createFakeClock } from "../../test-support/fake-bot/index.js";
import { structureWorld, type StructurePhysics, type StructureWorldOptions } from "../../test-support/structure-world.js";
import { placeBlock } from "../../world/index.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { beginBuildStructure, buildStructure, formatBuildStructureResult } from "./build-structure.js";
import type { BuildStructureRequest } from "./contract.js";
import { putBackFallen, recordFallenBlocks } from "./put-back-fallen.js";

/** The cell every test swaps: dirt at the bot's feet level, two blocks east of it. */
const UNDER = new Vec3(2, 64, 0);
const SWAP: BuildStructureRequest = { cells: [{ x: 2, y: 64, z: 0, blockName: "cobblestone" }], removeWrongBlocks: true };
/** The longest a build of a few cells takes on the fake clock. */
const BUILD_MS = 120_000;

/**
 * The structure world with the fake's own dig and placement, so the server's answers (a block that rested on a dug cell
 * gone, its item dropped) reach the build. `afterDig` runs once the dug cell has answered.
 */
function swapScene(options: StructureWorldOptions = {}, afterDig: () => void | Promise<void> = () => {}) {
  // The build's wait for the server's answer to its last dig sleeps on the global timers, so the fake clock takes them.
  const world = structureWorld({ carried: { cobblestone: 8, oak_door: 1, torch: 1 }, clock: createFakeClock({ mode: "mocked" }), ...options });
  const { bot } = world;
  const drops = dirtDrops(world.harness);
  const physics: StructurePhysics = {
    ...world.physics,
    // A walk to a lying item picks it up; every other goal is the structure world's own route.
    route: async (options) => {
      const lying = drops.walkTarget(options.goal);
      if (lying === null) return world.physics.route(options);
      drops.collect(lying);
      return { status: "completed", elapsedMs: 0 };
    },
    breakInPlace: async ({ position }) => {
      await bot.dig(bot.blockAt(new Vec3(position.x, position.y, position.z))!, "ignore");
      await afterDig();
      return { status: "broken" };
    },
    place: (placement) => placeBlock(bot, placement),
  };
  world.put(UNDER, "dirt");
  const at = (cell: Vec3) => {
    const block = bot.blockAt(cell)!;
    const { facing, half, hinge } = block.getProperties() as Record<string, unknown>;
    return { name: block.name, ...(facing !== undefined && { facing }), ...(half !== undefined && { half }), ...(hinge !== undefined && { hinge }) };
  };
  const build = async (request = SWAP) => {
    using _timers = world.harness.clock.install();
    return world.harness.clock.settle(buildStructure(bot, request, {}, physics), BUILD_MS);
  };
  return { ...world, physics, at, build };
}

test("on a server at 10 ticks a second the door that came down is hung again", async () => {
  const scene = swapScene({ server: { ticksPerSecond: 10 } });
  hangDoor(scene);
  const result = await scene.build();
  assert.equal(result.status, "succeeded");
  assert.equal(scene.at(UNDER.offset(0, 1, 0)).name, "oak_door");
});

test("the wait for what a last dig took down ends within its bound when the server stops", async () => {
  const scene = swapScene();
  using _timers = scene.harness.clock.install();
  const record = recordFallenBlocks(scene.bot);
  scene.bot.emit("diggingCompleted", scene.bot.blockAt(UNDER)!);
  scene.harness.server.stop();
  const work = { ...scene.physics, cells: [], removeWrongBlocks: false };
  assert.equal(await scene.harness.clock.settle(putBackFallen(scene.bot, work, new Set(), record), SERVER_CLOCK_STOPPED_MS + 5_000), null);
  record.watch.close();
});

/** A door hung on the swapped cell, facing west, hinge left. */
function hangDoor(scene: ReturnType<typeof swapScene>): void {
  scene.put(UNDER.offset(0, 1, 0), "oak_door", { facing: "west", half: "lower", hinge: "left" });
  scene.put(UNDER.offset(0, 2, 0), "oak_door", { facing: "west", half: "upper", hinge: "left" });
}

const DOOR_HALF = (half: "lower" | "upper") => ({ name: "oak_door", facing: "west", half, hinge: "left" });

test("a door resting on a cell the build swaps is put back before the call answers: both halves, its facing and hinge", async () => {
  const scene = swapScene();
  hangDoor(scene);
  const result = await scene.build();
  assert.equal(result.status, "succeeded");
  assert.equal(scene.at(UNDER).name, "cobblestone");
  assert.deepEqual([scene.at(UNDER.offset(0, 1, 0)), scene.at(UNDER.offset(0, 2, 0))], [DOOR_HALF("lower"), DOOR_HALF("upper")]);
  assert.deepEqual(result.structure?.fallen, { restored: 1, left: [], leftCount: 0 });
  assert.match(formatBuildStructureResult(result), /Put back 1 block that came down when its support was dug/u);
});

test("a wall torch hung on a swapped cell is put back as a wall torch on the same face, from a carried torch", async () => {
  const scene = swapScene();
  const torch = UNDER.offset(0, 0, 1);
  scene.put(torch, "wall_torch", { facing: "south" });
  const result = await scene.build();
  assert.equal(result.status, "succeeded");
  assert.deepEqual(scene.at(torch), { name: "wall_torch", facing: "south" });
  assert.deepEqual(result.structure?.fallen, { restored: 1, left: [], leftCount: 0 });
});

test("a torch the bot did not carry is put back from the item it dropped", async () => {
  const scene = swapScene({ carried: { cobblestone: 8 } });
  scene.put(UNDER.offset(0, 1, 0), "torch");
  const result = await scene.build();
  assert.equal(result.status, "succeeded");
  assert.equal(scene.at(UNDER.offset(0, 1, 0)).name, "torch");
  assert.deepEqual(result.structure?.fallen, { restored: 1, left: [], leftCount: 0 });
});

test("a torch whose support the request digs clear is named with the step that puts it back", async () => {
  const scene = swapScene();
  scene.put(UNDER.offset(0, 1, 0), "torch");
  const result = await scene.build({ cells: [{ x: 2, y: 64, z: 0, blockName: "air" }], removeWrongBlocks: true });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.structure?.fallen, { restored: 0, left: [{ x: 2, y: 65, z: 0, block: "torch", reason: "nothing_to_place_against", step: 'put it back with place_block {"block_name":"torch","x":2,"y":65,"z":0}' }], leftCount: 1 });
  assert.match(formatBuildStructureResult(result), /Came down and not back: torch at 2,65,0 \(nothing_to_place_against\): put it back with place_block \{"block_name":"torch","x":2,"y":65,"z":0\}/u);
});

test("a wall sign is not put back, its text being gone: the answer names it and place_sign", async () => {
  const scene = swapScene();
  scene.put(UNDER.offset(0, 0, 1), "oak_wall_sign", { facing: "south" });
  const result = await scene.build();
  assert.equal(result.status, "succeeded");
  assert.equal(scene.at(UNDER.offset(0, 0, 1)).name, "air");
  assert.deepEqual(result.structure?.fallen?.left.map(({ block, reason }) => ({ block, reason })), [{ block: "oak_wall_sign", reason: "sign_text_lost" }]);
  assert.match(formatBuildStructureResult(result), /write it again with place_sign/u);
});

test("a block removed away from the build's own digs is not put back", async () => {
  const far = new Vec3(5, 64, 3);
  const scene = swapScene({}, () => void scene.put(far, "air"));
  scene.put(far, "torch");
  const result = await scene.build();
  assert.equal(result.status, "succeeded");
  assert.equal(scene.at(far).name, "air");
  assert.equal(result.structure?.fallen, undefined);
});

test("a call cut by a reflex after the dig puts the door back when the request resumes", async () => {
  const cut = new AbortController();
  const scene = swapScene({}, async () => {
    await scene.bot.waitForTicks(4); // the server's answer: the door is gone before the attempt is cut
    if (!cut.signal.aborted) cut.abort(new Error("reflex"));
  });
  hangDoor(scene);
  using _timers = scene.harness.clock.install();
  const attempt = beginBuildStructure(scene.bot, SWAP, scene.physics);
  const context = (signal: AbortSignal) => ({ signal, observeProgress: () => {} });
  await assert.rejects(scene.harness.clock.settle(attempt(context(cut.signal)), BUILD_MS), /reflex/u);
  assert.equal(scene.at(UNDER.offset(0, 1, 0)).name, "air");
  const result = await scene.harness.clock.settle(attempt(context(new AbortController().signal)), BUILD_MS);
  assert.equal(result.status, "succeeded");
  assert.deepEqual([scene.at(UNDER.offset(0, 1, 0)), scene.at(UNDER.offset(0, 2, 0))], [DOOR_HALF("lower"), DOOR_HALF("upper")]);
});

test("a door the request itself asks for over the swapped cell is its own cell, not a fallen block", async () => {
  const scene = swapScene();
  hangDoor(scene);
  const result = await scene.build({ cells: [...SWAP.cells, { x: 2, y: 65, z: 0, blockName: "oak_door", facing: "west", hinge: "left" }], removeWrongBlocks: true });
  assert.equal(result.status, "succeeded");
  assert.equal(result.structure?.fallen, undefined);
});
