// A refused build is called ready only when its whole bill is carried, not only the items it was missing.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "./actions.ts";
import { recordOf } from "./agent/step-runner.ts";
import { Body } from "./body.ts";
import { planTemplate } from "./building/plan.ts";
import { TEMPLATES } from "./building/templates.ts";
import type { StepRecord, WorkInput } from "./mind.ts";
import { workParts } from "./prompt-parts.ts";
import { runStep, type SkillContext } from "./skills.ts";
import { FakeRuntime, testPersona } from "./testing.ts";

const BILL = [{ item: "oak_planks", count: 40 }, { item: "oak_door", count: 1 }];
const REFUSED: StepRecord = {
  step: "build a small house",
  outcome: "failed",
  detail: "missing 10 oak_planks for a small house (the rest is carried): fetch exactly the missing items with get_items, then build again",
};
const READY = "Everything a small house was missing (10 oak_planks) is carried now: build it again.";

/** The work prompt's "carried" sentence after a refusal with {@link BILL}, with `inventory` carried. */
function carriedSentence(inventory: { name: string; count: number }[]): string {
  const input: WorkInput = {
    persona: testPersona(),
    objective: { text: "build a house", requester: "Steve", purpose: null },
    snapshot: { ...new FakeRuntime().snapshot, inventory },
    places: [],
    areas: [],
    steps: [{ ...REFUSED, bill: BILL }],
    paused: [],
  };
  const part = workParts(input).find((candidate) => candidate.key === "carried");
  assert.ok(part, "the carried part");
  return part.render(0);
}

const planks = (count: number) => ({ name: "oak_planks", count });
const DOOR = { name: "oak_door", count: 1 };

// A record with no bill keeps the missing-items rule: `llm-mind.test.ts` "a build refused for missing materials ..." holds it.
for (const { carried, inventory, sentence } of [
  { carried: "the missing items alone", inventory: [planks(10), DOOR], sentence: "" },
  { carried: "the whole bill", inventory: [planks(40), DOOR], sentence: READY },
  { carried: "the whole bill over two stacks", inventory: [planks(39), planks(1), DOOR], sentence: READY },
  { carried: "one plank under the bill", inventory: [planks(39), DOOR], sentence: "" },
  { carried: "no billed door", inventory: [planks(40)], sentence: "" },
]) {
  test(`${carried} carried: ${sentence === "" ? "no sentence" : "the sentence"}`, () => {
    assert.equal(carriedSentence(inventory), sentence);
  });
}

// A house built stage after stage is refused for its first stage only and starts once that stage's blocks are carried
// (merge review 2026-12-23 S1: the whole-house bill in front of it kept the sentence unsaid until all four stages were carried).
const STAGE_BILL = [{ item: "cobblestone", count: 15 }, { item: "oak_planks", count: 9 }];
const HOUSE_BILL = [{ item: "cobblestone", count: 15 }, { item: "oak_planks", count: 36 }, { item: "oak_log", count: 24 }, { item: "oak_door", count: 1 }];
const STAGE_REFUSED: StepRecord = {
  step: "build a small medieval house",
  outcome: "failed",
  detail: "missing 9 oak_planks for stage 1 of 4 (floor) of a small medieval house (the rest is carried): fetch exactly the missing items with get_items, then build again",
  bill: HOUSE_BILL,
  stageBill: STAGE_BILL,
};
const STAGE_READY = "Everything stage 1 of 4 (floor) of a small medieval house was missing (9 oak_planks) is carried now: build it again.";
const cobble = (count: number) => ({ name: "cobblestone", count });

for (const { carried, inventory, sentence } of [
  { carried: "the refused stage's bill, the later stages' blocks not", inventory: [cobble(15), planks(9)], sentence: STAGE_READY },
  { carried: "the whole house's bill", inventory: [cobble(15), planks(36), { name: "oak_log", count: 24 }, DOOR], sentence: STAGE_READY },
  { carried: "the missing planks, one cobblestone of the stage used up since", inventory: [cobble(14), planks(9)], sentence: "" },
  { carried: "one plank under the stage's bill", inventory: [cobble(15), planks(8)], sentence: "" },
]) {
  test(`a staged house, ${carried} carried: ${sentence === "" ? "no sentence" : "the sentence"}`, () => {
    const input: WorkInput = { persona: testPersona(), objective: { text: "build a house", requester: "Steve", purpose: null }, snapshot: { ...new FakeRuntime().snapshot, inventory }, places: [], areas: [], steps: [STAGE_REFUSED], paused: [] };
    assert.equal(workParts(input).find((candidate) => candidate.key === "carried")!.render(0), sentence);
  });
}

test("a new house's first refusal gives the stage's bill beside the whole house's, and its step record keeps both", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [cobble(15)] };
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, style: "medieval", self: "Ayla" };
  const result = await runStep(stepSchema.parse({ skill: "build", template: "medieval-small", own: true }), context);
  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.match(result.detail, /^missing .+ for stage 1 of 4 \(floor\) of a small medieval house/u);
  const plan = planTemplate(TEMPLATES.get("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const stage = plan.stageBill(plan.stages[0]!);
  const withoutSign = (bill: readonly { item: string; count: number }[] | undefined) => bill?.filter(({ item }) => !item.endsWith("_sign"));
  assert.deepEqual(withoutSign(result.stageBill), stage, "the first stage's bill");
  assert.deepEqual(withoutSign(result.bill), plan.bill, "the whole house's bill, for the keep-set");
  const record = recordOf("build a small medieval house", { after: null, label: "build a small medieval house", result, started: 0, actions: [], phases: [], stalled: null, died: null });
  assert.deepEqual([record.bill, record.stageBill], [result.bill, result.stageBill]);
});
