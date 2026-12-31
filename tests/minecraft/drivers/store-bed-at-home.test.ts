// The witnesses of the store-bed scene, with no server: S2 finds a bed on a room cell only, S3 finds no bed in the bag. The scene
// itself runs on a Mine Labs server (`scenarios/store/bed-at-home.yaml`), not here.
import assert from "node:assert/strict";
import test from "node:test";
import { bagWitness, bedInRoomWitness } from "./store-bed-at-home.ts";

const ROOM = [{ x: 0, y: -60, z: 5 }, { x: 0, y: -60, z: 4 }];
const blocksAt = (blocks: Record<string, string>) => (cell: { x: number; y: number; z: number }) => blocks[`${cell.x},${cell.y},${cell.z}`];

test("S2 passes when a room cell holds a bed of any colour, and names the cell it read", () => {
  assert.equal(bedInRoomWitness(ROOM, blocksAt({ "0,-60,4": "red_bed" })), "S2 bed in the room at 0 -60 4");
});

test("S2 fails when no room cell holds a bed: a bed outside the room and a dirt floor do not count", () => {
  assert.throws(() => bedInRoomWitness(ROOM, blocksAt({ "0,-60,4": "dirt", "0,-60,9": "white_bed" })), /S2 no bed stands in the room \(2 cells read\)/u);
});

test("S3 passes when the bag holds no bed, and fails naming the bed still carried", () => {
  assert.equal(bagWitness(["dirt", "iron_axe"]), "S3 no bed in the bag");
  assert.throws(() => bagWitness(["dirt", "white_bed"]), /S3 a bed is still in the bag: white_bed/u);
});
