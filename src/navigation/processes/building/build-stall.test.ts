// A build whose route walks to and fro with nothing placed or dug ends (run 64, Theo: 8 minutes between two cells).
import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { buildStructure, productionPhysics } from "../../../actions/build-structure/build-structure.js";
import { parseBuildStructureRequest } from "../../../actions/build-structure/contract.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { packKey } from "../../index.js";
import { structureWorld } from "../../../test-support/structure-world.js";
import { installNativeDigClock } from "../../mineflayer/native-dig-clock.js";
import type { Navigate, NavigateOptions } from "../../navigate.js";
import { createNavigationRuntime, type NavigationRuntime } from "../../runtime.js";
import { build, BuildProgress, BuildTargeting, type BuildCell, type BuildRequest, type BuildResult } from "./build-process.js";
import { centreToWork, MissedStances } from "./build-stance.js";
import { BuildWalkWatch } from "./build-walk-watch.js";
import { takeScaffoldDown } from "./scaffold-takedown.js";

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

/** What a ledge scene holds besides its two floor cells: the dirt to dig clear and the blocks to place. */
interface LedgeScene {
  readonly digs?: readonly Vec3[];
  readonly places?: readonly Vec3[];
  readonly world?: Record<string, string>;
  /** The x the body stands at as the build starts. */
  readonly standsAt?: number;
  /** What a standing place sees, instead of the game's sight. */
  readonly canSeeDig?: BuildRequest["canSeeDig"];
  /** The fake time a build of this scene must end in (default one minute). */
  readonly boundMs?: number;
}

/** A block seen from the very centre of a cell and from nowhere else in it: the narrowest margin a sight can have. */
const fromCentresOnly: BuildRequest["canSeeDig"] = (_, standing) => {
  const seen = [standing.x, standing.z].every((at) => Math.abs(at - Math.floor(at) - 0.5) < 0.03);
  return seen;
};

const ZONE_DIGS = ZONE.map((x) => new Vec3(x, 65, 0));

/**
 * That ledge, the real route search and walk, and the live wiring of the build's physics. Stopgaps, waiting for a
 * contract check or a scenario of where a walked body stops: `rest.short` moves it back from the centre it reached, and
 * `rest.held` keeps a sneaking body where it is (something beside it), so no walk to a centre gets there.
 */
