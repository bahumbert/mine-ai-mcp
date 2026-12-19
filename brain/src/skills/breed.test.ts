// Tests of the breed step: it runs breed_animals with the step's animal and food, words what the runtime saw, and
// hands the structured receipt on (plan 2026-12-14-animal-breeding Task 10). New end states: none (the food held after a feed
// is the runtime action's, Task 5), so no next-action test here: FakeRuntime has no hand, such a test could not go red.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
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
