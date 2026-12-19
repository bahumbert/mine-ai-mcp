// Tests of the breed step: it runs breed_animals with the step's animal and food, words what the runtime saw, and
// hands the structured receipt on (plan 2026-12-14-animal-breeding Task 10). New end states: none (the food held after a feed
// is the runtime action's, Task 5), so no next-action test here: FakeRuntime has no hand, such a test could not go red.
import assert from "node:assert/strict";
import test from "node:test";
import type { CensusAnswer } from "../agent/pen-census.ts";
import { stepSchema } from "../actions.ts";
import { planPen } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const breedCows = stepSchema.parse({ skill: "breed", animal: "cow" });

/** What `breed_animals` settles with when two cows were fed wheat and a young stood by them (`BreedAnimalsReceipt`). */
const twoCowsBred = {
  animal: "cow", food: "wheat", fed: 2, foodUnconfirmed: 0, young: { entityId: 41, position: { x: 4.5, y: 64, z: -2.5 } },
  parents: [{ x: 3.5, y: 64, z: -2.5 }, { x: 5.5, y: 64, z: -2.5 }], dimension: "minecraft:overworld", adultsNear: 2, youngNear: 1,
};

function runtimeAnswering(result: Readonly<Record<string, unknown>>): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.succeedNext.breed_animals = { result };
  return runtime;
}

test("breed runs breed_animals with the animal alone and words the runtime's done line", async () => {
  const runtime = runtimeAnswering(twoCowsBred);
  const result = await runStep(breedCows, contextFor(runtime));
  assert.deepEqual(result, { status: "done", detail: "fed 2 cow wheat: a young cow at 4 64 -3", bred: twoCowsBred });
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [["breed_animals", { animal: "cow" }]]);
});

test("a named food goes to the runtime; a food use not confirmed is said, as the runtime says it", async () => {
  const runtime = runtimeAnswering({ ...twoCowsBred, food: "carrot", foodUnconfirmed: 1 });
  const result = await runStep(stepSchema.parse({ skill: "breed", animal: "cow", food: "carrot" }), contextFor(runtime));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow", food: "carrot" }]);
  assert.ok(result.status === "done" && result.detail === "fed 2 cow carrot: a young cow at 4 64 -3; food use of 1 unconfirmed", JSON.stringify(result));
});

test("a refused breed returns the runtime's text untouched and no receipt", async () => {
  const runtime = new FakeRuntime();
  runtime.failures.breed_animals = "[BREED_NO_PAIR] 1 grown and 0 young cow within 16 blocks; two grown ones within 8 blocks of each other that have not just bred are needed";
  const result = await runStep(breedCows, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "[BREED_NO_PAIR] 1 grown and 0 young cow within 16 blocks; two grown ones within 8 blocks of each other that have not just bred are needed" });
});

test("an older runtime without breed_animals: the client's own error reaches the caller, text untouched; the agent's step runner makes it a failed step (step-lifetime.test.ts, a thrown skill)", async () => {
  // The MCP SDK answers an unknown tool with an error (`Tool breed_animals not found`, node_modules/@modelcontextprotocol/sdk server/mcp.js) and the client throws it as `[MCP_CALL_FAILED] <tool>: <text>` (runtime-client.ts `callOnce`).
  const runtime = new FakeRuntime();
  runtime.throwNext.breed_animals = "[MCP_CALL_FAILED] breed_animals: Tool breed_animals not found";
  await assert.rejects(runStep(breedCows, contextFor(runtime)), /\[MCP_CALL_FAILED\] breed_animals: Tool breed_animals not found/u);
});

test("a done answer that does not read as a receipt is still a done step, with no receipt", async () => {
  const result = await runStep(breedCows, contextFor(runtimeAnswering({ fed: "two" })));
  assert.deepEqual(result, { status: "done", detail: "fed cow" });
});

test("a stop while the runtime feeds is a stopped step with no receipt", async () => {
  const controller = new AbortController();
  const runtime = runtimeAnswering(twoCowsBred);
  runtime.durations.breed_animals = 5;
  const running = runStep(breedCows, contextFor(runtime, { signal: controller.signal }));
  controller.abort();
  assert.deepEqual(await running, { status: "stopped" });
});

test("a done breed with the food still held says so", async () => {
  const runtime = runtimeAnswering({ ...twoCowsBred, foodHeld: true });
  const result = await runStep(breedCows, contextFor(runtime));
  assert.ok(result.status === "done" && result.detail === "fed 2 cow wheat: a young cow at 4 64 -3; food still held", JSON.stringify(result));
});

test("a done breed with the food put away has no such clause", async () => {
  const runtime = runtimeAnswering({ ...twoCowsBred, foodHeld: false });
  const result = await runStep(breedCows, contextFor(runtime));
  assert.ok(result.status === "done" && result.detail === "fed 2 cow wheat: a young cow at 4 64 -3", JSON.stringify(result));
});

// A pen of 5 by 5 whose gate is at 0 64 10, entered from the south (facing north): its inside is x -2..2, z 5..9 (`planPen`).
const PEN_GATE = { x: 0, y: 64, z: 10 };
const PEN_INSIDE = { min: { x: -2, y: 64, z: 5 }, max: { x: 2, y: 64, z: 9 } };
/** The bot 16 blocks from the gate, horizontally: the edge of the range, inside it. */
const NEAR_PEN = { x: 0, y: 64, z: 26 };
const NOT_USED = '; "in":"pen" not used: ';
const breedInPen = stepSchema.parse({ skill: "breed", animal: "cow", in: "pen" });