async function ledge(scene: LedgeScene, ticksPerSecond: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  const { digs = [], places = [] } = scene;
  const cells: Record<string, string> = { "0,63,0": "stone", "1,63,0": "stone", ...scene.world };
  for (const at of digs) cells[`${at.x},${at.y},${at.z}`] = "dirt";
  const { bot, world } = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(scene.standsAt ?? 0.7, 64, 0.5), groundY: null, cells, server: { ticksPerSecond }, carried: { cobblestone: places.length } });
  installNativeDigClock(bot);
  await clock.advance(1_000);
  const navigation = createNavigationRuntime(bot);
  const rest = { short: REST_SHORT, held: false };
  let from = 0;
  let walks = 0;
  /** Where the body is held while it sneaks: where the last tick or push left it. */
  let previous = bot.entity.position.clone();
  const off = navigation.onEvent((event) => {
    if (event.kind === "step_started") from = bot.entity.position.x;
    if (event.kind !== "step_completed" || rest.short === 0) return;
    const centre = Math.floor(bot.entity.position.x) + 0.5;
    // A millionth of a block apart each walk **(unverified)**: the navigator ends a search asked twice from one exact pose.
    const short = rest.short + (walks++) * 1e-6;
    bot.entity.position.x = centre + (bot.entity.position.x > from ? -short : short);
    bot.entity.velocity.set(0, 0, 0);
    previous = bot.entity.position.clone();
  });
  let columnChanges = 0;
  let column = Math.floor(bot.entity.position.x);
  bot.on("physicsTick", () => {
    if (rest.held && bot.getControlState("sneak")) {
      bot.entity.position.set(previous.x, previous.y, previous.z);
      bot.entity.velocity.set(0, 0, 0);
    }
    previous = bot.entity.position.clone();
    if (Math.floor(bot.entity.position.x) === column) return;
    column = Math.floor(bot.entity.position.x);
    columnChanges += 1;
  });
  const buildCells: BuildCell[] = [
    ...digs.map((position) => ({ position, blockName: "air" })),
    ...places.map((position) => ({ position, blockName: "cobblestone" })),
  ];
  const run = async (signal?: AbortSignal, reflex?: AbortSignal): Promise<BuildResult> => {
    const request = parseBuildStructureRequest({ blocks: buildCells.map(({ position, blockName }) => ({ x: position.x, y: position.y, z: position.z, block_name: blockName })), remove_wrong_blocks: true });
    const physics = { ...productionPhysics(bot, navigation, request), ...(scene.canSeeDig && { canSeeDig: scene.canSeeDig }) };
    const stop = new AbortController();
    const built = build(bot, { ...physics, cells: buildCells, removeWrongBlocks: true, stopSignal: reflex ? AbortSignal.any([stop.signal, reflex]) : stop.signal, ...(signal && { signal }) });
    try {
      return await clock.settle(built, scene.boundMs ?? 60_000).catch((error: unknown) => {
        throw new Error(`${String(error)}; the body changed columns ${columnChanges} times`, { cause: error });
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

/** No walking or sneaking input is left on the body. */
function controlsReleased(bot: Pick<Bot, "getControlState">): boolean {
  return (["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const).every((control) => !bot.getControlState(control));
}

const stateAt = (result: BuildResult, x: number) => result.cells.find(({ cell }) => cell.position.x === x && cell.position.y === 65)?.state;

for (const ticksPerSecond of [20, 10]) {
  test(`a body resting short of the centre walks there and digs what only the centre sees, and the same build then completes at ${ticksPerSecond} tps`, async () => {
    const scene = await ledge({ digs: ZONE_DIGS }, ticksPerSecond);
    try {
      const added = listenersAddedSince(scene.bot);
      const first = await scene.run();
      assert.equal(first.dug, 2, JSON.stringify([first.reason, first.cells.map(({ state }) => state)]));
      assert.equal(stateAt(first, -5)?.kind, "correct");
      assert.equal(stateAt(first, 6)?.kind, "correct");
      assert.ok(scene.columnChanges() <= 3, `column changes: ${scene.columnChanges()}`);
      assert.equal(added("physicsTick"), 0, "nothing listens any more");
      assert.ok(controlsReleased(scene.bot), "no control is left set");
      // The same build on the same ledge names the two cells no place on it reaches.
      const same = await scene.run();
      assert.deepEqual([same.dug, ...[-19, 21].map((x) => stateAt(same, x)?.kind)], [0, "refused", "refused"]);
      // And again with a ledge that reaches them.
      scene.rest.short = 0;
      for (let x = -20; x <= 22; x += 1) scene.world.setCell(new Vec3(x, 63, 0), "stone");
      const again = await scene.run();
      assert.equal(again.status, "complete", JSON.stringify(again));
      assert.equal(again.dug, 2);
    } finally {
      await scene.close();
    }
  });

  test(`a body that cannot walk to any centre walks its standing cells, then the block is given up and named at ${ticksPerSecond} tps`, async () => {
    // Four standing cells, each of which sees the block from its centre only; the body is never there.
    const floor: Record<string, string> = { "2,63,0": "stone", "3,63,0": "stone" };
    const scene = await ledge({ digs: [new Vec3(4, 65, 0)], world: floor, canSeeDig: fromCentresOnly }, ticksPerSecond);
    scene.rest.held = true;
    try {
      const result = await scene.run();
      assert.equal(result.dug, 0);
      const state = stateAt(result, 4);
      assert.equal(state?.kind, "refused", JSON.stringify([result.reason, state]));
      assert.match(state?.kind === "refused" ? state.reason : "", /^the bot stood at [0-3], 64, 0 and could not work it from there, and the way to another place failed: .*; clear room to stand on another side of it$/);
      assert.ok(scene.columnChanges() >= 3 && scene.columnChanges() <= 6, `column changes: ${scene.columnChanges()}`);
      assert.ok(controlsReleased(scene.bot), "no control is left set");
    } finally {
      await scene.close();
    }
  });

  test(`on a wide floor, walks through the cells already tried do not end the build before the block is given up at ${ticksPerSecond} tps`, async () => {
    const floor: Record<string, string> = {};
    for (let x = -2; x <= 9; x += 1) for (let z = -5; z <= 5; z += 1) floor[`${x},63,${z}`] = "stone";
    // The block is above the walkers' heads: no route digs it on its way.
    const scene = await ledge({ digs: [new Vec3(4, 66, 0)], world: floor, canSeeDig: fromCentresOnly, boundMs: 600_000 }, ticksPerSecond);
    scene.rest.held = true;
    try {
      const result = await scene.run();
      const state = result.cells[0]?.state;
      assert.equal(state?.kind, "refused", JSON.stringify([result.reason, state]));
    } finally {
      await scene.close();
    }
  });

  test(`cells nobody can see do not cost the cells that can be worked at ${ticksPerSecond} tps`, async () => {
    // 24 cells of dirt sealed in bedrock above the ledge, each nearer than the two that can be dug (bd-5's 26 cells).
    const sealed: Vec3[] = [];
    const bedrock: Record<string, string> = {};
    for (let x = -3; x <= 4; x += 1) for (let y = 67; y <= 70; y += 1) for (let z = -1; z <= 2; z += 1) {
      if (x >= -2 && x <= 3 && y >= 68 && y <= 69 && z >= 0 && z <= 1) sealed.push(new Vec3(x, y, z));
      else bedrock[`${x},${y},${z}`] = "bedrock";
    }
    assert.equal(sealed.length, 24);
    const scene = await ledge({ digs: [new Vec3(-5, 65, 0), new Vec3(6, 65, 0), ...sealed], world: bedrock }, ticksPerSecond);
    try {
      const result = await scene.run();
      assert.equal(stateAt(result, -5)?.kind, "correct", JSON.stringify([result.reason, stateAt(result, -5)]));
      assert.equal(stateAt(result, 6)?.kind, "correct", JSON.stringify([result.reason, stateAt(result, 6)]));
      assert.equal(result.dug, 2);
      assert.ok(scene.columnChanges() <= 3, `column changes: ${scene.columnChanges()}`);
    } finally {
      await scene.close();
    }
  });

  test(`a block the body rests over is placed without leaving its cell at ${ticksPerSecond} tps`, async () => {
    const floor: Record<string, string> = {};
    for (let x = -3; x <= 1; x += 1) floor[`${x},63,0`] = "stone";
    const scene = await ledge({ places: [new Vec3(1, 64, 0)], world: floor, standsAt: 0.75 }, ticksPerSecond);
    try {
      const result = await scene.run();
      assert.equal(result.status, "complete", JSON.stringify(result));
      assert.equal(result.placed, 1);
      assert.equal(scene.columnChanges(), 0, "it stayed in its cell");
      assert.ok(controlsReleased(scene.bot), "no control is left set");
    } finally {
      await scene.close();
    }
  });
}

/**
 * A dirt block seen only by a body standing on the floor, and the body in the first tick of a fall beside it: y 64.92
 * and one tick of the game's gravity, the fall measured in the scene `portals-through-leaves` (facts
 * `houses-run-17b-stalls.md`). The case that never lands stands for a body the server holds in the air (run 16, facts
 * `pinned-bots-ghost-air-and-escapes.md`).
 */
async function fallingLedge(ticksPerSecond: number, world?: Record<string, string>) {
  const scene = await ledge({ digs: [new Vec3(3, 65, 0)], canSeeDig: (_, standing) => standing.y === 64, ...(world && { world }) }, ticksPerSecond);
  scene.rest.short = 0;
  const fall = () => {
    scene.bot.entity.position.y = 64.92;
    scene.bot.entity.velocity.set(0, -0.0784, 0);
    scene.bot.entity.onGround = false;
  };
  fall();
  return { scene, fall };
}

for (const ticksPerSecond of [20, 10]) {
  test(`a falling body whose cell's centre sees the block lands first and digs it, not idle passes in the air, at ${ticksPerSecond} tps`, async () => {
    const { scene } = await fallingLedge(ticksPerSecond);
    try {
      const result = await scene.run();
      assert.equal(result.status, "complete", result.reason ?? "");
      assert.equal(result.dug, 1);
      assert.ok(controlsReleased(scene.bot), "no control is left set");
    } finally {
      await scene.close();
    }
  });

  test(`a body on a ladder above its cell's floor climbs down to what it can work from and digs, at ${ticksPerSecond} tps`, async () => {
    // The wall the ladder hangs on: without it the fake's step off the ladder runs off the ledge.
    const { scene } =await fallingLedge(ticksPerSecond, { "0,64,0": "ladder", "-1,64,0": "stone", "-1,65,0": "stone" });
    scene.bot.entity.position.y = 64.6;
    try {
      const result = await scene.run();
      assert.equal(result.status, "complete", result.reason ?? JSON.stringify(result.cells));
      assert.equal(result.dug, 1);
      assert.ok(controlsReleased(scene.bot), "no control is left set");
    } finally {
      await scene.close();
    }
  });

  test(`a body that never lands gives the cell up with the landing wait's reason, and nothing stays on the bot, at ${ticksPerSecond} tps`, async () => {
    const { scene, fall } = await fallingLedge(ticksPerSecond);
    scene.bot.on("physicsTick", fall);
    try {
      const result = await scene.run();
      assert.equal(result.status, "stopped");
      assert.match(JSON.stringify(result.cells[0]!.state), /refused.*The server holds the bot at 0\.70, 64\.92, 0\.50/);
      assert.equal(result.dug, 0);
      assert.ok(controlsReleased(scene.bot), "no control is left set");
    } finally {
      await scene.close();
    }
  });
}

/** A ledge whose body is held off its cell's centre, and `abort` run at the first tick of the walk to it. */
async function heldLedge(abort: () => void) {
  const scene = await ledge({ digs: [new Vec3(-5, 65, 0)] }, 20);
  scene.rest.held = true;
  const seen = { centring: false };
  scene.bot.on("physicsTick", () => {
    if (!scene.bot.getControlState("sneak")) return;
    seen.centring = true;
    abort();
  });
  return { scene, seen };
}

test("a cancel while the body walks to its centre ends the build with its reason and releases the controls", async () => {
  const cancel = new AbortController();
  const { scene, seen } = await heldLedge(() => cancel.abort(new Error("cancelled by the caller")));
  try {
    await assert.rejects(scene.run(cancel.signal), (error: Error) => /cancelled by the caller/.test(error.message));
    assert.ok(seen.centring, "the cancel landed while the body walked to its centre");
    assert.ok(controlsReleased(scene.bot), "no control is left set");
  } finally {
    await scene.close();
  }
});

test("a reflex's stop while the body walks to its centre stops the build with its reason and gives no cell up", async () => {
  const reflex = new AbortController();
  const { scene, seen } = await heldLedge(() => reflex.abort("a reflex took the body"));
  try {
    const result = await scene.run(undefined, reflex.signal);
    assert.equal(result.status, "stopped");
    assert.equal(result.reason, "a reflex took the body");
    assert.deepEqual(result.cells.map(({ state }) => state.kind), ["diggable"]);
    assert.ok(seen.centring);
    assert.ok(controlsReleased(scene.bot), "no control is left set");
  } finally {
    await scene.close();
  }
});

test("in water the body walks to its centre without sneaking", async () => {
  const scene = await ledge({ digs: [new Vec3(-5, 65, 0)], world: { "0,64,0": "water", "1,64,0": "water" } }, 20);
  scene.rest.short = 0;
  let sneaked = false;
  scene.bot.on("physicsTick", () => {
    sneaked ||= scene.bot.getControlState("sneak");
  });
  try {
    const result = await scene.run();
    assert.equal(result.dug, 1, JSON.stringify(result));
    assert.equal(scene.columnChanges(), 0, "dug from its own cell");
    assert.equal(sneaked, false, "sneak sinks in water");
    assert.ok(controlsReleased(scene.bot), "no control is left set");
  } finally {
    await scene.close();
  }
});

test("a body in the air walks nowhere and no standing cell is given up", async () => {
  const { bot, put, physics } = structureWorld({ feet: new Vec3(0, 64, 0) });
  put(new Vec3(2, 65, 0), "dirt");
  bot.entity.position = new Vec3(0.8, 64, 0.5);
  bot.entity.onGround = false;
  const request: BuildRequest = { ...physics, canSeeDig: fromCentresOnly, cells: [{ position: { x: 2, y: 65, z: 0 }, blockName: "air" }], removeWrongBlocks: true };
  const targeting = new BuildTargeting(bot, request);
  assert.equal(await centreToWork(bot, request, targeting), false);
  assert.equal(targeting.missed.count, 0);
  assert.ok(controlsReleased(bot), "no control is left set");
});

test("a standing cell is no goal until a block between changes, and worth another walk once the body rests elsewhere in it", () => {
  const { bot, put } = structureWorld({ feet: new Vec3(0, 64, 0) });
  const missed = new MissedStances(bot);
  const target = { x: 3, y: 65, z: 0 };
  const stand = { x: 0, y: 64, z: 0 };
  const miss = () => {
    missed.add(target, stand);
    assert.equal(missed.has(target, stand), true);
  };
  assert.equal(missed.has(target, stand), false);
  miss();
  assert.equal(missed.has(target, { x: 1, y: 64, z: 0 }), false, "another standing cell");
  assert.equal(missed.has({ x: 4, y: 65, z: 0 }, stand), false, "another block");
  put(new Vec3(2, 65, 0), "stone");
  assert.equal(missed.has(target, stand), false, "a block between changed");
  assert.equal(missed.triedFrom(target, stand), false, "a forgotten cell was not tried");
  miss();
  bot.entity.position = new Vec3(0.54, 64, 0.5);
  assert.equal(missed.triedFrom(target, stand), true, "0.04 is the same place");
  bot.entity.position = new Vec3(0.56, 64, 0.5);
  assert.equal(missed.triedFrom(target, stand), false, "the body stands elsewhere in the cell");
  assert.equal(missed.has(target, stand), true, "it is still no goal: a walk through it must not make it one");
  miss();
  assert.equal(missed.count, 1, "one pair, however often it was missed");
  assert.equal(missed.told(target, "no path"), "the bot stood at 0, 64, 0 and could not work it from there, and the way to another place failed: no path; clear room to stand on another side of it");
  assert.equal(missed.told({ x: 9, y: 65, z: 0 }, "no path"), "no path");
});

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

for (const [over, columns, counted] of [
  ["two columns", () => toAndFro(20), "entered column 1,0 8 times, last from 0,0"],
  ["three columns", () => Array.from({ length: 80 }, (_, step) => [0, 1, 0, 2][step % 4]!), "entered column 0,0 8 times, last from 2,0"],
] as const) {
  test(`a route walking to and fro over ${over} is stopped with what was counted and nothing stays on the bot`, async () => {
    const { world, request } = walking(columns);
    const added = listenersAddedSince(world.bot);
    const result = await build(world.bot, request);
    assert.equal(result.status, "stopped");
    // What was counted and no more: the next step is each caller's own (a structure, a zone, a crystal staircase).
    assert.equal(result.reason, `walked to and fro: ${counted}, with nothing placed or dug`);
    // A walk is a route failure: the caller's words about a missing scaffold read this mark.
    assert.equal(result.routeStop, true);
    assert.equal(result.walkLoop, true);
    assert.deepEqual(result.cells.filter(({ state }) => state.kind === "refused"), []);
    assert.equal(added("physicsTick"), 0);
  });
}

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

test("a walk to and fro that comes after the caller's stop is not reported as the stop", async () => {
  const reflex = new AbortController();
  const { world, request } = walking(() => []);
  const route: Navigate = async () => {
    reflex.abort("a reflex took the body");
    for (const x of toAndFro(20)) {
      world.bot.entity.position.x = x + 0.5;
      world.bot.emit("physicsTick");
    }
    return { status: "stopped", reason: "a reflex took the body", elapsedMs: 0 };
  };
  const result = await build(world.bot, { ...request, route, stopSignal: reflex.signal });
  assert.equal(result.reason, "a reflex took the body");
  assert.equal(result.walkLoop, undefined);
  assert.equal(result.routeStop, undefined);
});

test("the digs of a take-down's routes are progress to its walk watch, as they are to the build's", async () => {
  const { world, request } = walking(() => toAndFro(20), (options, step) => {
    if (step % 4 === 0) options.onBreakConfirmed?.({ x: 0, y: 63, z: 1 }, 1);
  });
  const ended: string[] = [];
  const route: Navigate = async (options) => {
    const answer = await request.route(options);
    ended.push(answer.status);
    return answer;
  };
  const progress = new BuildProgress();
  // A scaffold block out of reach: the round walks for it, and every one of its routes runs to its end.
  const at = { x: 60, y: 64, z: 0 };
  world.put(new Vec3(at.x, at.y, at.z), "dirt");
  progress.scaffold.set(packKey(at.x, at.y, at.z), { position: at, stateId: world.bot.blockAt(new Vec3(at.x, at.y, at.z))!.stateId! });
  const built = await build(world.bot, { ...request, cells: [] });
  await takeScaffoldDown(world.bot, { ...request, route }, built, progress);
  assert.deepEqual([...new Set(ended)], ["completed"], "no walk of the take-down is stopped as one to and fro");
});

test("a structure whose route walks to and fro is told what was counted and a next step true for a skill's call too", async () => {
  const { world, request } = walking(() => toAndFro(20));
  const cells = [{ x: 40, y: 64, z: 0, blockName: "cobblestone" }];
  const result = await buildStructure(world.bot, { cells, removeWrongBlocks: true }, { signal: new AbortController().signal }, { ...world.physics, route: request.route });
  assert.ok(result.status !== "succeeded", result.status);
  assert.match(result.error, /^\[BUILD_STOPPED\] The build stopped: walked to and fro: entered column 1,0 8 times, last from 0,0, with nothing placed or dug; walk to another side of the work, then ask for the same work again\.$/);
});
