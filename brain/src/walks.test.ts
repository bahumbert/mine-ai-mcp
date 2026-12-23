// The words a walk adds after its result (plan 2026-12-23-doorway-end T3): the areas it opened to leave, and the doorways it left
// open that a later walk can still shut (spec D1: `navigate`'s `openDoorways`).
import assert from "node:assert/strict";
import test from "node:test";
import type { ActOutcome } from "./body.ts";
import { leftOpenWords, openedWords } from "./walks.ts";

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
