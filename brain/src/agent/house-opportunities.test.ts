// The fences and fence gates a no-pen line reads (plan 2026-12-23 r62-fixes Task 4, spec D4): read only while no pen is kept and an animal is near.
import assert from "node:assert/strict";
import test from "node:test";
import { Body, INSTANT_TYPING } from "../body.ts";
import { FENCED } from "./pen-census-fixtures.test.ts";
import { AgentMemory } from "./agent-memory.ts";
import { caringFor, type OpportunitySource } from "./house-opportunities.ts";
import { GameFacts } from "./game-facts.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import type { CarriedStack, BotSnapshot } from "../runtime-client.ts";

const FENCE: CarriedStack = { name: "oak_fence", count: 22 };
const GATE: CarriedStack = { name: "oak_fence_gate", count: 2 };
const COW = { name: "cow", hostile: false, count: 2, distance: 9 };
const PEN_PARTS_LOG = "could not work out what pen parts it carries";

interface Rig {
  readonly runtime: FakeRuntime;
  readonly memory: AgentMemory;
  readonly logs: string[];
  readonly source: OpportunitySource;
  readonly snapshot: BotSnapshot;
}

function rig(mobs: BotSnapshot["mobs"] = [COW]): Rig {
  const runtime = new FakeRuntime();
  runtime.blockTags = { oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  const logs: string[] = [];
  const memory = new AgentMemory({ runtime, log: (line) => logs.push(line), persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const snapshot: BotSnapshot = { ...runtime.snapshot, inventory: [FENCE, GATE], mobs };
  const source: OpportunitySource = { memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: (line) => logs.push(line), self: "self" };
  return { runtime, memory, logs, source, snapshot };
}

/** Every read that names a fence fails, so a line in the log shows the carried-parts read was made (and failed). */
function failingFences(runtime: FakeRuntime): void {
  const original = runtime.blockKinds.bind(runtime);
  runtime.blockKinds = async (names) => {
    if (names.includes("oak_fence")) throw new Error("no kinds");
    return original(names);
  };
}

test("an animal near and no pen: the carried fences and gates are read (plan 2026-12-23 r62-fixes T4, spec D4)", async () => {
  const { source, snapshot } = rig();
  const { carriedPen } = await caringFor(source, snapshot, 1);
  assert.deepEqual(carriedPen, { fences: 22, gates: 2 });
});

// The control for the two "no read" asserts below: the failing read is logged when an animal is near and no pen is kept.
test("no animal near, or a pen kept: the carried parts are not read, none carried (plan 2026-12-23 r62-fixes T4, spec D4)", async () => {
  const noAnimal = rig([]);
  failingFences(noAnimal.runtime);
  assert.deepEqual((await caringFor(noAnimal.source, noAnimal.snapshot, 1)).carriedPen, { fences: 0, gates: 0 });
  assert.equal(noAnimal.logs.some((line) => line.includes(PEN_PARTS_LOG)), false, "no animal: no read");

  const kept = rig();
  await kept.memory.savePen(FENCED);
  failingFences(kept.runtime);
  assert.deepEqual((await caringFor(kept.source, kept.snapshot, 1)).carriedPen, { fences: 0, gates: 0 });
  assert.equal(kept.logs.some((line) => line.includes(PEN_PARTS_LOG)), false, "a pen is kept: no read");
});

test("a failed read of the carried parts gives none and a log line (plan 2026-12-23 r62-fixes T4, spec D4)", async () => {
  const { runtime, logs, source, snapshot } = rig();
  failingFences(runtime);
  const { carriedPen } = await caringFor(source, snapshot, 1);
  assert.deepEqual(carriedPen, { fences: 0, gates: 0 });
  assert.ok(logs.some((line) => line.includes(PEN_PARTS_LOG)), `logged: ${logs.join(" | ")}`);
});
