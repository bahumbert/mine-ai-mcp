import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { dirtDrops } from "../../test-support/dirt-drops.js";
import { createFakeClock } from "../../test-support/fake-bot/index.js";
import { listenersAddedSince } from "../../test-support/fake-bot/listener-counts.js";
import { structureWorld, type StructurePhysics, type StructureWorldOptions } from "../../test-support/structure-world.js";
import { placeBlock } from "../../world/index.js";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { beginBuildStructure, buildStructure, formatBuildStructureResult } from "./build-structure.js";
import { NAMED_CELLS_PER_REASON, type BuildStructureRequest } from "./contract.js";
import { watchFallenBlocks } from "./fallen-blocks.js";
import { describeFallen, putBackFallen, recordFallenBlocks, withRoutesOf } from "./put-back-fallen.js";
import type { BuildResult } from "../../navigation/processes/building/build-process.js";

/** The cell every test swaps: dirt at the bot's feet level, two blocks east of it. */
const UNDER = new Vec3(2, 64, 0);
const SWAP: BuildStructureRequest = { cells: [{ x: 2, y: 64, z: 0, blockName: "cobblestone" }], removeWrongBlocks: true };
/** The longest a build of a few cells takes on the fake clock. */
const BUILD_MS = 120_000;
/** One server tick at 20 a second. */
const MS_PER_TICK = 50;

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

// A full cube holds itself up: one that turns to air beside a dig was taken by someone, never put back.
test("a stone or a bed someone else took beside the dug cell is left alone", async () => {
  for (const [name, properties] of [["stone", {}], ["red_bed", { part: "foot", facing: "north" }]] as const) {
    const beside = UNDER.offset(1, 0, 0);
    const scene = swapScene({}, () => void scene.put(beside, "air"));
    scene.put(beside, name, properties);
    const result = await scene.build();
    assert.equal(scene.at(beside).name, "air", name);
    assert.equal(result.structure?.fallen, undefined, name);
  }
});

test("two torches down with one carried are both back", async () => {
  const scene = swapScene({ carried: { cobblestone: 8, torch: 1 } });
  scene.put(UNDER.offset(0, 1, 0), "torch");
  scene.put(UNDER.offset(0, 0, 1), "wall_torch", { facing: "south" });
  const result = await scene.build();
  assert.deepEqual(result.structure?.fallen, { restored: 2, left: [], leftCount: 0 });
});

test("a torch whose cell took another block is named, not counted put back", async () => {
  const torch = UNDER.offset(0, 1, 0);
  const scene = swapScene({}, () => void (scene.put(torch, "air"), scene.put(torch, "stone")));
  scene.put(torch, "torch");
  const result = await scene.build();
  assert.equal(result.structure?.fallen?.restored, 0);
  assert.deepEqual(result.structure?.fallen?.left.map((left) => [left.block, left.reason]), [["torch", "holds_another_block"]]);
  assert.match(result.structure?.fallen?.left[0]?.step ?? "", /^clear that cell, then /u);
});

// Young wheat drops its seeds: no item its loot table gives places the crop block again.
test("a crop whose drop does not place it is named, nothing placed for it", async () => {
  const crop = UNDER.offset(0, 1, 0);
  // The fake takes no crop down of itself.
  const scene = swapScene({ carried: { cobblestone: 8, wheat_seeds: 4, wheat: 4 } }, () => void scene.put(crop, "air"));
  scene.put(crop, "wheat", { age: "0" });
  const result = await scene.build();
  assert.equal(scene.at(UNDER.offset(0, 1, 0)).name, "air");
  assert.deepEqual(result.structure?.fallen?.left.map((left) => [left.block, left.reason]), [["wheat", "no_item_places_it"]]);
});

