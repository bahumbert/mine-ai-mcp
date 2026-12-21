// The pens a character keeps, as one list: the replacement by key and the removal, pure (plan 2026-12-21-several-pens D1).
import assert from "node:assert/strict";
import test from "node:test";
import type { KnownPen, PenCensus } from "../memory.ts";
import { nearestReadyPen, withPen, withoutPen } from "./pen-notes.ts";

const A: KnownPen = { state: "ready", box: { min: { x: -2, y: 63, z: -5 }, max: { x: 2, y: 65, z: -1 } }, gate: { x: 0, y: 64, z: -1 }, facing: "north", size: 3, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: { x: 0, y: 64, z: 0 }, regionId: 7 };
const B: KnownPen = { ...A, gate: { x: 20, y: 64, z: -1 }, animal: "cow" };
const CENSUS: PenCensus = { seenAt: "t1", changedAt: "t1", animals: [{ name: "cow", adults: 2, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 };

test("withPen replaces the pen of its key in place and appends a new key; the other pens stay the same objects (plan 2026-12-21-several-pens D1)", () => {
  const censused: KnownPen = { ...B, census: CENSUS };
  const pens = withPen([A, B], censused);
  assert.equal(pens.length, 2, "a pen of a known key is replaced, not added");
  assert.equal(pens[0], A, "the other pen is the same object");
  assert.equal(pens[1], censused, "the pen of the key is in its place");
  const C: KnownPen = { ...A, gate: { x: 40, y: 64, z: -1 }, animal: "sheep" };
  const appended = withPen([A, B], C);
  assert.deepEqual(appended, [A, B, C]);
  assert.equal(appended[0], A);
  assert.equal(appended[1], B);
});

test("withoutPen takes out the pen of its key and keeps the rest (plan 2026-12-21-several-pens D1)", () => {
  assert.deepEqual(withoutPen([A, B], A), [B]);
  assert.deepEqual(withoutPen([A, B], { ...B, state: "building" }), [A], "the state does not change the key");
  assert.deepEqual(withoutPen([A], B), [A], "a pen not in the list takes nothing out");
});

test("nearestReadyPen: the nearest ready pen of the dimension, none when the bot is nowhere known or no pen is ready (plan 2026-12-21-several-pens D1)", () => {
  const near: KnownPen = { ...A, state: "ready", gate: { x: 3, y: 64, z: -1 }, animal: "sheep" };
  const building: KnownPen = { ...A, state: "building", gate: { x: 4, y: 64, z: -1 }, animal: "pig" };
  const here = { position: { x: 4, y: 64, z: 0 }, dimension: "minecraft:overworld" };
  assert.equal(nearestReadyPen([A, B, near, building], here), near, "a building pen is never the nearest ready one");
  assert.equal(nearestReadyPen([A, B], here), A);
  assert.equal(nearestReadyPen([A, B], { ...here, dimension: "minecraft:the_nether" }), null, "another dimension has no ready pen here");
  assert.equal(nearestReadyPen([building], here), null);
  assert.equal(nearestReadyPen([A], null), null, "no known position: none");
});
