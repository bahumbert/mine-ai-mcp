// How far a build lets the body fall, on the fake's real physics: never under the critical health, and never a second
// fall that hurts before the server told the damage of the first.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { productionPhysics } from "../../../actions/build-structure/build-structure.js";
import { DEFAULT_COMBAT_POLICY } from "../../../survival/policy/combat/contract.js";
import { setCombatPolicyProvider } from "../../../survival/state/combat-policy.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { createMovements, createNavigationRuntime, exactBlockGoal, packKey } from "../../index.js";
import { installNativeDigClock } from "../../mineflayer/native-dig-clock.js";
import { build, BuildProgress, type BuildRequest } from "./build-process.js";
import { takeScaffoldDown } from "./scaffold-takedown.js";

type At = readonly [number, number, number];

/** The ground's top is y 64: a body on the block at `63 + up` falls `up` blocks to it. */
const blockUp = (up: number): At => [1, 63 + up, 0];

interface Tower {
  /** The blocks asked to be air, one over another, the bot on the first: how far over the ground each one's top is. */
  readonly up: readonly number[];
  /** The blocks asked to be air, when they are a bridge of this many from a stone column, the bot on its far end. */
  readonly bridge?: number;
  /** The dirt the bot carries. */
  readonly dirt?: number;
  readonly health?: number;
  readonly critical?: number;
  readonly ticksPerSecond?: number;
  /** Server ticks from a landing to its damage being told; null: never told. */
  readonly toldAfter?: number | null;
}

/** The fake deals no fall damage: the game's own (one health for each block past 3) is told here, some ticks late. */
async function tower({ up, bridge = 0, dirt = 0, health = 20, critical, ticksPerSecond = 20, toldAfter = 2 }: Tower) {
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  const top = 63 + up[0]!;
  const targets: At[] = bridge > 0 ? Array.from({ length: bridge }, (_, index) => [index + 1, top, 0]) : up.map(blockUp);
  const cells: Record<string, string> = Object.fromEntries(targets.map((at) => [at.join(), "dirt"]));
  if (bridge > 0) for (let y = 64; y <= top; y += 1) cells[`0,${y},0`] = "stone";
  const { bot, server } = createFakeBot({
    clock, simulatePhysics: true, position: new Vec3(Math.max(1, bridge) + 0.5, top + 1, 0.5), groundY: 63, cells, loadedColumns: [[0, 0]], server: { ticksPerSecond },
    ...(dirt > 0 && { carried: { dirt } }),
  });
  if (critical !== undefined) setCombatPolicyProvider(bot, () => ({ ...DEFAULT_COMBAT_POLICY, critical_health: critical }));
  installNativeDigClock(bot);
  await clock.advance(1_000);
  bot.health = health;
  const navigation = createNavigationRuntime(bot);
  const falls: number[] = [];
  const told: { at: number; damage: number }[] = [];
  let highest = bot.entity.position.y;
  let ticks = 0;
  let onTick: (tick: number) => void = () => {};
  const tell = (value: number) => {
    bot.health = value;
    bot.emit("health");
  };
  bot.on("physicsTick", () => {
    ticks += 1;
    const { y } = bot.entity.position;
    if (!bot.entity.onGround) highest = Math.max(highest, y);
    else {
      const fell = Math.round(highest - y);
      if (fell > 1) falls.push(fell); // a step down is no fall
      if (fell > 3 && toldAfter !== null) told.push({ at: ticks + toldAfter * (20 / ticksPerSecond), damage: fell - 3 });
      highest = y;
    }
    while (told[0] && told[0].at <= ticks) tell(bot.health - told.shift()!.damage);
    onTick(ticks);
  });
  const asked = targets.map((at) => ({ position: new Vec3(...at), blockName: "air" }));
  const request = { cells: asked.map(({ position, blockName }) => ({ x: position.x, y: position.y, z: position.z, blockName })), removeWrongBlocks: true };
  const progress = new BuildProgress();
  const left = listenersAddedSince(bot);
  const physics = () => ({ ...productionPhysics(bot, navigation, request), cells: asked, removeWrongBlocks: true });
  const run = (extra: Partial<BuildRequest> = {}) => clock.settle(build(bot, { ...physics(), ...extra }, "build", progress), 600_000);
  /** The same blocks, as the scaffold a finished build of nothing placed. */
  const takeDown = async () => {
    const built = await clock.settle(build(bot, { ...physics(), cells: [] }), 60_000);
    const placed = new BuildProgress();
    for (const at of targets) placed.scaffold.set(packKey(...at), { position: new Vec3(...at), stateId: bot.blockAt(new Vec3(...at))!.stateId! });
    return clock.settle(takeScaffoldDown(bot, { ...physics(), cells: [] }, built, placed), 600_000);
  };
  const carried = () => bot.inventory.items().filter((item) => item.name === "dirt").reduce((sum, item) => sum + item.count, 0);
  const walkToGround = () => clock.settle(navigation.navigate({
    goal: exactBlockGoal({ x: 8, y: 64, z: 5 }), movements: createMovements(bot), signal: new AbortController().signal,
  }), 120_000);
  const standing = () => targets.filter((at) => bot.blockAt(new Vec3(...at))!.name !== "air").length;
  return {
    bot, server, run, takeDown, falls, tell, standing, left, carried, walkToGround,
    ticks: () => ticks,
    /** What happens at each of the bot's ticks from now on, counted from now. */
    eachTick: (act: (tick: number) => void) => {
      const from = ticks;
      onTick = (tick) => act(tick - from);
    },
    rest: () => clock.advance(3_000),
    close: async () => {
      await clock.settle(navigation.close(), 10_000);
      assert.equal(clock.pendingGlobalTimers(), 0, "timers left");
      timers[Symbol.dispose]();
    },
  };
}

