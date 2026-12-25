// The words a walk adds after its result (plan 2026-12-23-doorway-end T3): the areas it opened to leave, and the doorways it left
// open that a later walk can still shut (spec D1: `navigate`'s `openDoorways`).
import assert from "node:assert/strict";
import test from "node:test";
import type { ActOutcome } from "./body.ts";
import { FakeRuntime } from "./testing.ts";
import { failedStartNote, leftOpenWords, openedWords } from "./walks.ts";

const LEFT = "Doorway at 1,63,2: An entity occupies the doorway.";
const LEFT_WORDS = `; left open after this walk: ${LEFT} A later walk shuts a door or gate it can reach.`;

const walkWith = (navigation: Readonly<Record<string, unknown>>): ActOutcome => ({ status: "succeeded", error: null, code: null, preempted: false, result: { navigation } });

test("a walk that left a doorway open says it, and that a later walk shuts a door or gate it can reach", () => {
  assert.equal(leftOpenWords(walkWith({ openDoorways: LEFT })), LEFT_WORDS);
});

test("a walk without an open doorway, or with no result at all, says nothing about one", () => {
  assert.equal(leftOpenWords(walkWith({})), "");
  assert.equal(leftOpenWords({ status: "succeeded", error: null, code: null, preempted: false }), "");
});

test("openedWords says the opened area first, then the open doorway, and the area alone when no doorway is left open", () => {
  const area = [{ heldBy: "Tom", regionId: null, owner: "Someone", peer: true }];
  const AREA_WORDS = "; opened Tom's protected area (owner Someone) to leave it";
  assert.equal(openedWords(walkWith({ openDoorways: LEFT, regionsOpened: area })), `${AREA_WORDS}${LEFT_WORDS}`);
  assert.equal(openedWords(walkWith({ regionsOpened: area })), AREA_WORDS);
});

// RF4b #2 (review r4 #3): a walk or fetch that began in water and ends on dry land is not sent back there: its note says so.
const WET_START = { position: { x: 0.5, y: 64, z: 0.5 } };
const FAR_DRY = { x: 60.5, y: 64, z: 0.5 };

test("a failed walk that began in water and ends on dry land says where it started is in water, and names no walk back", async () => {
  const runtime = new FakeRuntime();
  runtime.waterCells.add("0,64,0");
  const start = { ...WET_START, dimension: runtime.snapshot.dimension };
  const now = { ...runtime.snapshot, position: FAR_DRY };
  assert.equal(await failedStartNote(runtime, start, now, "walk"), "; stayed on dry land: where the walk started is in water");
  assert.equal(await failedStartNote(runtime, start, now, "fetch"), "; stayed on dry land: where the fetch started is in water");
});

for (const { name, water } of [
  { name: "a failed walk that began on dry land names its start as the way back", water: [] as readonly string[] },
  { name: "a failed walk that began in water and ends in water too names its start as the way back", water: ["0,64,0", "60,64,0"] },
]) test(name, async () => {
  const runtime = new FakeRuntime();
  for (const key of water) runtime.waterCells.add(key);
  const start = { ...WET_START, dimension: runtime.snapshot.dimension };
  const note = await failedStartNote(runtime, start, { ...runtime.snapshot, position: FAR_DRY }, "walk");
  assert.match(note, /^; you are 60 blocks east from where this walk started: /u);
  assert.ok(note.endsWith('{"skill":"go_to","x":0,"y":64,"z":0} walks back'), note);
});

test("a failed walk near its start says nothing, wet or dry", async () => {
  const runtime = new FakeRuntime();
  runtime.waterCells.add("0,64,0");
  const start = { ...WET_START, dimension: runtime.snapshot.dimension };
  assert.equal(await failedStartNote(runtime, start, { ...runtime.snapshot, position: { x: 1.5, y: 64, z: 0.5 } }, "walk"), "");
});
