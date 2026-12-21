import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { packKey } from "../../index.js";
import { structureWorld } from "../../../test-support/structure-world.js";
import { enclosesBot } from "./build-enclosure.js";
import { build, type BuildCell } from "./build-process.js";
import { nearGoal } from "../../goals/index.js";

/** The 5x5 fence ring at y 64, x 0..4, z 0..4: its far row z 0 is the cells a build places from the gate. */
const RING_BOUNDS = { min: new Vec3(0, 64, 0), max: new Vec3(4, 64, 4) };
const GATES = [new Vec3(2, 64, 4), new Vec3(3, 64, 4)];

/** The ring's standing cells: the near row, the two sides, and the gates (open, facing into the pen); the far row is air. */
function ringWorld(feet: Vec3, carried?: Record<string, number>) {
  const world = structureWorld({ feet, carried });
  for (let x = 0; x <= 4; x += 1) {
    for (let z = 1; z <= 4; z += 1) {
      const at = new Vec3(x, 64, z);
      if (GATES.some((gate) => gate.equals(at))) world.put(at, "oak_fence_gate", { facing: "north", open: true });
      else if (x === 0 || x === 4 || z === 4) world.put(at, "oak_fence");
    }
  }
  return world;
}

/** The keys of the ring's 11 standing cells, the gates included. */
function standingRing(): number[] {
  return [
    ...[0, 1, 2, 3, 4].map((x) => packKey(x, 64, 4)),
    ...[1, 2, 3].flatMap((z) => [packKey(0, 64, z), packKey(4, 64, z)]),
  ];
}

test("enclosesBot (feet rule): a bot in an open gate cell of the structure is not sealed in", () => {
  const { bot } = ringWorld(new Vec3(2, 64, 4));
  const filled = new Set([...standingRing(), packKey(0, 64, 0)]);
  assert.equal(enclosesBot(bot, new Vec3(2, 64, 4), filled, RING_BOUNDS), false);
});

test("enclosesBot (feet rule): an open gate the request does not hold is no wall under the feet", () => {
  const { bot } = ringWorld(new Vec3(2, 64, 4));
  const gateKeys = new Set(GATES.map((gate) => packKey(gate.x, gate.y, gate.z)));
  const filled = new Set([...standingRing().filter((key) => !gateKeys.has(key)), packKey(0, 64, 0)]);
  assert.equal(enclosesBot(bot, new Vec3(2, 64, 4), filled, RING_BOUNDS), false);
});

test("enclosesBot (feet rule): a correct carpet or slab of the structure under the feet is no wall", () => {
  const rows = [
    { label: "a carpet", blockName: "white_carpet", props: {} },
    { label: "a bottom slab", blockName: "oak_slab", props: { type: "bottom" } },
  ];
  for (const { label, blockName, props } of rows) {
    const world = ringWorld(new Vec3(2, 64, 4));
    world.put(new Vec3(2, 64, 4), blockName, props);
    const filled = new Set([...standingRing(), packKey(0, 64, 0)]);
    assert.equal(enclosesBot(world.bot, new Vec3(2, 64, 4), filled, RING_BOUNDS), false, label);
  }
});

/** The ring's 16 cells to build: its walls and its two gates, the far row z 0 included. */
function ringBuildCells(): BuildCell[] {
  const ring: BuildCell[] = [];
  for (let x = 0; x <= 4; x += 1) {
    for (let z = 0; z <= 4; z += 1) {
      if (x !== 0 && x !== 4 && z !== 0 && z !== 4) continue;
      const at = { x, y: 64, z };
      if (GATES.some((gate) => gate.equals(new Vec3(x, 64, z)))) ring.push({ position: at, blockName: "oak_fence_gate", facing: "north" });
      else ring.push({ position: at, blockName: "oak_fence" });
    }
  }
  return ring;
}