test("a call cut after the door is hung again still says it put it back", async () => {
  const scene = swapScene();
  const cut = new AbortController();
  const place = scene.physics.place!;
  const physics = { ...scene.physics, place: async (placement: Parameters<typeof place>[0]) => {
    const placed = await place(placement);
    if (placement.item.name === "oak_door") cut.abort(new Error("reflex"));
    return placed;
  } };
  hangDoor(scene);
  using _timers = scene.harness.clock.install();
  const attempt = beginBuildStructure(scene.bot, SWAP, physics);
  await assert.rejects(scene.harness.clock.settle(attempt({ signal: cut.signal }), BUILD_MS));
  const resumed = await scene.harness.clock.settle(attempt({ signal: new AbortController().signal }), BUILD_MS);
  assert.deepEqual(resumed.structure?.fallen, { restored: 1, left: [], leftCount: 0 });
});

test("a cancel on the walk to a fallen drop leaves no listener, and the next build of the door sets it", async () => {
  const scene = swapScene({ carried: { cobblestone: 8 } });
  const cut = new AbortController();
  const added = listenersAddedSince(scene.bot);
  const physics = { ...scene.physics, route: async (options: Parameters<typeof scene.physics.route>[0]) => {
    cut.abort(new Error("cancelled"));
    return scene.physics.route(options);
  } };
  hangDoor(scene);
  {
    using _timers = scene.harness.clock.install();
    await assert.rejects(scene.harness.clock.settle(buildStructure(scene.bot, SWAP, { signal: cut.signal }, physics), BUILD_MS));
  }
  assert.equal(added("blockUpdate"), 0);
  assert.equal(added("diggingCompleted"), 0);
  const again = await scene.build({ cells: [{ x: 2, y: 65, z: 0, blockName: "oak_door", facing: "west" }], removeWrongBlocks: false });
  assert.equal(again.status, "succeeded");
});

test("a walk to a fallen drop that throws leaves that drop, walks to the next, and fails no finished build", async () => {
  const scene = swapScene({ carried: { cobblestone: 8 } });
  const [first, second] = [UNDER.offset(0, 1, 0), UNDER.offset(0, 0, 1)];
  scene.put(first, "torch");
  scene.put(second, "wall_torch", { facing: "south" });
  let walks = 0;
  const physics = { ...scene.physics, route: async (options: Parameters<typeof scene.physics.route>[0]) => {
    if (walks++ === 0) throw new Error("no way to it");
    return scene.physics.route(options);
  } };
  using _timers = scene.harness.clock.install();
  const result = await scene.harness.clock.settle(buildStructure(scene.bot, SWAP, {}, physics), BUILD_MS);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.ok(walks > 1, "the other torch's drop was walked to as well");
  assert.deepEqual([result.structure?.fallen?.restored, result.structure?.fallen?.left.map(({ reason }) => reason)], [1, ["block_not_carried"]]);
});

test("only a block that can rest on one, gone within the server's answer time of a dig, has come down", async () => {
  const scene = swapScene();
  using _timers = scene.harness.clock.install();
  const above = UNDER.offset(0, 1, 0);
  const downAfter = async (name: string, ms: number) => {
    scene.put(above, name);
    const watch = watchFallenBlocks(scene.bot);
    scene.bot.emit("diggingCompleted", scene.bot.blockAt(UNDER)!);
    await scene.harness.clock.advance(ms);
    scene.put(above, "air");
    const down = watch.fallen().map((block) => block.name);
    watch.close();
    return down;
  };
  assert.deepEqual(await downAfter("torch", SERVER_ANSWER_TICKS * MS_PER_TICK), ["torch"]);
  assert.deepEqual(await downAfter("torch", (SERVER_ANSWER_TICKS + 20) * MS_PER_TICK), []);
  // Sand falls by its own weight, water flows away, short grass is what a placement replaces.
  for (const name of ["sand", "water", "short_grass"]) assert.deepEqual(await downAfter(name, 0), [], name);
});

test("more blocks down than the answer names are counted after the last one named", () => {
  const left = Array.from({ length: NAMED_CELLS_PER_REASON }, (_, x) => ({ x, y: 65, z: 0, block: "torch", reason: "block_not_carried" as const, step: "get one" }));
  assert.match(describeFallen({ restored: 0, left, leftCount: NAMED_CELLS_PER_REASON + 2 })[0]!, /, and 2 more$/u);
});