type Scene = Awaited<ReturnType<typeof tower>>;

async function withTower(options: Tower, act: (scene: Scene) => Promise<void>): Promise<void> {
  const scene = await tower(options);
  try {
    await act(scene);
    assert.equal(scene.left("health"), 0, "health listeners left");
  } finally {
    await scene.close();
  }
}

// Critical health 8 unless the case sets it: 3 + max(0, health - critical) blocks at most.
const BOUND: { health: number; critical?: number; dug: number }[] = [
  { health: 20, dug: 15 },
  { health: 10, dug: 5 },
  { health: 10.9, dug: 5 },
  { health: 8, dug: 3 },
  { health: 3, dug: 3 },
  { health: 20, critical: 4, dug: 19 },
];
for (const { health, critical, dug } of BOUND) {
  const at = `at health ${health}${critical === undefined ? "" : `, critical ${critical}`}`;
  test(`the one block that carries the body ${dug} up is dug ${at}`, () => withTower({ up: [dug], health, critical }, async (scene) => {
    assert.equal((await scene.run()).status, "complete");
    await scene.rest();
    assert.deepEqual(scene.falls, [dug]);
  }));
  test(`the one block that carries the body ${dug + 1} up is kept ${at}, and so again when asked again`, () => withTower({ up: [dug + 1], health, critical }, async (scene) => {
    for (let time = 0; time < 2; time += 1) {
      assert.equal((await scene.run()).status, "stopped");
      await scene.rest();
      assert.deepEqual([scene.falls, scene.standing()], [[], 1]);
    }
  }));
}

// Two blocks, each the body's only floor in turn. The server tells the damage late: the second fall is judged by it.
for (const ticksPerSecond of [20, 10]) {
  for (const [kind, act] of [["build", (scene: Scene) => scene.run()], ["take-down", (scene: Scene) => scene.takeDown()]] as const) {
    test(`${kind}: falls of 15 and 15, the second waits for the first's damage and is not taken, at ${ticksPerSecond} tps`, () => withTower({ up: [30, 15], ticksPerSecond, toldAfter: 5 }, async (scene) => {
      await act(scene);
      await scene.rest();
      assert.deepEqual([scene.falls, scene.bot.health, scene.standing()], [[15], 8, 1]);
    }));
    test(`${kind}: falls of 10 and 5, both taken, at ${ticksPerSecond} tps`, () => withTower({ up: [15, 5], ticksPerSecond, toldAfter: 5 }, async (scene) => {
      await act(scene);
      await scene.rest();
      assert.deepEqual([scene.falls, scene.bot.health, scene.standing()], [[10, 5], 11, 0]);
    }));
  }
}

test("damage that is never told is not waited for past the server's answer: both blocks are dug", () => withTower({ up: [15, 5], toldAfter: null }, async (scene) => {
  assert.equal((await scene.run()).status, "complete");
  assert.ok(scene.ticks() < 200, `ended after ${scene.ticks()} ticks`);
  await scene.rest();
  assert.deepEqual(scene.falls, [10, 5]);
}));

test("a build with one fall that hurts ends with its dig: it waits for no damage", () => withTower({ up: [15], toldAfter: null }, async (scene) => {
  let ended = 0;
  const before = scene.ticks();
  await scene.run().then(() => (ended = scene.ticks() - before));
  assert.ok(ended < 25, `ended ${ended} ticks after its start`);
}));

