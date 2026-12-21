// The per-navigator registry of gates a run left open: a run takes its dimension's entries and hands its own back.
import assert from "node:assert/strict";
import test from "node:test";
import type { OpenedPassage } from "./opened-passages.js";
import { LeftOpenPassages, type LeftOpenEntry } from "./left-open-passages.js";

const gate = (x: number): OpenedPassage => ({
  group: "oak_door",
  position: { x, y: 63, z: 0 },
  cells: [{ x, y: 63, z: 0 }, { x, y: 64, z: 0 }],
});

const entry = (passage: OpenedPassage, dimension = "overworld", state: LeftOpenEntry["state"] = "open"): LeftOpenEntry =>
  ({ passage, dimension, state });

test("take returns and removes only the named dimension's entries, and an empty registry takes nothing", () => {
  const registry = new LeftOpenPassages();
  assert.deepEqual(registry.take("overworld"), [], "an empty registry takes nothing");
  registry.keep([entry(gate(1)), entry(gate(2), "the_nether", "opening")]);
  assert.deepEqual(registry.take("overworld"), [entry(gate(1))]);
  assert.deepEqual(registry.take("overworld"), [], "a taken entry is not taken twice");
  assert.deepEqual(registry.take("the_nether"), [entry(gate(2), "the_nether", "opening")]);
});

test("keep adds entries that the next take of their dimension returns", () => {
  const registry = new LeftOpenPassages();
  registry.keep([entry(gate(1))]);
  registry.keep([entry(gate(3))]);
  assert.deepEqual(registry.take("overworld"), [entry(gate(1)), entry(gate(3))]);
});
