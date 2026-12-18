// Verify the hunt-cave scenes' lane frame, their one-draw hook and the draw counter.
import assert from "node:assert/strict";
import test from "node:test";
import { arenaFrame, ZERO_ARENA } from "../arena/frame.ts";
import { drawsTaken, huntCaveFrame, scenarioRuntimeOptions } from "./hunt-cave.ts";

test("translates boxes, the move target and the checkpoint exactly once; the input carries the cave setting", () => {
  const params = { caveInput: { cave_boldness: "cautious" }, checkpoint: [0, -48, 0], boxes: { pocket: [[6, -55, -1], [26, -54, 1]] }, moveFrom: "pocket", moveTo: [26.5, -55, 0.5], responseWithinTicks: 200 };
  const local = huntCaveFrame(arenaFrame(ZERO_ARENA), params);
  assert.deepEqual(local.checkpoint, [0, -48, 0]);
  assert.deepEqual(local.boxes.pocket, [[6, -55, -1], [26, -54, 1]]);
  assert.deepEqual(local.moveTo, [26.5, -55, 0.5]);
  assert.deepEqual(local.input, { mob_name: "chicken", drop_name: "chicken", count: 1, cave_boldness: "cautious" });
  const shifted = huntCaveFrame(arenaFrame({ x: 64, z: 1536 }), params);
  assert.deepEqual(shifted.checkpoint, [64, -48, 1536]);
  assert.deepEqual(shifted.boxes.pocket, [[70, -55, 1535], [90, -54, 1537]]);
  assert.deepEqual(shifted.moveTo, [90.5, -55, 1536.5]);
  assert.deepEqual(shifted.input, { mob_name: "chicken", drop_name: "chicken", count: 1, cave_boldness: "cautious" });
});

test("a move target needs the named box of its chicken, or the run is refused before any call", () => {
  const base = { caveInput: {}, checkpoint: [0, -48, 0], boxes: { pocket: [[6, -55, -1], [26, -54, 1]] }, responseWithinTicks: 200 };
  assert.throws(() => huntCaveFrame(arenaFrame(ZERO_ARENA), { ...base, moveTo: [26.5, -55, 0.5] }), /moveTo needs moveFrom/);
  assert.throws(() => huntCaveFrame(arenaFrame(ZERO_ARENA), { ...base, moveFrom: "slab", moveTo: [26.5, -55, 0.5] }), /moveTo needs moveFrom/);
});

test("no cave setting leaves the input without cave fields", () => {
  const frame = huntCaveFrame(arenaFrame(ZERO_ARENA), { caveInput: {}, checkpoint: [0, -48, 0], boxes: {}, responseWithinTicks: 200 });
  assert.deepEqual(frame.input, { mob_name: "chicken", drop_name: "chicken", count: 1 });
  assert.equal(frame.moveTo, undefined);
});

test("the hook supplies a zero draw and counts each call", () => {
  const random = scenarioRuntimeOptions({}).collectionRandom!;
  assert.equal(drawsTaken(), 0);
  assert.equal(random(), 0);
  assert.equal(random(), 0);
  assert.equal(drawsTaken(), 2);
  scenarioRuntimeOptions({}).collectionRandom!();
  assert.equal(drawsTaken(), 1, "a new runtime resets the count");
});
