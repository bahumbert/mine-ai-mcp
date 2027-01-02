// The shaft's cells and the pit's sides (D2): which cells the hide digs, which cells it must fill, in what order.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, type FakeCell } from "../../test-support/fake-bot/index.js";
import { besideLiquid, shaftCells, shaftFill } from "./shelter-shaft.js";

const FEET = new Vec3(0, 64, 0);
const BOTTOM = new Vec3(0, 61, 0);
const WEST = new Vec3(-1, 0, 0);

/** A bot standing at (0.5, 64, 0.5) with the given cells; the fake's default ground is stone at and below y 63. */
function botWith(cells: Record<string, FakeCell> = {}, groundY?: number | null) {
  return createFakeBot({ position: new Vec3(0.5, 64, 0.5), cells, groundY }).bot;
}

const at = (cell: Vec3) => `${cell.x},${cell.y},${cell.z}`;
const cellsSummary = (cells: readonly { position: Vec3 }[]) => cells.map((cell) => at(cell.position));

test("the shaft digs three cells down from the feet on stone, and no more", () => {
  const { cells, foreign } = shaftCells(botWith(), FEET, 3);
  assert.deepEqual(cellsSummary(cells), ["0,63,0", "0,62,0", "0,61,0"]);
  assert.equal(foreign, null);
});

test("the depth is the caller's: two cells at depth 2", () => {
  assert.deepEqual(cellsSummary(shaftCells(botWith(), FEET, 2).cells), ["0,63,0", "0,62,0"]);
});

test("water beside the second cell ends the shaft after one cell", () => {
  const { cells } = shaftCells(botWith({ "-1,62,0": "water" }), FEET, 3);
  assert.deepEqual(cellsSummary(cells), ["0,63,0"]);
});

test("water beside the first cell ends the shaft before it digs", () => {
  assert.deepEqual(shaftCells(botWith({ "-1,63,0": "water" }), FEET, 3).cells, []);
});

test("lava beside the second cell ends the shaft after one cell", () => {
  assert.deepEqual(cellsSummary(shaftCells(botWith({ "0,62,-1": "lava" }), FEET, 3).cells), ["0,63,0"]);
});

test("besideLiquid: water or lava on one side of the cell, dry air beside none", () => {
  assert.equal(besideLiquid(botWith({ "-1,62,0": "water" }), new Vec3(0, 62, 0)), true);
  assert.equal(besideLiquid(botWith({ "0,62,1": "lava" }), new Vec3(0, 62, 0)), true);
  assert.equal(besideLiquid(botWith({ "-1,62,0": "air" }), new Vec3(0, 62, 0)), false);
});

test("a side with air at its lower cell and stone above: the pit needs that cell", () => {
  assert.deepEqual(shaftFill(botWith({ "-1,61,0": "air" }), BOTTOM, [WEST]).map(at), ["-1,61,0"]);
});

test("the default stone pit has nothing to fill", () => {
  assert.deepEqual(shaftFill(botWith(), BOTTOM), []);
});

test("both cells open with a face above and below: the lower cell comes first", () => {
  const bot = botWith({ "-1,61,0": "air", "-1,62,0": "air", "-1,60,0": "stone", "-1,63,0": "stone" });
  assert.deepEqual(shaftFill(bot, BOTTOM, [WEST]).map(at), ["-1,61,0", "-1,62,0"]);
});

test("head first: only the upper cell has a face to place against, so it goes first", () => {
  // (-1,62,0) has stone above it; (-1,61,0) has only air around it, the bot's own column excluded.
  const bot = botWith({ "-1,60,0": "air", "-1,61,0": "air", "-1,62,0": "air", "-2,61,0": "air", "-1,61,1": "air", "-1,61,-1": "air" });
  assert.deepEqual(shaftFill(bot, BOTTOM, [WEST]).map(at), ["-1,62,0", "-1,61,0"]);
});

test("extension first: neither cell has a face, so the cell under the lower one goes first", () => {
  const bot = botWith({
    "-1,60,0": "air", "-1,61,0": "air", "-1,62,0": "air", "-1,63,0": "air",
    "-2,61,0": "air", "-2,62,0": "air", "-1,61,1": "air", "-1,61,-1": "air", "-1,62,1": "air", "-1,62,-1": "air",
  });
  assert.deepEqual(shaftFill(bot, BOTTOM, [WEST]).map(at), ["-1,60,0", "-1,61,0", "-1,62,0"]);
});

test("a soul sand side cell and a chest side cell each count as one cell to fill: neither is a full block", () => {
  // Soul sand is 14/16 high in the game (its collision box), a chest is not a full block: each is a cell still open.
  const fill = (lower: FakeCell) => shaftFill(botWith({ "-1,61,0": lower, "-1,62,0": "air", "-1,63,0": "stone" }), BOTTOM, [WEST]).map(at);
  assert.deepEqual(fill("air"), ["-1,61,0", "-1,62,0"]);
  assert.deepEqual(fill("soul_sand"), ["-1,61,0", "-1,62,0"]);
  assert.deepEqual(fill("chest"), ["-1,61,0", "-1,62,0"]);
});

test("a full stone side cell is not filled again: only the open upper cell is", () => {
  assert.deepEqual(shaftFill(botWith({ "-1,61,0": "stone", "-1,62,0": "air", "-1,63,0": "stone" }), BOTTOM, [WEST]).map(at), ["-1,62,0"]);
});