test("health lost while the block under the body is dug stops a dig whose fall is now too long", () => withTower({ up: [15] }, async (scene) => {
  scene.eachTick((tick) => {
    if (tick === 5) scene.tell(12);
  });
  assert.equal((await scene.run()).status, "stopped");
  await scene.rest();
  assert.deepEqual([scene.falls, scene.standing()], [[], 1]);
}));

test("health lost while the block under the body is dug lets a dig go on whose fall is still short enough", () => withTower({ up: [7] }, async (scene) => {
  scene.eachTick((tick) => {
    if (tick === 5) scene.tell(12);
  });
  assert.equal((await scene.run()).status, "complete");
  await scene.rest();
  assert.deepEqual([scene.falls, scene.bot.health], [[7], 8]);
}));

// A bridge asked to be air, past the bound, the bot on its far end: it keeps the way back to the column, and lays no
// bridge of its own dirt to stand on.
for (const { up, health, dirt, blocksLeft } of [
  { up: 16, health: 20, dirt: 0, blocksLeft: 1 }, // the far block is out of reach from the column
  { up: 16, health: 20, dirt: 32, blocksLeft: 0 },
  { up: 6, health: 10, dirt: 32, blocksLeft: 0 },
]) {
  test(`a bridge of 5 blocks ${up} up at health ${health}, ${dirt} dirt carried: dug from the column's side, and the bot walks down`, () => withTower({ up: [up], bridge: 5, dirt, health }, async (scene) => {
    let changes = 0;
    scene.bot.on("blockUpdate", (before, after) => { if (before?.name !== after?.name) changes += 1; });
    await scene.run();
    await scene.rest();
    assert.equal(scene.standing(), blocksLeft);
    assert.ok(changes <= 10, `${changes} blocks changed for a bridge of 5`);
    assert.equal((await scene.walkToGround()).status, "completed");
    assert.ok(scene.bot.health >= 8, `health ${scene.bot.health}`);
  }));
}

test("the one block that carries the body past the bound is kept with dirt in hand: no dirt laid beside it", () => withTower({ up: [16], dirt: 32 }, async (scene) => {
  assert.equal((await scene.run()).status, "stopped");
  await scene.rest();
  assert.deepEqual([scene.falls, scene.standing(), scene.carried()], [[], 1, 32]);
}));

test("a bridge of 5 blocks within the bound is dug from where the bot stands: one fall, all of it dug", () => withTower({ up: [6], bridge: 5, dirt: 32 }, async (scene) => {
  assert.equal((await scene.run()).status, "complete");
  await scene.rest();
  assert.deepEqual([scene.falls, scene.bot.health, scene.standing()], [[6], 17, 0]);
}));

/** Run `act` once, at the first tick the body is in the air. */
function onceFalling(scene: Scene, act: () => void): void {
  let done = false;
  scene.eachTick(() => {
    if (done || scene.bot.entity.onGround) return;
    done = true;
    act();
  });
}

test("a reflex that takes over during the fall: the resumed build still waits for its damage", () => withTower({ up: [30, 15], toldAfter: 5 }, async (scene) => {
  const reflex = new AbortController();
  onceFalling(scene, () => reflex.abort(new Error("reflex")));
  await assert.rejects(scene.run({ signal: reflex.signal }), /reflex/);
  assert.equal((await scene.run()).status, "stopped");
  await scene.rest();
  assert.deepEqual([scene.falls, scene.bot.health, scene.standing()], [[15], 8, 1]);
}));

test("a stop asked during the fall ends the build at once, the second block kept", () => withTower({ up: [15, 5] }, async (scene) => {
  const stop = new AbortController();
  let asked = 0;
  onceFalling(scene, () => {
    asked = scene.ticks();
    stop.abort();
  });
  let ended = 0;
  assert.equal((await scene.run({ stopSignal: stop.signal }).then((result) => ((ended = scene.ticks()), result))).status, "stopped");
  assert.ok(ended - asked <= 2, `ended ${ended - asked} ticks after the stop`);
  await scene.rest();
  assert.deepEqual([scene.falls, scene.standing()], [[10], 1]);
}));

test("a server that stops during the fall does not hold the build for ever", () => withTower({ up: [15, 5] }, async (scene) => {
  onceFalling(scene, () => scene.server.stop());
  assert.equal((await scene.run()).status, "stopped");
}));
