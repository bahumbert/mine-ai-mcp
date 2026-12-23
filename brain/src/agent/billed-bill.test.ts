// A refused build's or improve's bill keeps its counts on the result and the step record; its work keeps the names.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Step } from "../actions.ts";
import { planTemplate, styleOrDefault } from "../building/plan.ts";
import { classicTemplate } from "../building/templates.ts";
import type { HomeRecord } from "../mind.ts";
import { houseBox } from "../skills/build-house.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE } from "../testing.ts";
import { stepRunnerFor } from "./agent-fixtures.test.ts";
import { newWork, type StepDecision } from "./work.ts";

const STYLE = styleOrDefault("medieval");
const DOOR = { x: 0, y: 64, z: 0 };
const SMALL_PLAN = planTemplate(classicTemplate(STYLE.id, "small")!, { door: DOOR, facing: "north" });

/** The house's bill carried without its door, and no sign: one is craftable from the planks and stick carried beside. */
function doorAndSignShort(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = {
    ...runtime.snapshot,
    dimension: "overworld",
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: [...SMALL_MEDIEVAL_HOUSE.filter((stack) => stack.name !== "oak_door"), { name: "oak_planks", count: 6 }, { name: "stick", count: 1 }],
  };
  runtime.itemFamilies = { sign: ["oak_sign"] };
  runtime.recipes = { oak_sign: { makes: 3, needs: [{ item: "oak_planks", count: 6 }, { item: "stick", count: 1 }] } };
  runtime.notBlocks = new Set(["stick"]);
  return runtime;
}

/** One step run and recorded on a new building work, with its home when given. */
async function recorded(runtime: FakeRuntime, step: Step, home?: HomeRecord) {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runner, memory } = stepRunnerFor(runtime);
  if (home !== undefined) memory.setHome(home);
  const work = newWork({ text: "build a house", requester: null, purpose: "building" });
  const decision: StepDecision = { kind: "step", thought: "", step };
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, decision, before), 1_000);
  await clock.settle(runner.recordStep(work, decision, run, before), 1_000);
  return { result: run.result, record: work.steps.at(-1), billed: work.billed };
}

test("a refused build's bill holds the whole counts and one sign, on the result and the record, and its names on the work", async () => {
  const { result, record, billed } = await recorded(doorAndSignShort(), { skill: "build", structure: "house", size: "small" });
  const bill = [...SMALL_PLAN.bill, { item: "oak_sign", count: 1 }];
  assert.equal(result.status, "failed");
  assert.deepEqual(result.status === "failed" ? result.bill : undefined, bill);
  assert.deepEqual(record?.bill, bill);
  assert.deepEqual([...billed].sort(), bill.map((entry) => entry.item).sort());
});

test("a refused improve's bill is the whole bill with counts, the carried stairs included, on the record too", async () => {
  const { min, max } = houseBox(SMALL_PLAN.batches.flat());
  const house = { size: "small" as const, style: STYLE.id, door: DOOR, facing: "north" as const, materials: { wall: "dirt", roof: "dirt" } };
  const home: HomeRecord = { name: "your home", door: DOOR, facing: "north", dimension: "overworld", min, max, house };
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension: "overworld", position: { x: 0.5, y: 64, z: -4.5 }, inventory: [{ name: "spruce_stairs", count: 10 }] };
  const { result, record, billed } = await recorded(runtime, { skill: "improve_house" }, home);
  const bill = [{ item: "spruce_stairs", count: 42 }, { item: "oak_planks", count: 27 }, { item: "spruce_slab", count: 7 }];
  assert.deepEqual(result.status === "failed" ? result.bill : undefined, bill);
  assert.deepEqual(record?.bill, bill);
  assert.deepEqual([...billed].sort(), bill.map((entry) => entry.item).sort());
});
