// The per-navigator registry of gates a run left open: a run takes its dimension's entries and hands its own back.
import assert from "node:assert/strict";
import test from "node:test";
import type { OpenedPassage } from "./opened-passages.js";
import { LeftOpenPassages, useDeadline, type LeftOpenEntry } from "./left-open-passages.js";

const gate = (x: number): OpenedPassage => ({
  group: `oak_door_${x}`,
  position: { x, y: 63, z: 0 },
  cells: [{ x, y: 63, z: 0 }, { x, y: 64, z: 0 }],
});

/** An owed entry, with the use it waits for when one is given. */
const entry = (passage: OpenedPassage, dimension = "overworld", use?: LeftOpenEntry["use"]): LeftOpenEntry =>
  ({ passage, dimension, owed: true, ...(use && { use }) });

/** A world age the deadlines of these tests count on: set it, then take a deadline at it. */
let age = 0;
const readAge = () => age;

test("take returns and removes only the named dimension's entries, and an empty registry takes nothing", () => {
  const registry = new LeftOpenPassages();
  assert.deepEqual(registry.take("overworld"), [], "an empty registry takes nothing");
  registry.keep([entry(gate(1)), entry(gate(2), "the_nether", { opens: true, due: useDeadline(readAge) })]);
  assert.deepEqual(registry.take("overworld"), [entry(gate(1))]);
  assert.deepEqual(registry.take("overworld"), [], "a taken entry is not taken twice");
  assert.equal(registry.take("the_nether").length, 1, "the other dimension's entry is still there");
});

test("keep keeps one entry per gate and dimension, with owed OR'd whichever is kept first", () => {
  for (const [first, second] of [[false, true], [true, false]] as const) {
    const registry = new LeftOpenPassages();
    registry.keep([{ ...entry(gate(1)), owed: first }]);
    registry.keep([{ ...entry(gate(1)), owed: second }]);
    const taken = registry.take("overworld");
    assert.deepEqual(taken.map(({ owed }) => owed), [true], "one entry, owed");
  }
});

test("keep does not merge the same gate cell of two dimensions", () => {
  const registry = new LeftOpenPassages();
  registry.keep([entry(gate(1))]);
  registry.keep([{ ...entry(gate(1), "the_nether"), owed: false }]);
  assert.deepEqual(registry.take("overworld").map(({ owed }) => owed), [true], "the overworld entry keeps its owed");
  assert.deepEqual(registry.take("the_nether").map(({ owed }) => owed), [false], "the nether entry is its own, not owed");
});

test("keep keeps the older use of a gate while it asks the same and may be queued, and otherwise the newer one", () => {
  age = 0;
  const older = useDeadline(readAge);
  const sameNow = useDeadline(readAge);
  const kept = (...entries: LeftOpenEntry[]) => {
    const registry = new LeftOpenPassages();
    registry.keep(entries);
    return registry.take("overworld")[0]?.use;
  };
  assert.equal(
    kept(entry(gate(1), "overworld", { opens: true, due: older }), entry(gate(1), "overworld", { opens: true, due: sameNow }))?.due,
    older,
    "the same direction still queued: the older use stays",
  );
  assert.equal(
    kept(entry(gate(1), "overworld", { opens: true, due: older }), entry(gate(1), "overworld", { opens: false, due: sameNow }))?.opens,
    false,
    "the other direction: the newer use replaces it",
  );
  age = 10_000;
  const newer = useDeadline(readAge);
  assert.equal(
    kept(entry(gate(1), "overworld", { opens: true, due: older }), entry(gate(1), "overworld", { opens: true, due: newer }))?.due,
    newer,
    "the older use is past the server's queue: the newer one replaces it",
  );
  assert.equal(
    kept(entry(gate(1), "overworld", { opens: true, due: newer }), { ...entry(gate(1)), owed: false })?.due,
    newer,
    "an entry with no use leaves the awaited use it is merged with",
  );
});

test("keep adds entries that the next take of their dimension returns", () => {
  const registry = new LeftOpenPassages();
  registry.keep([entry(gate(1))]);
  registry.keep([entry(gate(3))]);
  assert.deepEqual(registry.take("overworld"), [entry(gate(1)), entry(gate(3))]);
});