test("build: a bot routed into an open gate places the cell across from it and completes", async () => {
  const feet = new Vec3(2, 64, 6);
  const { bot, physics } = ringWorld(feet, { oak_fence: 16, oak_fence_gate: 2 });
  const ring = ringBuildCells();
  const placedFrom = new Map<string, string>();
  const stop = new AbortController();
  let routeCalls = 0;
  let arrived = false;
  const gateRoutes: typeof physics = {
    ...physics,
    place: async (placement) => {
      const cell = placement.expectedCells[0]!;
      const feetNow = bot.entity.position.floored();
      placedFrom.set(`${cell.x},${cell.y},${cell.z}`, `${feetNow.x},${feetNow.y},${feetNow.z}`);
      return physics.place(placement);
    },
    route: async (request) => {
      routeCalls += 1;
      // The test's cap: the old code spins here, the new one ends before it.
      if (routeCalls === 20) stop.abort(new Error("the test's route cap"));
      if (request.onArrival === undefined || arrived) return physics.route(request);
      // The first work route walks the bot into the gate cell, then reports its arrival once.
      arrived = true;
      bot.entity.position = new Vec3(2.5, 64, 4.5);
      // The arrival's fields are not read here (structure-world's route passes the same stub).
      await request.onArrival({ signal: stop.signal } as never);
      return { status: "completed" as const, elapsedMs: 0 };
    },
  };
  const result = await build(bot, { ...gateRoutes, cells: ring, removeWrongBlocks: false, stopSignal: stop.signal });
  assert.equal(result.status, "complete", result.reason ?? "");
  assert.ok(result.passes <= 10, `${result.passes} passes`);
  assert.equal(placedFrom.get("2,64,0"), "2,64,4", "the far-row cell across from the gate is placed from the gate cell");
});

const GATE_CELL = new Vec3(2, 64, 4);
const PAST_GATE = new Vec3(2, 64, 9);

/**
 * The ring with only its far-row cell (2,64,0) missing: the bot is routed into the open gate cell, the build completes
 * there, then a route is asked to walk it on past the gate. One row, not one per tick rate or a stopped server: the build
 * and the route stub read no server time, so a rate or a stopped server changes nothing here. The rate coverage is the
 * scene runs (`build/ring-far-row-past-gate`, 20 and 10 tps).
 */
async function buildEndingInGateCell() {
  const world = ringWorld(new Vec3(2, 64, 6), { oak_fence: 16, oak_fence_gate: 2 });
  for (const x of [0, 1, 3, 4]) world.put(new Vec3(x, 64, 0), "oak_fence");
  const { bot, physics } = world;
  assert.equal(bot.blockAt(GATE_CELL)?.getProperties().open, true, "the gate cell is an open gate: a bot can stand in it");
  const stop = new AbortController();
  const placedFrom = new Map<string, string>();
  let routeCalls = 0;
  let arrived = false;
  const gateRoutes: typeof physics = {
    ...physics,
    place: async (placement) => {
      const cell = placement.expectedCells[0]!;
      const feetNow = bot.entity.position.floored();
      placedFrom.set(`${cell.x},${cell.y},${cell.z}`, `${feetNow.x},${feetNow.y},${feetNow.z}`);
      return physics.place(placement);
    },
    route: async (request) => {
      routeCalls += 1;
      // The test's cap: a loop that never ends aborts here instead of hanging.
      if (routeCalls === 20) stop.abort(new Error("the test's route cap"));
      if (request.onArrival === undefined || arrived) return physics.route(request);
      arrived = true;
      bot.entity.position = new Vec3(2.5, 64, 4.5);
      await request.onArrival({ signal: stop.signal } as never);
      return { status: "completed" as const, elapsedMs: 0 };
    },
  };
  const result = await build(bot, { ...gateRoutes, cells: ringBuildCells(), removeWrongBlocks: false, stopSignal: stop.signal });
  const atBuildEnd = bot.entity.position.floored();
  // The walk's answer is structure-world's route stub, which moves the bot to its goal from any start and reads no gate
  // state **(unverified: a route out of a gate cell)**. The test proves the build ends in the gate cell and that the
  // next route is answered within the cap; it does not prove the walk's physics out of the gate.
  const walk = await gateRoutes.route({ movements: physics.movements(new Set()), goal: nearGoal(PAST_GATE, 0), signal: stop.signal });
  return { result, atBuildEnd, walk, placedFrom, routeCalls };
}

