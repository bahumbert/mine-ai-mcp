/** The room fill behind `enclosesBot` and the sign claims: which cells a closed room holds, and why a fill stops. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../../test-support/fake-bot/index.js";
import type { FakeCell } from "../../../test-support/fake-bot/fake-world.js";
import { flatWorld, observation } from "../../../test-support/navigation.js";
import { structureWorld } from "../../../test-support/structure-world.js";
import type { PlanningNode } from "../../goals/goal.js";
import { nearGoal } from "../../goals/index.js";
import { packKey } from "../../index.js";
import { enclosesBot, floodRoom, keyOf, stepOutGoal } from "./build-enclosure.js";
import type { BuildCell } from "./build-cell.js";
import { build } from "./build-process.js";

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

/** A hollow stone shell from `min` to `max` (walls, roof; the ground at y 0 is the floor), minus `holes`. */
function shell(min: Vec3, max: Vec3, holes: readonly string[] = []): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = min.x; x <= max.x; x++) for (let y = min.y; y <= max.y; y++) for (let z = min.z; z <= max.z; z++) {
    const onFace = x === min.x || x === max.x || y === max.y || z === min.z || z === max.z;
    if (onFace) cells[`${x},${y},${z}`] = "stone";
  }
  for (const hole of holes) cells[hole] = "air";
  return cells;
}

const bounds = { min: new Vec3(-16, -16, -16), max: new Vec3(16, 16, 16) };
// The shell's inside: x -1..1, y 1..3, z 1..3, 27 cells.
const shellMin = new Vec3(-2, 1, 0);
const shellMax = new Vec3(2, 4, 4);
const harness = (cells: Record<string, FakeCell>) => createFakeBot({ position: new Vec3(10, 1, 10), groundY: 0, cells }).bot;

test("floodRoom returns the enclosed box", () => {
  const bot = harness(shell(shellMin, shellMax));
  assert.deepEqual(floodRoom(bot, new Vec3(0, 1, 2), bounds, 4096), { kind: "enclosed", cells: 27, min: new Vec3(-1, 1, 1), max: new Vec3(1, 3, 3) });
});

test("floodRoom: a room of exactly maxCells is enclosed, one cell fewer allowed is too big", () => {
  const bot = harness(shell(shellMin, shellMax));
  assert.equal(floodRoom(bot, new Vec3(0, 1, 2), bounds, 27).kind, "enclosed");
  assert.equal(floodRoom(bot, new Vec3(0, 1, 2), bounds, 26).kind, "too_big");
});

test("floodRoom open through a doorway", () => {
  const bot = harness(shell(shellMin, shellMax, ["0,1,0", "0,2,0"]));
  assert.deepEqual(floodRoom(bot, new Vec3(0, 1, 2), bounds, 100_000), { kind: "open" });
});

test("floodRoom: a wall the caller names closes the doorway", () => {
  const bot = harness(shell(shellMin, shellMax, ["0,1,0", "0,2,0"]));
  const doorway = (cell: Vec3) => cell.x === 0 && cell.z === 0 && (cell.y === 1 || cell.y === 2);
  assert.equal(floodRoom(bot, new Vec3(0, 1, 2), bounds, 4096, doorway).kind, "enclosed");
});

/** The shell with only chunk column (0, 0) loaded: its west half (x < 0) unloaded, as the game sends whole columns. */
const halfLoaded = (cells: Record<string, FakeCell>) => createFakeBot({ position: new Vec3(10, 1, 10), groundY: 0, cells, loadedColumns: [[0, 0]] }).bot;

test("floodRoom unloaded", () => {
  assert.deepEqual(floodRoom(halfLoaded(shell(shellMin, shellMax)), new Vec3(0, 1, 2), bounds, 4096), { kind: "unloaded" });
});

