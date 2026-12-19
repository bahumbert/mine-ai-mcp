// Tests of the use_on step: it runs use_on_animals with the step's animal and item, words what the runtime observed,
// and tells the agent what a done use gave (plan 2026-12-14-animal-farm-shearing f4).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const shearSheep = stepSchema.parse({ skill: "use_on", animal: "sheep", item: "shears" });

/** What `use_on_animals` settles with when two sheep were sheared (`UseOnAnimalsReceipt`). */
const twoSheared = { animal: "sheep", item: "shears", used: 2, gained: [{ item: "white_wool", count: 3 }], onGround: 0, unchanged: 0, worn: 2, unknown: 0 };

function runtimeAnswering(result: Readonly<Record<string, unknown>>): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.succeedNext.use_on_animals = { result };
  return runtime;
}

test("use_on runs use_on_animals with the animal and the item and words what the runtime observed", async () => {
  const runtime = runtimeAnswering(twoSheared);
  const result = await runStep(shearSheep, contextFor(runtime));
  assert.deepEqual(result, { status: "done", detail: "used shears on 2 sheep: got 3 white_wool" });
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [["use_on_animals", { animal: "sheep", item: "shears" }]]);
});

test("a done use says what is left to do about it: animals that gave nothing, drops on the ground, an answer not seen", async () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ ...twoSheared, gained: [], unchanged: 2, worn: 0 }, "used shears on 2 sheep: nothing came of it; 2 of them gave nothing and were not tried again"],
    [{ ...twoSheared, onGround: 2, unknown: 1 }, "used shears on 2 sheep: got 3 white_wool; 2 dropped items are still on the ground: pick_up_items takes them; the answer to the last use was not seen: look at your inventory and the ground"],
  ];
  for (const [answer, detail] of cases) assert.deepEqual(await runStep(shearSheep, contextFor(runtimeAnswering(answer))), { status: "done", detail });
});

test("a refusal of the runtime passes through as the step's failure, text untouched", async () => {
  const runtime = new FakeRuntime();
  runtime.failures.use_on_animals = "[USE_NONE_NEAR] no grown sheep within 16 blocks";
  const result = await runStep(shearSheep, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "[USE_NONE_NEAR] no grown sheep within 16 blocks" });
});

test("a done use that gained items tells the agent once, with exactly the confirmed gains", async () => {
  const told: unknown[] = [];
  await runStep(shearSheep, contextFor(runtimeAnswering(twoSheared), { rememberAnimalUse: (use) => told.push(use) }));
  assert.deepEqual(told, [{ animal: "sheep", item: "shears", gained: [{ item: "white_wool", count: 3 }] }]);
});

test("whatever else the runtime answers tells the agent nothing, so an older note stays", async () => {
  const gaveWoolThenBroke = new FakeRuntime();
  gaveWoolThenBroke.failNext.use_on_animals = { error: "[USE_ITEM_GONE] the shears broke or left your hands after 1 uses; gained 2 white_wool", result: { ...twoSheared, gained: [{ item: "white_wool", count: 2 }] } };
  const olderRuntime = new FakeRuntime();
  olderRuntime.refuseNext = { state: "refused", code: "UNKNOWN_TOOL", error: "no such tool: use_on_animals", activeActionId: null, unretrievedActionId: null };
  const cases: [string, FakeRuntime, "done" | "failed"][] = [
    ["nothing gained", runtimeAnswering({ ...twoSheared, gained: [], unchanged: 2 }), "done"],
    ["a use that gained, then the item broke", gaveWoolThenBroke, "failed"],
    ["an older runtime without the tool", olderRuntime, "failed"],
    ["an answer that does not read as a receipt", runtimeAnswering({ used: "two" }), "done"],
  ];
  for (const [name, runtime, status] of cases) {
    const told: unknown[] = [];
    const result = await runStep(shearSheep, contextFor(runtime, { rememberAnimalUse: (use) => told.push(use) }));
    assert.equal(result.status, status, name);
    assert.deepEqual(told, [], name);
    if (name.startsWith("an older runtime")) assert.ok(result.status === "failed" && result.detail.includes("no such tool: use_on_animals"), JSON.stringify(result));
  }
});

test("a stop while the use runs is a stopped step and tells nothing", async () => {
  const told: unknown[] = [];
  const controller = new AbortController();
  const runtime = runtimeAnswering(twoSheared);
  runtime.durations.use_on_animals = 5;
  const running = runStep(shearSheep, contextFor(runtime, { signal: controller.signal, rememberAnimalUse: (use) => told.push(use) }));
  controller.abort();
  assert.deepEqual(await running, { status: "stopped" });
  assert.deepEqual(told, []);
});

test("another step runs to its end after a use (new end state: holding the item used)", async () => {
  const runtime = runtimeAnswering(twoSheared);
  runtime.walkOnNavigate = true;
  await runStep(shearSheep, contextFor(runtime));
  const next = await runStep(stepSchema.parse({ skill: "go_to", x: 3, z: 3 }), contextFor(runtime));
  assert.equal(next.status, "done");
});