test("build: a build that ends in its open gate cell gets its next route answered within the cap", async () => {
  const { result, atBuildEnd, walk, placedFrom, routeCalls } = await buildEndingInGateCell();
  assert.equal(result.status, "complete", result.reason ?? "");
  assert.deepEqual(atBuildEnd.toArray(), GATE_CELL.toArray(), "the build ends with the feet in the gate cell");
  assert.equal(placedFrom.get("2,64,0"), "2,64,4", "the last cell is placed from the gate cell");
  assert.equal(walk.status, "completed", `${walk.status === "stopped" ? walk.reason : ""} after ${routeCalls} route calls`);
  assert.ok(routeCalls < 20, `${routeCalls} route calls: the cap did not end the walk`);
});

/** The shell of a 3x3x3 roofed box at y 64-66; its interior is the column x 1, z 1, y 64-65. */
function roofedShell(): [number, number, number][] {
  const everyCell = [0, 1, 2].flatMap((x) => [64, 65, 66].flatMap((y) => [0, 1, 2].map((z): [number, number, number] => [x, y, z])));
  return everyCell.filter(([x, y, z]) => !(x === 1 && z === 1 && y <= 65));
}
const BOX_BOUNDS = { min: new Vec3(0, 64, 0), max: new Vec3(2, 66, 2) };
const BOX_FEET = new Vec3(1, 64, 1);
const DOOR_COLUMN = [packKey(1, 64, 0), packKey(1, 65, 0)];

/** The roofed box with cobblestone walls and, in the door column (x 1, z 0), a door of `doorName` standing shut, or air. */
function boxWithDoor(doorName: "oak_door" | "iron_door" | null) {
  const { bot, put } = structureWorld({ feet: BOX_FEET });
  for (const [x, y, z] of roofedShell()) {
    if (x === 1 && z === 0) continue;
    put(new Vec3(x, y, z), "cobblestone");
  }
  if (doorName !== null) {
    put(new Vec3(1, 64, 0), doorName, { half: "lower", facing: "north", open: false });
    put(new Vec3(1, 65, 0), doorName, { half: "upper", facing: "north", open: false });
  }
  return bot;
}

const shellKeys = () => roofedShell().map(([x, y, z]) => packKey(x, y, z));

test("enclosesBot (door rule): a shut wooden door in the request is a way out of a roofed box", () => {
  const bot = boxWithDoor("oak_door");
  assert.equal(enclosesBot(bot, BOX_FEET, new Set(shellKeys()), BOX_BOUNDS), false);
});

test("enclosesBot (door rule): a shut wooden door outside the request is a way out", () => {
  const bot = boxWithDoor("oak_door");
  const filled = new Set(shellKeys().filter((key) => !DOOR_COLUMN.includes(key)));
  assert.equal(enclosesBot(bot, BOX_FEET, filled, BOX_BOUNDS), false);
});

test("enclosesBot (door rule): an iron door or a door not standing yet is still a wall", () => {
  const rows = [
    { label: "an iron door standing", doorName: "iron_door" as const },
    { label: "a door not standing yet", doorName: null },
  ];
  for (const { label, doorName } of rows) {
    const bot = boxWithDoor(doorName);
    assert.equal(enclosesBot(bot, BOX_FEET, new Set(shellKeys()), BOX_BOUNDS), true, `${label}: the box is sealed`);
  }
});
