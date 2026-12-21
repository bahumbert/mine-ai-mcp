import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { Goal, NavigationResult } from "../navigation/index.js";
import { observation } from "../test-support/navigation.js";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { approachInSight, anyStandingCellSees, BLOCK_USE_REACH, seenFromHere, type SightWalk } from "./block-in-sight.js";

const chest = new Vec3(0, 64, 3);

/** A plank wall across the room at z 2, x -1..1, y 64..65: the chest at `0,64,3` is behind it from the start. */
function wallCells(): Record<string, string> {
  const cells: Record<string, string> = {};
  for (let x = -1; x <= 1; x += 1) for (let y = 64; y <= 65; y += 1) cells[`${x},${y},2`] = "oak_planks";
  return cells;
}

function roomWith(extra: Record<string, string | { name: string; properties: Record<string, string | boolean> }>, position = new Vec3(0.5, 64, 0.5)) {
  return createFakeBot({ position, cells: { "0,64,3": "chest", ...wallCells(), ...extra } }).bot;
}

/** The walk the helper is given: it records each goal's revision and digging, and moves the bot where `arrive` says. */
function stubWalk(bot: Bot, arrive: Vec3 | null, result: NavigationResult) {
  const walks: Array<[string, boolean]> = [];
  const walk: SightWalk = async (goal: Goal, options) => {
    const resolved = goal.resolve(observation());
    walks.push([resolved.kind === "active" ? resolved.revision : resolved.kind, options.allowDigging]);
    if (arrive !== null) bot.entity.position = arrive;
    return result;
  };
  return { walk, walks };
}

const stopped: NavigationResult = { status: "stopped", reason: "no path", elapsedMs: 12 };

test("(a) a chest seen from here is used with no walk, (b) a crouched bot sees it too", async () => {
  const bot = roomWith({});
  bot.entity.position = new Vec3(0.5, 64, 4.5);
  const standing = stubWalk(bot, null, stopped);
  assert.deepEqual(await approachInSight(bot, chest, standing.walk), { kind: "in_sight" });
  assert.deepEqual(standing.walks, []);

  Reflect.set(bot.entity, "eyeHeight", 1.27);
  assert.equal(seenFromHere(bot, chest, BLOCK_USE_REACH), true);
  assert.deepEqual(await approachInSight(bot, chest, standing.walk), { kind: "in_sight" });
  assert.deepEqual(standing.walks, []);
});

test("behind the wall: one walk with no digging to the sight goal, then the chest is in sight", async () => {
  const bot = roomWith({});
  const { walk, walks } = stubWalk(bot, new Vec3(0.5, 64, 4.5), stopped);
  assert.deepEqual(await approachInSight(bot, chest, walk), { kind: "in_sight" });
  assert.deepEqual(walks, [["block-in-sight:0,64,3:4.5", false]]);
});

test("boxed in on all six sides: refused at once, with no walk", async () => {
  const boxed = {
    "1,64,3": "oak_planks",
    "-1,64,3": "oak_planks",
    "0,65,3": "oak_planks",
    "0,64,4": "oak_planks",
  };
  const bot = roomWith(boxed);
  const { walk, walks } = stubWalk(bot, null, stopped);
  const result = await approachInSight(bot, chest, walk);
  assert.deepEqual(result, { kind: "not_in_sight", from: { x: 0.5, y: 64, z: 0.5 } });
  assert.deepEqual(walks, []);
});

test("the sight walk ends still unseen: walk_failed names the route's text and the place before the walk", async () => {
  const bot = roomWith({});
  const { walk, walks } = stubWalk(bot, new Vec3(0.5, 64, 1.5), stopped);
  const result = await approachInSight(bot, chest, walk);
  assert.equal(result.kind, "walk_failed");
  assert.match(result.kind === "walk_failed" ? result.route : "", /no path/);
  assert.deepEqual(result.kind === "walk_failed" ? result.from : null, { x: 0.5, y: 64, z: 0.5 });
  assert.deepEqual(walks, [["block-in-sight:0,64,3:4.5", false]]);
});

test("a far target gets today's near walk first, and stops there when that walk stops", async () => {
  const bot = roomWith({ "30,64,0": "chest" });
  const { walk, walks } = stubWalk(bot, null, stopped);
  const result = await approachInSight(bot, new Vec3(30, 64, 0), walk);
  assert.equal(result.kind, "route_stopped");
  assert.deepEqual(walks, [["near:30,64,0:2", true]]);
});

test("an unloaded target gets the near walk, then reports unloaded", async () => {
  const bot = roomWith({ "0,64,3": "void" });
  const { walk, walks } = stubWalk(bot, null, stopped);
  assert.deepEqual(await approachInSight(bot, chest, walk), { kind: "unloaded" });
  assert.deepEqual(walks, [["near:0,64,3:2", true]]);
});

