// The wall hint (collaboration S5, Task 15, spec D7 and D10): a member's open wall tells what it can build, as one pressing building line.
import assert from "node:assert/strict";
import test from "node:test";
import { wallHint, type WallHintFacts } from "./wall-facts.ts";
import type { WallFacts, WallGate, WallRun } from "./wall-read.ts";

const run = (id: string, state: WallRun["state"]): WallRun => ({ id, from: { x: 0, z: 0 }, to: { x: 0, z: 0 }, state });

const gate = (id: string, standing: boolean): WallGate => ({ id, side: "north", x: 44, z: 12, standing, y: 64, leadsOut: true });

/** A wall read with the given gates and runs; complete, and open unless `closed` says otherwise. */
const wall = (over: Partial<WallFacts> = {}): WallFacts => ({ gates: [], standing: [], runs: [], complete: true, closed: false, ...over });

const open: WallHintFacts = { member: true, wall: wall({ runs: [run("north 40,12", "to_build"), run("north 42,12", "standing")] }) };

test("a closed wall, a wall not read yet, or a bot that is no member gives no hint", () => {
  // A to_build run, so only the closed flag can empty the hint.
  assert.deepEqual(wallHint({ member: true, wall: wall({ closed: true, runs: [run("north 40,12", "to_build")] }) }), []);
  assert.deepEqual(wallHint({ member: true, wall: undefined }), []);
  assert.deepEqual(wallHint({ member: false, wall: open.wall }), []);
});

test("a wall with only gaps or unread stretches has nothing to build: no hint", () => {
  assert.deepEqual(wallHint({ member: true, wall: wall({ runs: [run("north 40,12", "gap"), run("east 8,3", "unread")] }) }), []);
});

test("an open wall's stretch to build is one pressing building line, naming it", () => {
  assert.deepEqual(wallHint(open), [{ activities: ["building"], pressing: true, text: "your village's wall is open: 1 stretch to build (north 40,12)" }]);
});

test("two stretches to build are both named, with no '; ..' after them", () => {
  const two: WallHintFacts = { member: true, wall: wall({ runs: [run("east 8,3", "to_build"), run("east 8,5", "to_build")] }) };
  assert.deepEqual(wallHint(two), [{ activities: ["building"], pressing: true, text: "your village's wall is open: 2 stretches to build (east 8,3, east 8,5)" }]);
});

test("gates are named first while one is missing; at most two names, then '; ..'", () => {
  const facts: WallHintFacts = {
    member: true,
    wall: wall({ gates: [gate("gate north 44,12", false)], runs: [run("gate north 44,12", "to_build"), run("east 8,3", "to_build"), run("east 8,5", "to_build")] }),
  };
  assert.deepEqual(wallHint(facts), [{ activities: ["building"], pressing: true, text: "your village's wall is open: 2 stretches to build, 1 gate to build (gate north 44,12, east 8,3; ..)" }]);
});

test("a standing gate is no work: only the stretch to build is named", () => {
  const facts: WallHintFacts = { member: true, wall: wall({ gates: [gate("gate north 44,12", true)], runs: [run("gate north 44,12", "standing"), run("east 8,3", "to_build")] }) };
  assert.deepEqual(wallHint(facts).map((line) => line.text), ["your village's wall is open: 1 stretch to build (east 8,3)"]);
});
