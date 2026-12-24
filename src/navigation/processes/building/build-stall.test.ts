// A build whose route walks to and fro with nothing placed or dug ends (run 64, Theo: 8 minutes between two cells).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { productionPhysics } from "../../../actions/build-structure/build-structure.js";
import { parseBuildStructureRequest } from "../../../actions/build-structure/contract.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { structureWorld } from "../../../test-support/structure-world.js";
import { installNativeDigClock } from "../../mineflayer/native-dig-clock.js";
import type { Navigate, NavigateOptions } from "../../navigate.js";
import { createNavigationRuntime, type NavigationRuntime } from "../../runtime.js";
import { build, BuildProgress, type BuildCell, type BuildRequest, type BuildResult } from "./build-process.js";
import { BuildWalkWatch } from "./build-walk-watch.js";

const WALKED_TO_AND_FRO = /^walked to and fro between columns -?\d+,0 and -?\d+,0 8 times with nothing placed or dug$/;

/**
 * How far short of a cell's centre the walk turns. Run 64 (2026-12-24 01:33:56 to 01:41, `r64-Theo.json` track) turned
 * at x -1160.4 and -1159.6, between the cells centred -1160.5 and -1159.5; its 1 Hz samples show turns, not rests, so
 * that the body stopped there is **(unverified)**.
 */
const REST_SHORT = 0.1;

/**
 * The dirt one above the walking level. From a ledge two cells long, x -5 and x 6 can each be dug only from one of its
 * cells' centre (5.0 to the side and 0.85 up is inside the 5.1 dig reach by 0.03), so not from 0.1 short of it; x -19
 * and x 21 are out of reach, and which of them is nearer the body changes between the two cells.
 */
const ZONE = [-5, 6, -19, 21];

/**
 * That ledge, the real route search and walk, and the live wiring of the build's physics. Stopgap, waiting for a
 * contract check or a scenario of where a walked body stops: `rest.short` moves it back from the centre it reached.
 */
async function ledge(targets: readonly number[], ticksPerSecond: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  const cells: Record<string, string> = { "0,63,0": "stone", "1,63,0": "stone" };
  for (const x of targets) cells[`${x},65,0`] = "dirt";
  const { bot, world } = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.7, 64, 0.5), groundY: null, cells, server: { ticksPerSecond } });
  installNativeDigClock(bot);
  await clock.advance(1_000);
  const navigation = createNavigationRuntime(bot);
  const rest = { short: REST_SHORT };
  let from = 0;
  let walks = 0;
  const off = navigation.onEvent((event) => {
    if (event.kind === "step_started") from = bot.entity.position.x;
    if (event.kind !== "step_completed" || rest.short === 0) return;
    const centre = Math.floor(bot.entity.position.x) + 0.5;
    // A millionth of a block apart each walk **(unverified)**: the navigator ends a search asked twice from one exact pose.
    const short = rest.short + (walks++) * 1e-6;
    bot.entity.position.x = centre + (bot.entity.position.x > from ? -short : short);
    bot.entity.velocity.set(0, 0, 0);
  });
  let columnChanges = 0;
  let column = Math.floor(bot.entity.position.x);
  bot.on("physicsTick", () => {
    if (Math.floor(bot.entity.position.x) === column) return;
    column = Math.floor(bot.entity.position.x);
    columnChanges += 1;
  });
  const run = async (): Promise<BuildResult> => {
    const request = parseBuildStructureRequest({ blocks: targets.map((x) => ({ x, y: 65, z: 0, block_name: "air" })), remove_wrong_blocks: true });
    const physics = productionPhysics(bot, navigation, request);
    const buildCells: BuildCell[] = targets.map((x) => ({ position: { x, y: 65, z: 0 }, blockName: "air" }));
    const stop = new AbortController();
    const built = build(bot, { ...physics, cells: buildCells, removeWrongBlocks: true, stopSignal: stop.signal });
    try {
      return await clock.settle(built, 60_000).catch((error: unknown) => {
        throw new Error(`${String(error)}; the body changed columns ${columnChanges} times`);
      });
    } finally {
      // A build still walking when its bound passed is stopped, so the next test starts with a still body.
      stop.abort("test over");
      await clock.settle(built.catch(() => undefined), 20_000);
    }
  };
  const close = async (navigationToClose: NavigationRuntime) => {
    off();
    try {
      await clock.settle(navigationToClose.close(), 5_000);
      assert.equal(clock.pendingGlobalTimers(), 0);
    } finally {
      timers[Symbol.dispose]();
    }
  };
  return { bot, world, run, rest, columnChanges: () => columnChanges, close: () => close(navigation) };
}

for (const ticksPerSecond of [20, 10]) {
  test(`a walk to and fro ends with its two columns and no cell given up, and the same build then completes at ${ticksPerSecond} tps`, async () => {
    const scene = await ledge(ZONE, ticksPerSecond);
    try {
      const added = listenersAddedSince(scene.bot);
      const stopped = await scene.run();
      assert.equal(stopped.status, "stopped", JSON.stringify(stopped));
      assert.match(stopped.reason ?? "", WALKED_TO_AND_FRO, JSON.stringify(stopped.cells.map(({ state }) => state)));
      assert.deepEqual(stopped.cells.filter(({ state }) => state.kind === "refused"), []);
      assert.equal(stopped.dug, 0);
      assert.ok(scene.columnChanges() <= 16, `column changes: ${scene.columnChanges()}`);
      assert.equal(added("physicsTick"), 0, "the walk watch listens no more");
      assert.ok((["forward", "back", "left", "right", "jump", "sprint"] as const).every((control) => !scene.bot.getControlState(control)), "no control is left set");
      // The same build again, from where the body stands: it stops where it walks to, and the ledge now reaches the far cells.
      scene.rest.short = 0;
      for (let x = -20; x <= 22; x += 1) scene.world.setCell(new Vec3(x, 63, 0), "stone");
      const again = await scene.run();
      assert.equal(again.status, "complete", JSON.stringify(again));
      assert.equal(again.dug, ZONE.length);
    } finally {
      await scene.close();
    }
  });
}