test("what the routes of the second pass placed and dug is added to the build's own", () => {
  const pass = (x: number): BuildResult => ({
    status: "complete", reason: null, placed: 1, dug: 1, passes: 1, cells: [],
    scaffold: { placed: 2, removed: 1, left: [{ x, y: 64, z: 0 }] },
    holes: { dug: 1, filled: 0, left: [{ position: { x, y: 63, z: 0 }, reason: "not_loaded" }] },
  });
  const both = withRoutesOf(pass(0), pass(1));
  assert.deepEqual(both.scaffold, { placed: 4, removed: 2, left: [{ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }] });
  assert.deepEqual([both.holes.dug, both.holes.left.length], [2, 2]);
  assert.equal(withRoutesOf(pass(0), null).scaffold.placed, 2);
});

/** A door hung on the swapped cell, facing west, hinge left. */
function hangDoor(scene: ReturnType<typeof swapScene>): void {
  scene.put(UNDER.offset(0, 1, 0), "oak_door", { facing: "west", half: "lower", hinge: "left" });
  scene.put(UNDER.offset(0, 2, 0), "oak_door", { facing: "west", half: "upper", hinge: "left" });
}

const DOOR_HALF = (half: "lower" | "upper") => ({ name: "oak_door", facing: "west", half, hinge: "left" });

for (const ticksPerSecond of [20, 10]) test(`a door resting on a cell the build swaps is put back before the call answers, at ${ticksPerSecond} ticks a second: both halves, its facing and hinge, no listener left`, async () => {
  const scene = swapScene({ server: { ticksPerSecond } });
  hangDoor(scene);
  const added = listenersAddedSince(scene.bot);
  const result = await scene.build();
  assert.equal(result.status, "succeeded");
  assert.equal(scene.at(UNDER).name, "cobblestone");
  assert.deepEqual([scene.at(UNDER.offset(0, 1, 0)), scene.at(UNDER.offset(0, 2, 0))], [DOOR_HALF("lower"), DOOR_HALF("upper")]);
  assert.deepEqual(result.structure?.fallen, { restored: 1, left: [], leftCount: 0 });
  assert.match(formatBuildStructureResult(result), /Put back 1 block that came down when its support was dug/u);
  assert.deepEqual([added("blockUpdate"), added("diggingCompleted")], [0, 0]);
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
  assert.deepEqual(result.structure?.fallen, { restored: 0, left: [{ x: 2, y: 65, z: 0, block: "torch", reason: "nothing_to_place_against", step: 'first place a block at 2 64 0 (it stood against it), then put it back with place_block {"block_name":"torch","x":2,"y":65,"z":0}' }], leftCount: 1 });
  assert.match(formatBuildStructureResult(result), /Came down and not back: torch at 2,65,0 \(nothing_to_place_against\): first place a block at 2 64 0 /u);
  // The step it names works from here: a block where it stood against, then the torch.
  const named = await scene.build({ cells: [{ x: 2, y: 64, z: 0, blockName: "cobblestone" }, { x: 2, y: 65, z: 0, blockName: "torch" }], removeWrongBlocks: false });
  assert.equal(named.status, "succeeded");
  assert.equal(scene.at(UNDER.offset(0, 1, 0)).name, "torch");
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
  const door = UNDER.offset(0, 1, 0);
  // Set once the server's answer has taken the door down: the attempt is cut from there.
  let doorDown: Promise<void>;
  const scene = swapScene({}, async () => {
    await doorDown;
    if (!cut.signal.aborted) cut.abort(new Error("reflex"));
  });
  hangDoor(scene);
  doorDown = new Promise((resolve) => scene.bot.on("blockUpdate", (_before, after) => {
    if (after !== null && after.name === "air" && after.position.equals(door)) resolve();
  }));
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