test("enclosesBot: an unloaded cell is no seal, and a solid or filled feet cell is no wall", () => {
  const box = { min: shellMin, max: shellMax };
  assert.equal(enclosesBot(harness(shell(shellMin, shellMax)), new Vec3(0, 1, 2), new Set(), box), true, "the loaded shell seals");
  assert.equal(enclosesBot(halfLoaded(shell(shellMin, shellMax)), new Vec3(0, 1, 2), new Set(), box), false);
  // The feet rule: the fill starts in the feet cell, whatever stands or will stand there.
  assert.equal(enclosesBot(harness({ ...shell(shellMin, shellMax, ["0,1,0", "0,2,0"]), "0,1,2": "chest" }), new Vec3(0, 1, 2), new Set(), box), false, "feet in a chest, the doorway open");
  assert.equal(enclosesBot(harness(shell(shellMin, shellMax, ["0,1,0", "0,2,0"])), new Vec3(0, 1, 2), new Set([keyOf(new Vec3(0, 1, 2))]), box), false, "feet in a planned block, the doorway open");
  assert.equal(enclosesBot(harness({ ...shell(shellMin, shellMax), "0,1,2": "chest" }), new Vec3(0, 1, 2), new Set(), box), true, "feet in a chest inside the sealed shell");
  assert.equal(enclosesBot(harness(shell(shellMin, shellMax, ["0,1,0", "0,2,0"])), new Vec3(0, 1, 2), new Set(), box), false, "the doorway open");
});

test("floodRoom blocked start", () => {
  const bot = harness({ ...shell(shellMin, shellMax), "0,1,2": "chest" });
  assert.deepEqual(floodRoom(bot, new Vec3(0, 1, 2), bounds, 4096), { kind: "blocked" });
  assert.deepEqual(floodRoom(bot, new Vec3(0, 2, 2), bounds, 4096, (cell) => cell.equals(new Vec3(0, 2, 2))), { kind: "blocked" });
});

/** The way-out goal of a build whose owed cells are `owed`, its footprint `bounds`, at height `y`. */
const footprint = { min: new Vec3(0, 64, 0), max: new Vec3(2, 64, 2) };
const owedAt = (cells: readonly [number, number, number][]): BuildCell[] => cells.map(([x, y, z]) => ({ position: { x, y, z }, blockName: "cobblestone" }));
const footprintOwed = owedAt([[0, 64, 0], [1, 64, 0], [2, 64, 0], [0, 64, 1], [1, 64, 1], [2, 64, 1], [0, 64, 2], [1, 64, 2], [2, 64, 2]]);
const node = (x: number, y: number, z: number): PlanningNode => ({ feet: { x, y, z }, remainingScaffolds: 0, overlayId: "" });

function wayOut(bot: Bot, owed: readonly BuildCell[], bounds = footprint, y = 64, standing: readonly [number, number, number] = [0, 64, 0], obstructing = new Set<number>()) {
  const goal = stepOutGoal(bot, bounds, obstructing, owed, y).resolve(observation(...standing));
  if (goal.kind !== "active") throw new Error(goal.observation);
  return goal;
}

test("step out: a cell beside the footprint within two blocks of the height is a way out; the footprint, the cells inside and the height range's edges are checked", () => {
  const goal = wayOut(structureWorld().bot, []);
  const world = flatWorld();
  const cases: [number, number, number, boolean][] = [
    [-1, 64, 1, true], [3, 64, 1, true], [1, 64, -1, true], [1, 64, 3, true], // beside the footprint, at its height
    [0, 64, 1, false], [1, 64, 1, false], // the footprint and the cells inside
    [3, 66, 1, true], [3, 62, 1, true], // two blocks above and below
    [3, 67, 1, false], [3, 61, 1, false], // three blocks above and below
  ];
  for (const [x, y, z, want] of cases) assert.equal(goal.isSatisfied(node(x, y, z), world), want, `(${x}, ${y}, ${z})`);
});

test("step out: a carpet or a slab the bot stands on beyond the footprint is a way out, as the placement check counts it", () => {
  const world = structureWorld();
  world.put(new Vec3(10, 64, 1), "white_carpet");
  world.put(new Vec3(10, 64, 3), "oak_slab");
  assert.equal(wayOut(world.bot, footprintOwed, footprint, 64, [10, 64, 1]).isSatisfied(node(10, 64, 1), flatWorld()), true, "carpet the bot stands on");
  assert.equal(wayOut(world.bot, footprintOwed, footprint, 64, [10, 64, 3]).isSatisfied(node(10, 64, 3), flatWorld()), true, "slab the bot stands on");
  assert.equal(wayOut(world.bot, footprintOwed).isSatisfied(node(10, 64, 1), flatWorld()), true, "the same carpet, not under the bot: the route digs it");
});

