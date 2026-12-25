// The pen census at its call site: `caringFor` reads the pen before every goal call (plan 2026-12-14-animal-farm-herd e3; kept out of caring.test.ts, which sits at the 600-line limit).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";
import { Body, INSTANT_TYPING } from "./body.ts";
import { caringFor } from "./agent/house-opportunities.ts";
import { AgentMemory } from "./agent/agent-memory.ts";
import { GameFacts } from "./agent/game-facts.ts";
import { FENCED, cowsRead, fencedRuntime, shape, type PenReadRuntime } from "./agent/pen-census-fixtures.test.ts";
import { snapshotWith } from "./prompt-fixtures.ts";
import { overlapsBox } from "./protected-areas.ts";
import { FakeRuntime, testPersona } from "./testing.ts";

/** The goal tier's source over a runtime, its memory holding the fenced pen; the bot stands by the pen's gate. */
async function penSource(runtime: FakeRuntime, log: (line: string) => void = () => undefined) {
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  await memory.savePen(FENCED);
  const snapshot = { ...snapshotWith([]), position: runtime.snapshot.position, dimension: runtime.snapshot.dimension };
  return { source: { memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log, self: "self" }, snapshot };
}

/** A pen runtime that notes in `order` when its animals and its home chests are read. */
function orderedRuntime(order: string[]): PenReadRuntime {
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(1);
  const { viewAnimals, knownContainers } = runtime;
  runtime.viewAnimals = async (...args) => { order.push("viewAnimals"); return viewAnimals.apply(runtime, args); };
  runtime.knownContainers = async (...args) => { order.push("knownContainers"); return knownContainers.apply(runtime, args); };
  return runtime;
}

test("caringFor reads the pen once per 30 000 ms: two calls 29 999 ms apart read once, a third 30 000 ms after the first reads again (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const { source, snapshot } = await penSource(runtime);
  await caringFor(source, snapshot, 1);
  await clock.advance(29_999, 1_000);
  await caringFor(source, snapshot, 1);
  assert.equal(runtime.animalCalls.length, 1, "29 999 ms after the first read: not again");
  await clock.advance(1, 1);
  await caringFor(source, snapshot, 1);
  assert.equal(runtime.animalCalls.length, 2, "30 000 ms after the first read: again");
});

test("the pen is read on the line after the home read, before the home goals are worked out: the census is on the note when caringFor returns (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const order: string[] = [];
  const runtime = orderedRuntime(order);
  runtime.animalsRead = cowsRead(3, 1);
  const { source, snapshot } = await penSource(runtime);
  source.memory.setHome({ name: "the small medieval house you built", door: { x: 0, y: 64, z: 2 }, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 }, house: { size: "small", style: "medieval", facing: "north", door: { x: 0, y: 64, z: 2 }, materials: {}, dimension: "overworld" } });
  await caringFor(source, snapshot, 1);
  assert.deepEqual(shape(source.memory.pens[0]?.census)?.animals, [{ name: "cow", adults: 3, young: 1 }]);
  assert.deepEqual(order.slice(0, 2), ["knownContainers", "viewAnimals"], "the home read, then the pen read");
});

test("a failing pen read leaves the census unchanged and caringFor still returns its needs (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = fencedRuntime();
  runtime.animalsRead = cowsRead(2);
  const logs: string[] = [];
  const { source, snapshot } = await penSource(runtime, (line) => { logs.push(line); });
  await caringFor(source, snapshot, 1);
  const saved = source.memory.pens[0]?.census;
  assert.notEqual(saved, undefined);
  runtime.failAnimals = "[VIEW_ANIMALS_FAILED] the box is busy";
  await clock.advance(30_000, 1_000);
  const { needs } = await caringFor(source, { ...snapshot, bedItem: "white_bed" }, 1);
  assert.deepEqual(source.memory.pens[0]?.census, saved, "the last census kept");
  assert.equal(logs.filter((line) => line.startsWith("could not read the animals of your pen")).length, 1);
  assert.ok(needs.some((need) => need.kind === "bed"), "the needs are still worked out");
});

test("a runtime with no viewAnimals reads nothing of the pen and logs nothing: no blocksIn or cellsAt call on the pen's box, the note unchanged (plan 2026-12-14-animal-farm-herd e3)", async () => {
  const runtime = new FakeRuntime();
  const calls: string[] = [];
  const { blocksIn, cellsAt } = runtime;
  // Reads of the pen's box only: the no-house hint reads the ground under a new home's door, outside it.
  runtime.blocksIn = async (min, max) => { if (overlapsBox(FENCED.box, { min, max })) calls.push("blocksIn"); return blocksIn.call(runtime, min, max); };
  runtime.cellsAt = async (positions) => { if (positions.some((at) => overlapsBox(FENCED.box, { min: at, max: at }))) calls.push("cellsAt"); return cellsAt.call(runtime, positions); };
  const logs: string[] = [];
  const { source, snapshot } = await penSource(runtime, (line) => { logs.push(line); });
  const before = source.memory.pens[0];
  await caringFor(source, snapshot, 1);
  assert.deepEqual(calls, []);
  assert.deepEqual(logs, []);
  assert.equal(source.memory.pens[0], before, "the note unchanged");
});
