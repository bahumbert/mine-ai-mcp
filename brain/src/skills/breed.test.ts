// Tests of the breed step: it runs breed_animals with the step's animal and food, words what the runtime saw, and
// hands the structured receipt on (plan 2026-12-14-animal-breeding Task 10). New end states: none (the food held after a feed
// is the runtime action's, Task 5), so no next-action test here: FakeRuntime has no hand, such a test could not go red.
import assert from "node:assert/strict";
import test from "node:test";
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

// A pen of 5 by 5 whose gate is at 0 64 10, entered from the south (facing north): its inside is x -2..2, z 5..9 (`planPen`).
const PEN_GATE = { x: 0, y: 64, z: 10 };
const PEN_INSIDE = { min: { x: -2, y: 64, z: 5 }, max: { x: 2, y: 64, z: 9 } };

/** A ready pen note whose last census holds these animals. */
function penHolding(animals: readonly { readonly name: string; readonly adults: number; readonly young: number }[]): KnownPen {
  const plan = planPen(PEN_GATE, "north", 5);
  return {
    state: "ready", box: plan.box, gate: PEN_GATE, facing: "north", size: 5, dimension: "overworld", madeAt: "2026-12-19T10:00:00.000Z",
    homeDoor: PEN_GATE, gates: 2,
    census: { seenAt: "2026-12-19T10:05:00.000Z", changedAt: "2026-12-19T10:05:00.000Z", animals, gateOpen: false, gateMissing: 0, gone: 0 },
  };
}

/** The runtime standing at this spot in the overworld, answering a breed with two cows bred. */
function runtimeStandingAt(position: { readonly x: number; readonly y: number; readonly z: number }): FakeRuntime {
  const runtime = runtimeAnswering(twoCowsBred);
  runtime.snapshot = { ...runtime.snapshot, position };
  return runtime;
}

test("near its pen the breed passes within", async () => {
  // 16 blocks from the gate, horizontally: the edge of the range, inside it.
  const runtime = runtimeStandingAt({ x: 0, y: 64, z: 26 });
  const result = await runStep(breedCows, contextFor(runtime, { pen: () => penHolding([{ name: "cow", adults: 2, young: 0 }]) }));
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [["breed_animals", { animal: "cow", within: PEN_INSIDE }]]);
});

// Breeds that pass no `within`: a bot spot (in the overworld unless `dimension` says), and the pen it may stand near (none
// when absent). Each row is one case of the rule: the range (17 blocks), no note, a kind the census does not hold, another
// dimension whose coordinates overlap the pen's, a note with no census yet, and a census that lists the kind with 0 of it.
const noCensusPen = ((): KnownPen => { const { census: _unread, ...pen } = penHolding([]); return pen; })();
const NO_WITHIN_CASES: readonly {
  readonly name: string;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly dimension?: string;
  readonly pen?: KnownPen;
}[] = [
  { name: "far from the pen no within", position: { x: 0, y: 64, z: 27 }, pen: penHolding([{ name: "cow", adults: 2, young: 0 }]) },
  { name: "no pen no within", position: { x: 0, y: 64, z: 26 } },
  { name: "a pen whose census holds no animal of the kind no within", position: { x: 0, y: 64, z: 26 }, pen: penHolding([{ name: "sheep", adults: 2, young: 0 }]) },
  { name: "another dimension no within: the pen's coordinates overlap the bot's, its dimension does not", position: { x: 0, y: 64, z: 26 }, dimension: "minecraft:the_nether", pen: penHolding([{ name: "cow", adults: 2, young: 0 }]) },
  { name: "a pen note with no census yet no within", position: { x: 0, y: 64, z: 26 }, pen: noCensusPen },
  { name: "a pen whose census lists the kind with 0 grown and 0 young no within", position: { x: 0, y: 64, z: 26 }, pen: penHolding([{ name: "cow", adults: 0, young: 0 }]) },
];

for (const row of NO_WITHIN_CASES) {
  test(row.name, async () => {
    const runtime = runtimeStandingAt(row.position);
    if (row.dimension !== undefined) runtime.snapshot = { ...runtime.snapshot, dimension: row.dimension };
    const pen = row.pen;
    await runStep(breedCows, contextFor(runtime, pen === undefined ? {} : { pen: () => pen }));
    assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [["breed_animals", { animal: "cow" }]]);
  });
}

test("a pen holding only young of the kind passes within", async () => {
  const runtime = runtimeStandingAt({ x: 0, y: 64, z: 26 });
  await runStep(breedCows, contextFor(runtime, { pen: () => penHolding([{ name: "cow", adults: 0, young: 1 }]) }));
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [["breed_animals", { animal: "cow", within: PEN_INSIDE }]]);
});