test("step out: a solid cell beside the footprint that the route can dig is a way out", () => {
  const world = structureWorld();
  world.put(new Vec3(3, 64, 1), "dirt");
  assert.equal(wayOut(world.bot, []).isSatisfied(node(3, 64, 1), flatWorld()), true);
  const owedDirt: BuildCell[] = [{ position: { x: 3, y: 64, z: 1 }, blockName: "cobblestone" }];
  assert.equal(wayOut(world.bot, owedDirt).isSatisfied(node(3, 64, 1), flatWorld()), false, "owed: the structure places a block there, it is never dug away");
});

test("step out: a solid feet cell whose head is owed is no way out: the head is never dug either", () => {
  const world = structureWorld();
  world.put(new Vec3(3, 64, 1), "dirt");
  for (const [x, y, z] of [[4, 64, 1], [3, 64, 0], [3, 64, 2]] as const) world.put(new Vec3(x, y, z), "stone");
  const owedHead: BuildCell[] = [{ position: { x: 3, y: 65, z: 1 }, blockName: "cobblestone" }];
  const footprintSide = new Set([keyOf(new Vec3(2, 64, 1))]);
  assert.equal(wayOut(world.bot, owedHead, footprint, 64, [0, 64, 0], footprintSide).isSatisfied(node(3, 64, 1), flatWorld()), false, "the owed head closes the pocket once the feet are dug");
});

test("step out: a one-cell pocket closed by blocks already in the footprint is no way out, and a ladder owed beside it does not close it", () => {
  const world = structureWorld();
  for (const [x, y, z] of [[4, 64, 1], [3, 65, 1], [3, 64, 0], [3, 64, 2]] as const) world.put(new Vec3(x, y, z), "stone");
  const pocket = node(3, 64, 1);
  assert.equal(wayOut(world.bot, [], footprint, 64, [0, 64, 0], new Set([keyOf(new Vec3(2, 64, 1))])).isSatisfied(pocket, flatWorld()), false, "a placed block closes the pocket");
  const ladder: BuildCell[] = [{ position: { x: 2, y: 64, z: 1 }, blockName: "ladder" }];
  assert.equal(wayOut(world.bot, ladder).isSatisfied(pocket, flatWorld()), true, "an owed ladder does not close it");
});

test("step out: a bot in a closed 7x7 room around one owed cell is out one block beyond the footprint", () => {
  const world = structureWorld();
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) {
    const wall = Math.abs(x) === 4 || Math.abs(z) === 4;
    for (let y = 64; y <= 66; y++) if (wall) world.put(new Vec3(x, y, z), "stone");
    world.put(new Vec3(x, 67, z), "stone");
  }
  const goal = wayOut(world.bot, owedAt([[0, 64, 0]]), { min: new Vec3(0, 64, 0), max: new Vec3(0, 64, 0) });
  assert.equal(goal.isSatisfied(node(1, 64, 0), flatWorld()), true, "inside the room, one block beyond the footprint");
});

test("step out: a one-cell pocket beside the footprint is no way out while the owed cells close it, and is one when they do not", () => {
  const world = structureWorld();
  for (const [x, y, z] of [[4, 64, 1], [3, 65, 1], [3, 64, 0], [3, 64, 2]] as const) world.put(new Vec3(x, y, z), "stone");
  const pocket = node(3, 64, 1);
  assert.equal(wayOut(world.bot, footprintOwed).isSatisfied(pocket, flatWorld()), false, "the owed footprint closes the pocket");
  assert.equal(wayOut(world.bot, []).isSatisfied(pocket, flatWorld()), true, "the same pocket with nothing owed");
});

test("step out: the heuristic is the ticks to a way out, by axis, height and descent", () => {
  const goal = wayOut(structureWorld().bot, []);
  assert.equal(goal.heuristic(node(1, 64, 1)), 8, "two blocks in on x and z");
  assert.equal(goal.heuristic(node(2, 64, 1)), 4, "one block in");
  assert.equal(goal.heuristic(node(3, 64, 1)), 0, "outside");
  assert.equal(goal.heuristic(node(3, 67, 1)), 4.5, "a block above the height range, descending");
  assert.equal(goal.heuristic(node(3, 61, 1)), 8, "a block below the height range, climbing");
});