test("the eighth change into one column is a walk to and fro, counted since the last progress", () => {
  const watch = new BuildWalkWatch();
  const stand = (on: BuildWalkWatch, step: number, progress: number) => on.stood(step % 2 === 0 ? 0.6 : 1.4, 0.5, progress);
  // The first column stood in is no entry: the fifteenth change is the eighth into column 1.
  for (let step = 0; step < 15; step += 1) assert.equal(stand(watch, step, 0), null, `step ${step}`);
  assert.deepEqual(stand(watch, 15, 0), { a: { x: 1, z: 0 }, b: { x: 0, z: 0 } });
});

test("a body that stays in its column, or walks on to new ones, never walks to and fro", () => {
  const watch = new BuildWalkWatch();
  for (let tick = 0; tick < 100; tick += 1) assert.equal(watch.stood(0.3 + (tick % 2) * 0.4, 0.5, 0), null);
  for (let x = 1; x <= 30; x += 1) assert.equal(watch.stood(x + 0.5, 0.5, 0), null);
});

/** A scripted route on the structure rig: the body stands in each column in turn, one physics tick each. */
function walking(columns: (call: number) => readonly number[], each: (options: NavigateOptions, step: number) => void = () => undefined) {
  const world = structureWorld();
  let calls = 0;
  const route: Navigate = async (options) => {
    let step = 0;
    for (const x of columns(calls++)) {
      options.signal?.throwIfAborted();
      if (options.stopSignal?.aborted) return { status: "stopped", reason: String(options.stopSignal.reason), elapsedMs: 0 };
      world.bot.entity.position.x = x + 0.5;
      each(options, step++);
      world.bot.emit("physicsTick");
    }
    return { status: "completed", elapsedMs: 0 };
  };
  const request: BuildRequest = { ...world.physics, route, cells: [{ position: { x: 40, y: 64, z: 0 }, blockName: "cobblestone" }], removeWrongBlocks: false };
  return { world, request };
}

/** `entries` changes into each of columns 0 and 1, from column 0. */
const toAndFro = (entries: number) => Array.from({ length: entries * 2 + 1 }, (_, step) => step % 2);
const IDLE_END = /^2 passes changed nothing/;

test("a route walking to and fro is stopped and nothing stays on the bot", async () => {
  const { world, request } = walking(() => toAndFro(20));
  const added = listenersAddedSince(world.bot);
  const result = await build(world.bot, request);
  assert.equal(result.status, "stopped");
  assert.equal(result.reason, "walked to and fro between columns 1,0 and 0,0 8 times with nothing placed or dug");
  assert.equal(added("physicsTick"), 0);
});

test("a cancel in the middle of a walk leaves no listener on the bot", async () => {
  const cancel = new AbortController();
  let steps = 0;
  const { world, request } = walking(() => toAndFro(3), (_, step) => {
    steps += 1;
    if (step === 3) cancel.abort(new Error("cancelled by the caller"));
  });
  const added = listenersAddedSince(world.bot);
  await assert.rejects(build(world.bot, { ...request, signal: cancel.signal }), /cancelled by the caller/);
  assert.equal(steps, 4, "the walk was cut where it stood");
  assert.equal(added("physicsTick"), 0);
});

test("placements or route digs between the entries, a body in water and a jump are no walk to and fro", async () => {
  const placing = walking(() => toAndFro(20), (options, step) => {
    if (step % 4 === 0) options.onPlacement?.({ position: { x: 0, y: 63, z: 1 }, stateId: 1 });
  });
  assert.match((await build(placing.world.bot, placing.request)).reason ?? "", IDLE_END);
  const digging = walking(() => toAndFro(20), (options, step) => {
    if (step % 4 === 0) options.onBreakConfirmed?.({ x: 0, y: 63, z: 1 }, 1);
  });
  assert.match((await build(digging.world.bot, digging.request)).reason ?? "", IDLE_END);
  const bobbing = walking(() => toAndFro(20));
  Reflect.set(bobbing.world.bot.entity, "isInWater", true);
  assert.match((await build(bobbing.world.bot, bobbing.request)).reason ?? "", IDLE_END);
  const airborne = walking(() => toAndFro(20));
  airborne.world.bot.entity.onGround = false;
  assert.match((await build(airborne.world.bot, airborne.request)).reason ?? "", IDLE_END);
});

test("a second attempt counts its walk from zero, and a caller's stop keeps its own reason", async () => {
  const reflex = new AbortController();
  const { world, request } = walking(() => toAndFro(7), (_, step) => {
    if (step === 14) reflex.abort("a reflex took the body");
  });
  const progress = new BuildProgress();
  const cut = await build(world.bot, { ...request, stopSignal: reflex.signal }, "build", progress);
  assert.equal(cut.reason, "a reflex took the body");
  const second = walking(() => toAndFro(3));
  const resumed = await build(second.world.bot, second.request, "build", progress);
  assert.match(resumed.reason ?? "", IDLE_END);
});