/** A ready pen note whose last (saved) census holds these animals. */
function penHolding(animals: readonly { readonly name: string; readonly adults: number; readonly young: number }[]): KnownPen {
  const plan = planPen(PEN_GATE, "north", 5);
  return {
    state: "ready", box: plan.box, gate: PEN_GATE, facing: "north", size: 5, dimension: "overworld", madeAt: "2026-12-19T10:00:00.000Z",
    homeDoor: PEN_GATE, gates: 2,
    census: { seenAt: "2026-12-19T10:05:00.000Z", changedAt: "2026-12-19T10:05:00.000Z", animals, gateOpen: false, gateMissing: 0, gone: 0 },
  };
}

/** A fresh read of the pen that names these animals: a whole census answer (`penCensus`). */
function freshRead(animals: readonly { readonly name: string; readonly adults: number; readonly young: number }[]): CensusAnswer {
  return { kind: "census", census: { seenAt: "2026-12-19T10:06:00.000Z", changedAt: "2026-12-19T10:06:00.000Z", animals, gateOpen: false, gateMissing: 0, gone: 0 } };
}

const COW_PAIR = [{ name: "cow", adults: 2, young: 0 }];

/** The runtime standing at this spot in the overworld, answering a breed with two cows bred. */
function runtimeStandingAt(position: { readonly x: number; readonly y: number; readonly z: number }): FakeRuntime {
  const runtime = runtimeAnswering(twoCowsBred);
  runtime.snapshot = { ...runtime.snapshot, position };
  return runtime;
}

test("the pen's read names two grown cows inside, the step says in the pen: the pen's inside box is sent", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding([]), penCensus: async () => freshRead(COW_PAIR) }));
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [["breed_animals", { animal: "cow", within: PEN_INSIDE }]]);
});

test("the same pen and read with no in: the wild form (no within), and the pen is not read at all", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  let reads = 0;
  await runStep(breedCows, contextFor(runtime, { pen: () => penHolding(COW_PAIR), penCensus: async () => { reads += 1; return freshRead(COW_PAIR); } }));
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [["breed_animals", { animal: "cow" }]]);
  assert.equal(reads, 0, "no in: no pen read");
});

test("a pair inside and a wild pair outside: in the pen sends the pen's box, no in sends none", async () => {
  const inside = runtimeStandingAt(NEAR_PEN);
  await runStep(breedInPen, contextFor(inside, { pen: () => penHolding([]), penCensus: async () => freshRead(COW_PAIR) }));
  assert.deepEqual(inside.submitted.map((call) => call.input), [{ animal: "cow", within: PEN_INSIDE }]);
  const wild = runtimeStandingAt(NEAR_PEN);
  await runStep(breedCows, contextFor(wild, { pen: () => penHolding(COW_PAIR), penCensus: async () => freshRead(COW_PAIR) }));
  assert.deepEqual(wild.submitted.map((call) => call.input), [{ animal: "cow" }]);
});

test("an old saved census naming two adults, a fresh read naming none: wild form, said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding(COW_PAIR), penCensus: async () => freshRead([]) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen holds 0 grown cow: two are needed`), JSON.stringify(result));
});

test("a fresh read naming two adults with a saved census naming none: the pen's box is sent (the mirror of the stale case)", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding([]), penCensus: async () => freshRead(COW_PAIR) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow", within: PEN_INSIDE }]);
});

test("census not loaded: wild form, said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding(COW_PAIR), penCensus: async () => ({ kind: "not_loaded" }) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen is not in view now`), JSON.stringify(result));
});

test("the read of the pen failed: wild form, said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding(COW_PAIR), penCensus: async () => ({ kind: "failed", error: "view_animals timed out" }) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}the read of your pen failed`), JSON.stringify(result));
});

test("a lone grown cow in the pen: wild form (the pen box needs two grown), said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding([{ name: "cow", adults: 1, young: 0 }]), penCensus: async () => freshRead([{ name: "cow", adults: 1, young: 0 }]) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen holds 1 grown cow: two are needed`), JSON.stringify(result));
});

test("only young cows in the pen: wild form (young do not make the pair), said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding([{ name: "cow", adults: 0, young: 2 }]), penCensus: async () => freshRead([{ name: "cow", adults: 0, young: 2 }]) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen holds 0 grown cow: two are needed`), JSON.stringify(result));
});

test("in the pen with no pen: wild form, said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}you have no pen`), JSON.stringify(result));
});

test("in the pen with the bot in another dimension: wild form, said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  runtime.snapshot = { ...runtime.snapshot, dimension: "minecraft:the_nether" };
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding(COW_PAIR), penCensus: async () => freshRead(COW_PAIR) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen is in overworld`), JSON.stringify(result));
});

test("in the pen with the bot 17 blocks from the gate: wild form, said in the detail", async () => {
  const runtime = runtimeStandingAt({ x: 0, y: 64, z: 27 });
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding(COW_PAIR), penCensus: async () => freshRead(COW_PAIR) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen is 17 blocks away`), JSON.stringify(result));
});

// Breeds with no `in` never read the pen, so no pen box is sent whatever the pen holds: the bot spot is the only input.
// Each row is one spot and pen with a fresh read of the pen's own census (no in: the rule is not reached, so none is sent).
test("a breed with no in never sends a pen box, whatever the pen holds", async () => {
  for (const pen of [penHolding(COW_PAIR), penHolding([]), undefined]) {
    const runtime = runtimeStandingAt(NEAR_PEN);
    await runStep(breedCows, contextFor(runtime, pen === undefined ? {} : { pen: () => pen, penCensus: async () => freshRead(COW_PAIR) }));
    assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  }
});
