// The footing reflex under held controls: a fall save is not owed while the held keys land the body safely, and is owed at once when they do not.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import * as waterLanding from "../../navigation/mineflayer/water-landing.js";
import { createNavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import {
  type FakeBot, type FakeBotOptions, type FakeClock, createFakeBot, createFakeClock, flush,
} from "../../test-support/fake-bot/index.js";
import { ReflexDriver } from "../control/driver.js";
import { attachFootingReflex } from "../reflexes/footing.js";
import { FootingRecovery } from "./footing.js";

const { spyOn } = require("bun:test") as {
  spyOn<T extends object>(target: T, method: keyof T): {
    mockImplementation(implementation: (...args: never[]) => unknown): unknown;
    mockRestore(): void;
    readonly mock: { readonly calls: readonly unknown[][] };
  };
};

type Cells = Record<string, NonNullable<FakeBotOptions["cells"]>[string]>;
type Held = "forward" | "back" | "left" | "right" | "jump" | "sprint" | "sneak";
/** One airborne tick: the feet and the velocity. */
type Flight = readonly [readonly [number, number, number], readonly [number, number, number]];

// Run 4's graze (report 2026-12-21-walk-hang-route-record, section 2): the peak and the traced ticks 9, 10 and 11.
const PEAK: Flight = [[4.458, -55.748, -2.14], [0, 0, 0]];
const T9: Flight = [[4.458, -56.2033, -1.31], [-0.005, -0.301, 0.25]];
const T10: Flight = [[4.458, -56.5048, -1.3], [-0.005, -0.374, 0]];
const T11: Flight = [[4.458, -56.8787, -1.2745], [-0.001, -0.445, 0.049]];
const TAKEOFF = new Vec3(4.5, -57, -4.5);

/** Every cell of a box, inclusive, set to one block. */
function box(cells: Cells, [x1, x2]: [number, number], [y1, y2]: [number, number], [z1, z2]: [number, number], block: Cells[string]): void {
  for (let x = x1; x <= x2; x++) for (let y = y1; y <= y2; y++) for (let z = z1; z <= z2; z++) cells[`${x},${y},${z}`] = block;
}

/** The door over the pit: a takeoff floor, a pit 3 deep below it, the open door in a wall, its floor level with the takeoff. */
function doorCells(change: (cells: Cells) => void = () => {}): Cells {
  const cells: Cells = {};
  box(cells, [2, 6], [-64, -64], [-7, 1], "stone");
  box(cells, [2, 6], [-63, -58], [-6, -5], "stone");
  box(cells, [2, 6], [-63, -58], [-1, 1], "cobblestone");
  box(cells, [2, 6], [-57, -55], [-1, -1], "cobblestone");
  box(cells, [2, 6], [-54, -54], [-1, -1], "oak_planks");
  box(cells, [2, 6], [-63, -61], [-4, -2], "stone");
  for (const [y, half] of [[-57, "lower"], [-56, "upper"]] as const)
    cells[`4,${y},-1`] = { name: "oak_door", properties: { half, facing: "south", open: true, hinge: "left" } };
  change(cells);
  return cells;
}

/** The door floor's three rows, from x 2 to 6 at y -58. */
const doorFloor = (cells: Cells, block: Cells[string]) => box(cells, [2, 6], [-58, -58], [-1, 1], block);
/**
 * The door floor lowered to a bottom slab whose top is at -58.5, on nothing: a wall under the slab would end the raw
 * forecast's clearance sweep, so the graze would claim no save and the case would not reach the held landing.
 */
const slabFloor = (cells: Cells) => {
  box(cells, [2, 6], [-63, -58], [-1, 1], "air");
  box(cells, [2, 6], [-59, -59], [-1, 1], { name: "stone_slab", properties: { type: "bottom", waterlogged: false } });
};

/** A bot that stood on the takeoff and jumped toward +z with a water bucket, and its footing recovery. */
async function jump(options: { cells?: Cells; clock?: FakeClock; rate?: number } = {}) {
  const harness = createFakeBot({
    groundY: -70, cells: options.cells ?? doorCells(), position: TAKEOFF, carried: { water_bucket: 1 },
    ...(options.clock && { clock: options.clock }),
    ...(options.rate && { server: { ticksPerSecond: options.rate } }),
  });
  const { bot } = harness;
  const navigation = createNavigationRuntime(bot);
  const recovery = new FootingRecovery(bot, navigation.world);
  bot.entity.yaw = Math.PI;
  bot.entity.onGround = true;
  bot.emit("physicsTick");
  bot.entity.onGround = false;
  const fly = ([position, velocity]: Flight) => {
    bot.entity.position.set(...position);
    bot.entity.velocity.set(...velocity);
    bot.emit("physicsTick");
  };
  const hold = (...controls: Held[]) => {
    bot.clearControlStates();
    for (const control of controls) bot.setControlState(control, true);
  };
  return {
    ...harness, recovery, fly, hold,
    async [Symbol.asyncDispose]() {
      recovery[Symbol.dispose]();
      await navigation[Symbol.asyncDispose]();
    },
  };
}

/** `saveWaterLanding` answered at once with a recovered landing. */
function saveSpy() {
  const spy = spyOn(waterLanding, "saveWaterLanding");
  spy.mockImplementation(async (): Promise<waterLanding.WaterLandingEvidence> => ({
    phase: "recovered", waterRecovered: true, reason: "", cell: { x: 4, y: -60, z: -2 }, predictedImpactTick: 8,
    impactTick: 8, pouredTick: 7, pours: 1, relaunchRecoveries: 0,
  }));
  return spy;
}

/** Peak, tick 9, tick 10 and tick 11 flown in turn, with `needed` read after each. */
function neededOnTheJump(scene: Awaited<ReturnType<typeof jump>>): boolean[] {
  return [PEAK, T9, T10, T11].map((state) => {
    scene.fly(state);
    return scene.recovery.needed;
  });
}

test("with no control held the graze is a deep fall, and the save is owed on that tick", async () => {
  await using scene = await jump();
  assert.deepEqual(neededOnTheJump(scene), [false, false, true, false]);
});

for (const [change, apply] of [
  ["releases every control", (scene: Awaited<ReturnType<typeof jump>>) => scene.hold()],
  ["holds back", (scene: Awaited<ReturnType<typeof jump>>) => scene.hold("back")],
  ["turns around with forward held", (scene: Awaited<ReturnType<typeof jump>>) => void (scene.bot.entity.yaw = 0)],
] as const) {
  test(`a body that ${change} after a vetoed tick owes the save at once, and recover() pours`, async () => {
    await using scene = await jump();
    scene.hold("forward");
    scene.fly(PEAK);
    scene.fly(T10);
    assert.equal(scene.recovery.needed, false);
    apply(scene);
    assert.equal(scene.recovery.needed, true);
    const save = saveSpy();
    try {
      assert.equal(await scene.recovery.recover(new AbortController().signal), "landed");
      assert.equal(save.mock.calls.length, 1);
    } finally { save.mockRestore(); }
  });
}

for (const [name, cells, owed] of [
  ["the floor under the door gone", doorCells((cells) => box(cells, [2, 6], [-63, -58], [-1, 1], "air")), true],
  ["an unloaded cell the engine reads", doorCells((cells) => { cells["4,-55,-1"] = "void"; }), true],
  ["a floor of magma", doorCells((cells) => doorFloor(cells, "magma_block")), true],
  ["a floor of water", doorCells((cells) => doorFloor(cells, "water")), true],
  ["a floor of lava", doorCells((cells) => doorFloor(cells, "lava")), true],
] as const) {
  test(`held forward over ${name}: the save is ${owed ? "owed" : "not owed"}`, async () => {
    await using scene = await jump({ cells });
    scene.hold("forward");
    scene.fly(PEAK);
    scene.fly(T10);
    assert.equal(scene.recovery.needed, owed);
  });
}

test("a body flush against a wall lands on its own column, not on the magma under the wall it touches", async () => {
  await using scene = await jump({ cells: doorCells((cells) => { cells["3,-58,-1"] = "magma_block"; }) });
  scene.hold("forward");
  // 4.3 less the body's half width of 0.3: its side lies on the face x = 4.
  scene.fly([[4.3, -55.748, -2.14], [0, 0, 0]]);
  scene.fly([[4.3, -56.5048, -1.3], [0, -0.374, 0]]);
  assert.equal(scene.recovery.needed, false);
});

for (const [peakY, owed] of [[-57, false], [-56.95, true]] as const) {
  test(`a free fall ${(peakY + 60).toFixed(2)} below the peak with no control held: the save is ${owed ? "owed" : "not owed"}`, async () => {
    const cells: Cells = {};
    box(cells, [2, 6], [-61, -61], [-5, 1], "stone");
    await using scene = await jump({ cells });
    scene.fly([[4.5, peakY, -2.5], [0, 0, 0]]);
    scene.fly([[4.5, -58, -2.5], [0, -0.4, 0]]);
    assert.equal(scene.recovery.bucketNeeded, owed);
  });
}

// The slab's top is at -58.5.
for (const [peakY, owed] of [[-55.5, false], [-55.45, true]] as const) {
  test(`a held landing ${(peakY + 58.5).toFixed(2)} below the peak: the save is ${owed ? "owed" : "not owed"}`, async () => {
    await using scene = await jump({ cells: doorCells(slabFloor) });
    scene.hold("forward");
    scene.fly([[4.458, peakY, -2.14], [0, 0, 0]]);
    scene.fly(T10);
    assert.equal(scene.recovery.needed, owed);
  });
}

for (const [landsOn, owed] of [[20, false], [21, true]] as const) {
  test(`a landing on the engine's tick ${landsOn}: the save is ${owed ? "owed" : "not owed"}`, async () => {
    await using scene = await jump();
    scene.hold("forward");
    scene.fly(PEAK);
    let ticks = 0;
    const engine = spyOn(scene.bot.physics as unknown as { simulatePlayer: (state: { onGround: boolean }) => void }, "simulatePlayer");
    engine.mockImplementation((state: { onGround: boolean }) => { if (++ticks === landsOn) state.onGround = true; });
    scene.fly(T10);
    ticks = 0;
    assert.equal(scene.recovery.needed, owed);
    assert.equal(ticks, 20);
  });
}

test("only a held direction is asked about: jump, sprint and sneak alone owe the save at once", async () => {
  await using scene = await jump();
  scene.fly(PEAK);
  const engine = spyOn(scene.bot.physics as unknown as { simulatePlayer: () => void }, "simulatePlayer");
  engine.mockImplementation(() => {});
  scene.fly(T10);
  for (const [controls, asked] of [
    [["forward"], true], [["back"], true], [["left"], true], [["right"], true], [["jump", "sprint", "sneak"], false],
  ] as const) {
    scene.hold(...controls);
    const before = engine.mock.calls.length;
    assert.equal(scene.recovery.needed, true, controls.join("+"));
    assert.equal(engine.mock.calls.length > before, asked, controls.join("+"));
  }
});

test("an engine that throws owes the save, and says so once for one bot", async () => {
  await using scene = await jump();
  scene.hold("forward");
  scene.fly(PEAK);
  scene.fly(T10);
  const engine = spyOn(scene.bot.physics as unknown as { simulatePlayer: () => void }, "simulatePlayer");
  engine.mockImplementation(() => { throw new Error("no shape"); });
  const warn = spyOn(console, "warn");
  warn.mockImplementation(() => {});
  try {
    assert.equal(scene.recovery.needed, true);
    assert.equal(scene.recovery.needed, true);
    assert.equal(warn.mock.calls.length, 1);
    assert.match(String(warn.mock.calls[0]!.join(" ")), /no shape/);
  } finally { warn.mockRestore(); }
});

/** What the forecast must leave as it was: the body, its controls, the plugin's jump state, the cells around and the packets sent. */
function untouched(bot: FakeBot, packets: number) {
  const cells: (number | undefined)[] = [];
  for (let x = 3; x <= 5; x++) for (let y = -61; y <= -54; y++) for (let z = -4; z <= 0; z++) cells.push(bot.blockAt(new Vec3(x, y, z))?.stateId);
  return {
    position: bot.entity.position.clone(), velocity: bot.entity.velocity.clone(), onGround: bot.entity.onGround,
    controls: { ...bot.controlState }, jumpTicks: (bot as FakeBot & { jumpTicks: number }).jumpTicks, cells, packets,
  };
}

test("asking where the held controls land moves neither the body, its controls nor the world", async () => {
  await using scene = await jump();
  scene.hold("forward", "sprint", "jump");
  scene.fly(PEAK);
  scene.fly(T10);
  const before = untouched(scene.bot, scene.server.packets.length);
  assert.equal(scene.recovery.needed, false);
  assert.deepEqual(untouched(scene.bot, scene.server.packets.length), before);
});

test("a graze that the held jump lands is no fall from the peak to the landing, with the controls as Mineflayer exposes them", async () => {
  await using scene = await jump();
  scene.hold("forward", "sprint");
  // `physics.js:293-304`: each control is a getter defined without `enumerable`, so a spread copies nothing.
  const held: Partial<Record<Held, boolean>> = { ...scene.bot.controlState };
  const hidden = {} as FakeBot["controlState"];
  for (const name of Object.keys(held) as Held[])
    Object.defineProperty(hidden, name, { get: () => held[name], set: (value: boolean) => void (held[name] = value) });
  scene.bot.controlState = hidden;
  assert.deepEqual({ ...scene.bot.controlState }, {});
  assert.deepEqual(neededOnTheJump(scene), [false, false, false, false]);
});

test("a pending impulse owes the save whatever the held controls land", async () => {
  await using scene = await jump();
  scene.hold("forward");
  scene.fly(PEAK);
  scene.fly(T10);
  scene.bot._client.emit("entity_velocity", { entityId: scene.bot.entity.id, velocity: { x: 0, y: 2000, z: -800 } });
  assert.equal(scene.recovery.snapshot()?.phase, "pending");
  assert.equal(scene.recovery.needed, true);
  assert.equal(scene.recovery.bucketNeeded, true);
});

test("a running impulse recovery pours on a deep forecast, whatever its own steering would land", async () => {
  await using scene = await jump();
  const engine = spyOn(scene.bot.physics as unknown as { simulatePlayer: (state: { onGround: boolean }) => void }, "simulatePlayer");
  engine.mockImplementation((state: { onGround: boolean }) => { state.onGround = true; });
  const save = saveSpy();
  try {
    scene.fly([[4.458, -56.2, -2.5], [0, 0.2, 0]]);
    scene.bot._client.emit("entity_velocity", { entityId: scene.bot.entity.id, velocity: { x: 0, y: 2000, z: 800 } });
    assert.equal(scene.recovery.snapshot()?.phase, "pending");
    const recovering = scene.recovery.recover(new AbortController().signal);
    await flush();
    scene.fly(T10);
    assert.equal(await recovering, "landed");
    assert.equal(save.mock.calls.length, 1);
  } finally { save.mockRestore(); }
});

for (const rate of [20, 10]) test(`the reflex claims on the first tick after the controls are released, at ${rate} tps`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  await using scene = await jump({ clock, rate });
  const runner = new ActionRunner({ clock, worldAge: () => scene.bot.time.age });
  await using driver = new ReflexDriver(scene.bot, runner, { now: clock.now });
  await using _reflex = attachFootingReflex(driver, { activeEngagement: () => null }, scene.recovery, () => {});
  const save = saveSpy();
  try {
    scene.hold("forward", "sprint");
    for (const state of [PEAK, T9, T10]) scene.fly(state);
    await flush();
    assert.equal(save.mock.calls.length, 0, "the held jump keeps the body");
    scene.hold();
    scene.fly(T10);
    await flush();
    assert.equal(save.mock.calls.length, 1);
  } finally { save.mockRestore(); }
});

// The door's cells are replaced: the landing cell (feet at -57) or the cell over it (head, -56) holds the hazard.
for (const [name, cells] of [
  ["fire at the feet", { "4,-57,-1": "fire", "4,-56,-1": "air" }],
  ["lava at the feet", { "4,-57,-1": "lava", "4,-56,-1": "air" }],
  ["a cactus at the feet", { "4,-57,-1": "cactus", "4,-56,-1": "air" }],
  ["lava at the head", { "4,-57,-1": "air", "4,-56,-1": "lava" }],
] as const) {
  test(`held forward, a landing with ${name} is not safe: the save is owed`, async () => {
    await using scene = await jump({ cells: doorCells((door) => Object.assign(door, cells)) });
    scene.hold("forward");
    scene.fly(PEAK);
    scene.fly(T10);
    assert.equal(scene.recovery.needed, true);
  });
}