test("an abort inside the sight walk passes through the helper", async () => {
  const bot = roomWith({});
  const abort = new Error("cancelled by request");
  const walk: SightWalk = async () => {
    throw abort;
  };
  await assert.rejects(approachInSight(bot, chest, walk), abort);
});

test("a chest behind a closed door is refused with no walk", async () => {
  const doorway = {
    "0,64,2": { name: "oak_door", properties: { half: "lower", open: false } },
    "0,65,2": { name: "oak_door", properties: { half: "upper", open: false } },
    "-1,64,3": "oak_planks",
    "1,64,3": "oak_planks",
    "0,65,3": "oak_planks",
    "0,64,4": "oak_planks",
  };
  const bot = roomWith(doorway, new Vec3(0.5, 64, -0.5));
  const { walk, walks } = stubWalk(bot, null, stopped);
  assert.equal(anyStandingCellSees(bot, chest, BLOCK_USE_REACH), false);
  assert.deepEqual(await approachInSight(bot, chest, walk), {
    kind: "not_in_sight",
    from: { x: 0.5, y: 64, z: -0.5 },
  });
  assert.deepEqual(walks, []);
});

test("an open doorway alcove: the doorway is no place to stand, the cell in front is walled, so refused with no walk", async () => {
  const alcove = {
    "0,64,2": { name: "oak_door", properties: { half: "lower", open: true } },
    "0,65,2": { name: "oak_door", properties: { half: "upper", open: true } },
    "-1,64,1": "oak_planks",
    "0,64,1": "oak_planks",
    "1,64,1": "oak_planks",
    "-1,65,1": "oak_planks",
    "0,65,1": "oak_planks",
    "1,65,1": "oak_planks",
    "-1,66,1": "oak_planks",
    "0,66,1": "oak_planks",
    "1,66,1": "oak_planks",
    "-1,66,2": "oak_planks",
    "0,66,2": "oak_planks",
    "1,66,2": "oak_planks",
    "-1,64,3": "oak_planks",
    "1,64,3": "oak_planks",
    "0,65,3": "oak_planks",
    "0,64,4": "oak_planks",
  };
  const bot = roomWith(alcove, new Vec3(0.5, 64, -0.5));
  const { walk, walks } = stubWalk(bot, null, stopped);
  assert.equal(anyStandingCellSees(bot, chest, BLOCK_USE_REACH), false);
  assert.deepEqual(await approachInSight(bot, chest, walk), {
    kind: "not_in_sight",
    from: { x: 0.5, y: 64, z: -0.5 },
  });
  assert.deepEqual(walks, []);
});

test("a bot already standing in the open doorway sees the chest and uses it, with no walk", async () => {
  const alcove = {
    "0,64,2": { name: "oak_door", properties: { half: "lower", open: true } },
    "0,65,2": { name: "oak_door", properties: { half: "upper", open: true } },
    "-1,64,1": "oak_planks",
    "0,64,1": "oak_planks",
    "1,64,1": "oak_planks",
    "-1,65,1": "oak_planks",
    "0,65,1": "oak_planks",
    "1,65,1": "oak_planks",
    "-1,66,1": "oak_planks",
    "0,66,1": "oak_planks",
    "1,66,1": "oak_planks",
    "-1,66,2": "oak_planks",
    "0,66,2": "oak_planks",
    "1,66,2": "oak_planks",
    "-1,64,3": "oak_planks",
    "1,64,3": "oak_planks",
    "0,65,3": "oak_planks",
    "0,64,4": "oak_planks",
  };
  const bot = roomWith(alcove, new Vec3(0.5, 64, 2.5));
  const { walk, walks } = stubWalk(bot, null, stopped);
  assert.deepEqual(await approachInSight(bot, chest, walk), { kind: "in_sight" });
  assert.deepEqual(walks, []);
});

test("a chest 5.5 away gets no near walk; 6.5 away gets the near walk first", async () => {
  const near = createFakeBot({ position: new Vec3(0.5, 64, 0.5), cells: { "0,64,6": "chest" } }).bot;
  const nearStub = stubWalk(near, null, stopped);
  assert.equal((await approachInSight(near, new Vec3(0, 64, 6), nearStub.walk)).kind, "walk_failed");
  assert.deepEqual(nearStub.walks, [["block-in-sight:0,64,6:4.5", false]]);

  const far = createFakeBot({ position: new Vec3(0.5, 64, 0.5), cells: { "0,64,7": "chest" } }).bot;
  const farStub = stubWalk(far, null, stopped);
  assert.equal((await approachInSight(far, new Vec3(0, 64, 7), farStub.walk)).kind, "route_stopped");
  assert.deepEqual(farStub.walks, [["near:0,64,7:2", true]]);
});

test("a broken chest (air) is absent, with no walk", async () => {
  const bot = roomWith({ "0,64,3": "air" });
  const { walk, walks } = stubWalk(bot, null, stopped);
  assert.deepEqual(await approachInSight(bot, chest, walk), { kind: "absent" });
  assert.deepEqual(walks, []);
});
