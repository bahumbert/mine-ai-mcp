// What a tossed item meets on its way, on the fake's real block shapes. The giver stands on the floor (stone to y 63) at
// cell 0,0 and throws south (+z) at a recipient there.
import assert from "node:assert/strict";
import test from "node:test";
import { liveBlockReader } from "../../navigation/mineflayer/world.js";
import { createFakeBot, type FakeBotOptions } from "../../test-support/fake-bot/index.js";
import { tossFlight } from "./toss-flight.js";

type Cells = NonNullable<FakeBotOptions["cells"]>;

/** Whether a toss from `giver` reaches `recipient` through `cells`, aimed at them. */
function reachesThrough(cells: Cells, giver = { x: 0.5, y: 64, z: 0.5 }, recipient = { x: 0.5, y: 64, z: 2.5 }): boolean {
  const { bot } = createFakeBot({ cells, groundY: 63, position: giver });
  return tossFlight(liveBlockReader(bot), giver, recipient, Math.hypot(recipient.x - giver.x, recipient.z - giver.z));
}

const door = (half: "lower" | "upper", open: boolean) => ({ name: "oak_door", properties: { facing: "south", half, open, hinge: "left" } });
/** A pane or a fence that runs east and west. */
const across = (name: string) => ({ name, properties: { east: true, west: true, north: false, south: false, waterlogged: false } });

test("nothing between: taken", () => assert.equal(reachesThrough({}), true));

const BLOCKED: readonly (readonly [string, Cells])[] = [
  ["a shut door", { "0,64,1": door("lower", false), "0,65,1": door("upper", false) }],
  ["a full block", { "0,64,1": "stone" }],
  ["a two-high wall", { "0,64,1": "stone", "0,65,1": "stone" }],
  ["a glass pane", { "0,64,1": across("glass_pane") }],
  ["a fence", { "0,64,1": across("oak_fence") }],
  ["a chest", { "0,64,1": "chest" }],
  // The post of a fence standing in a one-deep hole reaches half a block above the floor.
  ["a fence in a hole", { "0,63,1": "oak_fence" }],
  ["an unloaded cell", { "0,64,1": "void" }],
];
for (const [what, cells] of BLOCKED) {
  test(`${what} between: not taken`, () => assert.equal(reachesThrough(cells), false));
}

const CLEAR: readonly (readonly [string, Cells])[] = [
  ["an open door", { "0,64,1": door("lower", true), "0,65,1": door("upper", true) }],
  ["a slab", { "0,64,1": "stone_slab" }],
  // 0.75 high: under the item, which is 0.83 up half a block out; a chest, 0.875, is not (above).
  ["an enchanting table", { "0,64,1": "enchanting_table" }],
  ["a carpet", { "0,64,1": "white_carpet" }],
];
for (const [what, cells] of CLEAR) {
  test(`${what} between: taken`, () => assert.equal(reachesThrough(cells), true));
}

test("a recipient on a step half a block up is reached", () => {
  assert.equal(reachesThrough({ "0,64,2": "stone_slab" }, undefined, { x: 0.5, y: 64.5, z: 2.5 }), true);
});

/** The giver on a ledge of stone `up` blocks high, its edge at z 1. */
function ledge(up: number): Cells {
  const cells: Record<string, string> = {};
  for (let y = 64; y < 64 + up; y++) for (let z = -2; z <= 0; z++) cells[`0,${y},${z}`] = "stone";
  return cells;
}

// Measured on the server (2026-12-27, temporary toss-to-ledge scene, 3 of 3): from 1.4 back the log rests on the ledge and
// is taken, as the pickup box reaches 2.3 above the recipient's feet.
for (const [up, back] of [[1, 0.5], [2, 0.5], [2, 1.4]] as const) {
  test(`a ledge ${up} up with the giver ${back} back: taken`, () => {
    assert.equal(reachesThrough(ledge(up), { x: 0.5, y: 64 + up, z: 1 - back }, { x: 0.5, y: 64, z: 2.9 - back }), true);
  });
}

test("an item that rests on a ledge 3 above the recipient is out of their reach", () => {
  assert.equal(reachesThrough(ledge(3), { x: 0.5, y: 67, z: -0.4 }, { x: 0.5, y: 64, z: 1.5 }), false);
});

test("the item's side meets a block its middle clears: not taken; a little farther from it, taken", () => {
  const cells = { "-1,64,1": "stone" };
  assert.equal(reachesThrough(cells, { x: 0.1, y: 64, z: 0.5 }, { x: 0.1, y: 64, z: 2.4 }), false);
  assert.equal(reachesThrough(cells, { x: 0.15, y: 64, z: 0.5 }, { x: 0.15, y: 64, z: 2.4 }), true);
});

test("a box met only as the landed item slides on stops it", () => {
  // Lands short of the pane at z 1.44 and would slide on to z 1.73.
  assert.equal(reachesThrough({ "0,64,1": across("glass_pane") }, { x: 0.5, y: 64, z: 0.3 }, { x: 0.5, y: 64, z: 2.2 }), false);
});

test("a recipient on the giver's own spot is reached", () => {
  assert.equal(reachesThrough({}, undefined, { x: 0.5, y: 64, z: 0.5 }), true);
});
